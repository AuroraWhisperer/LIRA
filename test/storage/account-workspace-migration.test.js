'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { Readable } = require('node:stream');
const { buffer } = require('node:stream/consumers');
const test = require('node:test');
const { createScratchDirectory } = require('../helpers/scratch-directory');
const { DB_FILE_NAMES, createDatabases, closeDatabases } = require('../../src/storage/database');
const { createSongStore } = require('../../src/storage/song-store');
const { createQueueStore } = require('../../src/storage/queue-store');
const { createPlaybackStore } = require('../../src/storage/playback-store');
const { createCloudBilibiliSyncStore } = require('../../src/storage/cloud-bilibili-sync-store');
const { createSceneStore } = require('../../src/storage/scene-store');
const { createSceneCapabilityCodec } = require('../../src/scenes/scene-capability-codec');
const { createSceneBrowserSourceCodec } = require('../../src/scenes/scene-browser-source-codec');
const { webFileReferences } = require('../../src/server/component-web-references');
const { createComponentWebLibrary } = require('../../src/server/component-web-library');
const { createComponentLibraryTransfer } = require('../../src/server/component-library-transfer');
const { createRequestBudgetStore } = require('../../src/storage/dynamic-lottery-budget-store');
const { createDynamicLotteryStore } = require('../../src/storage/dynamic-lottery-store');
const { createRemoteGiftSourceKey } = require('../../src/electron/remote-gift-recovery-rules');
const { createOvertimeService } = require('../../src/overtime');
const { createOvertimeStore } = require('../../src/storage/overtime-store');
const { createGiftProjectionService } = require('../../src/bilibili/gift');
const { createGiftProjectionStore } = require('../../src/storage/gift-projection-store');
const { createGiftSource, makeProcessedGiftEvent } = require('../helpers/processed-gift-fixture');
const { lotteryAccountScope } = require('../../src/electron/dynamic-lottery-auth-store');
const { prepareAccountWorkspace, prepareAccountWorkspaceDevice, isAccountWorkspaceReady } = require('../../src/storage/account-workspace-migration');

const origin = 'https://legacy.example';
const alice = { origin, streamerId: 41, accountName: 'alice' };
const bob = { origin, streamerId: 42, accountName: 'bob' };
const hash = text => createHash('sha256').update(text).digest('hex');
const scope = account => JSON.stringify([account.origin, String(account.streamerId)]);
const cloudKey = account => JSON.stringify([account.origin, account.accountName, account.streamerId]);
const pendingKey = (kind, account) => `cloud${kind}SyncPending:${hash(cloudKey(account))}`;
const sceneSecretCodec = {
  isAvailable: () => true,
  encrypt: text => Buffer.from(text).toString('base64'),
  decrypt: text => Buffer.from(text, 'base64').toString(),
};
const codec = createSceneCapabilityCodec(sceneSecretCodec);

function workspace(deviceDataDir, account) {
  const parent = path.join(deviceDataDir, 'account-workspaces', hash(scope(account)));
  fs.mkdirSync(parent, { recursive: true });
  return path.join(parent, 'data');
}

function fixture(t) {
  const root = createScratchDirectory('account-workspace-import-', t);
  const source = createDatabases({ dataDir: root });
  const prepare = (account, legacyIdentity = alice) => prepareAccountWorkspace({
    deviceDataDir: root, workspaceDir: workspace(root, account), ...account, legacyIdentity, sceneSecretCodec, webFileReferences,
  });
  function read(account, visit, name = 'songDb') {
    const db = new DatabaseSync(path.join(workspace(root, account), DB_FILE_NAMES[name]), { readOnly: true });
    try { return visit(db); } finally { db.close(); }
  }
  return { root, source, prepare, read };
}

function upload(root, contents) {
  const name = `${randomUUID()}.png`;
  fs.mkdirSync(path.join(root, 'scene-text-images'), { recursive: true });
  fs.writeFileSync(path.join(root, 'scene-text-images', name), contents);
  return `/scene-text-images/${name}`;
}

function saveScene(db, account, image, caption) {
  const id = randomUUID();
  const issued = codec.issue(scope(account), id, 1);
  const document = { schemaVersion: 1, id, title: 'Fixture', canvas: { width: 800, height: 600 },
    items: [{ type: 'text-box', appearance: { config: { nodes: [
      { type: 'image', name: 'upload', src: image }, { type: 'text', text: caption },
    ] } } }] };
  const store = createSceneStore(db);
  store.create({ scope: scope(account), document, capability: issued.capability });
  store.bindCanvas(scope(account), id);
  return { id, token: issued.token, document };
}

test('two verified accounts recover only their own rows, usable capability and referenced upload from a WAL snapshot', t => {
  const { root, source, prepare, read } = fixture(t);
  try {
    const a = upload(root, 'alice attachment');
    const b = upload(root, 'bob attachment');
    const unused = upload(root, 'unreferenced');
    const sceneA = saveScene(source.songDb, alice, a, b);
    const sceneB = saveScene(source.songDb, bob, b, unused);
    const published = upload(root, 'published only');
    const document = structuredClone(sceneA.document);
    document.items[0].appearance.config.nodes[0].src = published;
    source.songDb.prepare(`UPDATE component_scenes SET published_json=?, published_version=3,
      published_shared_ids='["output-layer"]' WHERE id=?`).run(JSON.stringify(document), sceneA.id);
    for (const account of [alice, bob]) {
      source.songDb.prepare('INSERT INTO danmaku_appearances(owner_scope,config_json) VALUES (?,?)')
        .run(scope(account), JSON.stringify({ label: account.accountName }));
      source.songDb.prepare("INSERT INTO component_output_sizes VALUES (?, 'queue', 800, 500)").run(scope(account));
    }
    fs.mkdirSync(path.join(root, 'browser'));
    fs.writeFileSync(path.join(root, 'browser', 'Cookies'), 'other account login');
    const originals = [DB_FILE_NAMES.songDb, `${DB_FILE_NAMES.songDb}-wal`, `${DB_FILE_NAMES.songDb}-shm`];
    const fingerprints = () => originals.map(name => hash(fs.readFileSync(path.join(root, name))));
    const before = fingerprints();
    prepareAccountWorkspaceDevice({ deviceDataDir: root });
    for (const [account, scene, allowed] of [[bob, sceneB, [b]], [alice, sceneA, [a, published]]]) {
      assert.equal(prepare(account).status, 'prepared');
      read(account, db => {
        const store = createSceneStore(db);
        const restored = store.get(scope(account), scene.id);
        assert.equal(codec.decode(scope(account), scene.id, restored.capability), scene.token);
        assert.equal(store.getCanvas(scope(account)).outputId, scene.id);
        assert.equal(db.prepare('SELECT count(*) AS n FROM component_scenes').get().n, 1);
        assert.equal(db.prepare('SELECT owner_scope FROM danmaku_appearances').get().owner_scope, scope(account));
        assert.equal(db.prepare('SELECT owner_scope FROM component_output_sizes').get().owner_scope, scope(account));
        if (account === alice) {
          assert.equal(restored.publishedVersion, 3);
          assert.deepEqual(restored.publishedSharedIds, ['output-layer']);
        }
      });
      const target = workspace(root, account);
      assert.deepEqual(fs.readdirSync(path.join(target, 'scene-text-images')).sort(), allowed.map(src => path.basename(src)).sort());
      for (const src of allowed) assert.deepEqual(fs.readFileSync(path.join(target, src)), fs.readFileSync(path.join(root, src)));
      assert.equal(fs.existsSync(path.join(target, 'browser')), false);
    }
    assert.deepEqual(fingerprints(), before);
  } finally { closeDatabases(source); }
});

test('cloud baselines and pending mutations follow independent ownership, shared queue rows stay in the original', t => {
  const { root, source, prepare, read } = fixture(t);
  const logout = createCloudBilibiliSyncStore(source.songDb).captureLogout(cloudKey(alice));
  const write = source.songDb.prepare("INSERT INTO settings(key,value,updated_at) VALUES (?,?,'then')");
  for (const [key, value] of Object.entries({
    cloudRoomAccountKey: cloudKey(bob), cloudSettingsAccountKey: cloudKey(bob), cloudSongAccountKey: cloudKey(alice),
    roomId: '345', queueLimit: '42', openingTitle: 'unscoped',
    [pendingKey('Song', bob)]: '{"mutationId":"b-songs","songs":[]}',
    [pendingKey('Settings', alice)]: '{"mutationId":"a-settings","values":{"queueLimit":"30"}}',
  })) write.run(key, value);
  source.songDb.exec(`INSERT INTO song_categories(id,name,created_at,updated_at) VALUES (27,'A category','s','s');
    INSERT INTO songs(id,name,category_id,created_at,updated_at) VALUES (90,'A song',27,'s','s');
    INSERT INTO queue(id,song_id,song_name,created_at,updated_at) VALUES (3,90,'unattributed','s','s'),(4,90,'attributed','s','s');
    INSERT INTO requests(queue_id,song_id,song_name,created_at) VALUES (3,90,'unattributed','s')`);
  source.songDb.exec(`UPDATE schema_version SET version=21 WHERE key='song_db';
    UPDATE songs SET name='哈罗', name_pinyin='G', name_initial='G' WHERE id=90`);
  source.songDb.prepare(`INSERT INTO requests(id,queue_id,song_id,song_name,created_at,owner_scope,stable_id)
    VALUES (80,4,90,'attributed','s',?,'unchanged')`).run(scope(bob));
  closeDatabases(source);
  prepare(bob);
  prepare(alice);
  read(bob, db => {
    const value = key => db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value;
    assert.equal(value('roomId'), '345');
    assert.equal(value('queueLimit'), '42');
    assert.equal(value('openingTitle'), undefined);
    assert.equal(JSON.parse(value(pendingKey('Song', bob))).mutationId, 'b-songs');
    assert.equal(value(pendingKey('Settings', alice)), undefined);
    assert.equal(createCloudBilibiliSyncStore(db).readLogout(cloudKey(alice)), null);
    assert.equal(db.prepare('SELECT count(*) AS n FROM songs').get().n, 0);
    assert.deepEqual(db.prepare('SELECT id FROM queue').all().map(r => r.id), [4]);
    const row = db.prepare('SELECT * FROM requests').get();
    assert.equal(row.stable_id, 'unchanged');
    assert.equal(row.song_id, null);
    assert.equal(row.queue_id, 4);
  });
  read(alice, db => {
    const song = db.prepare('SELECT * FROM songs WHERE id=90').get();
    assert.equal(song.category_id, 27);
    assert.equal(song.name_initial, 'H');
    assert.equal(song.name_pinyin, 'H');
    assert.equal(song.updated_at, 's');
    assert.equal(db.prepare('SELECT name FROM song_categories WHERE id=27').get().name, 'A category');
    assert.equal(db.prepare('SELECT count(*) AS n FROM queue').get().n, 0);
    assert.equal(db.prepare("SELECT value FROM settings WHERE key='roomId'").get(), undefined);
    assert.equal(JSON.parse(db.prepare('SELECT value FROM settings WHERE key=?').get(pendingKey('Settings', alice)).value).mutationId, 'a-settings');
    assert.equal(createCloudBilibiliSyncStore(db).readLogout(cloudKey(alice)).mutationId, logout.mutationId);
  });
  const original = new DatabaseSync(path.join(root, DB_FILE_NAMES.songDb), { readOnly: true });
  try { assert.equal(original.prepare('SELECT count(*) AS n FROM queue').get().n, 2); } finally { original.close(); }
});

test('an exclusive request resumes with its original song and queue IDs while ambiguous playback stays in the device root', t => {
  const { root, source, prepare, read } = fixture(t);
  const at = '2026-11-29T03:00:00Z';
  source.songDb.prepare('INSERT INTO settings VALUES (?,?,?)').run('cloudSongAccountKey', cloudKey(alice), at);
  source.songDb.exec(`INSERT INTO song_categories(id,name,created_at,updated_at) VALUES (7,'ballad','s','s');
    INSERT INTO songs(id,name,category_id,created_at,updated_at) VALUES (23,'Encore',7,'s','s')`);
  const queue = source.songDb.prepare('INSERT INTO queue(id,song_id,song_name,created_at,updated_at) VALUES (?,23,?,?,?)');
  const receipt = source.songDb.prepare('INSERT INTO requests(queue_id,song_id,song_name,owner_scope,created_at,message) VALUES (?,23,?,?,?,?)');
  for (const [id, title, scopes] of [
    [8, 'Encore', [scope(alice)]], [9, 'Mixed', [scope(alice), scope(bob)]],
    [10, 'Partly identified', [scope(alice), null]], [11, 'No receipt', []],
  ]) {
    queue.run(id, title, at, at);
    for (const owner of scopes) receipt.run(id, title, owner, at, 'audience request');
  }
  const playback = createPlaybackStore(source.musicDb);
  const request = { title: 'Encore', source: 'qq', id: '23', songRequestKey: JSON.stringify(['8', at]) };
  const local = { title: 'Private rehearsal', source: 'local', id: 'private', filePath: path.join(root, 'private.ogg') };
  fs.writeFileSync(local.filePath, 'unattributed audio');
  playback.saveQueueState({ normalQueue: [request, local] });
  const playlist = playback.createPlaylist({ name: 'Rehearsal' });
  playback.addPlaylistTracks(playlist.id, [request, local]);
  playback.recordPlay(local);
  closeDatabases(source);

  for (const account of [bob, alice]) {
    prepare(account);
    read(account, db => {
      const player = createPlaybackStore(db);
      assert.equal(player.getQueueState(), null);
      assert.deepEqual(player.listPlaylists(), []);
      assert.deepEqual(player.listHistory(), []);
    }, 'musicDb');
    assert.equal(fs.existsSync(path.join(workspace(root, account), 'private.ogg')), false);
  }
  read(bob, db => assert.deepEqual(createQueueStore(db).listActive(), []));
  // Use the normal writable runtime connection, including its startup migrations.
  const runtime = createDatabases({ dataDir: workspace(root, alice) });
  try {
    const song = createSongStore(runtime.songDb).findByName('Encore');
    const requests = createQueueStore(runtime.songDb);
    assert.equal(song.id, 23);
    assert.equal(song.category_name, 'ballad');
    assert.deepEqual(requests.listActive().map(row => [row.id, row.song_id, row.request_message]), [[8, song.id, 'audience request']]);
    assert.equal(requests.completeNext(at), true);
    assert.equal(requests.countActive(), 0);
  } finally { closeDatabases(runtime); }

  const original = new DatabaseSync(path.join(root, DB_FILE_NAMES.musicDb), { readOnly: true });
  try {
    const player = createPlaybackStore(original);
    assert.equal(player.listPlaylists()[0].trackCount, 2);
    assert.equal(player.getQueueState().payload.normalQueue[1].filePath, local.filePath);
  } finally { original.close(); }
  assert.equal(fs.readFileSync(local.filePath, 'utf8'), 'unattributed audio');
});

test('a terminated import publishes nothing, resumes once, and preserves subsequent workspace edits', t => {
  const { root, source, prepare, read } = fixture(t);
  const image = upload(root, 'owned');
  const scene = saveScene(source.songDb, alice, image, 'fixture');
  closeDatabases(source);
  const target = workspace(root, alice);
  fs.mkdirSync(target);
  const options = { deviceDataDir: root, workspaceDir: target, ...alice };
  const existing = path.join(target, 'existing-user-file');
  fs.writeFileSync(existing, 'keep');
  assert.throws(() => prepare(alice), /empty account workspace/);
  assert.equal(fs.readFileSync(existing, 'utf8'), 'keep');
  fs.unlinkSync(existing);
  const script = `
    const fs = require('node:fs');
    const options = JSON.parse(process.argv[2]);
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (to === options.workspaceDir) process.exit(73);
      return rename(from, to);
    };
    require(process.argv[1]).prepareAccountWorkspace(options);`;
  const child = spawnSync(process.execPath, ['-e', script, require.resolve('../../src/storage/account-workspace-migration'), JSON.stringify(options)],
    { encoding: 'utf8', windowsHide: true });
  assert.equal(child.status, 73, child.stderr);
  assert.equal(fs.existsSync(target), false);
  assert.equal(isAccountWorkspaceReady(root, target, alice), false);
  assert.equal(prepare(alice).status, 'prepared');
  assert.equal(isAccountWorkspaceReady(root, target, alice), true);
  assert.equal(isAccountWorkspaceReady(root, target, bob), false);
  read(alice, db => assert.equal(createSceneStore(db).get(scope(alice), scene.id).document.id, scene.id));
  const db = new DatabaseSync(path.join(target, DB_FILE_NAMES.songDb));
  try { db.prepare('UPDATE component_scenes SET revision=20 WHERE id=?').run(scene.id); } finally { db.close(); }
  fs.unlinkSync(path.join(target, image));
  assert.equal(prepare(alice).status, 'already-prepared');
  assert.equal(fs.existsSync(path.join(target, image)), false);
  read(alice, db => assert.equal(createSceneStore(db).get(scope(alice), scene.id).revision, 20));
  assert.deepEqual(fs.readdirSync(path.join(root, 'account-workspaces')), [hash(scope(alice))]);
  assert.throws(() => prepareAccountWorkspace({ ...options, ...bob }));
  fs.writeFileSync(path.join(target, '.legacy-import-v1.json'), '{');
  assert.equal(isAccountWorkspaceReady(root, target, alice), false);
});

test('a linked attachment rolls back the whole import and can be retried after repair', t => {
  const { root, source, prepare } = fixture(t);
  const image = upload(root, 'old account');
  saveScene(source.songDb, alice, image, 'fixture');
  closeDatabases(source);
  assert.throws(() => prepareAccountWorkspace({ deviceDataDir: root, workspaceDir: workspace(root, alice), ...alice,
    sceneSecretCodec: { isAvailable: () => false } }), { code: 'SCENE_SOURCE_UNAVAILABLE' });
  assert.equal(fs.existsSync(workspace(root, alice)), false);
  const original = path.join(root, image);
  const other = path.join(root, 'unrelated-private-file');
  fs.renameSync(original, other);
  fs.linkSync(other, original);
  assert.throws(() => prepare(alice), /unsafe/i);
  assert.equal(fs.existsSync(workspace(root, alice)), false);
  assert.equal(fs.readFileSync(other, 'utf8'), 'old account');
  fs.unlinkSync(original);
  fs.writeFileSync(original, 'restored owned image');
  prepare(alice);
  assert.equal(fs.readFileSync(path.join(workspace(root, alice), image), 'utf8'), 'restored owned image');
});

test('sealed HTML, nested dependencies and selected members of a mixed style package retain their URLs', t => {
  const { root, source, prepare, read } = fixture(t);
  const webPack = randomUUID();
  const mediaPack = randomUUID();
  const unclaimedPack = randomUUID();
  const lib = path.join(root, 'component-library');
  const web = path.join(lib, webPack, 'web');
  fs.mkdirSync(path.join(web, 'ui'), { recursive: true });
  fs.mkdirSync(path.join(lib, mediaPack));
  fs.writeFileSync(path.join(web, 'index.html'), '<link rel="stylesheet" href="ui/custom.css"><!-- private.png -->');
  fs.writeFileSync(path.join(web, 'ui', 'custom.css'), 'p {background:url(../own.png)}');
  fs.writeFileSync(path.join(web, 'own.png'), 'used');
  fs.writeFileSync(path.join(web, 'private.png'), 'unreferenced');
  function style(bytes) {
    const basename = `${hash(bytes)}.png`;
    fs.writeFileSync(path.join(lib, mediaPack, basename), bytes);
    const id = randomUUID();
    return { type: 'queue', id, config: { mediaStyle: { id, src: `/component-media/${mediaPack}/${basename}` } } };
  }
  const owned = style('known');
  const unrelated = style('other private upload');
  fs.mkdirSync(path.join(lib, unclaimedPack));
  fs.writeFileSync(path.join(lib, unclaimedPack, 'original.png'), 'old private pack');
  const browser = { type: 'browser', id: randomUUID(), config: { url: `/component-web/${webPack}/index.html`, viewportWidth: 800, viewportHeight: 600 } };
  fs.writeFileSync(path.join(lib, 'index.json'), JSON.stringify({ version: 1, packages: [
    { id: unclaimedPack, styles: [{ type: 'queue', id: randomUUID() }] },
    { id: webPack, styles: [browser] }, { id: mediaPack, name: 'Unscoped private label', packageId: 'mixed', styles: [unrelated,
      { ...owned, config: { ...owned.config, title: 'unscoped edit' } }] },
  ] }));
  const document = { id: randomUUID(), items: [browser, owned].map(item => ({
    type: item.type, id: randomUUID(), appearance: { config: item.config },
  })) };
  const sealed = createSceneBrowserSourceCodec(sceneSecretCodec).encode(document, scope(alice));
  createSceneStore(source.songDb).create({ scope: scope(alice), document: sealed, capability: codec.issue(scope(alice), document.id, 1).capability });
  closeDatabases(source);
  prepare(alice);
  const output = path.join(workspace(root, alice), 'component-library');
  assert.deepEqual(fs.readdirSync(path.join(output, webPack, 'web')).sort(), ['index.html', 'own.png', 'ui']);
  assert.deepEqual(fs.readdirSync(path.join(output, mediaPack)).sort(), [path.basename(owned.config.mediaStyle.src), 'package.json'].sort());
  const pack = JSON.parse(fs.readFileSync(path.join(output, 'index.json'), 'utf8')).packages.find(p => p.id === mediaPack);
  assert.deepEqual(pack.styles.map(s => s.id), [owned.id]);
  assert.equal(pack.styles[0].config.title, undefined);
  assert.notEqual(pack.name, 'Unscoped private label');
  assert.equal(fs.existsSync(path.join(output, unclaimedPack)), false);
  assert.equal(fs.readFileSync(path.join(lib, unclaimedPack, 'original.png'), 'utf8'), 'old private pack');
  assert.equal(fs.existsSync(path.join(lib, 'index.backup.json')), false);
  read(alice, db => assert.deepEqual(createSceneStore(db).get(scope(alice), document.id).document, sealed));
});

test('origin-bound gift, lottery and fan records preserve the linked rows of the verified partition', t => {
  const { source, prepare, read } = fixture(t);
  const otherServer = { ...alice, origin: 'https://other.example' };
  for (const [i, account] of [alice, otherServer].entries()) {
    const id = i + 10;
    const giftKey = createRemoteGiftSourceKey(account.origin, account);
    source.giftDb.prepare("INSERT INTO gift_sources(id,source_key,created_at,updated_at) VALUES (?,?, 's','s')").run(id, giftKey);
    source.giftDb.prepare(`INSERT INTO gift_wishes(id,source_id,period,gift_id,gift_name,gift_category,target,created_at)
      VALUES (?,?,'long','g','gift','fixture',7,'s')`).run(`wish${id}`, id);
    const lotteryKey = lotteryAccountScope(account.origin, String(account.streamerId));
    source.lotteryDb.prepare(`INSERT INTO lottery_tasks(id,streamer_id,owner_uid,dynamic_id,target_json,rules_json,status,created_at_ms,updated_at_ms)
      VALUES (?,?,'u','d','{}','{}','paused',1,1)`).run(`task${id}`, lotteryKey);
    source.lotteryDb.prepare(`INSERT INTO lottery_scans(id,task_id,session_epoch,status,source_state_json,started_at_ms,updated_at_ms)
      VALUES (?,?,1,'paused','{}',1,1)`).run(`scan${id}`, `task${id}`);
    source.lotteryDb.prepare(`INSERT INTO lottery_evidence(scan_id,source,record_id,uid,created_at_ms) VALUES (?,'r','1',?,1)`)
      .run(`scan${id}`, `uid${id}`);
    source.songDb.prepare(`INSERT INTO fan_profiles(id,scope,data,updated_at) VALUES (?,?,'{}','s')`).run(`p${id}`, scope(account));
    source.songDb.prepare(`INSERT INTO fan_records(id,scope,profile_id,kind,occurred_at,data,original) VALUES (?,?,?,'note','s','{}','{}')`)
      .run(`r${id}`, scope(account), `p${id}`);
  }
  closeDatabases(source);
  prepare(otherServer, alice);
  read(otherServer, db => assert.deepEqual(db.prepare('SELECT profile_id FROM fan_records').all().map(r => r.profile_id), ['p11']));
  read(otherServer, db => assert.deepEqual(db.prepare('SELECT source_id FROM gift_wishes').all().map(r => r.source_id), [11]), 'giftDb');
  read(otherServer, db => assert.deepEqual(db.prepare('SELECT uid FROM lottery_evidence').all().map(r => r.uid), ['uid11']), 'lotteryDb');
});

test('first workspace import excludes legacy overtime eligibility while current gifts still recover on restart', t => {
  const { root, source, prepare } = fixture(t);
  const sourceId = createGiftSource(source.giftDb, createRemoteGiftSourceKey(alice.origin, alice));
  const rule = { giftId: 'guard-3', giftName: '舰长', mode: 'fixed', fixedSeconds: 30, enabled: true };
  function receive(db, service, cursor) {
    const projection = createGiftProjectionService({ store: createGiftProjectionStore(db), settings: () => ({}) },
      { getOvertimeEpoch: service.getCurrentEpoch });
    try {
      projection.importProcessedEvent(makeProcessedGiftEvent({ giftId: '10003', giftName: '舰长' },
        { eventId: `event-${cursor}`, cursor }), sourceId);
    } finally { projection.dispose(); }
  }
  const open = db => createOvertimeService({ store: createOvertimeStore(db) });
  const enable = service => { service.replaceRules([rule]); service.act('enable'); };
  try {
    const legacy = open(source.giftDb);
    try {
      enable(legacy);
      receive(source.giftDb, legacy, 1);
      const { id } = source.giftDb.prepare('SELECT id FROM gift_events').get();
      legacy.finalizeGift({ giftEventId: id });
      assert.equal(legacy.getSnapshot().effectiveRemainingMs, 30_000);
    } finally { legacy.dispose(); }
  } finally { closeDatabases(source); }

  prepare(alice);
  const db = new DatabaseSync(path.join(workspace(root, alice), DB_FILE_NAMES.giftDb));
  let service = open(db);
  try {
    enable(service);
    service.dispose();
    service = open(db);
    assert.equal(db.prepare('SELECT count(*) AS count FROM gift_events').get().count, 1);
    assert.equal(service.getSnapshot().effectiveRemainingMs, 0);
    receive(db, service, 2);
    service.dispose();
    service = open(db);
    assert.equal(service.getSnapshot().effectiveRemainingMs, 30_000);
    assert.equal(db.prepare('SELECT count(*) AS count FROM overtime_settlements').get().count, 1);
  } finally { service.dispose(); db.close(); }
});

test('an already imported HTML style can be backed up and restored after metadata repair', async t => {
  const { root, source, prepare } = fixture(t);
  const allow = () => {};
  const extraReference = fs.existsSync(path.join(root, DB_FILE_NAMES.songDb.toUpperCase())) ? '<img src="LOGO.svg">' : '';
  const html = `<html><body><img src="logo.svg">${extraReference}</body></html>`;
  const image = '<svg xmlns="http://www.w3.org/2000/svg"/>';
  const pack = await createComponentWebLibrary(root).add([
    { path: 'index.html', stream: Readable.from([html]) }, { path: 'logo.svg', stream: Readable.from([image]) }],
    { entry: 'index.html', type: 'background', name: 'local fixture' }, allow);
  const id = randomUUID();
  createSceneStore(source.songDb).create({ scope: scope(alice), document: {
    id, items: [{ type: 'browser', appearance: { config: pack.styles[0].config } }],
  }, capability: codec.issue(scope(alice), id, 1).capability });
  closeDatabases(source);
  prepare(alice);
  const dataDir = workspace(root, alice);
  const library = path.join(dataDir, 'component-library');
  function editJson(file, edit) {
    const object = JSON.parse(fs.readFileSync(file, 'utf8'));
    edit(object);
    fs.writeFileSync(file, JSON.stringify(object));
  }
  const dropMetadata = entry => {
    assert.equal(entry.bytes, Buffer.byteLength(html + image));
    assert.ok(Number.isFinite(entry.createdAt));
    delete entry.bytes;
    delete entry.createdAt;
  };
  editJson(path.join(dataDir, '.legacy-import-v1.json'), marker => { delete marker.stylePackageMetadata; });
  editJson(path.join(library, pack.id, 'package.json'), dropMetadata);
  editJson(path.join(library, 'index.json'), index => dropMetadata(index.packages[0]));
  const residue = path.join(library, pack.id, `${randomUUID()}.tmp`);
  fs.writeFileSync(residue, '{"interrupted":');
  const rename = fs.renameSync;
  const interrupted = t.mock.method(fs, 'renameSync', (from, to) => {
    if (from === residue) throw new Error('interrupted after index repair');
    return rename(from, to);
  });
  assert.throws(() => prepare(alice), /interrupted after index repair/);
  interrupted.mock.restore();
  prepare(alice);
  const scenes = { captureBackup: () => ({ documents: [], binding: 'fixture', scopeKey: scope(alice), assertCurrent: allow }), restoreBackup: allow };
  const backup = createComponentLibraryTransfer({ dataDir, scenes }).backup(allow);
  const destination = createComponentLibraryTransfer({ dataDir: createScratchDirectory('restored-style-', t), scenes });
  const preview = await destination.inspect(Readable.from([await buffer(backup)]), allow);
  assert.equal(preview.bytes, Buffer.byteLength(html + image));
  assert.equal((await destination.restore(preview.id, allow)).packages, 1);

  // The store keeps removed index entries after reclaiming their directories.
  const { createComponentStyleStore } = require('../../src/storage/component-style-store');
  const { createComponentLibraryMaintenance } = require('../../src/server/component-library-maintenance');
  const store = createComponentStyleStore(dataDir);
  store.removePack(pack.id);
  const workspaceDb = new DatabaseSync(path.join(dataDir, DB_FILE_NAMES.songDb));
  try {
    workspaceDb.exec('DELETE FROM component_scenes');
    workspaceDb.prepare("INSERT INTO settings(key,value,updated_at) VALUES (?,?,'s')").run(pendingKey('Song', alice),
      JSON.stringify({ mutationId: 'fixture', songs: [{ note: pack.styles[0].config.url }] }));
  } finally { workspaceDb.close(); }
  const maintenance = createComponentLibraryMaintenance({ dataDir, visitReferences: () => {} });
  assert.ok(maintenance.cleanup([pack.id], allow).freedBytes > 0);
  editJson(path.join(library, 'index.json'), index => dropMetadata(index.packages[0]));
  editJson(path.join(dataDir, '.legacy-import-v1.json'), marker => { delete marker.stylePackageMetadata; });
  assert.equal(prepare(alice).status, 'already-prepared');
  assert.equal(fs.existsSync(path.join(library, pack.id)), false);
});

test('device lottery budget reconciles existing counters and holds once across account switches and restarts', t => {
  const { root, source, prepare } = fixture(t);
  const key = account => lotteryAccountScope(account.origin, String(account.streamerId));
  const reserve = (budget, account, nowMs) => budget.reserve({ scope: key(account), kind: 'fixture', nowMs });
  const legacy = createRequestBudgetStore(source.lotteryDb);
  reserve(legacy, alice, 1000);
  // A later clock correction must not resurrect a hold cleared in the working copy.
  legacy.setHold({ scope: key(alice), reason: 'VERIFICATION_REQUIRED', nowMs: 9000 });
  closeDatabases(source);
  prepare(alice);
  const interim = createDatabases({ dataDir: workspace(root, alice) });
  try {
    const budget = createRequestBudgetStore(interim.lotteryDb);
    budget.clearHold({ scope: key(alice), nowMs: 1100 });
    reserve(budget, alice, 1200);
    budget.setHold({ scope: '*', reason: 'RATE_LIMIT_COOLDOWN', nowMs: 1300, untilMs: 6000 });
  } finally { closeDatabases(interim); }
  prepare(bob);
  function withBudget(account, check) {
    const db = createDatabases({ dataDir: workspace(root, account), deviceDataDir: root });
    try { check(createDynamicLotteryStore(db.lotteryDb, db.lotteryBudgetDb).requestBudget, db.lotteryBudgetDb); } finally { closeDatabases(db); }
  }
  withBudget(bob, (budget, db) => {
    assert.equal(reserve(budget, bob, 3000).waitUntilMs, 6000);
    assert.deepEqual(JSON.parse(db.prepare("SELECT request_times_json FROM lottery_request_budget WHERE scope_key='local'").get().request_times_json), [1000, 1200]);
    assert.equal(budget.get({ scope: key(alice), nowMs: 6000 }).requestCount, 2);
    assert.equal(reserve(budget, bob, 6100).allowed, true);
    budget.setHold({ scope: '*', reason: 'RATE_LIMIT_REPEATED', nowMs: 6200 });
  });
  withBudget(alice, budget => {
    assert.equal(reserve(budget, alice, 8000).holdReason, 'RATE_LIMIT_REPEATED');
    budget.clearHold({ scope: '*', nowMs: 8100 });
    assert.equal(reserve(budget, alice, 8200).allowed, true);
  });
  withBudget(bob, budget => assert.equal(budget.get({ scope: key(bob), nowMs: 8300 }).requestCount, 1));
});

test('opaque pending work remains retryable until the verified name resolves its digest', t => {
  const { root, source, prepare, read } = fixture(t);
  const mutation = { mutationId: 'retained-empty-snapshot', songs: [] };
  source.songDb.prepare("INSERT INTO settings VALUES (?,?,'s')").run(pendingKey('Song', bob), JSON.stringify(mutation));
  closeDatabases(source);
  assert.throws(() => prepare({ ...bob, accountName: undefined }), /verified account name/);
  assert.equal(fs.existsSync(workspace(root, bob)), false);
  prepare(bob);
  read(bob, db => assert.deepEqual(JSON.parse(db.prepare('SELECT value FROM settings WHERE key=?').get(pendingKey('Song', bob)).value), mutation));
});

test('a pre-canvas legacy scene upgrades in the target with its original ID and capability', t => {
  const root = createScratchDirectory('account-workspace-old-schema-', t);
  const { SONG_TABLE_SCHEMA, runMigrations, getSchemaVersion } = require('../../src/storage/schema');
  const { getMigrationPlan } = require('../../src/storage/database-migrations');
  const original = path.join(root, DB_FILE_NAMES.songDb);
  const source = new DatabaseSync(original);
  const id = randomUUID();
  const issued = codec.issue(scope(alice), id, 1);
  try {
    const plan = getMigrationPlan().find(item => item.name === 'songDb');
    source.exec(SONG_TABLE_SCHEMA);
    runMigrations(source, plan.key, plan.steps.slice(0, 8));
    source.prepare(`INSERT INTO component_scenes(id,owner_scope,draft_json,capability_version,capability_hash,capability_encrypted)
      VALUES (?,?,?,1,?,?)`).run(id, scope(alice), JSON.stringify({ id, items: [] }), issued.capability.hash, issued.capability.encrypted);
  } finally { source.close(); }
  const target = workspace(root, alice);
  prepareAccountWorkspace({ deviceDataDir: root, workspaceDir: target, ...alice });
  const db = new DatabaseSync(path.join(target, DB_FILE_NAMES.songDb), { readOnly: true });
  try {
    const store = createSceneStore(db);
    assert.equal(store.getCanvas(scope(alice)).activeSceneId, id);
    assert.equal(codec.decode(scope(alice), id, store.get(scope(alice), id).capability), issued.token);
  } finally { db.close(); }
  const legacy = new DatabaseSync(original, { readOnly: true });
  try { assert.equal(getSchemaVersion(legacy, 'song_db'), 8); } finally { legacy.close(); }
});

function withWorkspaceSongs(directory, visit) {
  const db = new DatabaseSync(path.join(directory, DB_FILE_NAMES.songDb));
  try { return visit(db); } finally { db.close(); }
}

function restorePreSongRepairMarker(directory) {
  const marker = path.join(directory, '.legacy-import-v1.json');
  const completed = JSON.parse(fs.readFileSync(marker, 'utf8'));
  assert.equal(completed.songInitialsVersion, 1);
  delete completed.songInitialsVersion;
  fs.writeFileSync(marker, JSON.stringify(completed));
  return marker;
}

test('a completed v21 import repairs only the original song groups, then honours later regrouping', t => {
  const { root, source, prepare, read } = fixture(t);
  try {
    source.songDb.prepare("INSERT INTO settings(key,value,updated_at) VALUES ('cloudSongAccountKey',?,'before')").run(cloudKey(alice));
    source.songDb.exec("UPDATE schema_version SET version=21 WHERE key='song_db'");
    const add = source.songDb.prepare(`INSERT INTO songs(id,name,name_initial,name_pinyin,artist,created_at,updated_at)
      VALUES (?,?,'G','G','歌手','original','original')`);
    for (const [id, name] of [[51, '哈罗'], [52, '哈密'], [53, '哈利'], [54, '哈尼'], [55, '哈欠'], [56, '光'], [57, '哈哈']]) {
      add.run(id, name);
    }
    const original = path.join(root, DB_FILE_NAMES.songDb);
    const fingerprints = () => ['', '-wal', '-shm'].map(suffix => hash(fs.readFileSync(original + suffix)));
    const before = fingerprints();
    const target = workspace(root, alice);
    prepare(alice);
    const marker = restorePreSongRepairMarker(target);

    // Recreate the old import, then make the changes a user could have saved since.
    withWorkspaceSongs(target, db => db.exec(`UPDATE songs SET name_initial='G', name_pinyin='G';
      UPDATE songs SET note='自定义', tags='现场', request_price='30', updated_at='edited' WHERE id=51;
      UPDATE songs SET name_pinyin='Z' WHERE id=52;
      DELETE FROM songs WHERE id=53;
      UPDATE songs SET created_at='replacement' WHERE id=54;
      UPDATE songs SET artist='另一位歌手' WHERE id=55;
      UPDATE songs SET name='哈罗现场' WHERE id=57;
      INSERT INTO songs(id,name,artist,name_initial,name_pinyin,created_at,updated_at)
        VALUES (90,'哈罗','翻唱','G','G','new','new')`));

    assert.equal(prepare(alice).status, 'already-prepared');
    assert.equal(JSON.parse(fs.readFileSync(marker, 'utf8')).songInitialsVersion, 1);
    read(alice, db => {
      const groups = db.prepare('SELECT id,name_initial,name_pinyin FROM songs ORDER BY id').all();
      assert.deepEqual(groups.map(r => [r.id, r.name_initial, r.name_pinyin]), [
        [51, 'H', 'H'], [52, 'G', 'Z'], [54, 'G', 'G'], [55, 'G', 'G'], [56, 'G', 'G'], [57, 'G', 'G'], [90, 'G', 'G'],
      ]);
      const row = db.prepare('SELECT note,tags,request_price,created_at,updated_at FROM songs WHERE id=51').get();
      assert.deepEqual([row.note, row.tags, row.request_price, row.created_at, row.updated_at], ['自定义', '现场', '30', 'original', 'edited']);
    });
    withWorkspaceSongs(target, db => db.exec("UPDATE songs SET name_initial='G', name_pinyin='G' WHERE id=51"));
    prepare(alice);
    read(alice, db => assert.equal(db.prepare('SELECT name_initial FROM songs WHERE id=51').get().name_initial, 'G'));
    assert.deepEqual(fingerprints(), before);
  } finally { closeDatabases(source); }
});

test('completed song repair requires a known legacy version, matching account baselines and imported count', t => {
  const { repairImportedSongInitials } = require('../../src/storage/account-workspace-migration-songs');
  const { root, source, prepare, read } = fixture(t);
  try {
    const setOwner = source.songDb.prepare("INSERT OR REPLACE INTO settings(key,value,updated_at) VALUES ('cloudSongAccountKey',?,'then')");
    const setVersion = source.songDb.prepare("INSERT OR REPLACE INTO schema_version(key,version) VALUES ('song_db',?)");
    setOwner.run(cloudKey(alice));
    setVersion.run(21);
    source.songDb.exec(`INSERT INTO songs(id,name,name_initial,name_pinyin,created_at,updated_at)
      VALUES (1,'哈罗','G','G','s','s'), (2,'江南','M','M','s','s')`);
    const { rows } = prepare(alice);
    const target = workspace(root, alice);
    withWorkspaceSongs(target, db => db.exec("UPDATE songs SET name_initial='G', name_pinyin='G' WHERE id=1"));
    const repair = count => repairImportedSongInitials({ deviceDataDir: root, workspaceDir: target, ...alice, importedSongCount: count });
    assert.equal(repair(undefined), 0);
    assert.equal(repair(rows.songs + 1), 0);
    setOwner.run(cloudKey(bob));
    assert.equal(repair(rows.songs), 0);
    setOwner.run(cloudKey(alice));
    withWorkspaceSongs(target, db => db.exec("DELETE FROM settings WHERE key='cloudSongAccountKey'"));
    assert.equal(repair(rows.songs), 0);
    withWorkspaceSongs(target, db => db.prepare(`INSERT INTO settings(key,value,updated_at)
      VALUES ('cloudSongAccountKey',?,'later')`).run(cloudKey({ ...alice, accountName: 'renamed' })));
    source.songDb.exec("DELETE FROM schema_version WHERE key='song_db'");
    assert.equal(repair(rows.songs), 0);
    setVersion.run(22);
    assert.equal(repair(rows.songs), 0);
    setVersion.run(21);
    assert.equal(repair(rows.songs), 1);
    read(alice, db => assert.equal(db.prepare('SELECT name_initial FROM songs WHERE id=2').get().name_initial, 'M'));
    setVersion.run(17);
    assert.equal(repair(rows.songs), 1);
    read(alice, db => assert.equal(db.prepare('SELECT name_initial FROM songs WHERE id=2').get().name_initial, 'J'));
    assert.equal(repair(rows.songs), 0);
  } finally { closeDatabases(source); }
});

test('a failed completed-song repair rolls back both groups and retries with the old marker', t => {
  const { SONG_TABLE_SCHEMA, runMigrations } = require('../../src/storage/schema');
  const { getMigrationPlan } = require('../../src/storage/database-migrations');
  const root = createScratchDirectory('completed-song-repair-', t);
  const original = path.join(root, DB_FILE_NAMES.songDb);
  const legacy = new DatabaseSync(original);
  try {
    const { key, steps } = getMigrationPlan().find(p => p.name === 'songDb');
    legacy.exec(SONG_TABLE_SCHEMA);
    runMigrations(legacy, key, steps.slice(0, 21));
    legacy.prepare("INSERT INTO settings(key,value,updated_at) VALUES ('cloudSongAccountKey',?,'s')").run(cloudKey(alice));
    legacy.exec(`INSERT INTO songs(id,name,name_initial,name_pinyin,created_at,updated_at)
      VALUES (1,'哈罗','G','H','s','s'), (2,'哈密','H','G','s','s')`);
  } finally { legacy.close(); }
  const before = hash(fs.readFileSync(original));
  const target = workspace(root, alice);
  const prepare = () => prepareAccountWorkspace({ deviceDataDir: root, workspaceDir: target, ...alice });
  prepare();
  const marker = restorePreSongRepairMarker(target);
  const corrected = () => withWorkspaceSongs(target, db =>
    db.prepare("SELECT count(*) AS n FROM songs WHERE name_initial='H' AND name_pinyin='H'").get().n);
  withWorkspaceSongs(target, db => db.exec(`UPDATE songs SET name_initial='G' WHERE id=1;
    UPDATE songs SET name_pinyin='G' WHERE id=2;
    CREATE TRIGGER reject_second_group BEFORE UPDATE OF name_initial ON songs
    WHEN EXISTS (SELECT 1 FROM songs WHERE name_initial='H' AND name_pinyin='H')
    BEGIN SELECT RAISE(ABORT, 'fixture group write failed'); END`));
  assert.throws(prepare, /fixture group write failed/);
  assert.equal(corrected(), 0);
  assert.equal(JSON.parse(fs.readFileSync(marker, 'utf8')).songInitialsVersion, undefined);
  withWorkspaceSongs(target, db => db.exec('DROP TRIGGER reject_second_group'));
  prepare();
  assert.equal(corrected(), 2);
  assert.equal(JSON.parse(fs.readFileSync(marker, 'utf8')).songInitialsVersion, 1);
  assert.equal(hash(fs.readFileSync(original)), before);
});

function completedSongRepairFixture(t) {
  const { root, source, prepare, read } = fixture(t);
  try {
    source.songDb.prepare("INSERT INTO settings(key,value,updated_at) VALUES ('cloudSongAccountKey',?,'s')").run(cloudKey(alice));
    source.songDb.exec(`UPDATE schema_version SET version=21 WHERE key='song_db';
      INSERT INTO songs(id,name,name_initial,name_pinyin,created_at,updated_at) VALUES (71,'哈罗','G','G','s','s')`);
  } finally { closeDatabases(source); }
  prepare(alice);
  const target = workspace(root, alice);
  const marker = restorePreSongRepairMarker(target);
  withWorkspaceSongs(target, db => db.exec("UPDATE songs SET name_initial='G', name_pinyin='G' WHERE id=71"));
  return {
    root, target, original: path.join(root, DB_FILE_NAMES.songDb), prepare: () => prepare(alice),
    group: () => read(alice, db => db.prepare('SELECT name_initial FROM songs WHERE id=71').get().name_initial),
    repairVersion: () => JSON.parse(fs.readFileSync(marker, 'utf8')).songInitialsVersion,
  };
}

test('a completed workspace opens with a corrupt legacy song database and repairs after the same source returns', t => {
  const { root, target, original, prepare, group, repairVersion } = completedSongRepairFixture(t);
  const originalBytes = fs.readFileSync(original);
  fs.writeFileSync(original, Buffer.alloc(4096, 0x58));
  assert.equal(prepare().status, 'already-prepared');
  assert.equal(isAccountWorkspaceReady(root, target, alice), true);
  assert.equal(repairVersion(), undefined);
  assert.equal(group(), 'G');
  fs.unlinkSync(original);
  assert.equal(prepare().status, 'already-prepared');
  assert.equal(repairVersion(), undefined);
  fs.writeFileSync(original, originalBytes);
  assert.equal(prepare().status, 'already-prepared');
  assert.equal(group(), 'H');
  assert.equal(repairVersion(), 1);
  assert.deepEqual(fs.readFileSync(original), originalBytes);
});

test('linked song databases and a corrupt workspace propagate errors during completed-song repair', t => {
  const { root, target, original, prepare, repairVersion } = completedSongRepairFixture(t);
  const workspaceFile = path.join(target, DB_FILE_NAMES.songDb);
  const link = path.join(root, 'fixture-hardlink.db');
  for (const file of [original, workspaceFile]) {
    fs.linkSync(file, link);
    try { assert.throws(prepare, /unsafe/i); } finally { fs.unlinkSync(link); }
  }
  fs.writeFileSync(workspaceFile, Buffer.alloc(4096, 0x58));
  assert.throws(prepare, { code: 'ERR_SQLITE_ERROR', errcode: 26 });
  assert.equal(repairVersion(), undefined);
});

test('losing access to the legacy source before commit defers and rolls back the song repair', t => {
  const { original, prepare, group, repairVersion } = completedSongRepairFixture(t);
  const lstat = fs.lstatSync;
  let sourceChecks = 0;
  const access = t.mock.method(fs, 'lstatSync', (file, options) => {
    if (file === original && ++sourceChecks === 2) {
      throw Object.assign(new Error('fixture source unavailable'), { code: 'EACCES' });
    }
    return lstat(file, options);
  });
  try {
    assert.equal(prepare().status, 'already-prepared');
  } finally { access.mock.restore(); }
  assert.equal(repairVersion(), undefined);
  assert.equal(group(), 'G');
  prepare();
  assert.equal(group(), 'H');
  assert.equal(repairVersion(), 1);
});
