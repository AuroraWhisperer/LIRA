'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createFixture } = require('../helpers/cloud-sync-controller-fixture');
const { createHarness } = require('../helpers/license-manager-harness');
const { createLicenseIpcFixture } = require('../helpers/license-ipc-fixture');
const { mapSongForSync } = require('../../src/shared/cloud-song-snapshot');

test('current and legacy IPC uploads share the automatic song byte budget', async (t) => {
  const { manager, remote } = createHarness({ identity: { deviceId: 'd', publicKeyPem: 'public' } });
  t.after(() => manager.dispose());
  await manager.bootstrap();
  let uploads = 0;
  remote.syncSongs = async (songs) => { uploads += 1; return { ok: true, count: songs.length }; };
  const songs = Array.from({ length: 5000 }, (_, index) => ({ name: `歌曲${index}`, note: '歌'.repeat(350) }));
  assert.ok(JSON.stringify(songs).length < 4 * 1024 * 1024);
  const f = createFixture({
    licenseManager: { syncSongs: manager.syncSongs },
    runtime: { getCloudSongCount: () => songs.length, getCloudSongsSnapshot: () => songs },
  });
  t.after(() => f.controller.dispose());
  const ipc = createLicenseIpcFixture({ licenseManager: manager, cloudSyncController: f.controller });
  const generation = f.controller.getLocalSongCount().generation;
  for (const [channel, value] of [['license:sync-songs', songs], ['license:sync-current-songs', generation]]) {
    assert.equal((await ipc.invoke(channel, value)).error, 'PAYLOAD_TOO_LARGE');
  }
  await f.controller.start();
  f.emitLocal('songs');
  await f.controller.whenIdle();
  assert.equal(uploads, 0);
});

test('songs that exceed cloud field limits remain pending until an intact snapshot can upload', async (t) => {
  const { manager, remote } = createHarness({ identity: { deviceId: 'd', publicKeyPem: 'public' } });
  t.after(() => manager.dispose());
  await manager.bootstrap();
  const prefix = '歌'.repeat(200);
  let pending = { mutationId: 'one', songs: [
    { name: '普通歌名', song_clip: '片'.repeat(999) + '🎵' },
    { name: prefix + '甲', artist: '同一歌手' }, { name: prefix + '乙', artist: '同一歌手' },
  ] };
  const uploads = [];
  remote.syncSongs = async (songs) => {
    uploads.push(songs);
    return { ok: true, count: songs.length, revision: 6 };
  };
  const f = createFixture({
    licenseManager: { syncSongs: manager.syncSongs },
    runtime: {
      getCloudSongsSnapshot: () => pending.songs,
      hasPendingCloudSongs: () => Boolean(pending),
      getPendingCloudSongs: () => pending,
      replaceCloudSongsSnapshot: (songs) => assert.deepEqual(songs, pending?.songs.map(mapSongForSync)),
      acknowledgePendingCloudSongs: (_account, id) => { assert.equal(id, pending.mutationId); pending = null; },
    },
  });
  t.after(() => f.controller.dispose());
  const ipc = createLicenseIpcFixture({ licenseManager: manager, cloudSyncController: f.controller });
  const generation = f.controller.getLocalSongCount().generation;
  const upload = () => ipc.invoke('license:sync-current-songs', generation);
  const clipIssue = await upload();
  assert.equal(clipIssue.error, 'SONG_CLIP_TOO_LONG');
  assert.equal(clipIssue.index, 0);
  assert.equal(pending.songs[0].song_clip.length, 1001);
  pending.songs[0].song_clip = '片'.repeat(998) + '🎵';
  const titleIssue = await upload();
  assert.equal(titleIssue.error, 'SONG_TITLE_TOO_LONG');
  assert.equal(titleIssue.index, 1);
  await f.controller.syncNow();
  assert.equal(uploads.length, 0);
  pending.songs[1].name = '甲';
  pending.songs[2].name = '乙';
  assert.equal((await upload()).count, 3);
  assert.equal(pending, null);
  assert.deepEqual(uploads[0].map((song) => song.title), ['普通歌名', '甲', '乙']);
  assert.equal(uploads[0][0].songClip, '片'.repeat(998) + '🎵');
});

test('manual sync fences an in-flight pull and uploads the complete current library', async (t) => {
  let finishPull;
  let fullReads = 0;
  let songs = [{ name: 'First' }, { name: 'Second' }, { name: 'Third' }];
  const f = createFixture({
    licenseManager: {
      getCloudSongs: () => new Promise((resolve) => { finishPull = resolve; }),
    },
    runtime: {
      getCloudSongCount: () => songs.length,
      getCloudSongsSnapshot() { fullReads++; return songs; },
    },
  });
  t.after(() => f.controller.dispose());
  const automatic = f.controller.start();
  while (!finishPull) await new Promise(setImmediate);
  assert.equal(f.controller.getLocalSongCount().count, 3);
  const manual = f.controller.syncCurrentSongs();
  songs = [...songs, { name: 'Added after confirmation' }];
  finishPull({ songs: [{ name: 'Old cloud' }], revision: 3 });
  await automatic;
  assert.equal((await manual).count, 4);
  assert.equal(fullReads, 1);
  assert.deepEqual(f.calls.filter(([op]) => op === 'push-songs'), [['push-songs', songs]]);
  assert.equal(f.calls.some(([op]) => op === 'apply-songs'), false);
});

test('legacy payload and current-library sync share the automatic queue', async (t) => {
  let finishUpload;
  const uploads = [];
  const f = createFixture({
    licenseManager: {
      syncSongs: async (songs) => {
        uploads.push(songs);
        if (uploads.length === 1) await new Promise((resolve) => { finishUpload = resolve; });
        return { count: songs.length, revision: uploads.length + 10 };
      },
    },
  });
  t.after(() => f.controller.dispose());
  const first = f.controller.syncCurrentSongs();
  while (!finishUpload) await new Promise(setImmediate);
  const legacy = f.controller.syncSongs([{ name: 'Explicit legacy payload' }]);
  const latest = f.controller.syncCurrentSongs();
  await new Promise(setImmediate);
  assert.equal(uploads.length, 1);
  finishUpload();
  await Promise.all([first, legacy, latest]);
  assert.deepEqual(uploads, [
    [{ name: 'Local song' }],
    [{ name: 'Explicit legacy payload' }],
    [{ name: 'Local song' }],
  ]);
});

test('failed manual sync preserves pending songs for an automatic retry and acknowledgement', async (t) => {
  let pending = { mutationId: 7, songs: [{ name: 'Pending local edit' }] };
  let attempts = 0;
  const acknowledgements = [];
  const f = createFixture({
    licenseManager: {
      syncSongs: async (songs) => {
        assert.equal(songs, pending.songs);
        if (++attempts === 1) throw Object.assign(new Error(), { code: 'NETWORK_UNAVAILABLE' });
        return f.commitSongs(songs);
      },
    },
    runtime: {
      getCloudSongsSnapshot: () => pending?.songs || [{ name: 'Pending local edit' }],
      hasPendingCloudSongs: () => Boolean(pending),
      getPendingCloudSongs: () => pending,
      replaceCloudSongsSnapshot: (songs) => assert.deepEqual(songs, pending?.songs.map(mapSongForSync)),
      acknowledgePendingCloudSongs: (_account, id) => { acknowledgements.push(id); pending = null; },
    },
  });
  t.after(() => f.controller.dispose());
  await assert.rejects(f.controller.syncCurrentSongs(), { code: 'NETWORK_UNAVAILABLE' });
  assert.deepEqual(acknowledgements, []);
  await f.controller.syncNow();
  assert.equal(attempts, 2);
  assert.deepEqual(acknowledgements, [7]);
});

test('stopped manual work rejects and cannot acknowledge pending songs', async (t) => {
  let finishUpload;
  const acknowledgements = [];
  const f = createFixture({
    licenseManager: {
      syncSongs: () => new Promise((resolve) => { finishUpload = resolve; }),
    },
    runtime: {
      hasPendingCloudSongs: () => true,
      getPendingCloudSongs: () => ({ mutationId: 1, songs: [{ name: 'Pending' }] }),
      acknowledgePendingCloudSongs: (...args) => acknowledgements.push(args),
    },
  });
  t.after(() => f.controller.dispose());
  const pending = f.controller.syncCurrentSongs();
  while (!finishUpload) await new Promise(setImmediate);
  f.controller.stop();
  finishUpload({ count: 1, revision: 6 });
  await assert.rejects(pending, { code: 'CLOUD_SONGS_CHANGED' });
  assert.deepEqual(acknowledgements, []);
});

test('a rejected song count still requires a valid receipt even if the cloud contents match', async (t) => {
  const { manager, remote } = createHarness({ identity: { deviceId: 'd', publicKeyPem: 'public' } });
  t.after(() => manager.dispose());
  await manager.bootstrap();
  let pending = { mutationId: 1, songs: [{ name: 'Matching song' }] }, writes = 0;
  remote.syncSongs = async () => ({ ok: true, count: ++writes === 1 ? 0 : 1, revision: 3 });
  const f = createFixture({ licenseManager: {
    syncSongs: manager.syncSongs,
    getCloudSongs: async () => ({ revision: 3, songs: [{ title: 'Matching song' }] }),
  }, runtime: {
    getPendingCloudSongs: () => pending, hasPendingCloudSongs: () => Boolean(pending),
    acknowledgePendingCloudSongs() { pending = null; },
  } });
  t.after(() => f.controller.dispose());
  await f.controller.start();
  assert.equal(pending.mutationId, 1);
  assert.equal(writes, 1);
  await f.controller.syncNow();
  assert.equal(writes, 2);
  assert.equal(pending, null);
});

test('manual sync respects Retry-After before the queued automatic retry', async (t) => {
  let now = 1000;
  let attempts = 0;
  const error = Object.assign(new Error(), { code: 'RATE_LIMITED', retryAfterMs: 60_000 });
  const f = createFixture({
    now: () => now,
    licenseManager: {
      syncSongs: async (songs) => {
        if (++attempts === 1) throw error;
        return f.commitSongs(songs);
      },
    },
  });
  t.after(() => f.controller.dispose());
  await assert.rejects(f.controller.syncCurrentSongs(), error);
  now += 30_000;
  await assert.rejects(f.controller.syncCurrentSongs(), error);
  assert.equal(await f.controller.syncNow(), false);
  assert.equal(attempts, 1);
  now = 1000 + error.retryAfterMs;
  await f.controller.syncNow();
  assert.equal(attempts, 2);
  assert.equal(f.calls.some(([op]) => op === 'apply-songs'), false);
});

test('confirmation from a previous authorization lifecycle cannot upload', async (t) => {
  const f = createFixture();
  t.after(() => f.controller.dispose());
  const preview = f.controller.getLocalSongCount();
  f.controller.stop();
  await assert.rejects(f.controller.syncCurrentSongs(preview.generation), { code: 'CLOUD_SONGS_CHANGED' });
  assert.equal(f.calls.some(([op]) => op === 'push-songs'), false);
});
