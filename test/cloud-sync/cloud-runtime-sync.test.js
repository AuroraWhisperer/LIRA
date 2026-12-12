'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const songService = require('../../src/music/song-service');
const { createServerRuntime } = require('../../src/server');
const { closeDatabases, createDatabases } = require('../../src/storage/database');
const { createQueueStore } = require('../../src/storage/queue-store');
const { createSongStore } = require('../../src/storage/song-store');
const { createScratchDirectory, removeScratchDirectory } = require('../helpers/scratch-directory');

async function withCloudRuntime(onDirty, run) {
  const dataDir = createScratchDirectory('cloud-runtime-');
  const runtime = createServerRuntime({ dataDir, licenseGate: { isAuthorized: () => true } });
  const unsubscribe = runtime.onCloudSyncRequested(scope => onDirty(scope, runtime));
  try {
    const { baseUrl } = await runtime.start({ host: '127.0.0.1', startPort: 0 });
    const headers = { authorization: `Bearer ${runtime.getApiToken()}`, 'content-type': 'application/json', origin: baseUrl };
    const request = (endpoint, body) => fetch(`${baseUrl}/api/${endpoint}`, {
      method: body === undefined ? 'GET' : 'POST', headers, body: JSON.stringify(body),
    });
    await run(runtime, request);
  } finally {
    unsubscribe();
    await runtime.stop({ exitProcess: false });
    removeScratchDirectory(dataDir);
  }
}

test('account recovery gates song edits and current-library reads until the replacement reaches storage', async () => {
  await withCloudRuntime(() => {}, async (runtime, request) => {
    runtime.prepareCloudRoomAccount('first');
    runtime.replaceCloudSongsSnapshot([{ title: 'First library' }], 'first');
    runtime.prepareCloudRoomAccount('second');
    assert.throws(() => runtime.getCloudSongsSnapshot('second'), { code: 'CLOUD_SONGS_NOT_READY' });
    const save = () => request('songs/save', { name: 'Second edit' });
    const rejected = await save();
    assert.equal(rejected.status, 503);
    const error = await rejected.json();
    assert.equal(error.code, 'CLOUD_SONGS_NOT_READY');
    assert.ok(error.error);
    assert.equal(runtime.getCloudSongsSnapshot()[0].name, 'First library');
    assert.equal(runtime.hasPendingCloudSongs('second'), false);

    runtime.replaceCloudSongsSnapshot([{ title: 'Second library' }], 'second');
    const saved = await save();
    assert.equal(saved.status, 200);
    assert.deepEqual(runtime.getCloudSongsSnapshot('second').map((song) => song.name).sort(), ['Second edit', 'Second library']);
    assert.ok(runtime.hasPendingCloudSongs('second'));
  });
});

test('room account preparation reaches the runtime without dirty echo or metadata exposure', async () => {
  const dirty = [];
  await withCloudRuntime(scope => dirty.push(scope), async runtime => {
    assert.equal(runtime.prepareCloudRoomAccount('first'), true);
    runtime.applyCloudSettingsSnapshot({
      ...runtime.getCloudSettingsSnapshot(),
      roomId: '111',
      enableBilibili: false,
      danmakuMonitoringEnabled: false,
      giftMonitoringEnabled: false,
    });
    assert.equal(runtime.prepareCloudRoomAccount('first'), false);
    assert.equal(runtime.getCloudSettingsSnapshot().roomId, '111');
    assert.equal(runtime.prepareCloudRoomAccount('second'), true);
    assert.equal(runtime.getCloudSettingsSnapshot().roomId, '');
    assert.equal(runtime.getSetting('cloudRoomAccountKey'), undefined);
    assert.equal(runtime.getCloudSettingsSnapshot().cloudRoomAccountKey, undefined);
    assert.deepEqual(dirty, []);
  });
});

test('previewed song updates run through the API facade and request one complete cloud snapshot', async () => {
  const snapshots = [];
  await withCloudRuntime((scope, runtime) => {
    if (scope === 'songs') snapshots.push(runtime.getCloudSongsSnapshot());
  }, async (runtime, request) => {
    const accountKey = JSON.stringify(['https://api.example.test', 'fixture', 1]);
    runtime.prepareCloudRoomAccount(accountKey);
    assert.equal(runtime.hasPendingCloudSongs(accountKey), false);
    assert.equal(runtime.getPendingCloudSongs(accountKey), null);
    async function call(endpoint, body) {
      const response = await request(`songs/${endpoint}`, body);
      return { status: response.status, body: await response.json() };
    }
    await call('save', {
      name: '本地原曲',
      artist: '甲',
      requestPrice: '舰长',
      sourcePlatform: 'QQ音乐',
    });
    snapshots.length = 0;
    const input = {
      rows: [
        { name: '本地原曲', artist: '甲', requestPrice: '30元SC' },
        { name: '新曲', requestPrice: '免费' },
      ],
    };
    const preview = await call('import-preview', input);
    assert.equal(preview.status, 200);
    assert.equal(preview.body.data.counts.updated, 1);
    assert.equal(snapshots.length, 0);
    const stale = await call('import-apply', {
      ...input,
      previewToken: 'stale',
    });
    assert.equal(stale.status, 409);
    assert.equal(snapshots.length, 0);
    const applied = await call('import-apply', {
      ...input,
      previewToken: preview.body.data.previewToken,
    });
    assert.equal(applied.status, 200);
    assert.equal(snapshots.length, 1);
    assert.equal(snapshots[0].length, 2);
    assert.equal(snapshots[0].find((song) => song.name === '本地原曲').request_price, '30元SC');
    assert.equal(snapshots[0].find((song) => song.name === '本地原曲').source_platform, 'QQ音乐');
    assert.equal(runtime.hasPendingCloudSongs(accountKey), true);
    assert.equal(runtime.hasPendingCloudSongs('other-account'), false);
    const pending = runtime.getPendingCloudSongs(accountKey);
    assert.equal(pending.songs.length, 2);
    assert.equal(pending.songs.find((song) => song.name === '本地原曲').request_price, '30元SC');
    const response = await request('state');
    assert.equal(response.status, 200);
    const settings = (await response.json()).data.settings;
    assert.equal(
      Object.keys(settings).some((key) => key.startsWith('cloudSongSyncPending:')),
      false,
    );
    assert.equal(runtime.acknowledgePendingCloudSongs(accountKey, pending.mutationId), true);
    assert.equal(runtime.hasPendingCloudSongs(accountKey), false);
    assert.equal(runtime.getPendingCloudSongs(accountKey), null);
    assert.equal(snapshots.length, 1, 'acknowledgement does not emit a dirty echo');
  });
});

const TEST_BLIND_BOX_CONFIG = [
  {
    name: '测试盲盒',
    price: 2.345,
    outputs: [{ name: '测试礼物', price: 3.456 }, '无定价礼物'],
  },
];

test('cloud song replacement is atomic, deduplicates local identities, and preserves history text', () => {
  const dataDir = createScratchDirectory('cloud-songs-');
  const databases = createDatabases({ dataDir });
  const { songDb } = databases;
  const songStore = createSongStore(songDb);

  try {
    const oldSong = songService.saveSong(songStore, {
      name: '旧歌曲',
      artist: '旧歌手',
      categoryName: '旧分类',
    });
    const queueItem = createQueueStore(songDb).insertRequest({
      songId: oldSong.id,
      songName: oldSong.name,
      artist: oldSong.artist,
      categoryName: '旧分类',
      requesterUid: '123',
      requesterName: '测试观众',
      requesterGuardLevel: 0,
      requesterMedalName: '',
      requesterMedalLevel: 0,
      message: '点歌 旧歌曲',
      source: 'danmaku',
      status: 'waiting',
      isPinned: 0,
      pinnedAt: '',
      createdAt: '2026-08-30T00:00:00.000Z',
    });

    const result = songService.replaceCloudSongs(songStore, [
      { title: '云端歌曲', artist: '歌手', categoryName: '云端分类' },
      {
        title: '云端歌曲',
        artist: '歌手',
        categoryName: '最终分类',
        enabled: false,
      },
      { title: '第二首', artist: '', enabled: true },
    ]);

    assert.deepEqual(result, { total: 3, count: 2, duplicate: 1 });
    assert.deepEqual(
      songDb
        .prepare('SELECT name,artist,is_enabled FROM songs ORDER BY name')
        .all()
        .map((row) => ({ ...row })),
      [
        { name: '云端歌曲', artist: '歌手', is_enabled: 0 },
        { name: '第二首', artist: '', is_enabled: 1 },
      ],
    );
    assert.equal(songDb.prepare('SELECT name FROM song_categories WHERE name=?').get('旧分类'), undefined);
    assert.deepEqual(
      {
        ...songDb.prepare('SELECT song_id,song_name FROM queue WHERE id=?').get(queueItem.id),
      },
      { song_id: null, song_name: '旧歌曲' },
    );
    assert.deepEqual(
      {
        ...songDb.prepare('SELECT song_id,song_name,message FROM requests WHERE queue_id=?').get(queueItem.id),
      },
      { song_id: null, song_name: '旧歌曲', message: '点歌 旧歌曲' },
    );
  } finally {
    closeDatabases(databases);
    removeScratchDirectory(dataDir);
  }
});

test('runtime applies cloud snapshots without echo and emits dirty scopes after local writes', async () => {
  const dirty = [];
  await withCloudRuntime(scope => dirty.push(scope), async (runtime, request) => {
    const localBlindBoxConfig = runtime.getCloudSettingsSnapshot().giftBlindBoxConfig;
    const settings = {
      roomId: '1963694209',
      enableBilibili: false,
      paused: true,
      queueLimit: 75,
      userCooldownSeconds: 12,
      onlyFromLibrary: true,
      allowDuplicate: false,
    };
    runtime.applyCloudSettingsSnapshot({ ...settings, roomId: `https://live.bilibili.com/${settings.roomId}` });
    const appliedSettings = runtime.getCloudSettingsSnapshot();
    for (const [key, value] of Object.entries({
      ...settings,
      danmakuMonitoringEnabled: false,
      giftMonitoringEnabled: false,
    })) assert.equal(appliedSettings[key], value, key);
    assert.deepEqual(appliedSettings.giftBlindBoxConfig, localBlindBoxConfig);

    const applyBoxes = giftBlindBoxConfig => runtime.applyCloudSettingsSnapshot({ ...settings, giftBlindBoxConfig });
    applyBoxes(TEST_BLIND_BOX_CONFIG);
    assert.deepEqual(runtime.getCloudSettingsSnapshot().giftBlindBoxConfig, [
      {
        name: '测试盲盒',
        price: 2.35,
        outputs: [{ name: '测试礼物', price: 3.46 }, '无定价礼物'],
      },
    ]);
    assert.deepEqual(
      JSON.parse(runtime.getSetting('giftBlindBoxConfig')),
      runtime.getCloudSettingsSnapshot().giftBlindBoxConfig,
    );

    const beforeInvalid = runtime.getSetting('giftBlindBoxConfig');
    assert.throws(() => applyBoxes([{ name: '非法盲盒', price: 1, outputs: [] }]), /INVALID_GIFT_BLIND_BOX_CONFIG/);
    assert.equal(runtime.getSetting('giftBlindBoxConfig'), beforeInvalid);

    applyBoxes([]);
    assert.deepEqual(runtime.getCloudSettingsSnapshot().giftBlindBoxConfig, []);
    runtime.replaceCloudSongsSnapshot([{ title: '云端初始化', enabled: true }]);
    assert.equal(runtime.getCloudSongsSnapshot()[0].name, '云端初始化');
    assert.deepEqual(dirty, []);

    const mappingState = {
      mode: 'v2',
      catalogVersion: 'sha256:catalog',
      settingsRevision: 7,
      customCount: 1,
      takenOverCount: 2,
      migrationPendingCount: 0,
      applied: true,
    };
    runtime.setBlindBoxMappingState(mappingState);
    const stateResponse = await request('state');
    assert.equal(stateResponse.status, 200);
    assert.deepEqual((await stateResponse.json()).data.blindBoxMapping, mappingState);
    assert.equal((await request('settings', { paused: false })).status, 200);
    assert.equal((await request('songs/save', { name: '本地新增', artist: '歌手' })).status, 200);
    assert.deepEqual(dirty, ['settings', 'songs']);
  });
});

test('local song mutations emit complete snapshots for cloud upload', async () => {
  const requestedSnapshots = [];
  await withCloudRuntime((scope, runtime) => {
    if (scope !== 'songs') return;
    requestedSnapshots.push(
      runtime.getCloudSongsSnapshot().map((song) => ({
        name: song.name,
        artist: song.artist,
        tags: song.tags,
        is_enabled: song.is_enabled,
      })),
    );
  }, async (_runtime, request) => {
    const save = async body => {
      const response = await request('songs/save', body);
      assert.equal(response.status, 200);
      return (await response.json()).data;
    };

    const first = await save({ name: '本地新增', artist: '原歌手' });
    const second = await save({ name: '另一首', artist: '另一歌手' });
    await save({
      id: first.id,
      name: '本地编辑',
      artist: '新歌手',
      tags: '编辑标签',
      isEnabled: false,
    });
    assert.equal((await request('songs/delete', { id: second.id })).status, 200);
    assert.equal((await request('database/clear', { confirm: true })).status, 200);

    const added = { name: '本地新增', artist: '原歌手', tags: '', is_enabled: true };
    const other = { name: '另一首', artist: '另一歌手', tags: '', is_enabled: true };
    const edited = { name: '本地编辑', artist: '新歌手', tags: '编辑标签', is_enabled: false };
    assert.deepEqual(requestedSnapshots, [[added], [added, other], [edited, other], [edited], []]);
  });
});
