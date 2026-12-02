'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const { SONG_SCHEMA } = require('../../src/storage/schema');
const { createSettingsStore } = require('../../src/storage/settings-store');
const { createSongStore } = require('../../src/storage/song-store');
const { createCloudSongSyncStore } = require('../../src/storage/cloud-song-sync-store');
const { clearSongLibraryData } = require('../../src/storage/database-maintenance');
const songService = require('../../src/music/song-service');
const { mapSongForSync } = require('../../src/electron/license/license-response-utils');
const { createFixture } = require('../helpers/cloud-sync-controller-fixture');

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  db.exec(SONG_SCHEMA);
  const settings = createSettingsStore(db);
  const songs = createSongStore(db);
  const pending = createCloudSongSyncStore(db);
  let identity = { accountName: 'first', streamerId: 1 };
  let origin = 'https://api.example.test';
  let upload = async () => {};
  let pull = async () => {};
  let active;
  let replacements = 0;
  let pendingReads = 0;
  const uploads = [];
  const cloud = new Map();
  const key = () => JSON.stringify([origin, identity.accountName.toLowerCase(), identity.streamerId]);
  const currentCloud = () => cloud.get(key()) || { songs: [{ title: `Cloud ${identity.accountName}` }], revision: 1 };
  function restart() {
    active?.controller.dispose();
    active = createFixture({
      licenseManager: {
        getCloudSyncIdentity: () => identity,
        getRemoteBaseUrl: () => origin,
        getCloudState: async () => ({
          settings: { initialized: true, revision: 1, values: { giftBlindBoxConfig: [] } },
          songs: { initialized: currentCloud().initialized !== false, revision: currentCloud().revision },
          bilibili: { initialized: false, revision: 0 },
        }),
        getCloudSongs: async () => {
          const snapshot = currentCloud();
          await pull();
          return snapshot;
        },
        syncSongs: async (input) => {
          const account = key();
          const snapshot = { songs: input.map(mapSongForSync), revision: currentCloud().revision + 1 };
          uploads.push({ account, ...snapshot });
          await upload();
          cloud.set(account, snapshot);
          return { initialized: true, revision: snapshot.revision };
        },
      },
      runtime: {
        prepareCloudRoomAccount: (account) => settings.prepareCloudRoomAccount(account),
        assertCloudSongAccount: account => pending.assertAccount(account),
        getCloudSongCount: account => {
          pending.assertAccount(account);
          return songService.countSongs(songs);
        },
        getCloudSongsSnapshot: (account) => {
          if (account) pending.assertAccount(account);
          return songService.listSongs(songs);
        },
        acceptCloudSongsAccount: (account) => pending.acceptAccount(account),
        hasPendingCloudSongs: (account) => pending.hasPending(account),
        getPendingCloudSongs: (account) => { pendingReads++; return pending.readPending(account); },
        acknowledgePendingCloudSongs: (account, mutation) => pending.acknowledge(account, mutation),
        replaceCloudSongsSnapshot: (input, account) => {
          replacements += 1;
          return songService.replaceCloudSongs(songs, input, account);
        },
      },
    });
    return active.controller;
  }
  restart();
  t.after(() => {
    active.controller.dispose();
    db.close();
  });
  return {
    db,
    songs,
    pending,
    cloud,
    key,
    uploads,
    restart,
    get controller() {
      return active.controller;
    },
    get replacements() {
      return replacements;
    },
    get pendingReads() {
      return pendingReads;
    },
    setAccount(accountName, streamerId = 2) {
      identity = { accountName, streamerId };
    },
    setOrigin(value) {
      origin = value;
    },
    setUpload(fn) {
      upload = fn;
    },
    setPull(fn) {
      pull = fn;
    },
    edit(name, notify = true) {
      songService.saveSong(songs, {
        name,
        categoryName: 'Local category',
        sourcePlatform: 'QQ音乐',
        isEnabled: false,
        requestPrice: '舰长',
        songClip: 'BV1',
      });
      if (notify) active.emitLocal('songs');
    },
    names() {
      return songs
        .listRows()
        .map((song) => song.name)
        .sort();
    },
  };
}

test('an unchanged cloud pull preserves queue and history song IDs only for the same account', async (t) => {
  const f = fixture(t);
  const snapshot = { songs: [{ title: 'Shared title' }], revision: 3 };
  f.cloud.set(f.key(), snapshot);
  await f.controller.start();
  const id = f.songs.listRows()[0].id;
  f.db.prepare("INSERT INTO queue(song_id,song_name,created_at,updated_at) VALUES (?, 'Shared title','','')").run(id);
  f.db.prepare("INSERT INTO requests(song_id,song_name,created_at) VALUES (?, 'Shared title','')").run(id);
  const links = () => ['queue', 'requests'].map(table => f.db.prepare(`SELECT song_id FROM ${table}`).get().song_id);
  await f.restart().start();
  assert.deepEqual(links(), [id, id]);
  f.setAccount('second');
  f.cloud.set(f.key(), snapshot);
  await f.restart().start();
  assert.deepEqual(links(), [null, null]);
});

test('restoring pending songs detaches the previous account rows even when the two libraries look identical', async (t) => {
  const f = fixture(t);
  await f.controller.start();
  f.setUpload(async () => { throw new Error('OFFLINE'); });
  f.edit('Pending edit');
  await f.controller.whenIdle();
  const sameSongs = f.songs.listRows().map(mapSongForSync);
  f.setAccount('second');
  f.cloud.set(f.key(), { songs: sameSongs, revision: 1 });
  await f.restart().start();
  const id = f.songs.listRows()[0].id;
  f.db.prepare("INSERT INTO queue(song_id,song_name,created_at,updated_at) VALUES (?, 'Queued by B','','')").run(id);

  f.setAccount('first', 1);
  await f.restart().start();
  assert.equal(f.db.prepare('SELECT song_id FROM queue').get().song_id, null);
});

test('failed uploads retain song edits across a cloud rollback and controller restart', async (t) => {
  const f = fixture(t);
  f.cloud.set(f.key(), { songs: [{ title: 'Cloud first' }], revision: 12 });
  await f.controller.start();
  f.setUpload(async () => {
    throw new Error('OFFLINE');
  });
  f.cloud.set(f.key(), { songs: [{ title: 'Old backup' }], revision: 4 });
  f.edit('Offline edit');
  await f.controller.whenIdle();
  assert.deepEqual(f.names(), ['Cloud first', 'Offline edit']);
  assert.ok(f.pending.readPending(f.key()));
  const id = f.songs.listRows().find((song) => song.name === 'Offline edit').id;
  await f.restart().start();
  assert.deepEqual(f.names(), ['Cloud first', 'Offline edit']);
  assert.ok(f.pending.readPending(f.key()));
  assert.equal(f.songs.listRows().find((song) => song.name === 'Offline edit').id, id);
  f.setUpload(async () => {});
  await f.controller.syncNow();
  assert.deepEqual(
    f.cloud
      .get(f.key())
      .songs.map((song) => song.title)
      .sort(),
    f.names(),
  );
  assert.equal(f.pending.readPending(f.key()), null);
});

test('a failed account switch keeps the old library read-only until the new cloud baseline is restored', async (t) => {
  const f = fixture(t);
  await f.controller.start();
  f.setUpload(async () => { throw new Error('OFFLINE'); });
  f.edit('First account offline edit');
  await f.controller.whenIdle();
  const firstKey = f.key();
  const firstPending = f.pending.readPending(firstKey);
  const firstNames = f.names();
  const uploadCount = f.uploads.length;
  f.setAccount('second');
  f.setPull(async () => { throw new Error('PULL_FAILED'); });
  await assert.rejects(f.controller.start(), /PULL_FAILED/);
  await assert.rejects(f.restart().start(), /PULL_FAILED/);

  assert.throws(() => f.edit('Cannot edit the previous account'), { code: 'CLOUD_SONGS_NOT_READY' });
  assert.deepEqual(f.names(), firstNames);
  assert.equal(f.pending.readPending(f.key()), null);
  assert.deepEqual(f.pending.readPending(firstKey), firstPending);
  assert.throws(() => f.controller.getLocalSongCount(), { code: 'CLOUD_SONGS_NOT_READY' });
  await assert.rejects(f.controller.syncCurrentSongs(), { code: 'CLOUD_SONGS_NOT_READY' });
  assert.equal(f.uploads.length, uploadCount);

  f.setPull(async () => {});
  f.setUpload(async () => {});
  await f.controller.syncNow();
  assert.deepEqual(f.names(), ['Cloud second']);
  f.edit('Second account edit');
  await f.controller.whenIdle();
  assert.deepEqual(f.cloud.get(f.key()).songs.map((song) => song.title).sort(), ['Cloud second', 'Second account edit']);
  f.setAccount('first', 1);
  await f.controller.start();
  assert.deepEqual(f.names(), firstNames);
});

test('an explicitly uninitialized account can still seed the local library', async (t) => {
  const f = fixture(t);
  await f.controller.start();
  f.setAccount('second');
  f.cloud.set(f.key(), { initialized: false, songs: [], revision: 0 });
  await f.controller.start();
  assert.equal(f.cloud.get(f.key()).songs[0].title, 'Cloud first');
  f.edit('New account edit');
  await f.controller.whenIdle();
  assert.ok(f.cloud.get(f.key()).songs.some((song) => song.title === 'New account edit'));
});

for (const change of ['account', 'origin', 'recreated account']) {
  test(`switching ${change} preserves pending edits for their original owner`, async (t) => {
    const f = fixture(t);
    await f.controller.start();
    const firstKey = f.key();
    f.setUpload(async () => {
      throw new Error('OFFLINE');
    });
    f.edit('Private first edit');
    await f.controller.whenIdle();
    if (change === 'account') f.setAccount('second');
    if (change === 'origin') f.setOrigin('https://other.example.test');
    if (change === 'recreated account') f.setAccount('first', 3);
    const count = f.uploads.length;
    await f.restart().start();
    assert.equal(f.names().includes('Private first edit'), false);
    assert.equal(f.uploads.length, count);
    f.edit('Second edit');
    await f.controller.whenIdle();
    const secondKey = f.key();
    f.setAccount('FIRST', 1);
    f.setOrigin('https://api.example.test');
    await f.restart().start();
    assert.deepEqual(f.names(), ['Cloud first', 'Private first edit']);
    const restored = f.songs.listRows().find((song) => song.name === 'Private first edit');
    assert.equal(restored.category_name, 'Local category');
    assert.equal(restored.source_platform, 'QQ音乐');
    assert.equal(restored.is_enabled, 0);
    assert.equal(restored.request_price, '舰长');
    assert.equal(restored.song_clip, 'BV1');
    assert.ok(f.pending.readPending(secondKey));
    f.setUpload(async () => {});
    await f.controller.syncNow();
    assert.equal(f.pending.readPending(firstKey), null);
    assert.ok(f.pending.readPending(secondKey));
  });
}

test('a committed edit without a dirty notification is recovered and cannot be overwritten by a late pull', async (t) => {
  const f = fixture(t);
  const waiting = Promise.withResolvers();
  const started = Promise.withResolvers();
  f.setPull(() => {
    started.resolve();
    return waiting.promise;
  });
  const initial = f.controller.start();
  await started.promise;
  f.edit('Missed notification', false);
  waiting.resolve();
  await initial;
  assert.deepEqual(f.names(), ['Missed notification']);
  await f.controller.syncNow();
  assert.equal(f.cloud.get(f.key()).songs[0].title, 'Missed notification');
  assert.equal(f.pending.readPending(f.key()), null);
});

test('a lost song PUT is confirmed only by its owner, even when authorization switches during readback', async (t) => {
  const f = fixture(t);
  await f.controller.start();
  const first = f.key();
  f.setUpload(async () => {
    const { account, songs, revision } = f.uploads.at(-1);
    f.cloud.set(account, { songs, revision });
    throw Object.assign(new Error(), { code: 'NETWORK_UNAVAILABLE' });
  });
  const reads = [], entered = Promise.withResolvers(), release = Promise.withResolvers();
  f.setPull(async () => {
    reads.push(f.key());
    if (reads.length === 1) { entered.resolve(); await release.promise; }
  });
  f.edit('Saved before disconnect');
  await entered.promise;
  f.setAccount('second', 2);
  const second = f.key();
  const switching = f.controller.start();
  release.resolve();
  await switching;
  assert.ok(f.pending.readPending(first));
  assert.deepEqual(f.names(), ['Cloud second']);
  f.setAccount('first', 1);
  await f.controller.start();
  await f.controller.syncNow();
  assert.deepEqual(reads, [first, second, first]);
  assert.deepEqual(f.uploads.map(upload => upload.account), [first]);
  assert.equal(f.pending.readPending(first), null);
  assert.ok(f.names().includes('Saved before disconnect'));
});

test('an older successful upload cannot acknowledge newer edits without a dirty notification', async (t) => {
  const f = fixture(t);
  await f.controller.start();
  const initialReads = f.pendingReads;
  const waiting = Promise.withResolvers();
  const started = Promise.withResolvers();
  f.setUpload(() => {
    started.resolve();
    return waiting.promise;
  });
  f.edit('First edit');
  await started.promise;
  f.edit('Newer edit', false);
  waiting.resolve();
  await f.controller.whenIdle();
  assert.equal(f.pendingReads - initialReads, 1, 'only the upload reads its full snapshot');
  assert.ok(f.pending.readPending(f.key()));
  assert.ok(f.names().includes('Newer edit'));
  await f.controller.syncNow();
  assert.equal(f.pendingReads - initialReads, 2, 'retry reads the latest snapshot once, without existence-check decoding');
  assert.equal(f.pending.readPending(f.key()), null);
  assert.ok(f.cloud.get(f.key()).songs.some((song) => song.title === 'Newer edit'));
});

test('disposal during upload retains its pending snapshot for a later controller', async (t) => {
  const f = fixture(t);
  await f.controller.start();
  const waiting = Promise.withResolvers();
  const started = Promise.withResolvers();
  f.setUpload(() => {
    started.resolve();
    return waiting.promise;
  });
  f.edit('Interrupted edit');
  await started.promise;
  const old = f.controller;
  old.dispose();
  waiting.resolve();
  await old.whenIdle();
  assert.ok(f.pending.readPending(f.key()));
  f.setUpload(async () => {});
  await f.restart().start();
  assert.equal(f.pending.readPending(f.key()), null);
  assert.ok(f.names().includes('Interrupted edit'));
});

test('an intentional empty library remains empty after an offline clear and restart', async (t) => {
  const f = fixture(t);
  await f.controller.start();
  f.setUpload(async () => {
    throw new Error('OFFLINE');
  });
  clearSongLibraryData(f.db);
  await f.restart().start();
  assert.deepEqual(f.names(), []);
  assert.deepEqual(f.pending.readPending(f.key()).songs, []);
  f.setUpload(async () => {});
  await f.controller.syncNow();
  assert.deepEqual(f.cloud.get(f.key()).songs, []);
  assert.equal(f.pending.readPending(f.key()), null);
});

test('upgrade preserves an intact same-account original when an old device upload already acknowledged truncation', async (t) => {
  const f = fixture(t);
  await f.controller.start();
  const key = f.key();
  const longTitle = '曲'.repeat(200);
  const clipPrefix = '片'.repeat(999);
  for (const name of [longTitle + '甲', longTitle + '乙']) songService.saveSong(f.songs, { name, artist: '歌手' });
  songService.saveSong(f.songs, { name: '晴天', songClip: clipPrefix + '🎵' });
  const original = f.pending.readPending(key);
  const oldCloud = original.songs.map(mapSongForSync).map((song) => ({ ...song,
    title: song.title.slice(0, 200), songClip: song.title === '晴天' ? clipPrefix : song.songClip }));
  f.cloud.set(key, { songs: oldCloud, revision: 2 });
  f.pending.acknowledge(key, original.mutationId);
  await f.restart().start();
  assert.ok(f.names().includes(longTitle + '甲') && f.names().includes(longTitle + '乙'));
  assert.equal(f.pending.readPending(key)?.songs.find((song) => song.name === '晴天')?.song_clip, clipPrefix + '🎵');
  assert.equal(f.uploads.length, 0);
  f.setAccount('another');
  f.cloud.set(f.key(), { songs: oldCloud, revision: 2 });
  await f.restart().start();
  assert.ok(!f.names().includes(longTitle + '甲'));
  assert.equal(f.pending.hasPending(f.key()), false);
  assert.equal(f.pending.hasPending(key), true);
});

test('a distinct device edit still restores the authoritative cloud song on upgrade', async (t) => {
  const f = fixture(t);
  await f.controller.start();
  const key = f.key();
  songService.saveSong(f.songs, { name: '晴天', songClip: '片'.repeat(1001) });
  const original = f.pending.readPending(key);
  const rows = original.songs.map(mapSongForSync);
  const cloudSong = rows.find((song) => song.title === '晴天');
  cloudSong.songClip = cloudSong.songClip.slice(0, 1000);
  cloudSong.note = '另一台设备编辑的备注';
  f.cloud.set(key, { songs: rows, revision: 2 });
  f.pending.acknowledge(key, original.mutationId);
  await f.restart().start();
  assert.equal(f.songs.listRows().find((song) => song.name === '晴天').note, cloudSong.note);
  assert.equal(f.pending.hasPending(key), false);
});
