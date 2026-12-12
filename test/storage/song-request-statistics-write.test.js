'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { workspaceIdentity } = require('../../src/shared/account-scope');
const { prepareAccountWorkspace } = require('../../src/storage/account-workspace-migration');
const { DB_FILE_NAMES, clearAllData, clearSongLibraryData, closeDatabases, createDatabases } = require('../../src/storage/database');
const { getMigrationPlan } = require('../../src/storage/database-migrations');
const { createQueueStore } = require('../../src/storage/queue-store');
const { runMigrations, SONG_TABLE_SCHEMA } = require('../../src/storage/schema');
const { deleteSongStatisticsRows } = require('../../src/storage/song-request-statistics');
const { createScratchDirectory } = require('../helpers/scratch-directory');

const alice = workspaceIdentity('https://songs.example', '41');
const bob = workspaceIdentity('https://songs.example', '42');
const { key, steps } = getMigrationPlan().find(plan => plan.name === 'songDb');
const localTime = '2026-12-11 00:00:02';
const utcTime = '2026-12-10T16:00:02.000Z';
const completeSince = db => db.prepare('SELECT complete_since FROM song_request_statistics_meta WHERE id = 1').get().complete_since;
const deletedCount = (db, scope) => db.prepare('SELECT deleted_count FROM song_request_statistics_deletions WHERE owner_scope = ?')
  .get(scope)?.deleted_count ?? 0;

function openSongDb(t, version = steps.length, file = ':memory:') {
  const db = new DatabaseSync(file);
  t.after(() => { if (db.isOpen) db.close(); });
  db.exec(SONG_TABLE_SCHEMA);
  runMigrations(db, key, steps.slice(0, version));
  return db;
}

function request(values = {}) {
  return {
    songId: null, songName: '月光', artist: '', categoryName: '', requesterName: '小鱼', requesterUid: '42',
    requesterGuardLevel: 0, requesterMedalName: '', requesterMedalLevel: 0, identityType: 'uid', source: 'danmaku',
    status: 'waiting', message: '', isPinned: 0, pinnedAt: '', createdAt: localTime, acceptedAt: Date.parse(utcTime),
    requestMethod: 'named', isHost: false, isSc: false, ...values,
  };
}

function seedLibrary(db) {
  db.exec(`INSERT INTO song_categories(id, name, created_at, updated_at) VALUES (4, '民谣', 'a', 'a');
    INSERT INTO songs(id, name, artist, category_id, tags, request_price, name_initial, created_at, updated_at)
    VALUES (7, '月光', '甲 / 乙', 4, '合唱、现场', '舰长免费 / SC 30 元', 'Y', 'a', 'a')`);
}

test('入队提交时记录同一 stable_id 的歌库快照，离板和清歌库后仍可读', t => {
  const db = openSongDb(t);
  const store = createQueueStore(db, { getFanScope: () => alice.scope });
  seedLibrary(db);
  const item = store.insertRequest(request({
    songId: 7, artist: '输入署名', categoryName: '输入分类', requestMethod: 'random', isSc: true, source: 'random:现场',
    createdAt: '2026-12-10T15:59:59.000Z', // 前一天的弹幕在北京时间零点后补录上板。
  }));
  const { stable_id } = db.prepare('SELECT stable_id FROM requests WHERE queue_id = ?').get(item.id);
  db.exec("UPDATE songs SET name_initial = 'X', request_price = '已改价', artist = '新署名', tags = '' WHERE id = 7");
  clearSongLibraryData(db);
  assert.ok(store.completeNext(utcTime));
  assert.equal(db.prepare('SELECT count(*) AS n FROM requests').get().n, 0);
  assert.partialDeepStrictEqual(db.prepare('SELECT * FROM song_request_statistics WHERE stable_id = ?').get(stable_id), {
    owner_scope: alice.scope, created_at: utcTime, song_name: '月光', artist: '甲 / 乙', category_name: '民谣',
    tags: '合唱、现场', request_price: '舰长免费 / SC 30 元', name_initial: 'Y', in_library: 1, request_method: 'random',
    is_sc: 1, is_host: 0, legacy: 0, requester_name: '小鱼', requester_uid: '42', identity_type: 'uid',
  });
});

test('统计只接收当前授权范围，保留同串 UID 与 open_id 的类型和未核实身份', t => {
  const db = openSongDb(t);
  let current = alice.scope;
  const store = createQueueStore(db, { getFanScope: () => current });
  store.insertRequest(request({ fanScope: alice.scope }));
  store.insertRequest(request({ identityType: 'open_id', requestMethod: 'number' }));
  store.insertRequest(request({ identityType: null, requesterName: '主播', requestMethod: 'manual', isHost: true }));
  current = bob.scope;
  store.insertRequest(request({ fanScope: alice.scope }));
  current = null;
  store.insertRequest(request());
  store.clearActive(utcTime);
  const rows = db.prepare('SELECT * FROM song_request_statistics ORDER BY rowid').all();
  assert.ok(rows.every(r => r.owner_scope === alice.scope && r.requester_uid === '42'));
  assert.deepEqual(rows.map(r => [r.identity_type, r.request_method, r.is_host]), [
    ['uid', 'named', 0], ['open_id', 'number', 0], [null, 'manual', 1],
  ]);
  assert.partialDeepStrictEqual(rows[0], { in_library: 0, name_initial: 'Y', request_price: '', is_sc: 0 });
});

test('统计写入失败会回滚入板、来源流水与已占用的每日名额', t => {
  const db = openSongDb(t);
  const store = createQueueStore(db, { getFanScope: () => alice.scope });
  db.exec(`CREATE TEMP TRIGGER fail_stat BEFORE INSERT ON song_request_statistics
    BEGIN SELECT RAISE(ABORT, 'fixture write failed'); END`);
  const input = request({ requestDay: '2026-12-11' });
  assert.throws(() => store.insertRequest(input), /fixture write failed/);
  assert.equal(store.countActive(), 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM requests').get().n, 0);
  db.exec('DROP TRIGGER fail_stat');
  store.insertRequest(input, { checkDailyCount: n => assert.equal(n, 0) });
  assert.equal(db.prepare('SELECT count(*) AS n FROM song_request_statistics').get().n, 1);
});

function legacyReceipt(db, id, scope, { status = 'waiting', songId = null, source = 'danmaku', type = null, message = '' } = {}) {
  db.prepare(`INSERT INTO queue (id, song_id, song_name, requester_uid, source, status, created_at, updated_at)
    VALUES (?, ?, '月光', '42', ?, ?, ?, ?)`).run(id, songId, source, status, localTime, localTime);
  db.prepare(`INSERT INTO requests (queue_id, song_id, song_name, artist, category_name, requester_uid, requester_name,
      source, created_at, owner_scope, stable_id, identity_type, message)
    VALUES (?, ?, '月光', '旧署名', '旧曲风', '42', '小鱼', ?, ?, ?, ?, ?, ?)`)
    .run(id, songId, source, localTime, scope, `old-${id}`, type, message);
}

test('v24 原地升级只回填能确证的活动流水，重跑保留同一覆盖起点与旧字段', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(utcTime) });
  const db = openSongDb(t, 24);
  seedLibrary(db);
  legacyReceipt(db, 1, alice.scope, { songId: 7, source: 'random:国语', type: 'open_id' });
  legacyReceipt(db, 2, bob.scope, { source: 'superchat', message: '數字點歌 7' });
  legacyReceipt(db, 3, alice.scope, { status: 'done' });
  legacyReceipt(db, 4, null);
  legacyReceipt(db, 5, '42'); // 直播间号不构成账号归属。
  legacyReceipt(db, 6, alice.scope);
  legacyReceipt(db, 7, alice.scope, { message: '點歌 123' });
  legacyReceipt(db, 8, alice.scope, { message: '数字点歌' });
  db.prepare(`INSERT INTO requests(queue_id, song_name, created_at, owner_scope, stable_id)
    VALUES (6, '月光', ?, ?, 'mixed'), (NULL, '月光', ?, ?, 'detached')`).run(localTime, bob.scope, localTime, alice.scope);
  runMigrations(db, key, steps);
  t.mock.timers.tick(60000);
  steps[24](db);
  assert.equal(runMigrations(db, key, steps).applied, 0);
  assert.equal(completeSince(db), utcTime);
  const rows = db.prepare('SELECT * FROM song_request_statistics ORDER BY stable_id').all();
  assert.deepEqual(rows.map(r => r.stable_id), ['old-1', 'old-2', 'old-7', 'old-8']);
  assert.partialDeepStrictEqual(rows[0], {
    owner_scope: alice.scope, created_at: utcTime, artist: '旧署名', category_name: '旧曲风',
    in_library: 1, tags: null, request_price: null, name_initial: null, identity_type: 'open_id',
    request_method: 'random', is_sc: null, is_host: null, legacy: 1,
  });
  assert.partialDeepStrictEqual(rows[1], {
    owner_scope: bob.scope, in_library: null, request_method: 'number', is_sc: 1, is_host: 0, identity_type: null,
  });
  assert.deepEqual(rows.slice(2).map(r => r.request_method), ['named', 'unknown']);
});

test('v25 升级后按账号和实际命中数累加，计数失败回滚，重跑迁移保留删除结果', t => {
  const db = openSongDb(t, 24);
  for (const [id, owner] of [[1, alice], [2, alice], [3, alice], [4, bob]]) legacyReceipt(db, id, owner.scope);
  runMigrations(db, key, steps.slice(0, 25));
  const since = completeSince(db);
  runMigrations(db, key, steps);

  assert.throws(() => deleteSongStatisticsRows(db, alice.scope, Array(101).fill('old-1')), { statusCode: 400 });
  const selection = ['old-1', 'old-1', 'old-2', 'old-4', 'missing'];
  assert.equal(deleteSongStatisticsRows(db, alice.scope, selection), 2);
  assert.equal(deleteSongStatisticsRows(db, alice.scope, selection), 0);
  db.exec(`CREATE TEMP TRIGGER fail_counter BEFORE UPDATE ON song_request_statistics_deletions
    BEGIN SELECT RAISE(ABORT, 'fixture counter failed'); END`);
  assert.throws(() => deleteSongStatisticsRows(db, alice.scope, ['old-3']), /fixture counter failed/);
  assert.equal(deletedCount(db, alice.scope), 2);
  db.exec('DROP TRIGGER fail_counter');
  assert.equal(deleteSongStatisticsRows(db, alice.scope, ['old-3']), 1);

  steps[24](db); // 即使重跑旧回填，仍在板上的已删流水也不应恢复。
  assert.equal(db.prepare('SELECT count(*) AS n FROM requests JOIN queue ON queue.id = requests.queue_id').get().n, 4);
  assert.deepEqual(db.prepare('SELECT stable_id FROM song_request_statistics').all().map(r => r.stable_id), ['old-4']);
  assert.equal(deletedCount(db, alice.scope), 3);
  assert.equal(deletedCount(db, bob.scope), 0);
  assert.equal(completeSince(db), since);
});

function prepareWorkspace(root, owner) {
  const parent = path.join(root, 'account-workspaces', owner.directoryKey);
  fs.mkdirSync(parent, { recursive: true });
  const workspaceDir = path.join(parent, 'data');
  prepareAccountWorkspace({ deviceDataDir: root, workspaceDir, ...owner });
  return workspaceDir;
}

test('工作区先建库再导入，只从本账号旧队列回填，清使用记录后重启不会复活', t => {
  const root = createScratchDirectory('song-stats-workspace-', t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(utcTime) });
  const source = openSongDb(t, 24, path.join(root, DB_FILE_NAMES.songDb));
  seedLibrary(source);
  legacyReceipt(source, 1, alice.scope, { songId: 7 });
  legacyReceipt(source, 2, bob.scope, { source: 'admin' });
  legacyReceipt(source, 3, alice.scope);
  source.close();
  const a = createDatabases({ dataDir: prepareWorkspace(root, alice) });
  const b = createDatabases({ dataDir: prepareWorkspace(root, bob) });
  try {
    assert.equal(a.songDb.prepare('SELECT song_id FROM requests').get().song_id, null);
    const rows = a.songDb.prepare('SELECT stable_id, owner_scope, in_library FROM song_request_statistics ORDER BY stable_id').all();
    assert.deepEqual(rows.map(r => [r.stable_id, r.owner_scope, r.in_library]), [['old-1', alice.scope, 1], ['old-3', alice.scope, null]]);
    deleteSongStatisticsRows(a.songDb, alice.scope, ['old-3']);
    clearSongLibraryData(a.songDb);
    createQueueStore(a.songDb, { getFanScope: () => alice.scope }).clearActive(utcTime);
    assert.equal(deletedCount(a.songDb, alice.scope), 1);
    t.mock.timers.tick(60000);
    const cleared = clearAllData(a.songDb, a.superChatDb, a.giftDb, a.musicDb, a.checkinDb);
    assert.equal(cleared.deletedCounts.songRequestStatistics, 1);
    assert.equal(completeSince(a.songDb), new Date().toISOString());
    const other = b.songDb.prepare('SELECT stable_id, is_host FROM song_request_statistics').all();
    assert.deepEqual(other.map(r => [r.stable_id, r.is_host]), [['old-2', 1]]);
    assert.equal(completeSince(b.songDb), utcTime);
  } finally {
    closeDatabases(a);
    closeDatabases(b);
  }
  const reopened = createDatabases({ dataDir: prepareWorkspace(root, alice) });
  try {
    assert.equal(reopened.songDb.prepare('SELECT count(*) AS n FROM song_request_statistics').get().n, 0);
    assert.equal(deletedCount(reopened.songDb, alice.scope), 0);
    assert.equal(completeSince(reopened.songDb), new Date().toISOString());
  } finally { closeDatabases(reopened); }
  const original = new DatabaseSync(path.join(root, DB_FILE_NAMES.songDb), { readOnly: true });
  try { assert.equal(original.prepare('SELECT count(*) AS n FROM requests').get().n, 3); } finally { original.close(); }
});

test('从 v25 源库导入会继承覆盖起点和本账号已离板的完整快照', t => {
  const root = createScratchDirectory('song-stats-import-', t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(utcTime) });
  const source = openSongDb(t, 25, path.join(root, DB_FILE_NAMES.songDb));
  for (const owner of [alice, bob]) {
    const store = createQueueStore(source, { getFanScope: () => owner.scope });
    store.insertRequest(request({ requestMethod: 'number' }));
    store.clearActive(utcTime);
  }
  source.close();
  t.mock.timers.tick(60000);
  const db = new DatabaseSync(path.join(prepareWorkspace(root, bob), DB_FILE_NAMES.songDb), { readOnly: true });
  try {
    const rows = db.prepare('SELECT owner_scope, legacy, request_method FROM song_request_statistics').all();
    assert.deepEqual(rows.map(r => [r.owner_scope, r.legacy, r.request_method]), [[bob.scope, 0, 'number']]);
    assert.equal(deletedCount(db, bob.scope), 0);
    assert.equal(completeSince(db), utcTime);
  } finally { db.close(); }
});

test('v26 账号工作区只导入自己的已删计数，重复启动保留仍在队列中的删除结果', t => {
  const root = createScratchDirectory('song-stats-deleted-import-', t);
  const source = openSongDb(t, 24, path.join(root, DB_FILE_NAMES.songDb));
  for (const [id, owner] of [[1, alice], [2, bob], [3, bob], [4, bob]]) legacyReceipt(source, id, owner.scope);
  runMigrations(source, key, steps);
  deleteSongStatisticsRows(source, alice.scope, ['old-1']);
  deleteSongStatisticsRows(source, bob.scope, ['old-2', 'old-3']);
  source.close();

  prepareWorkspace(root, bob);
  const databases = createDatabases({ dataDir: prepareWorkspace(root, bob) });
  try {
    const db = databases.songDb;
    const counters = db.prepare('SELECT owner_scope, deleted_count FROM song_request_statistics_deletions').all();
    assert.deepEqual(counters.map(r => [r.owner_scope, r.deleted_count]), [[bob.scope, 2]]);
    assert.deepEqual(db.prepare('SELECT stable_id FROM song_request_statistics').all().map(r => r.stable_id), ['old-4']);
    assert.equal(db.prepare('SELECT count(*) AS n FROM requests').get().n, 3);
  } finally { closeDatabases(databases); }
});
