'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { addQueueItem, cancelQueueItem, handleQueueAction, getQueueSnapshot, ensureUnifiedQueue, recordQueueRequestResult } = require('../../src/music/queue-service');
const { closeDatabases, createDatabases } = require('../../src/storage/database');
const { createQueueStore } = require('../../src/storage/queue-store');
const { createSongStore } = require('../../src/storage/song-store');
const { createRequesterTargetStore } = require('../../src/storage/requester-target-store');
const { migrateQueueHistory } = require('../../src/storage/queue-history-store');
const { runMigrations } = require('../../src/storage/schema');
const { createUserRequestCooldown } = require('../../src/music/user-request-cooldown');
const { routes } = require('../../src/server/routes/queue-routes');
const { invokeBodyRoute } = require('../helpers/route-invoke');

test('request feedback retains a bounded delivery window without changing the queue or legacy result lifetime', (t) => {
  let timestamp = 1000;
  t.mock.method(Date, 'now', () => timestamp);
  const context = { settings: () => ({}), store: { listActive: () => [] } };
  recordQueueRequestResult(context, { accepted: true, requesterName: '观众', songName: '歌曲' });
  const first = getQueueSnapshot(context).requestResult;
  assert.equal(first.accepted, true);
  const reason = '点歌规则暂不允许本次请求';
  recordQueueRequestResult(context, { accepted: false, requesterName: '观众', songName: '歌曲', reason });
  const snapshot = getQueueSnapshot(context);
  assert.equal(snapshot.requestResult.accepted, false);
  assert.notEqual(snapshot.requestResult.id, first.id);
  assert.equal(snapshot.requestResult.songName, '歌曲');
  assert.equal(snapshot.requestResult.reason, reason);
  assert.deepEqual(snapshot.requestResults.map((result) => result.id), [first.id, snapshot.requestResult.id]);
  assert.equal(snapshot.waiting.length, 0);
  snapshot.requestResult.songName = '不能改写 owner';
  snapshot.requestResults[0].songName = '也不能改写缓冲';
  assert.equal(getQueueSnapshot(context).requestResult.songName, '歌曲');
  assert.equal(getQueueSnapshot(context).requestResults[0].songName, '歌曲');
  timestamp = snapshot.requestResult.expiresAt;
  assert.equal(getQueueSnapshot(context).requestResult, undefined);
  assert.equal(getQueueSnapshot(context).requestResults.length, 2, 'delivery outlives the legacy four-second notice');
  timestamp = snapshot.requestResults[1].expiresAt;
  assert.equal(getQueueSnapshot(context).requestResults, undefined);
  for (let index = 0; index < 205; index += 1) {
    recordQueueRequestResult(context, { accepted: false, requesterName: '观众', songName: `歌曲 ${index}` });
  }
  const retained = getQueueSnapshot(context).requestResults;
  assert.equal(retained.length, 200);
  assert.equal(retained.at(-1).songName, '歌曲 204');
});

test('queue owner classifies expected request rejections without writing a request', () => {
  for (const [settings, count, duplicate, input, code] of [
    [{}, 0, false, {}, 'SONG_NAME_REQUIRED'],
    [{ queueLimit: '1' }, 1, false, { songName: '歌曲' }, 'QUEUE_FULL'],
    [{ onlyFromLibrary: 'true' }, 0, false, { songName: '歌曲' }, 'SONG_NOT_IN_LIBRARY'],
    [{ allowDuplicate: 'false' }, 0, true, { songName: '歌曲' }, 'SONG_ALREADY_QUEUED'],
  ]) {
    const context = { settings: () => settings, defaults: () => ({}),
      store: { countActive: () => count, findActiveBySongName: () => duplicate,
        insertRequest() { assert.fail('rejected requests must not be persisted'); } } };
    assert.throws(() => addQueueItem(context, input), { code });
  }
});

test('successful Bilibili commands carry their method and channel to storage', () => {
  const { handleDanmakuMessage } = require('../../src/bilibili/bilibili-message-handler');
  const song = { id: 7, name: '2002', artist: '歌手' };
  const settings = () => ({ allowDuplicate: 'true', songRequestNumberEnabled: 'true' });
  const queue = { settings, defaults: settings, findSong: () => song, store: { insertRequest: input => input } };
  const messages = {
    settings, settingsStore: { getDefaultSettings: settings },
    lookupSongNumber: () => ({ song, count: 1 }), pickRandomSong: () => song,
    addQueueItem: (input, resolvedSong) => addQueueItem(queue, input, resolvedSong),
  };
  for (const [message, source, requestMethod, isSc, storedSource] of [
    ['点歌 2002', 'danmaku', 'named', false, 'danmaku'],
    ['数字点歌 1', 'superchat', 'number', true, 'superchat'],
    ['数字点歌 1', 'history', 'number', false, 'history'],
    ['随机点歌 国语', 'danmaku', 'random', false, 'random:国语'],
    ['随机点歌 国语', 'superchat', 'random', true, 'random:国语'],
    ['随机点歌', 'admin', 'random', false, 'random'],
    ['随机点歌', undefined, 'random', null, 'random'],
    ['点歌 2002', 'unclassified', 'named', null, 'unclassified'],
  ]) {
    const result = handleDanmakuMessage(messages, { message, source, uid: '42', userName: '主播' });
    assert.partialDeepStrictEqual(result.queueItem, { requestMethod, isSc, isHost: source === 'admin', source: storedSource });
  }
  const unclassified = addQueueItem(queue, { songName: song.name, source: 'superchat' });
  assert.partialDeepStrictEqual(unclassified, { requestMethod: 'unknown', isSc: null, isHost: false });
});

test('manual HTTP admission preserves queue source and sets its own statistics fields', async () => {
  const settings = () => ({ allowDuplicate: 'true' });
  const context = { settings, defaults: settings, store: { insertRequest: input => input } };
  const queue = { add: input => addQueueItem(context, input), recordRequestResult() {} };
  const { status, body } = await invokeBodyRoute(routes['POST /api/queue/add'], { queue, broadcastSnapshot() {} }, {
    songName: '歌曲', requesterName: '观众', source: 'random:国语', requestMethod: 'number', isSc: true, isHost: false,
  });
  assert.equal(status, 200);
  assert.partialDeepStrictEqual(body.data, {
    source: 'random:国语', requestMethod: 'manual', isSc: false, isHost: true,
  });
});

test('歌库手动入队按所选行保存曲风和标价，不替换成简繁同名的可点版本', async t => {
  const { createDomainServices } = require('../../src/server/domain-services');
  const { createSettingsStore } = require('../../src/storage/settings-store');
  const { db } = historyFixture(t);
  const services = createDomainServices({ db, settingsStore: createSettingsStore(db.songDb), getFanScope: () => 'host' });
  t.after(() => { services.gifts.dispose(); services.overtime.dispose(); services.superChats.dispose(); });
  const { songs, queue } = services;
  songs.save({ name: '南風', artist: '甲', categoryName: '民谣', tags: '旧版', requestPrice: '30元SC', isEnabled: false });
  const [target] = songs.list();
  songs.save({ name: '南风', artist: '甲', categoryName: '摇滚', tags: '新版', requestPrice: '免费' });
  const add = () => invokeBodyRoute(routes['POST /api/queue/add'], { queue, broadcastSnapshot() {} }, {
    songId: target.id, songName: target.name, artist: target.artist,
  });
  const result = await add();
  assert.equal(result.status, 200);
  assert.partialDeepStrictEqual(result.body.data, { song_id: target.id, song_name: '南風', category_name: '民谣' });
  assert.partialDeepStrictEqual(queue.getSongStatistics({}).rows[0], {
    songName: '南風', categoryName: '民谣', tags: '旧版', requestPrice: '30元SC', inLibrary: true,
  });
  songs.delete(target.id);
  assert.equal((await add()).status, 400);
  assert.equal(queue.getSongStatistics({}).rows.length, 1);
});

test('queue rejection codes reach HTTP and the existing optional danmaku reply', async () => {
  const { handleDanmakuMessage } = require('../../src/bilibili/bilibili-message-handler');
  const code = 'QUEUE_FULL';
  const reject = () => { throw Object.assign(new Error('预期拒绝'), { code }); };
  const notices = [];
  const broadcasts = [];
  const context = { queue: { add: reject, requestRandom: reject, recordRequestResult: (result) => notices.push(result) },
    broadcastSnapshot: (reason) => broadcasts.push(reason) };
  for (const route of ['POST /api/queue/add', 'POST /api/queue/random']) {
    const response = await invokeBodyRoute(routes[route], context, { songName: '歌曲' });
    assert.equal(response.status, 400);
    assert.equal(response.body.code, code);
  }
  assert.equal(notices.length, 1);
  assert.equal(notices[0].accepted, false);
  assert.equal(notices[0].reason, '预期拒绝');
  assert.deepEqual(broadcasts, ['queue:request-result']);
  for (const enabled of ['true', 'false']) {
    const result = handleDanmakuMessage({
      settings: () => ({ enableRandomTagReply: enabled }), settingsStore: { getDefaultSettings: () => ({}) },
      userRequestCooldown: { getLastRequestAt: () => 0, recordAccepted() { assert.fail(); } }, addQueueItem: reject,
    }, { message: '点歌歌曲', uid: '1', userName: '观众' });
    assert.equal(result.accepted, false);
    assert.equal(result.code, code);
    assert.equal(Boolean(result.autoReply), enabled === 'true');
  }
});

test('ordinary non-command chat does not load song request settings', () => {
  const { handleDanmakuMessage } = require('../../src/bilibili/bilibili-message-handler');
  const context = { settings() { assert.fail('ordinary chat must not copy the song request settings'); } };
  const result = handleDanmakuMessage(context, { message: '普通聊天', source: 'danmaku' });
  assert.equal(result.accepted, false);
  assert.equal(result.command, undefined);
});

test('queue and request inserts roll back together when request persistence fails', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'song-plugin-queue-atomic-'));
  const db = createDatabases({ dataDir });
  const defaults = {
    queueLimit: '50',
    allowDuplicate: 'true',
    onlyFromLibrary: 'false',
  };

  try {
    db.songDb.exec(`
      CREATE TRIGGER fail_request_insert
      BEFORE INSERT ON requests
      BEGIN
        SELECT RAISE(ABORT, 'forced request failure');
      END
    `);

    assert.throws(
      () =>
        addQueueItem(
          {
            store: createQueueStore(db.songDb),
            settings: () => defaults,
            defaults: () => defaults,
          },
          {
            songName: 'Atomic Song',
            requesterName: 'Tester',
            message: 'request Atomic Song',
          },
        ),
      /forced request failure/,
    );

    assert.equal(db.songDb.prepare('SELECT COUNT(*) AS count FROM queue').get().count, 0);
    assert.equal(db.songDb.prepare('SELECT COUNT(*) AS count FROM requests').get().count, 0);
    assert.equal(db.songDb.prepare('SELECT COUNT(*) AS count FROM song_cooldowns').get().count, 0);
  } finally {
    closeDatabases(db);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

function historyFixture(t) {
  const scratch = path.join(__dirname, '../../tmp');
  fs.mkdirSync(scratch, { recursive: true });
  const dataDir = fs.mkdtempSync(path.join(scratch, 'queue-history-'));
  const db = createDatabases({ dataDir });
  t.after(() => {
    closeDatabases(db);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const defaults = { queueLimit: '50', allowDuplicate: 'true', onlyFromLibrary: 'false' };
  const store = createQueueStore(db.songDb);
  const context = { store, settings: () => defaults, defaults: () => defaults };
  return {
    db,
    dataDir,
    store,
    context,
    settings: defaults,
    add: (input = {}) => addQueueItem(context, { songName: '保留的歌曲', ...input }),
    count: (table) => db.songDb.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count,
  };
}

test('删除歌曲统计时只接受当前授权账号明确选中的记录', async t => {
  const { createDomainServices } = require('../../src/server/domain-services');
  const { createSettingsStore } = require('../../src/storage/settings-store');
  const { createOverlayToken } = require('../../src/server/access-policy');
  const { listenHttpServer } = require('../helpers/transport-fixtures');
  const { postJson } = require('../helpers/local-api-client');
  const f = historyFixture(t);
  let account = 'account-a';
  const services = createDomainServices({
    db: f.db, settingsStore: createSettingsStore(f.db.songDb), getFanScope: () => account,
  });
  t.after(() => { services.gifts.dispose(); services.overtime.dispose(); services.superChats.dispose(); });
  services.queue.add({ songName: '选中的曲目' });
  const { stableId } = services.queue.getSongStatistics({}).rows[0];
  const sessionToken = 'synthetic-statistics-admin';
  const { origin } = await listenHttpServer(t, {
    createApiContext: () => ({ sessionToken, queue: services.queue }),
    inflightTracker: { run: run => run() },
  });
  const remove = (body, token = sessionToken) => postJson(origin, token, '/api/queue/song-statistics/delete', body);
  assert.equal((await fetch(`${origin}/api/queue/song-statistics/delete`, { method: 'POST' })).status, 401);
  assert.equal((await remove({ stableIds: [stableId] }, createOverlayToken(sessionToken, 'queue'))).response.status, 403);
  for (const stableIds of [[], [stableId, null]]) {
    assert.equal((await remove({ stableIds })).response.status, 400);
  }
  account = null;
  assert.equal((await remove({ stableIds: [stableId] })).response.status, 403);
  account = 'account-b';
  assert.equal((await remove({ owner_scope: 'account-a', stableIds: [stableId] })).payload.data.deleted, 0);
  account = 'account-a';
  assert.equal((await remove({ stableIds: [stableId] })).payload.data.deleted, 1);
});

function requestCooldownKey(uid, identityType = 'uid', fanScope = null) {
  return `v2:${JSON.stringify([fanScope, identityType, uid])}`;
}

test('duplicate blocking compares active title text regardless of artist and releases songs that leave the board', (t) => {
  const f = historyFixture(t);
  const first = f.add({ songName: '同名歌曲', artist: '歌手甲' });
  const second = f.add({ songName: '同名歌曲', artist: '歌手乙' });
  assert.equal(getQueueSnapshot(f.context).waiting.length, 2);

  f.settings.allowDuplicate = 'false';
  handleQueueAction(f.context, 'live', first.id);
  assert.throws(() => f.add({ songName: ' 同名歌曲 ', artist: '歌手丙' }), { code: 'SONG_ALREADY_QUEUED' });
  assert.equal(getQueueSnapshot(f.context).waiting.length, 2, 'enabling the rule preserves existing requests');
  assert.equal(f.count('requests'), 2, 'rejection must not persist a request');

  handleQueueAction(f.context, 'done', first.id);
  handleQueueAction(f.context, 'delete', second.id);
  const accepted = f.add({ songName: '同名歌曲', artist: '歌手丙' });
  assert.equal(accepted.song_name, '同名歌曲');
});

function requestFixture(t, settings = {}) {
  const f = historyFixture(t);
  const { createCooldownStore } = require('../../src/storage/cooldown-store');
  const { handleDanmakuMessage } = require('../../src/bilibili/bilibili-message-handler');
  const cooldownStore = createCooldownStore(f.db.songDb);
  const userRequestCooldown = createUserRequestCooldown(cooldownStore);
  Object.assign(f.settings, { userCooldownSeconds: '0', enableRandomTagReply: 'true', ...settings });
  const messageContext = {
    settings: f.context.settings,
    settingsStore: { getDefaultSettings: f.context.defaults },
    userRequestCooldown,
    addQueueItem: (input) => addQueueItem(f.context, input),
    cancelQueueItem: (input) => cancelQueueItem(f.context, input),
    pickRandomSong: () => ({ name: '随机歌曲', artist: '歌手' }),
  };
  return { ...f, userRequestCooldown, request: (input = {}) => handleDanmakuMessage(messageContext, {
    message: '点歌测试歌曲', uid: '42', identityType: 'uid', userName: '观众', ...input,
  }) };
}

test('script variants cannot duplicate queued titles and cancellation still requires the same requester', (t) => {
  const f = requestFixture(t, { allowDuplicate: 'false' });
  const first = f.request({ message: '點歌 聽海' });
  assert.equal(first.accepted, true);
  assert.equal(first.queueItem.song_name, '聽海');
  const repeated = f.request({ message: '点歌 听海', uid: '43' });
  assert.equal(repeated.code, 'SONG_ALREADY_QUEUED');
  assert.equal(f.request({ message: '取消點歌 听海', uid: '43' }).accepted, false);
  assert.equal(f.request({ message: '取消點歌 听海' }).accepted, true);
  assert.equal(f.count('queue'), 0);
});

test('cancelling without a title removes the latest own active request by request time, regardless of queue order', (t) => {
  const f = requestFixture(t);
  const at = Date.parse('2026-10-27T04:00:00Z');
  const first = f.request({ message: '点歌第一首', messageTimestamp: at }).queueItem;
  handleQueueAction(f.context, 'live', first.id);
  const latest = f.request({ message: '随机点歌', messageTimestamp: at + 2000, isPinned: true }).queueItem;
  const delayed = f.request({ message: '点歌延迟到达', messageTimestamp: at + 1000 }).queueItem;
  const other = f.request({ message: '点歌别人的歌', uid: '43', messageTimestamp: at + 3000 }).queueItem;

  for (const expected of [latest, delayed, first]) {
    const result = f.request({ message: '  取消点歌  ', userName: '改过的昵称' });
    assert.equal(result.accepted, true);
    assert.deepEqual(result.command, { type: 'cancel', songName: '' });
    assert.equal(result.queueItem.id, expected.id);
  }
  assert.deepEqual(getQueueSnapshot(f.context).waiting.map((item) => item.id), [other.id]);
  assert.equal(f.count('requests'), 1);
  assert.equal(f.request({ message: '取消点歌' }).accepted, false);
  assert.equal(f.count('queue'), 1, 'exhausting own requests must leave another viewer\'s request intact');
});

test('a replayed cancellation cannot remove a request made after the command', (t) => {
  const f = requestFixture(t);
  const at = Date.parse('2026-10-27T04:00:00Z');
  const older = f.request({ message: '点歌甲', messageTimestamp: at }).queueItem;
  const newer = f.request({ message: '点歌乙', messageTimestamp: at + 2000 }).queueItem;
  const cancel = { message: '取消点歌', source: 'history', messageTimestamp: at + 1000 };
  assert.equal(f.request(cancel).queueItem.id, older.id);
  assert.equal(f.request(cancel).accepted, false);
  assert.equal(f.request({ message: '取消点歌', source: 'history' }).accepted, false);
  assert.deepEqual(getQueueSnapshot(f.context).waiting.map(item => item.id), [newer.id]);
});

test('cancelling by full title removes only the latest own matching song and leaves newer different titles intact', (t) => {
  const f = requestFixture(t);
  const messageTimestamp = '2026-10-27T04:00:00Z';
  const first = f.request({ message: '点歌晴天', messageTimestamp }).queueItem;
  const duplicate = f.request({ message: '点歌晴天', messageTimestamp }).queueItem;
  const newer = f.request({ message: '点歌另一首', messageTimestamp: '2026-10-27T04:01:00Z' }).queueItem;
  const other = f.request({ message: '点歌晴天', uid: '43', messageTimestamp: '2026-10-27T04:02:00Z' }).queueItem;
  assert.equal(f.request({ message: '取消点歌 晴' }).accepted, false, 'partial titles must not remove another song');
  const result = f.request({ message: '取消点歌 晴天' });
  assert.equal(result.accepted, true);
  assert.equal(result.queueItem.id, duplicate.id, 'equal request times use the later ID');
  assert.equal(f.request({ message: '取消点歌晴天' }).queueItem.id, first.id);
  assert.equal(f.request({ message: '取消点歌 晴天' }).accepted, false);
  assert.deepEqual(getQueueSnapshot(f.context).waiting.map((item) => item.id), [newer.id, other.id]);
});

test('a legacy unreadable time on a different title preserves the latest named history target', (t) => {
  const f = requestFixture(t);
  const latest = f.request({ message: '点歌甲', messageTimestamp: '2026-10-27T04:00:10Z' }).queueItem;
  const pinned = { messageTimestamp: '2026-10-27T04:00:08Z', isPinned: true };
  const undated = f.request({ message: '点歌乙', ...pinned }).queueItem;
  f.db.songDb.prepare("UPDATE queue SET created_at = '' WHERE id = ?").run(undated.id);
  f.request({ message: '点歌甲', ...pinned });
  const result = f.request({ message: '取消点歌甲', source: 'history', messageTimestamp: '2026-10-27T04:00:12Z' });
  assert.equal(result.queueItem.id, latest.id);
});

test('cancellation requires the same stable identity and never authorizes by nickname', (t) => {
  const f = requestFixture(t);
  const own = f.request({ userName: '同名观众' }).queueItem;
  const openId = f.request({ identityType: 'open_id', userName: '同名观众' }).queueItem;
  const other = f.request({ uid: '43', userName: '同名观众' }).queueItem;
  const anonymous = f.request({ uid: '', identityType: undefined, userName: '同名观众' }).queueItem;
  for (const input of [{ uid: '' }, { uid: 'not-a-uid' }, { identityType: 'unknown' }, { uid: '44' }]) {
    assert.equal(f.request({ message: '取消点歌 测试歌曲', userName: '同名观众', ...input }).accepted, false);
    assert.equal(f.count('queue'), 4);
  }
  assert.equal(f.request({ message: '取消点歌', userName: '新昵称' }).queueItem.id, own.id);
  assert.equal(f.request({ message: '取消点歌' }).accepted, false, 'UID cannot cancel an equal open_id');
  assert.equal(f.request({ message: '取消点歌', identityType: 'open_id' }).queueItem.id, openId.id);
  assert.deepEqual(getQueueSnapshot(f.context).waiting.map((item) => item.id), [other.id, anonymous.id]);
});

test('cancellation works while paused or restricted and preserves user and song cooldowns', (t) => {
  const f = requestFixture(t, { userCooldownSeconds: '60', userQueueLimit: '1', queueLimit: '1',
    songCooldownMode: 'hours', songCooldownValue: '1' });
  const item = f.request().queueItem;
  const beforeUserCooldown = f.userRequestCooldown.getLastRequestAt(requestCooldownKey('42'));
  const beforeSongCooldowns = f.db.songDb.prepare('SELECT * FROM song_cooldowns').all();
  Object.assign(f.settings, { paused: 'true', songRequestGuardLevel: '1', songRequestMinMedalLevel: '30',
    songRequestUserBlacklist: JSON.stringify([{ uid: '42', expiresAt: 0 }]) });
  assert.equal(f.request({ message: '取消点歌' }).queueItem.id, item.id);
  assert.equal(f.count('queue'), 0);
  assert.equal(f.count('requests'), 0);
  assert.equal(f.userRequestCooldown.getLastRequestAt(requestCooldownKey('42')), beforeUserCooldown);
  assert.deepEqual(f.db.songDb.prepare('SELECT * FROM song_cooldowns').all(), beforeSongCooldowns);
  f.settings.paused = 'false';
  assert.match(f.request().reason, /用户冷却中/, 'cancelling does not reset the request interval');
});

test('cancellation switch rejects both commands without mutating requests or cooldowns and can be re-enabled', (t) => {
  const f = requestFixture(t, { userCooldownSeconds: '60' });
  const item = f.request().queueItem;
  const beforeCooldown = f.userRequestCooldown.getLastRequestAt(requestCooldownKey('42'));
  const beforeQueue = getQueueSnapshot(f.context);
  f.settings.songRequestCancelEnabled = 'false';
  for (const message of ['取消点歌', '取消点歌 测试歌曲']) {
    const result = f.request({ message });
    assert.equal(result.accepted, false);
    assert.equal(result.command.type, 'cancel');
    assert.equal(result.autoReply, undefined);
    assert.deepEqual(getQueueSnapshot(f.context), beforeQueue);
    assert.equal(f.count('requests'), 1);
    assert.equal(f.userRequestCooldown.getLastRequestAt(requestCooldownKey('42')), beforeCooldown);
  }
  f.settings.songRequestCancelEnabled = 'true';
  assert.equal(f.request({ message: '取消点歌 测试歌曲' }).queueItem.id, item.id);
  assert.equal(f.count('queue'), 0);
});

test('request results reach display snapshots once while ordinary messages and cancellations do not replace them', (t) => {
  const { createSettingsStore } = require('../../src/storage/settings-store');
  const { createDomainServices } = require('../../src/server/domain-services');
  const { createBilibiliClient } = require('../../src/server/bilibili-client');
  t.mock.method(console, 'log', () => {});
  const f = historyFixture(t);
  const settingsStore = createSettingsStore(f.db.songDb);
  settingsStore.setSetting('onlyFromLibrary', 'false');
  settingsStore.setSetting('userCooldownSeconds', '0');
  const services = createDomainServices({ db: f.db, settingsStore });
  const snapshots = [];
  const client = createBilibiliClient('123', {
    isShuttingDown: () => false, aiDanmakuDeliveryVerifier: { observe() {} }, domainServices: services,
    aiAssistant: { handleDanmaku() {} },
    broadcastSnapshot: (reason) => snapshots.push({ reason, queue: services.queue.getSnapshot() }),
    updateLiveStatus() {}, bilibiliDiagnostics: {}, bilibiliAuthCache: {},
  });
  try {
    const event = { uid: '42', userName: '观众', message: '点歌 泡沫' };
    client.handlers.onMessage(event);
    assert.equal(snapshots.length, 1);
    assert.equal(snapshots[0].queue.requestResult.accepted, true);
    assert.equal(snapshots[0].queue.requestResult.songName, '泡沫');
    settingsStore.setSetting('paused', 'true');
    client.handlers.onMessage({ ...event, source: 'superchat' });
    assert.equal(snapshots.length, 2);
    assert.equal(snapshots[1].reason, 'queue:request-result');
    assert.equal(snapshots[1].queue.requestResult.accepted, false);
    assert.ok(snapshots[1].queue.requestResult.reason, 'the message entry preserves its public rejection reason');
    assert.equal(snapshots[1].queue.waiting.length, 1, 'rejected requests do not enter the queue');
    client.handlers.onMessage({ ...event, message: '普通聊天' });
    assert.equal(snapshots.length, 2, 'ordinary messages do not broadcast request results');
    services.songs.save({ name: '泡沫' });
    settingsStore.setSettings({ songRequestNumberEnabled: 'true', enableRandomTagReply: 'true' });
    client.handlers.onMessage({ ...event, message: '数字点歌 2' });
    client.handlers.onMessage({ ...event, message: '数字点歌 5001' });
    assert.equal(snapshots.length, 2, 'numbers without a song do not broadcast pause feedback');
    client.handlers.onMessage({ ...event, message: '数字点歌 1' });
    assert.equal(snapshots.length, 3);
    const numbered = snapshots[2];
    assert.equal(numbered.reason, 'queue:request-result');
    assert.equal(numbered.queue.requestResult.reason, snapshots[1].queue.requestResult.reason);
    assert.equal(numbered.queue.requestResult.songName, '泡沫');
    assert.equal(numbered.queue.waiting.length, 1);
    const rejectedId = numbered.queue.requestResult.id;
    client.handlers.onMessage({ ...event, message: '取消点歌' });
    assert.equal(services.queue.getSnapshot().requestResult.id, rejectedId, 'cancellation keeps the previous request result');
    assert.equal(services.queue.getSnapshot().waiting.length, 0);
  } finally {
    client.stop();
    services.gifts.dispose();
    services.overtime.dispose();
    services.superChats.dispose();
  }
});

function cancellationClient(t, settings = {}) {
  const { createSettingsStore } = require('../../src/storage/settings-store');
  const { createDomainServices } = require('../../src/server/domain-services');
  const { createBilibiliClient } = require('../../src/server/bilibili-client');
  t.mock.method(console, 'info', () => {});
  t.mock.method(console, 'log', () => {});
  const f = historyFixture(t);
  const settingsStore = createSettingsStore(f.db.songDb);
  for (const [key, value] of Object.entries({ onlyFromLibrary: 'false', allowDuplicate: 'true', userCooldownSeconds: '0', ...settings })) {
    settingsStore.setSetting(key, value);
  }
  const services = createDomainServices({ db: f.db, settingsStore });
  const broadcasts = [];
  const client = createBilibiliClient('123', {
    isShuttingDown: () => false,
    aiDanmakuDeliveryVerifier: { observe() {} },
    domainServices: services,
    aiAssistant: { handleDanmaku() {} },
    broadcastSnapshot: (reason) => broadcasts.push({ reason, queue: services.queue.getSnapshot() }),
    updateLiveStatus() {},
    bilibiliDiagnostics: {},
    bilibiliAuthCache: {},
  });
  client.stopped = false;
  client.userInfoService.setRoom({ roomId: '123', ownerUid: '456' });
  client.roomRunContext = client.userInfoService.beginRoomRun();
  client.messageHandlers.updateRoomRunContext(client.roomRunContext);
  t.after(() => {
    client.stop();
    services.gifts.dispose();
    services.overtime.dispose();
    services.superChats.dispose();
  });
  return { ...f, client, services, broadcasts };
}

test('realtime and history cancellation share deduplication and broadcast each actual queue removal once', async (t) => {
  const { client, services, broadcasts, count } = cancellationClient(t);
  const at = Date.now();
  const own = ['保留', '按名取消', '最后点的'].map((title, index) => services.messages.handleDanmaku({
    message: `点歌 ${title}`, uid: '42', userName: '同名观众', messageTimestamp: at - 3000 + index * 1000,
  }).queueItem);
  const other = services.messages.handleDanmaku({
    message: '点歌 按名取消', uid: '43', userName: '同名观众', messageTimestamp: at,
  }).queueItem;
  const packet = { cmd: 'DANMU_MSG', info: [[0, 0, 0, 0, at], '取消点歌', [42, '同名观众']] };
  client.messageHandlers.handleDanmaku(packet);
  client.messageHandlers.handleDanmaku(packet);
  assert.equal(broadcasts.length, 1);
  assert.deepEqual(broadcasts[0].queue.waiting.map((item) => item.id), [own[0].id, own[1].id, other.id]);

  t.mock.method(client.apiClient, 'fetchHistory', async () => ({ room: [
    { text: '取消点歌', uid: 42, nickname: '同名观众', timeline: at - 60000 },
    { text: '取消点歌', uid: 42, nickname: '同名观众', timeline: at },
    { text: '取消点歌 按名取消', uid: 42, nickname: '新昵称', timeline: at + 1000 },
  ] }));
  await client.historyPoller.pollHistory(client.roomRunContext);
  await client.historyPoller.pollHistory(client.roomRunContext);
  assert.deepEqual(broadcasts.map((item) => item.reason), ['bilibili:danmaku', 'bilibili:danmaku']);
  assert.deepEqual(services.queue.getSnapshot().waiting.map((item) => item.id), [own[0].id, other.id]);
  assert.equal(count('requests'), 2);
});

test('history cancellation uses platform precision and the order in its own list', async t => {
  const { client, services } = cancellationClient(t);
  const second = Math.floor(Date.now() / 1000) * 1000;
  const seconds = new Date(second).toISOString().replace('.000Z', 'Z');
  const history = { room: [], admin: [] };
  t.mock.method(client.apiClient, 'fetchHistory', async () => history);
  let uid = 200;
  async function replay(timeline, texts, { cancel = '取消点歌', admin = [], firstAt = second - 1000 } = {}) {
    uid++;
    const request = (title, at) => client.messageHandlers.handleDanmaku({
      cmd: 'DANMU_MSG', info: [[0, 0, 0, 0, at], `点歌 ${title}`, [uid, '合成观众']],
    });
    request('甲', firstAt);
    request('乙', second + 125);
    const row = text => ({ text: text === '取消' ? cancel : `点歌 ${text}`, timeline, uid, nickname: '合成观众' });
    history.room = texts.map(row);
    history.admin = admin.map(row);
    await client.historyPoller.pollHistory(client.roomRunContext);
    return services.queue.getSnapshot().waiting.filter(item => item.requester_uid === String(uid)).map(item => item.song_name);
  }
  assert.deepEqual(await replay(seconds, ['乙', '取消']), ['甲']);
  assert.deepEqual(await replay(second / 1000, ['取消', '乙']), ['乙']);
  assert.deepEqual(await replay(seconds, ['乙', '取消'], { cancel: '取消点歌 乙' }), ['甲']);
  assert.deepEqual(await replay(seconds, ['取消']), ['甲', '乙']);
  assert.deepEqual(await replay(seconds, ['取消'], { admin: ['乙'] }), ['甲', '乙']);
  assert.deepEqual(await replay(seconds, ['乙', '取消'], { admin: ['取消'] }), ['甲']);
  assert.deepEqual(await replay(seconds, ['乙', '取消'], { admin: ['取消', '乙'] }), ['甲', '乙']);
  assert.deepEqual(await replay(seconds, ['甲', '取消', '乙'], { firstAt: second + 30 }), ['乙']);
  assert.deepEqual(await replay(seconds, ['甲', '取消', '乙'], { firstAt: second + 500 }), ['乙', '甲']);
  assert.deepEqual(await replay(seconds, ['乙', '取消', '乙']), ['甲', '乙']);
  assert.deepEqual(await replay(new Date(second).toISOString(), ['取消']), ['乙']);
  assert.deepEqual(await replay(second + 200, ['取消']), ['甲']);
});

test('history-only requests retain their time precision across polls and mixed-precision list entries', async t => {
  const { client, services } = cancellationClient(t);
  const second = Math.floor(Date.now() / 1000) * 1000;
  const precise = new Date(second).toISOString();
  const coarse = precise.replace('.000Z', 'Z');
  let history;
  t.mock.method(client.apiClient, 'fetchHistory', async () => history);
  const event = (uid, text, timeline) => ({ uid, text, timeline, nickname: '合成观众' });
  const poll = async (room, admin = []) => {
    history = { room, admin };
    await client.historyPoller.pollHistory(client.roomRunContext);
  };
  const remaining = uid => services.queue.getSnapshot().waiting.filter(row => row.requester_uid === uid)
    .map(row => row.song_name);
  await poll([event('42', '点歌 甲', precise), event('43', '点歌 乙', coarse)]);
  await poll(['42', '43'].map(uid => event(uid, '取消点歌', second + 200)));
  assert.deepEqual(remaining('42'), []);
  assert.deepEqual(remaining('43'), ['乙']);

  await poll([event('44', '点歌 甲', second - 1000), event('44', '点歌 乙', second + 125),
    event('44', '取消点歌', coarse)]);
  assert.deepEqual(remaining('44'), ['甲']);
  await poll([event('45', '点歌 甲', second - 1000)]);
  await poll([event('45', '点歌 乙', coarse)], [event('45', '取消点歌', coarse)]);
  assert.deepEqual(remaining('45'), ['甲', '乙']);
});

function historyListReplay(t, previousTitle = '甲', settings) {
  const { client, services } = cancellationClient(t, settings);
  const second = Math.floor(Date.now() / 1000) * 1000;
  let history;
  let nextUid = 60;
  t.mock.method(client.apiClient, 'fetchHistory', async () => history);
  async function replay(admin, room) {
    const uid = String(++nextUid);
    const event = row => ({ uid, nickname: '同名观众', ...row });
    history = { room: [event({ text: `点歌 ${previousTitle}`, timeline: second - 1000 })] };
    await client.historyPoller.pollHistory(client.roomRunContext);
    history = { admin: admin.map(event), room: room.map(event) };
    await client.historyPoller.pollHistory(client.roomRunContext);
    return services.queue.getSnapshot().waiting.filter(row => row.requester_uid === uid).map(row => row.song_name);
  }
  return { replay, second, services };
}

test('history-only cancellation honors matching later requests in admin and room without guessing across lists', async t => {
  const { replay, second } = historyListReplay(t);
  const coarse = second / 1000;
  const cancel = { text: '取消点歌', timeline: coarse };
  const request = { text: '点歌 乙', timeline: coarse };
  const forward = [cancel, request];
  assert.deepEqual(await replay(forward, forward), ['乙']);
  assert.deepEqual(await replay(forward, [request, cancel]), ['甲', '乙']);
  assert.deepEqual(await replay(forward, [cancel, request, request]), ['甲', '乙']);
  assert.deepEqual(await replay(forward, [...forward, { ...cancel, timeline: second + 250 }]), ['甲', '乙']);
  assert.deepEqual(await replay(forward, [{ ...cancel, timeline: second }, request]), ['甲', '乙']);
  assert.deepEqual(await replay(forward, [cancel, { ...request, timeline: second }]), ['甲', '乙']);
  assert.deepEqual(await replay(forward, [{ ...cancel, uid: '99' }, request]), ['甲', '乙']);
  const partial = await replay(forward, [{ text: '点歌 丙', timeline: coarse }, ...forward]);
  assert.deepEqual(partial.sort(), ['甲', '乙', '丙'].sort());
});

test('a named history cancellation only waits for conflicts that can change the matching song', async t => {
  const { replay, second, services } = historyListReplay(t, '晴天');
  services.songs.save({ name: '晴天', artist: '周杰伦' });
  const row = text => ({ text, timeline: second / 1000 });
  const cancel = row('取消点歌 晴天');
  const other = row('点歌 稻香');
  assert.deepEqual(await replay([other, cancel], [cancel, other]), ['稻香']);
  assert.deepEqual(await replay([cancel, other], [other, cancel]), ['稻香']);
  assert.deepEqual(await replay([cancel], [other]), ['稻香']);
  for (const text of ['点歌 晴天', '点歌 晴', '随机点歌']) {
    const possibleTarget = row(text);
    assert.deepEqual(await replay([cancel, possibleTarget], [possibleTarget, cancel]), ['晴天', '晴天'], text);
  }
});

test('only valid same-second cross-list request commands block history cancellation', async t => {
  const { replay, second } = historyListReplay(t, '晴天', { songRequestRequireSpace: 'true' });
  const row = text => ({ text, timeline: second / 1000 });
  const cancel = [row('取消点歌')];
  assert.deepEqual(await replay(cancel, [row('点歌晴天')]), []);
  assert.deepEqual(await replay(cancel, [row('点歌 晴天')]), ['晴天', '晴天']);
});

test('an untitled history cancellation requires the two lists to agree on the latest eligible song', async t => {
  const { replay, second } = historyListReplay(t);
  const [a, b, c, cancel] = ['点歌 晴天', '点歌 稻香', '点歌 夜曲', '取消点歌']
    .map(text => ({ text, timeline: second / 1000 }));
  assert.deepEqual(await replay([a, b, cancel], [b, a, cancel]), ['甲', '晴天', '稻香']);
  assert.deepEqual(await replay([a, b, c, cancel], [b, a, c, cancel]), ['甲', '晴天', '稻香']);
});

test('history cancellation distinguishes second and aligned millisecond timestamps on live requests', async t => {
  const { client, services } = cancellationClient(t);
  const second = Math.floor(Date.now() / 1000) * 1000;
  const cancelEvents = [];
  for (const [uid, timeline] of [['51', second / 1000], ['52', second], ['53', second / 1000], ['54', second]]) {
    if (uid === '51' || uid === '52') {
      client.messageHandlers.handleDanmaku({ cmd: 'DANMU_MSG', info: [[0, 0, 0, 0, timeline], '点歌 甲', [uid, '观众']] });
    } else {
      client.messageHandlers.handleSuperChat({ cmd: 'SUPER_CHAT_MESSAGE', data: {
        id: uid, uid, message: '点歌 甲', start_time: timeline, price: 30, user_info: { uname: '观众' },
      } });
    }
    cancelEvents.push({ uid, text: '取消点歌', timeline: second + 200, nickname: '观众' });
  }
  const uids = () => services.queue.getSnapshot().waiting.map(row => row.requester_uid).sort();
  assert.deepEqual(uids(), ['51', '52', '53', '54']);
  t.mock.method(client.apiClient, 'fetchHistory', async () => ({ room: cancelEvents }));
  await client.historyPoller.pollHistory(client.roomRunContext);
  assert.deepEqual(uids(), ['51', '53']);
});

test('request controls default to unrestricted and manual library insertion keeps its existing authority', (t) => {
  const f = requestFixture(t);
  assert.equal(f.request({ uid: '', identityType: undefined }).accepted, true);
  for (const requesterGuardLevel of [0, 3]) {
    assert.equal(f.request({ requesterGuardLevel }).accepted, true);
  }
  Object.assign(f.settings, { userQueueLimit: '1', songRequestGuardLevel: '1', songRequestMinMedalLevel: '30',
    songRequestUserBlacklist: JSON.stringify([{ uid: '42', expiresAt: 0 }]) });
  assert.ok(f.add({ requesterUid: '42', requesterName: '主播手动点入', requesterIdentityType: 'uid' }));
});

test('requiring a separating space ignores accidental requests without side effects and can be disabled', (t) => {
  for (const source of ['danmaku', 'superchat']) {
    const f = requestFixture(t, {
      songRequestRequireSpace: 'true', userCooldownSeconds: '60',
      songCooldownMode: 'hours', songCooldownValue: '1',
    });
    const ignored = f.request({ message: '点歌测试歌曲', source });
    assert.equal(ignored.accepted, false, source);
    assert.equal(ignored.command, undefined);
    assert.equal(ignored.autoReply, undefined);
    for (const table of ['queue', 'requests', 'user_cooldowns', 'song_cooldowns']) {
      assert.equal(f.count(table), 0, `${source}: ${table}`);
    }
    const accepted = f.request({ message: '点歌 测试歌曲', source });
    assert.equal(accepted.accepted, true, source);
    assert.equal(accepted.queueItem.song_name, '测试歌曲');
    for (const table of ['queue', 'requests', 'user_cooldowns', 'song_cooldowns']) {
      assert.equal(f.count(table), 1, `${source}: ${table}`);
    }
    assert.equal(f.request({ message: '取消点歌测试歌曲', source }).accepted, true);
    assert.equal(f.request({ message: '随机点歌', uid: '43', source }).accepted, true);
    f.settings.songRequestRequireSpace = 'false';
    assert.equal(f.request({ message: '点歌另一首', uid: '44', source }).accepted, true);
  }
});

test('disabling SC song requests keeps existing songs and ignores new SC commands without consuming cooldowns', (t) => {
  const f = requestFixture(t, { userCooldownSeconds: '60', songCooldownMode: 'hours', songCooldownValue: '1' });
  const existing = f.request({ uid: '7', source: 'superchat', isPinned: true }).queueItem;
  assert.ok(existing.id, 'missing setting preserves the existing SC behavior');
  f.settings.scSongRequestEnabled = 'false';
  const cooldownBefore = f.userRequestCooldown.getLastRequestAt(requestCooldownKey('7'));
  for (const message of ['点歌另一首', '随机点歌']) {
    const result = f.request({ message, source: 'superchat', isPinned: true });
    assert.equal(result.accepted, false);
    assert.equal(result.autoReply, undefined, 'text-only SC does not send a song rejection reply');
    assert.equal(result.command, undefined, 'text-only SC is not parsed as a song command');
  }
  for (const table of ['queue', 'requests', 'user_cooldowns', 'song_cooldowns']) {
    assert.equal(f.count(table), 1, table);
  }
  assert.equal(f.userRequestCooldown.getLastRequestAt(requestCooldownKey('7')), cooldownBefore);
  assert.equal(f.userRequestCooldown.getLastRequestAt(requestCooldownKey('42')), 0);
  assert.deepEqual(getQueueSnapshot(f.context).waiting.map((item) => item.id), [existing.id]);
  assert.equal(f.request({ message: '点歌另一首', source: 'danmaku' }).accepted, true);
  f.settings.scSongRequestEnabled = 'true';
  assert.equal(f.request({ uid: '43', message: '随机点歌', source: 'superchat' }).accepted, true);
});

test('per-user quota counts LIVE and pinned songs by stable identity, rolls back rejection and frees terminal slots', (t) => {
  const f = requestFixture(t, { userQueueLimit: '2' });
  const first = f.request().queueItem;
  handleQueueAction(f.context, 'live', first.id);
  assert.equal(f.request({ message: '随机点歌', isPinned: true }).accepted, true);
  const cooldownBefore = f.userRequestCooldown.getLastRequestAt(requestCooldownKey('42'));
  const songCooldownsBefore = f.db.songDb.prepare('SELECT * FROM song_cooldowns').all();
  const rejected = f.request({ message: '点歌新歌', userName: '改名', source: 'superchat', isPinned: true });
  assert.equal(rejected.code, 'USER_QUEUE_FULL');
  assert.equal(f.count('queue'), 2);
  assert.equal(f.count('requests'), 2);
  assert.equal(f.userRequestCooldown.getLastRequestAt(requestCooldownKey('42')), cooldownBefore);
  assert.deepEqual(f.db.songDb.prepare('SELECT * FROM song_cooldowns').all(), songCooldownsBefore);
  assert.equal(getQueueSnapshot(f.context).waiting[0].id, first.id, 'a refused SC cannot displace LIVE');
  assert.equal(f.request({ identityType: 'open_id' }).accepted, true, 'open_id and UID do not share a quota');
  assert.equal(f.request({ uid: '43', userName: '改名' }).accepted, true, 'equal nicknames do not share a quota');
  handleQueueAction(f.context, 'done', first.id);
  assert.equal(f.request().accepted, true);
  f.context.store = createQueueStore(f.db.songDb);
  f.userRequestCooldown.reset();
  f.userRequestCooldown.restore();
  assert.equal(f.request().code, 'USER_QUEUE_FULL', 'recreating the service cannot reset a persisted quota');
  handleQueueAction(f.context, 'clear');
  assert.equal(f.request().accepted, true);
});

test('user cooldowns are isolated by fan scope and survive restore without cross-scope reuse', (t) => {
  const f = requestFixture(t, { userCooldownSeconds: '60' });
  assert.equal(f.request({ fanScope: 'scope-a' }).accepted, true);
  assert.equal(f.request({ fanScope: 'scope-b' }).accepted, true);
  assert.match(f.request({ fanScope: 'scope-a' }).reason, /用户冷却中/);
  f.userRequestCooldown.reset();
  f.userRequestCooldown.restore();
  assert.match(f.request({ fanScope: 'scope-b' }).reason, /用户冷却中/);
  assert.equal(f.request({ uid: '43', fanScope: 'scope-b' }).accepted, true);
});

test('zero cooldown anonymous requests cannot collide with a later stable UID', (t) => {
  const f = requestFixture(t, { userCooldownSeconds: '0' });
  assert.equal(f.request({ uid: '', identityType: undefined, userName: '42', fanScope: 'scope-a' }).accepted, true);
  assert.equal(f.count('user_cooldowns'), 0);
  f.settings.userCooldownSeconds = '60';
  assert.equal(f.request({ uid: '42', identityType: 'uid', fanScope: 'scope-a' }).accepted, true);
});

test('enabled quotas and cooldowns require stable identity without using display names', (t) => {
  const f = requestFixture(t, { userQueueLimit: '1' });
  for (const identity of [{ uid: '' }, { uid: 'not-a-uid' }, { uid: '123', identityType: 'unknown' }]) {
    assert.equal(f.request(identity).code, 'REQUESTER_IDENTITY_REQUIRED');
  }
  f.settings.userQueueLimit = '0';
  f.settings.userCooldownSeconds = '60';
  assert.equal(f.request({ uid: '', userName: '同名观众' }).code, 'REQUESTER_IDENTITY_REQUIRED');
  assert.equal(f.count('queue'), 0);
  assert.equal(f.count('user_cooldowns'), 0);
});

test('UID blacklist applies to ordinary, random and pinned SC requests and expires without consuming cooldown', (t) => {
  const f = requestFixture(t, { userCooldownSeconds: '60', songRequestUserBlacklist: JSON.stringify([
    { uid: '42', name: '旧昵称', expiresAt: 0 }, { uid: '43', expiresAt: Date.now() - 1 },
    { uid: '44', expiresAt: Date.now() + 60000 },
  ]) });
  for (const event of [{}, { message: '随机点歌' }, { source: 'superchat', isPinned: true }]) {
    assert.equal(f.request({ userName: '新昵称', ...event }).code, 'REQUESTER_BLACKLISTED');
  }
  assert.equal(f.request({ uid: '44' }).code, 'REQUESTER_BLACKLISTED');
  assert.equal(f.count('queue'), 0);
  assert.equal(f.count('user_cooldowns'), 0);
  assert.equal(f.count('song_cooldowns'), 0);
  assert.equal(f.request({ uid: '43' }).accepted, true);
  assert.equal(f.request({ identityType: 'open_id' }).code, 'REQUESTER_IDENTITY_REQUIRED');
  f.settings.songRequestUserBlacklist = JSON.stringify([{ uid: '42', expiresAt: Date.now() - 1 }]);
  assert.equal(f.request().accepted, true, 'expired entries need no manual cleanup');
  assert.equal(f.request({ uid: 'opaque', identityType: 'open_id' }).accepted, true, 'an expired-only list no longer requires a numeric UID');
});

test('viewer requests keep only verified room medals in the queue even without a medal requirement', (t) => {
  const f = requestFixture(t);
  const medal = { requesterMedalName: '星灯团', requesterMedalLevel: 27 };
  const verified = f.request({ ...medal, requesterMedalVerified: true }).queueItem;
  assert.equal(verified.requester_medal_name, '星灯团');
  assert.equal(verified.requester_medal_level, 27);
  const fallback = f.request({ ...medal, source: 'history', currentRoomVerified: true, requesterMedalVerified: false }).queueItem;
  assert.equal(fallback.requester_medal_name, '');
  assert.equal(fallback.requester_medal_level, 0);
});

test('membership gates use verified current-room evidence, combine requirements and preserve failed cooldowns', (t) => {
  const f = requestFixture(t, { songRequestMinMedalLevel: '10', userCooldownSeconds: '60' });
  for (const input of [{}, { requesterMedalLevel: 30 }, { requesterMedalVerified: true, requesterMedalLevel: 9 },
    { currentRoomVerified: true, requesterMedalVerified: false, requesterMedalLevel: 30 }]) {
    assert.equal(f.request(input).code, 'REQUESTER_MEDAL_REQUIRED');
  }
  assert.equal(f.request({ requesterMedalVerified: true, requesterMedalLevel: 10 }).accepted, true);
  assert.equal(f.count('user_cooldowns'), 1, 'failed qualifications do not consume the successful attempt');
  f.settings.userCooldownSeconds = '0';
  f.settings.songRequestGuardMedalBypass = 'true';
  assert.equal(f.request({ requesterGuardLevel: 1 }).code, 'REQUESTER_MEDAL_REQUIRED', 'an unverified guard cannot waive a medal');
  assert.equal(f.request({ requesterGuardLevel: 3, requesterGuardVerified: true }).accepted, true);
  f.settings.songRequestGuardLevel = '2';
  assert.equal(f.request({ requesterGuardLevel: 3, requesterGuardVerified: true }).code, 'REQUESTER_GUARD_REQUIRED');
  assert.equal(f.request({ requesterGuardLevel: 2, requesterGuardVerified: true }).accepted, true);
  f.settings.songRequestGuardMedalBypass = 'false';
  assert.equal(f.request({ requesterGuardLevel: 1, requesterGuardVerified: true }).code, 'REQUESTER_MEDAL_REQUIRED');
  assert.equal(f.request({ requesterGuardLevel: 1, requesterGuardVerified: true,
    requesterMedalVerified: true, requesterMedalLevel: 10 }).accepted, true);
});

test('all guard thresholds accept their tier and stronger tiers only', (t) => {
  const f = requestFixture(t);
  for (const threshold of [1, 2, 3]) {
    f.settings.songRequestGuardLevel = String(threshold);
    for (const level of [0, 1, 2, 3]) {
      const result = f.request({ requesterGuardLevel: level, requesterGuardVerified: true });
      assert.equal(result.accepted, level > 0 && level <= threshold, `required ${threshold}, actual ${level}`);
    }
  }
});

test('each verified guard tier has an independent cooldown and empty or zero means unlimited', (t) => {
  const f = requestFixture(t, { userCooldownSeconds: '60' });
  const at = Date.now();
  t.mock.method(Date, 'now', () => at);
  for (const [level, key] of [[1, 'userCooldownGovernorSeconds'], [2, 'userCooldownAdmiralSeconds'], [3, 'userCooldownCaptainSeconds']]) {
    const event = { uid: String(level), requesterGuardLevel: level, requesterGuardVerified: true };
    f.settings[key] = '';
    assert.equal(f.request(event).accepted, true);
    assert.equal(f.request(event).accepted, true);
    f.settings[key] = '10';
    assert.equal(f.request(event).accepted, true);
    assert.match(f.request(event).reason, /还需 10 秒/);
    f.settings[key] = '0';
    assert.equal(f.request(event).accepted, true);
    assert.match(f.request({ ...event, requesterGuardVerified: false }).reason, /还需 60 秒/,
      'an unverified tier falls back to the general interval');
  }
  const event = { uid: '4' };
  assert.equal(f.request(event).accepted, true);
  assert.equal(f.request({ ...event, identityType: 'open_id' }).accepted, true);
  assert.match(f.request({ ...event, userName: '改名' }).reason, /冷却中/);
  f.userRequestCooldown.reset();
  f.userRequestCooldown.restore();
  assert.match(f.request(event).reason, /还需 60 秒/);
  assert.match(f.request({ ...event, identityType: 'open_id' }).reason, /还需 60 秒/);
});

test('daily request limits select verified tiers and share counts across commands and tier changes', (t) => {
  const f = requestFixture(t, { userDailyLimit: '1', userDailyCaptainLimit: '2',
    userDailyAdmiralLimit: '3', userDailyGovernorLimit: '4' });
  for (const [level, limit] of [[0, 1], [3, 2], [2, 3], [1, 4]]) {
    const input = { uid: String(100 + level), requesterGuardLevel: level, requesterGuardVerified: true };
    for (let i = 0; i < limit; i++) {
      assert.equal(f.request({ ...input, message: i % 2 ? '随机点歌' : '点歌测试', source: i ? 'superchat' : 'danmaku' }).accepted, true);
    }
    const rejected = f.request(input);
    assert.equal(rejected.code, 'USER_DAILY_LIMIT');
    assert.ok(rejected.autoReply);
  }
  assert.equal(f.request({ uid: '100', requesterGuardLevel: 1, requesterGuardVerified: false }).code, 'USER_DAILY_LIMIT');
  assert.equal(f.request({ uid: '100', requesterGuardLevel: 3, requesterGuardVerified: true }).accepted, true);
  assert.equal(f.request({ uid: '100', requesterGuardLevel: 3, requesterGuardVerified: true }).code, 'USER_DAILY_LIMIT');
  f.settings.userDailyCaptainLimit = '';
  assert.equal(f.request({ uid: '103', requesterGuardLevel: 3, requesterGuardVerified: true }).accepted, true);
  assert.equal(f.request({ uid: '', identityType: 'uid' }).code, 'REQUESTER_IDENTITY_REQUIRED');
});

test('daily counts persist after queue removal and restart, then reset at Beijing midnight', (t) => {
  let at = Date.parse('2026-11-16T15:59:59Z');
  t.mock.method(Date, 'now', () => at);
  const f = requestFixture(t);
  const first = f.request().queueItem;
  f.settings.userDailyLimit = '5';
  const items = [first, ...Array.from({ length: 4 }, () => f.request().queueItem)];
  handleQueueAction(f.context, 'done', items[0].id);
  handleQueueAction(f.context, 'delete', items[1].id);
  handleQueueAction(f.context, 'skip', items[2].id);
  assert.equal(f.request({ message: '取消点歌' }).accepted, true);
  handleQueueAction(f.context, 'clear');
  closeDatabases(f.db);
  Object.assign(f.db, createDatabases({ dataDir: f.dataDir }));
  f.context.store = createQueueStore(f.db.songDb);
  assert.equal(f.request().code, 'USER_DAILY_LIMIT');
  at += 1000;
  assert.equal(f.request({ messageTimestamp: at - 1000 }).accepted, true, 'acceptance time owns the day, not the message timestamp');
  assert.equal(f.count('song_request_daily_counts'), 1, 'past days are pruned for this account');
});

test('daily quota writes roll back with failed requests and isolate stable identities and accounts', (t) => {
  const f = requestFixture(t, { userDailyLimit: '1' });
  let scope = 'account-a';
  f.context.store = createQueueStore(f.db.songDb, { getFanScope: () => scope });
  f.db.songDb.exec(`CREATE TRIGGER reject_daily_test BEFORE INSERT ON requests
    BEGIN SELECT RAISE(ABORT, 'forced daily failure'); END;`);
  assert.throws(() => f.request(), /forced daily failure/);
  assert.equal(f.count('song_request_daily_counts'), 0);
  assert.equal(f.count('queue'), 0);
  f.db.songDb.exec('DROP TRIGGER reject_daily_test');
  f.add({ requesterUid: '42', requesterIdentityType: 'uid' });
  assert.equal(f.count('song_request_daily_counts'), 0, 'manual admin requests do not consume viewer quota');
  assert.equal(f.request().accepted, true);
  assert.equal(f.request({ userName: '新昵称' }).code, 'USER_DAILY_LIMIT');
  assert.equal(f.request({ identityType: 'open_id' }).accepted, true);
  scope = 'account-b';
  assert.equal(f.request().accepted, true);
  scope = 'account-a';
  assert.equal(f.request().code, 'USER_DAILY_LIMIT');
});

test('late song requests stay on the shared queue without reading or charging the next account', (t) => {
  const { createSettingsStore } = require('../../src/storage/settings-store');
  const { createDomainServices } = require('../../src/server/domain-services');
  const f = historyFixture(t);
  const settingsStore = createSettingsStore(f.db.songDb);
  settingsStore.setSettings({ allowDuplicate: 'true', onlyFromLibrary: 'false', userCooldownSeconds: '0',
    userDailyLimit: '1', songCooldownMode: 'hours', songCooldownValue: '1' });
  let activeScope = 'account-a';
  const services = createDomainServices({ db: f.db, settingsStore, getFanScope: () => activeScope });
  t.after(() => { services.gifts.dispose(); services.overtime.dispose(); services.superChats.dispose(); });
  const request = (message, fanScope) => services.messages.handleDanmaku({ message, uid: '42', userName: '观众', fanScope });
  const capturedScope = activeScope;
  activeScope = 'account-b';
  assert.equal(request('点歌 延迟曲目', capturedScope).accepted, true);
  assert.equal(f.count('song_request_daily_counts'), 0);
  assert.equal(f.count('song_cooldowns'), 0);

  services.songs.save({ name: '库内曲目', artist: '歌手' });
  services.queue.add({ songName: '库内曲目' });
  assert.equal(request('点歌 库内曲目', capturedScope).accepted, true);
  assert.equal(request('随机点歌', capturedScope).accepted, true, 'the only random candidate is cooling for B');
  assert.equal(request('点歌 库内曲目', activeScope).code, 'SONG_COOLDOWN');
  assert.equal(request('点歌 延迟曲目', activeScope).accepted, true, 'B can use its first daily request');
  assert.equal(request('点歌 另一首', activeScope).code, 'USER_DAILY_LIMIT');
  assert.equal(request('点歌 登录前收到', null).accepted, true, 'an explicitly unsigned event does not acquire B');

  activeScope = null;
  assert.equal(request('点歌 退出后到达', capturedScope).accepted, true);
  assert.equal(request('点歌 退出后到达', null).accepted, true, 'the local ledger still has its first request');
});

test('same-second requests use message milliseconds before ID in the queue and next action', (t) => {
  const f = requestFixture(t);
  const at = Date.parse('2026-11-18T04:00:00Z');
  const request = (name, ms) => f.request({ message: `点歌 ${name}`, messageTimestamp: at + ms }).queueItem.id;
  const later = request('先到', 900);
  const earlier = request('后到', 100);
  const tied = request('同时', 100);
  const ids = () => getQueueSnapshot(f.context).waiting.map(item => item.id);
  const before = ids();
  handleQueueAction(f.context, 'next');
  assert.deepEqual(before, [earlier, tied, later]);
  assert.deepEqual(ids(), [tied, later]);
});

test('guard priority orders all four identities stably and can be disabled for the existing queue', (t) => {
  const f = historyFixture(t);
  const levels = [0, 3, 2, 1, 1, 3, 2, 0];
  const items = levels.map((requesterGuardLevel, i) => f.add({ songName: `歌曲 ${i}`, requesterGuardLevel }));
  const ids = () => getQueueSnapshot(f.context).waiting.map((item) => item.id);
  assert.deepEqual(ids(), items.map((item) => item.id));
  f.settings.guardPriorityEnabled = 'true';
  assert.deepEqual(ids(), [3, 4, 2, 6, 1, 5, 0, 7].map((i) => items[i].id));
  handleQueueAction(f.context, 'next');
  assert.equal(ids()[0], items[4].id, 'completion uses the same order as the snapshot');
  f.settings.guardPriorityEnabled = 'false';
  assert.deepEqual(ids(), items.filter((_, i) => i !== 3).map((item) => item.id));
});

test('switching LIVE restores the previous song and preserves manual pins and guard priority', (t) => {
  const f = historyFixture(t);
  f.settings.guardPriorityEnabled = 'true';
  const live = f.add();
  handleQueueAction(f.context, 'live', live.id);
  const governor = f.add({ requesterGuardLevel: 1 });
  const manual = f.add({ createdAt: '2026-10-12T00:00:00Z' });
  const newest = f.add();
  const ids = () => getQueueSnapshot(f.context).waiting.map((item) => item.id);
  handleQueueAction(f.context, 'pin', manual.id);
  handleQueueAction(f.context, 'pin', newest.id);
  assert.deepEqual(ids(), [live.id, newest.id, manual.id, governor.id]);
  const pinnedAt = getQueueSnapshot(f.context).waiting[2].pinned_at;
  const switched = handleQueueAction(f.context, 'live', String(manual.id)).waiting;
  assert.deepEqual(switched.map(item => item.id), [manual.id, newest.id, governor.id, live.id]);
  assert.deepEqual(switched.filter(item => item.is_live).map(item => item.id), [manual.id]);
  const released = handleQueueAction(f.context, 'unlive', manual.id).waiting;
  assert.deepEqual(released.map(item => item.id), [newest.id, manual.id, governor.id, live.id]);
  assert.equal(released.some(item => item.is_live), false);
  assert.equal(released[1].is_pinned, true);
  assert.equal(released[1].pinned_at, pinnedAt);
  assert.equal(released[1].created_at, manual.created_at);
  handleQueueAction(f.context, 'unpin', newest.id);
  assert.deepEqual(ids(), [manual.id, governor.id, live.id, newest.id]);
});

test('keep marks LIVE in place and next completes the displayed head in each mode', (t) => {
  const f = historyFixture(t);
  const last = f.add();
  const first = f.add({ isPinned: true });
  const second = f.add({ requesterGuardLevel: 1 });
  f.settings.guardPriorityEnabled = 'true';
  f.settings.queueLivePinMode = 'keep';
  handleQueueAction(f.context, 'live', second.id);
  handleQueueAction(f.context, 'live', last.id);
  handleQueueAction(f.context, 'live', last.id);
  const waiting = handleQueueAction(f.context, 'unlive', second.id).waiting;
  assert.deepEqual(waiting.map(item => item.id), [first.id, second.id, last.id]);
  assert.deepEqual(waiting.filter(item => item.is_live).map(item => item.id), [last.id]);
  assert.deepEqual(handleQueueAction(f.context, 'next').waiting.map(item => item.id), [second.id, last.id]);
  f.settings.queueLivePinMode = 'pin';
  assert.deepEqual(getQueueSnapshot(f.context).waiting.map(item => item.id), [last.id, second.id]);
  assert.deepEqual(handleQueueAction(f.context, 'next').waiting.map(item => item.id), [second.id]);
});

test('a failed LIVE transfer rolls back the release of the previous song', t => {
  const f = historyFixture(t);
  const first = f.add();
  const second = f.add();
  handleQueueAction(f.context, 'live', first.id);
  f.db.songDb.exec(`CREATE TRIGGER reject_live BEFORE UPDATE OF is_live ON queue WHEN NEW.is_live = 1
    BEGIN SELECT RAISE(ABORT, 'forced LIVE failure'); END`);
  assert.throws(() => handleQueueAction(f.context, 'live', second.id), /forced LIVE failure/);
  assert.deepEqual(getQueueSnapshot(f.context).waiting.filter(item => item.is_live).map(item => item.id), [first.id]);
});

test('stale and malformed LIVE HTTP actions preserve the current LIVE and do not broadcast', async t => {
  const f = historyFixture(t);
  const live = f.add();
  const removed = f.add();
  const inactive = f.add();
  handleQueueAction(f.context, 'live', live.id);
  handleQueueAction(f.context, 'delete', removed.id);
  f.db.songDb.prepare("UPDATE queue SET status = 'done' WHERE id = ?").run(inactive.id);
  const context = {
    queue: { handleAction: (action, id) => handleQueueAction(f.context, action, id) },
    broadcastSnapshot() { assert.fail('a rejected action must not broadcast'); },
  };
  for (const [action, id] of [['live', removed.id], ['unlive', inactive.id],
    ['live', [live.id]], ['live', { toString: null }], ['unlive', `${live.id}e0`], ['live', Number.MAX_SAFE_INTEGER + 1]]) {
    const res = await invokeBodyRoute(routes['POST /api/queue/action'], context, { action, id });
    assert.equal(res.status, 409);
    assert.equal(res.body.code, 'QUEUE_LIVE_ITEM_NOT_FOUND');
  }
  assert.deepEqual(getQueueSnapshot(f.context).waiting.filter(item => item.is_live).map(item => item.id), [live.id]);
});

test('LIVE survives reopening and terminal actions never transfer it to the next song', (t) => {
  const f = historyFixture(t);
  const first = f.add();
  f.add();
  handleQueueAction(f.context, 'live', first.id);
  const reopened = createDatabases({ dataDir: f.dataDir });
  try {
    const context = { ...f.context, store: createQueueStore(reopened.songDb) };
    ensureUnifiedQueue(context);
    assert.equal(getQueueSnapshot(context).waiting[0].is_live, true);
  } finally {
    closeDatabases(reopened);
  }
  for (const action of ['next', 'done', 'skip', 'delete', 'clear']) {
    const head = getQueueSnapshot(f.context).waiting[0] || f.add();
    f.add();
    handleQueueAction(f.context, 'live', head.id);
    handleQueueAction(f.context, action, head.id);
    assert.equal(getQueueSnapshot(f.context).waiting.some((item) => item.is_live), false, action);
  }
});

test('terminal queue actions remove raw rows immediately while active requests remain available', (t) => {
  const f = historyFixture(t);
  const first = f.add({ message: '第一条点歌弹幕' });
  const second = f.add({ songName: '正在排队', message: '第二条点歌弹幕' });
  f.store.setStatus(second.id, 'current', '2026-10-12T00:00:00Z');
  assert.equal(f.count('requests'), 2);
  f.store.setStatus(first.id, 'done', '2026-10-12T00:01:00Z');
  assert.equal(f.count('queue'), 1);
  assert.equal(f.count('requests'), 1);
  assert.equal(f.store.listActive()[0].request_message, '第二条点歌弹幕');
  assert.equal(f.store.clearActive('2026-10-12T00:02:00Z'), 1);
  assert.equal(f.count('queue'), 0);
  assert.equal(f.count('requests'), 0);
  assert.equal(f.store.clearActive('2026-10-12T00:03:00Z'), 0);
  assert.equal(f.store.completeNext('2026-10-12T00:03:00Z'), false);
});

test('a failed queue deletion rolls back removal of its request row', (t) => {
  const f = historyFixture(t);
  f.add();
  const before = f.store.listActive();
  f.db.songDb.exec(`CREATE TRIGGER fail_queue_delete BEFORE DELETE ON queue BEGIN
    SELECT RAISE(ABORT, 'forced queue deletion failure');
  END`);
  assert.throws(() => f.store.completeNext('2026-10-12T00:00:00Z'), /forced queue deletion failure/);
  assert.deepEqual(f.store.listActive(), before);
  assert.equal(f.count('requests'), 1);
  f.db.songDb.exec('DROP TRIGGER fail_queue_delete');
  assert.equal(f.store.completeNext('2026-10-12T00:00:00Z'), true);
  assert.equal(f.count('queue'), 0);
  assert.equal(f.count('requests'), 0);
});

test('random avoidance and mention target survive clearing with a bounded restart-safe history', (t) => {
  const f = historyFixture(t);
  for (let i = 0; i < 12; i++) {
    f.add({
      songName: `随机歌曲 ${i}`,
      source: i % 2 ? 'random:国语' : 'random',
      requesterUid: String(100 + i),
      requesterName: `观众 ${i}`,
      createdAt: `2026-10-${String(i + 1).padStart(2, '0')}T00:00:00.000Z`,
    });
    f.store.clearActive('2026-10-12T01:00:00Z');
  }
  f.add({ songName: '普通点歌', requesterUid: '999', requesterName: '普通点歌人' });
  f.store.clearActive('2026-10-12T02:00:00Z');
  assert.equal(f.count('queue'), 0);
  assert.equal(f.count('requests'), 0);
  assert.equal(f.count('random_request_history'), 10);
  const reopened = createDatabases({ dataDir: f.dataDir });
  try {
    assert.deepEqual(createSongStore(reopened.songDb).listRecentRandomSongNames(),
      Array.from({ length: 10 }, (_, i) => `随机歌曲 ${11 - i}`));
    assert.deepEqual(createRequesterTargetStore(reopened.songDb).getLatestRandomRequester(), {
      uid: '111', name: '观众 11', source: 'random:国语', createdAt: '2026-10-12T00:00:00.000Z',
    });
  } finally {
    closeDatabases(reopened);
  }
});

test('failed random history persistence rolls back the accepted queue and request', (t) => {
  const f = historyFixture(t);
  f.db.songDb.exec(`CREATE TRIGGER fail_random_history BEFORE INSERT ON random_request_history BEGIN
    SELECT RAISE(ABORT, 'forced random history failure');
  END`);
  assert.throws(() => f.add({ source: 'random' }), /forced random history failure/);
  for (const table of ['queue', 'requests', 'random_request_history', 'song_cooldowns']) {
    assert.equal(f.count(table), 0, table);
  }
});

test('queue history migration preserves active requests and only the required bounded random state', (t) => {
  const f = historyFixture(t);
  const active = f.add({ songName: '仍在排队', message: '保留上下文' });
  const current = f.add({ songName: '正在处理' });
  f.store.setStatus(current.id, 'current', '2026-10-12T00:00:00Z');
  const completed = f.add({ songName: '过去的普通点歌' });
  f.db.songDb.prepare("UPDATE queue SET status = 'done' WHERE id = ?").run(completed.id);
  const insert = f.db.songDb.prepare(`INSERT INTO requests
    (song_name, requester_uid, requester_name, source, created_at) VALUES (?, ?, ?, ?, ?)`);
  for (let i = 0; i < 15; i++) {
    insert.run(`旧随机 ${i}`, i === 0 ? '123' : '', i === 0 ? '旧点歌人' : '',
      'random:流行', `2026-09-${String(i + 1).padStart(2, '0')}T00:00:00Z`);
  }
  insert.run('没有队列的旧普通点歌', '', '', 'admin', '2026-09-01T00:00:00Z');
  migrateQueueHistory(f.db.songDb);
  assert.deepEqual(f.store.listActive().map((row) => row.id), [active.id, current.id]);
  assert.equal(f.count('queue'), 2);
  assert.equal(f.count('requests'), 2);
  assert.equal(f.count('random_request_history'), 11);
  assert.deepEqual(createSongStore(f.db.songDb).listRecentRandomSongNames(),
    Array.from({ length: 10 }, (_, i) => `旧随机 ${14 - i}`));
  assert.equal(createRequesterTargetStore(f.db.songDb).getLatestRandomRequester().uid, '123');
  const before = f.db.songDb.prepare('SELECT * FROM random_request_history ORDER BY request_id').all();
  migrateQueueHistory(f.db.songDb);
  assert.deepEqual(f.db.songDb.prepare('SELECT * FROM random_request_history ORDER BY request_id').all(), before);
  assert.equal(f.count('requests'), 2);
});

test('queue history migration rolls back the compact state and removals if cleanup fails', (t) => {
  const f = historyFixture(t);
  const old = f.add();
  f.db.songDb.prepare("UPDATE queue SET status = 'deleted' WHERE id = ?").run(old.id);
  f.db.songDb.prepare("UPDATE requests SET source = 'random', requester_uid = '123' WHERE queue_id = ?")
    .run(old.id);
  f.db.songDb.exec(`DROP TABLE IF EXISTS random_request_history;
    CREATE TRIGGER fail_queue_delete BEFORE DELETE ON queue BEGIN
      SELECT RAISE(ABORT, 'forced queue deletion failure');
    END`);
  assert.throws(() => runMigrations(f.db.songDb, 'queue_cleanup_test', [migrateQueueHistory]),
    /forced queue deletion failure/);
  assert.equal(f.count('requests'), 1);
  assert.equal(f.count('queue'), 1);
  assert.equal(f.db.songDb.prepare("SELECT name FROM sqlite_master WHERE name = 'random_request_history'").get(), undefined);
  f.db.songDb.exec('DROP TRIGGER fail_queue_delete');
  runMigrations(f.db.songDb, 'queue_cleanup_test', [migrateQueueHistory]);
  assert.equal(f.count('requests'), 0);
  assert.equal(f.count('queue'), 0);
  assert.equal(f.count('random_request_history'), 1);
});
