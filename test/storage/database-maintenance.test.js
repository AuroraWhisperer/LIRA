'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const { createScratchDirectory, removeScratchDirectory } = require('../helpers/scratch-directory');
const {
  DB_FILE_NAMES,
  clearAllData,
  closeDatabases,
  createDatabases,
  getSchemaVersions,
  openSqliteDatabase,
} = require('../../src/storage/database');

test('song initial upgrade repairs only derived columns and is idempotent', () => {
  const { getMigrationPlan } = require('../../src/storage/database-migrations');
  const { runMigrations, SONG_SCHEMA } = require('../../src/storage/schema');
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(SONG_SCHEMA);
    const steps = getMigrationPlan().find(plan => plan.key === 'song_db').steps;
    runMigrations(db, 'song_db', steps.slice(0, 17));
    db.prepare(`INSERT INTO songs (id, name, name_pinyin, name_initial, is_enabled, request_price, note, created_at, updated_at)
      VALUES (7, '江南', 'M', 'M', 0, '舰长', '原备注', 'created', 'updated')`).run();
    db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)')
      .run('cloudSongSyncPending:fixture', '{"mutationId":"original","songs":[]}', 'original');
    runMigrations(db, 'song_db', steps);
    const repaired = db.prepare('SELECT * FROM songs WHERE id = 7').get();
    assert.equal(repaired.name_initial, 'J');
    assert.equal(repaired.name_pinyin, 'J');
    for (const [key, expected] of Object.entries({ id: 7, is_enabled: 0, request_price: '舰长', note: '原备注', created_at: 'created', updated_at: 'updated' })) {
      assert.equal(repaired[key], expected, key);
    }
    assert.equal(db.prepare('SELECT value FROM settings WHERE key = ?').get('cloudSongSyncPending:fixture').value,
      '{"mutationId":"original","songs":[]}');
    const writes = db.prepare('SELECT total_changes() AS count').get().count;
    steps[17](db);
    assert.equal(db.prepare('SELECT total_changes() AS count').get().count, writes);
    assert.equal(runMigrations(db, 'song_db', steps).applied, 0);
  } finally { db.close(); }
});

test('daily request counter migration preserves prior schema and counters on repeated execution', () => {
  const { getMigrationPlan } = require('../../src/storage/database-migrations');
  const { runMigrations, SONG_SCHEMA } = require('../../src/storage/schema');
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(SONG_SCHEMA);
    const steps = getMigrationPlan().find(plan => plan.key === 'song_db').steps;
    runMigrations(db, 'song_db', steps.slice(0, 18));
    runMigrations(db, 'song_db', steps);
    db.prepare('INSERT INTO song_request_daily_counts VALUES (?, ?, ?, ?, ?)')
      .run('account', '2026-11-16', 'uid', '42', 2);
    steps[18](db);
    assert.equal(runMigrations(db, 'song_db', steps).applied, 0);
    assert.equal(db.prepare('SELECT accepted_count FROM song_request_daily_counts').get().accepted_count, 2);
  } finally { db.close(); }
});

test('upgrading a workspace keeps its current custom avatar available after switching to a preset', t => {
  const { getMigrationPlan } = require('../../src/storage/database-migrations');
  const { runMigrations, SONG_SCHEMA } = require('../../src/storage/schema');
  const { createSettingsStore } = require('../../src/storage/settings-store');
  const directory = createScratchDirectory('account-avatar-upgrade-');
  const file = path.join(directory, DB_FILE_NAMES.songDb);
  let db = new DatabaseSync(file);
  t.after(() => {
    if (db.isOpen) db.close();
    removeScratchDirectory(directory);
  });
  db.exec(SONG_SCHEMA);
  const { key, steps } = getMigrationPlan().find(plan => plan.name === 'songDb');
  runMigrations(db, key, steps.slice(0, 23));
  const thumbnail = require('../fixtures/account-avatar-thumbnail.json');
  db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)').run('accountAvatar', thumbnail, 'original');
  runMigrations(db, key, steps);
  steps[23](db);
  const store = createSettingsStore(db);
  assert.equal(store.getSettings().accountAvatar, thumbnail);
  store.setSetting('accountAvatar', 'fox');
  db.close();
  db = new DatabaseSync(file);
  assert.deepEqual(createSettingsStore(db).listAccountAvatarUploads().map(upload => upload.thumbnail), [thumbnail]);
});

function createPreV1SongDatabase(filePath) {
  const db = new DatabaseSync(filePath);
  try {
    db.exec(`
      CREATE TABLE songs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        name_pinyin TEXT NOT NULL DEFAULT '',
        name_initial TEXT NOT NULL DEFAULT '#',
        artist TEXT NOT NULL DEFAULT '',
        category_id INTEGER,
        is_enabled INTEGER NOT NULL DEFAULT 1,
        note TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        song_id INTEGER,
        song_name TEXT NOT NULL,
        artist TEXT NOT NULL DEFAULT '',
        category_name TEXT NOT NULL DEFAULT '',
        requester_uid TEXT NOT NULL DEFAULT '',
        requester_name TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT 'admin',
        status TEXT NOT NULL DEFAULT 'waiting',
        is_pinned INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        queue_id INTEGER,
        song_id INTEGER,
        song_name TEXT NOT NULL,
        artist TEXT NOT NULL DEFAULT '',
        category_name TEXT NOT NULL DEFAULT '',
        requester_uid TEXT NOT NULL DEFAULT '',
        requester_name TEXT NOT NULL DEFAULT '',
        message TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT 'admin',
        created_at TEXT NOT NULL
      );
      INSERT INTO songs (
        name, name_pinyin, name_initial, artist, category_id,
        is_enabled, note, created_at, updated_at
      ) VALUES (
        'Legacy Song', 'legacy song', 'L', 'Legacy Artist', NULL,
        1, 'keep me', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
      );
      INSERT INTO queue (
        song_id, song_name, artist, requester_uid, requester_name,
        status, is_pinned, created_at, updated_at
      ) VALUES (
        1, 'Legacy Song', 'Legacy Artist', 'legacy-user', 'Legacy User',
        'waiting', 1, '2026-01-01T00:00:01.000Z', '2026-01-01T00:00:02.000Z'
      );
    `);
  } finally {
    db.close();
  }
}

function createLegacyGiftDatabase(filePath, version = 0) {
  const db = new DatabaseSync(filePath);
  try {
    db.exec(`
      CREATE TABLE gift_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        platform_id TEXT NOT NULL DEFAULT '',
        gift_id TEXT NOT NULL DEFAULT '',
        gift_name TEXT NOT NULL DEFAULT '',
        uid TEXT NOT NULL DEFAULT '',
        user_name TEXT NOT NULL DEFAULT '',
        num INTEGER NOT NULL DEFAULT 1,
        unit_price REAL NOT NULL DEFAULT 0,
        total_price REAL NOT NULL DEFAULT 0,
        coin_type TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO gift_events (
        platform_id, gift_id, gift_name, uid, user_name, num,
        unit_price, total_price, coin_type, status, created_at, updated_at
      ) VALUES (
        'legacy-event', 'gift-1', 'Legacy Gift', 'legacy-user', 'Legacy User', 2,
        10, 20, 'gold', 'active',
        '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:01.000Z'
      );
    `);
    if (version > 0) {
      db.exec(`
        ALTER TABLE gift_events ADD COLUMN cmd TEXT NOT NULL DEFAULT '';
        ALTER TABLE gift_events ADD COLUMN is_blind_box INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE gift_events ADD COLUMN blind_box_name TEXT NOT NULL DEFAULT '';
        ALTER TABLE gift_events ADD COLUMN blind_box_price REAL;
        ALTER TABLE gift_events ADD COLUMN blind_profit REAL;
        ALTER TABLE gift_events ADD COLUMN counted_in_sprint INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE gift_events ADD COLUMN raw_json TEXT NOT NULL DEFAULT '';
        CREATE INDEX idx_gift_events_platform_id ON gift_events(platform_id);
        CREATE TABLE schema_version (key TEXT PRIMARY KEY, version INTEGER NOT NULL DEFAULT 0);
      `);
      if (version === 3) {
        db.exec(`CREATE UNIQUE INDEX idx_gift_events_platform_uid ON gift_events(platform_id, uid)
          WHERE platform_id != '' AND uid != ''`);
      }
      db.prepare('INSERT INTO schema_version (key, version) VALUES (?, ?)').run('gift_db', version);
    }
  } finally {
    db.close();
  }
}

function getIndexColumns(db, indexName) {
  return db
    .prepare(`PRAGMA index_info(${indexName})`)
    .all()
    .map((row) => row.name);
}

test('createDatabases upgrades genuine pre-v1 song and gift databases idempotently', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'song-plugin-pre-v1-'));
  createPreV1SongDatabase(path.join(dataDir, DB_FILE_NAMES.songDb));
  createLegacyGiftDatabase(path.join(dataDir, DB_FILE_NAMES.giftDb));

  let databases;
  try {
    for (let startup = 0; startup < 2; startup += 1) {
      databases = createDatabases({ dataDir });

      assert.deepEqual(getSchemaVersions(databases), {
        songDb: 24,
        superChatDb: 3,
        giftDb: 27,
        musicDb: 1,
        checkinDb: 1,
        lotteryDb: 2,
      });
      assert.deepEqual(getIndexColumns(databases.songDb, 'idx_queue_status'), [
        'status',
        'is_pinned',
        'pinned_at',
        'created_at',
      ]);
      assert.deepEqual(getIndexColumns(databases.giftDb, 'idx_gift_events_sprint'), [
        'counted_in_sprint',
        'status',
        'created_at',
      ]);

      const song = databases.songDb
        .prepare(
          `
        SELECT name, artist, note, request_price, song_clip FROM songs WHERE id = 1
      `,
        )
        .get();
      assert.deepEqual(
        { ...song },
        {
          name: 'Legacy Song',
          artist: 'Legacy Artist',
          note: 'keep me',
          request_price: '',
          song_clip: '',
        },
      );
      const queue = databases.songDb
        .prepare(
          `
        SELECT song_name, requester_uid, is_pinned, pinned_at, is_live FROM queue WHERE id = 1
      `,
        )
        .get();
      assert.deepEqual(
        { ...queue },
        {
          song_name: 'Legacy Song',
          requester_uid: 'legacy-user',
          is_pinned: 1,
          is_live: 0,
          pinned_at: '2026-01-01T00:00:02.000Z',
        },
      );
      const gift = databases.giftDb
        .prepare(
          `
        SELECT gift_name, num, counted_in_sprint, detection_status,
               gift_stats_eligible, gift_stats_delivered, blind_box_id
        FROM gift_events WHERE id = 1
      `,
        )
        .get();
      assert.deepEqual(
        { ...gift },
        {
          gift_name: 'Legacy Gift',
          num: 2,
          counted_in_sprint: 0,
          detection_status: 'final',
          gift_stats_eligible: 1,
          gift_stats_delivered: 1,
          blind_box_id: null,
        },
      );

      for (const db of Object.values(databases)) {
        assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
      }

      closeDatabases(databases);
      databases = null;
    }
  } finally {
    if (databases) closeDatabases(databases);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('createDatabases closes every opened handle when initialization fails', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'song-plugin-init-failure-'));
  const songDb = new DatabaseSync(path.join(dataDir, DB_FILE_NAMES.songDb));
  songDb.exec(`
    CREATE TABLE songs (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      artist TEXT NOT NULL,
      name_initial TEXT NOT NULL DEFAULT '#',
      category_id INTEGER
    );
  `);
  songDb.close();

  const originalClose = DatabaseSync.prototype.close;
  let closeCount = 0;
  DatabaseSync.prototype.close = function closeAndCount() {
    closeCount += 1;
    return originalClose.call(this);
  };

  try {
    assert.throws(() => createDatabases({ dataDir }), /song_db migration to v3 failed/);
    assert.equal(closeCount, 6); // One read-only version check, then all five writable handles.
  } finally {
    DatabaseSync.prototype.close = originalClose;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('gift database v3 upgrades before creating indexes that depend on v4 columns', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'song-plugin-gift-v3-upgrade-'));
  createLegacyGiftDatabase(path.join(dataDir, DB_FILE_NAMES.giftDb), 3);
  let db;

  try {
    const giftDb = openSqliteDatabase(path.join(dataDir, DB_FILE_NAMES.giftDb));
    try {
      const columns = giftDb.prepare('PRAGMA table_info(gift_events)').all().map((column) => column.name);
      assert.equal(columns.includes('detection_status'), false);
      assert.equal(columns.includes('remote_final_cursor'), false);
      assert.equal(giftDb.prepare("SELECT 1 FROM sqlite_master WHERE name = 'gift_retention_state'").get(), undefined);
    } finally {
      giftDb.close();
    }

    for (let startup = 0; startup < 2; startup += 1) {
      db = createDatabases({ dataDir });
      const indexes = new Set(
        db.giftDb
          .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
          .all()
          .map((row) => row.name),
      );
      assert.equal(indexes.has('idx_gift_events_detection_pending'), true);
      assert.equal(indexes.has('idx_gift_events_gift_stats_delivery'), true);
      assert.equal(db.giftDb.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
      closeDatabases(db);
      db = null;
    }
  } finally {
    if (db) closeDatabases(db);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('gift database v3 identity migration remains intact after later migrations', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'song-plugin-gift-v3-'));
  createLegacyGiftDatabase(path.join(dataDir, DB_FILE_NAMES.giftDb), 2);
  let db;

  try {
    const createdAt = '2026-01-02T00:00:00.000Z';
    const giftDb = openSqliteDatabase(path.join(dataDir, DB_FILE_NAMES.giftDb));
    try {
      const insert = giftDb.prepare(`
        INSERT INTO gift_events (
          platform_id, cmd, gift_id, gift_name, uid, user_name,
          num, unit_price, total_price, counted_in_sprint,
          status, created_at, updated_at
        ) VALUES (?, 'SEND_GIFT', '1', 'Rose', ?, ?, ?, ?, ?, 1, 'active', ?, ?)
      `);
      insert.run('duplicate-platform', '42', 'Alice', 1, 1, 1, createdAt, createdAt);
      insert.run('duplicate-platform', '42', 'Alice Renamed', 5, 1, 5, createdAt, createdAt);
      insert.run('duplicate-platform', '43', 'Bob', 1, 1, 1, createdAt, createdAt);
    } finally {
      giftDb.close();
    }

    for (let startup = 0; startup < 2; startup += 1) {
      db = createDatabases({ dataDir });
      const rows = db.giftDb
        .prepare(
          `
        SELECT * FROM gift_events WHERE platform_id = ? ORDER BY uid
      `,
        )
        .all('duplicate-platform');
      assert.equal(rows.length, 2);
      assert.equal(rows[0].uid, '42');
      assert.equal(rows[0].user_name, 'Alice Renamed');
      assert.equal(rows[0].num, 5);
      assert.equal(rows[0].total_price, 5);
      assert.equal(rows[1].uid, '43');
      assert.throws(() => insertDuplicateGift(db.giftDb, createdAt), /UNIQUE constraint failed/);
      closeDatabases(db);
      db = null;
    }
  } finally {
    if (db) closeDatabases(db);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

function insertDuplicateGift(giftDb, createdAt) {
  giftDb
    .prepare(
      `
    INSERT INTO gift_events (
      platform_id, cmd, gift_id, gift_name, uid, user_name,
      num, unit_price, total_price, status, created_at, updated_at
    ) VALUES ('duplicate-platform', 'SEND_GIFT', '1', 'Rose', '42', 'Alice',
      1, 1, 1, 'active', ?, ?)
  `,
    )
    .run(createdAt, createdAt);
}

function createLegacySuperChatTable(dataDir, rows) {
  const songDb = new DatabaseSync(path.join(dataDir, DB_FILE_NAMES.songDb));
  try {
    songDb.exec(`
      CREATE TABLE super_chats (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        platform_id TEXT, uid TEXT, user_name TEXT, price REAL, message TEXT,
        requester_guard_level INTEGER, requester_medal_name TEXT, requester_medal_level INTEGER,
        status TEXT, source TEXT, created_at TEXT, updated_at TEXT
      );
    `);
    const insert = songDb.prepare(`
      INSERT INTO super_chats (
        platform_id, uid, user_name, price, message, requester_guard_level,
        requester_medal_name, requester_medal_level, status, source, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const row of rows) {
      insert.run(
        row.platformId ?? '',
        row.uid ?? '',
        row.userName ?? '',
        row.price ?? 0,
        row.message ?? '',
        row.guardLevel ?? 0,
        row.medalName ?? '',
        row.medalLevel ?? 0,
        row.status ?? '',
        row.source ?? '',
        row.createdAt ?? '',
        row.updatedAt ?? '',
      );
    }
  } finally {
    songDb.close();
  }
}

function hasLegacySuperChatTable(databases) {
  return Boolean(
    databases.songDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'super_chats'").get(),
  );
}

function readSuperChats(databases) {
  return databases.superChatDb
    .prepare(
      `SELECT platform_id, uid, user_name, price, message, requester_guard_level,
              requester_medal_name, requester_medal_level, status, source, created_at, updated_at
       FROM super_chats ORDER BY id`,
    )
    .all()
    .map((row) => ({ ...row }));
}

const LEGACY_SC_TIME = '2026-01-02T03:04:05.000Z';

test('locked legacy SuperChat cleanup retries each untimed source row once across startup', (t) => {
  const { migrateLegacySuperChatsToDedicatedDatabase: migrate } = require('../../src/storage/database-migrations');
  const dataDir = createScratchDirectory('legacy-sc-untimed-', t);
  let databases = createDatabases({ dataDir });
  try {
    databases.superChatDb.prepare(`INSERT INTO super_chats (uid, message, created_at, updated_at)
      VALUES ('7', 'same', ?, ?)`).run(LEGACY_SC_TIME, LEGACY_SC_TIME);
    databases.songDb.exec(`CREATE TABLE super_chats(id INTEGER PRIMARY KEY, uid TEXT, message TEXT, updated_at TEXT)`);
    const insert = databases.songDb.prepare("INSERT INTO super_chats VALUES (?, '7', 'same', ?)");
    insert.run(1, LEGACY_SC_TIME);
    insert.run(2, LEGACY_SC_TIME);
    const lock = databases.songDb.prepare('SELECT * FROM super_chats').iterate();
    lock.next();
    try {
      migrate(databases.songDb, databases.superChatDb);
      assert.equal(databases.songDb.prepare('SELECT COUNT(*) AS n FROM super_chats').get().n, 2);
    } finally {
      lock.return();
    }
    const savedTimes = () => databases.superChatDb.prepare(
      'SELECT id, created_at, updated_at FROM super_chats ORDER BY id',
    ).all();
    const rows = savedTimes();
    assert.equal(rows.length, 3);
    assert.equal(rows[0].created_at, LEGACY_SC_TIME);
    for (const row of rows.slice(1)) {
      assert.ok(Number.isFinite(Date.parse(row.created_at)));
      assert.equal(row.updated_at, LEGACY_SC_TIME);
    }
    closeDatabases(databases);
    databases = createDatabases({ dataDir });
    assert.deepEqual(savedTimes(), rows);
    assert.equal(hasLegacySuperChatTable(databases), false);
  } finally {
    closeDatabases(databases);
  }
});

test('locked legacy SC cleanup cannot restore a timed no-ID message after the user deletes it', t => {
  const { migrateLegacySuperChatsToDedicatedDatabase: migrate } = require('../../src/storage/database-migrations');
  const { createSuperChatStore } = require('../../src/storage/superchat-store');
  const dir = createScratchDirectory('legacy-sc-deleted-', t);
  const db = createDatabases({ dataDir: dir });
  try {
    createLegacySuperChatTable(dir, [
      { uid: '7', message: 'same', createdAt: LEGACY_SC_TIME },
      { uid: '7', message: 'same', createdAt: LEGACY_SC_TIME },
      { uid: '8', platformId: 'sc-8', createdAt: LEGACY_SC_TIME },
    ]);
    const store = createSuperChatStore(db.superChatDb);
    const lock = db.songDb.prepare('SELECT id FROM super_chats').iterate();
    lock.next();
    try { migrate(db.songDb, db.superChatDb); } finally { lock.return(); }
    assert.equal(hasLegacySuperChatTable(db), true);
    const rows = store.listActive();
    assert.equal(rows.length, 2);
    for (const row of rows) store.setStatus(row.id, 'deleted', LEGACY_SC_TIME);
    migrate(db.songDb, db.superChatDb);
    assert.equal(store.listActive().length, 0);
    assert.equal(hasLegacySuperChatTable(db), false);
    assert.equal(db.superChatDb.prepare("SELECT 1 FROM sqlite_master WHERE name='legacy_super_chat_copies'").get(), undefined);
  } finally { closeDatabases(db); }
});

test('a timed SC content match can retire its source while another target writer holds the lock', t => {
  const { migrateLegacySuperChatsToDedicatedDatabase: migrate } = require('../../src/storage/database-migrations');
  const dir = createScratchDirectory('legacy-sc-matched-', t);
  const db = createDatabases({ dataDir: dir });
  const writer = new DatabaseSync(path.join(dir, DB_FILE_NAMES.superChatDb));
  try {
    db.superChatDb.prepare('INSERT INTO super_chats (message, created_at, updated_at) VALUES (?, ?, ?)')
      .run('already here', LEGACY_SC_TIME, LEGACY_SC_TIME);
    createLegacySuperChatTable(dir, [{ message: 'already here', createdAt: LEGACY_SC_TIME }]);
    writer.exec('BEGIN IMMEDIATE');
    const sourceCursor = db.songDb.prepare('SELECT id FROM super_chats').iterate();
    sourceCursor.next();
    try {
      assert.throws(() => migrate(db.songDb, db.superChatDb), error => (error.errcode & 0xff) === 5);
      assert.equal(hasLegacySuperChatTable(db), true);
    } finally { sourceCursor.return(); }
    migrate(db.songDb, db.superChatDb);
    assert.equal(hasLegacySuperChatTable(db), false);
    assert.equal(readSuperChats(db).length, 1);
  } finally {
    writer.close();
    closeDatabases(db);
  }
});

test('a stale WAL source cannot recopy SuperChats or consume the next table’s row IDs', (t) => {
  const { migrateLegacySuperChatsToDedicatedDatabase: migrate } = require('../../src/storage/database-migrations');
  const dir = createScratchDirectory('legacy-sc-snapshot-', t);
  const db = createDatabases({ dataDir: dir });
  const other = new DatabaseSync(path.join(dir, DB_FILE_NAMES.songDb));
  try {
    const schema = 'CREATE TABLE super_chats(id INTEGER PRIMARY KEY, message TEXT)';
    db.songDb.exec(`${schema}; INSERT INTO super_chats (message) VALUES ('original'), ('original')`);
    const cursor = db.songDb.prepare('SELECT id FROM super_chats').iterate();
    cursor.next();
    try {
      migrate(other, db.superChatDb);
      migrate(db.songDb, db.superChatDb);
    } finally { cursor.return(); }
    other.exec(`${schema}; INSERT INTO super_chats (message) VALUES ('next'), ('next')`);
    migrate(other, db.superChatDb);
    assert.deepEqual(readSuperChats(db).map(r => r.message), ['original', 'original', 'next', 'next']);
  } finally {
    other.close();
    closeDatabases(db);
  }
});

test('an interrupted source can replay its receipts read-only after another source finishes', (t) => {
  const { migrateLegacySuperChatsToDedicatedDatabase: migrate } = require('../../src/storage/database-migrations');
  const dir = createScratchDirectory('legacy-sc-origins-', t);
  const db = createDatabases({ dataDir: dir });
  const writer = new DatabaseSync(path.join(dir, DB_FILE_NAMES.superChatDb));
  try {
    const schema = 'CREATE TABLE super_chats(id INTEGER PRIMARY KEY, message TEXT)';
    db.songDb.exec(`${schema}; INSERT INTO super_chats (message) VALUES ('first'), ('first')`);
    const cursor = db.songDb.prepare('SELECT id FROM super_chats').iterate();
    cursor.next();
    try { migrate(db.songDb, db.superChatDb); } finally { cursor.return(); }

    db.songDb.exec(`ALTER TABLE super_chats RENAME TO interrupted;
      ${schema}; INSERT INTO super_chats (message) VALUES ('other')`);
    migrate(db.songDb, db.superChatDb);
    db.songDb.exec('ALTER TABLE interrupted RENAME TO super_chats');
    writer.exec('BEGIN IMMEDIATE');
    try { migrate(db.songDb, db.superChatDb); } finally { writer.exec('ROLLBACK'); }
    assert.equal(hasLegacySuperChatTable(db), false);
    migrate(db.songDb, db.superChatDb);
    assert.deepEqual(readSuperChats(db).map(row => row.message), ['first', 'first', 'other']);
  } finally {
    writer.close();
    closeDatabases(db);
  }
});

test('a legacy SC with a platform ID remains retractable beside its no-ID twin in either order', (t) => {
  const { createSuperChatStore } = require('../../src/storage/superchat-store');
  for (const ids of [['', 'sc-7'], ['sc-7', '']]) {
    const dir = createScratchDirectory('legacy-sc-identity-', t);
    createLegacySuperChatTable(dir, ids.map(platformId => ({
      platformId, uid: '7', price: 30, message: 'same', createdAt: LEGACY_SC_TIME,
    })));
    const db = createDatabases({ dataDir: dir });
    try {
      assert.deepEqual(readSuperChats(db).map(row => row.platform_id).sort(), ['', 'sc-7']);
      createSuperChatStore(db.superChatDb).markDeletedByPlatformIds(['sc-7']);
      assert.deepEqual(readSuperChats(db).map(row => row.platform_id), ['']);
    } finally {
      closeDatabases(db);
    }
  }
});

test('legacy SuperChats retain different amounts without platform IDs in either order and on retry', () => {
  for (const prices of [[30, 50], [50, 30]]) {
    const dataDir = createScratchDirectory('legacy-sc-amounts-');
    let databases;
    const rows = [...prices, prices[0]].map((price) => ({
      uid: '3', message: 'same-second message', price, createdAt: LEGACY_SC_TIME,
    }));
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        createLegacySuperChatTable(dataDir, rows);
        databases = createDatabases({ dataDir });
        assert.equal(hasLegacySuperChatTable(databases), false);
        assert.deepEqual(readSuperChats(databases).map((row) => row.price).sort((a, b) => a - b), [30, 50]);
        closeDatabases(databases);
        databases = null;
      }
    } finally {
      if (databases) closeDatabases(databases);
      removeScratchDirectory(dataDir);
    }
  }
});

test('legacy song-database SuperChats move once, deduplicate and drop the old table', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lira-legacy-sc-'));
  let databases = createDatabases({ dataDir });
  try {
    databases.superChatDb
      .prepare(
        `INSERT INTO super_chats (platform_id, uid, user_name, price, message, created_at, updated_at)
         VALUES ('sc-existing', '1', 'Existing', 50, 'already moved', ?, ?)`,
      )
      .run(LEGACY_SC_TIME, LEGACY_SC_TIME);
    closeDatabases(databases);
    databases = null;
    createLegacySuperChatTable(dataDir, [
      {
        platformId: 'sc-existing',
        uid: '1',
        userName: 'Existing',
        price: 50,
        message: 'duplicate of moved row',
        createdAt: LEGACY_SC_TIME,
      },
      {
        platformId: ' sc-1 ',
        uid: '2',
        userName: ' Viewer ',
        price: 30,
        message: ' hello ',
        guardLevel: 2,
        medalName: 'Medal',
        medalLevel: 7,
        status: 'deleted',
        source: 'manual',
        createdAt: LEGACY_SC_TIME,
        updatedAt: '2026-01-02T03:05:00.000Z',
      },
      { platformId: 'sc-1', uid: '2', message: 'same platform id', createdAt: LEGACY_SC_TIME },
      { uid: '3', message: 'no platform id', price: 40, guardLevel: 9, medalLevel: -1, createdAt: LEGACY_SC_TIME },
      { uid: '3', message: 'no platform id', price: 40, createdAt: LEGACY_SC_TIME },
    ]);

    for (let startup = 0; startup < 2; startup += 1) {
      databases = createDatabases({ dataDir });
      assert.equal(hasLegacySuperChatTable(databases), false);
      assert.deepEqual(readSuperChats(databases), [
        {
          platform_id: 'sc-existing',
          uid: '1',
          user_name: 'Existing',
          price: 50,
          message: 'already moved',
          requester_guard_level: 0,
          requester_medal_name: '',
          requester_medal_level: 0,
          status: 'active',
          source: 'superchat',
          created_at: LEGACY_SC_TIME,
          updated_at: LEGACY_SC_TIME,
        },
        {
          platform_id: '',
          uid: '3',
          user_name: '观众',
          price: 40,
          message: 'no platform id',
          requester_guard_level: 0,
          requester_medal_name: '',
          requester_medal_level: 0,
          status: 'active',
          source: 'superchat',
          created_at: LEGACY_SC_TIME,
          updated_at: LEGACY_SC_TIME,
        },
      ]);
      assert.deepEqual(
        databases.superChatDb.prepare('SELECT * FROM super_chat_receipts').all().map((row) => ({ ...row })),
        [{ platform_id: 'sc-1' }],
      );
      closeDatabases(databases);
      databases = null;
    }
  } finally {
    if (databases) closeDatabases(databases);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('a failed legacy SuperChat copy rolls back and keeps the old table for the next startup', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lira-legacy-sc-failure-'));
  let databases = createDatabases({ dataDir });
  try {
    databases.superChatDb.exec(`
      CREATE TRIGGER fail_legacy_copy BEFORE INSERT ON super_chats
      WHEN NEW.platform_id = 'sc-fail'
      BEGIN SELECT RAISE(ABORT, 'legacy copy failure'); END;
    `);
    closeDatabases(databases);
    databases = null;
    createLegacySuperChatTable(dataDir, [
      { platformId: 'sc-removed', uid: '3', status: 'deleted', message: 'receipt must also roll back', createdAt: LEGACY_SC_TIME },
      { uid: '4', message: 'untimed copy must also roll back' },
      { platformId: 'sc-before', uid: '1', message: 'copied before failure', createdAt: LEGACY_SC_TIME },
      { platformId: 'sc-fail', uid: '2', message: 'fails', createdAt: LEGACY_SC_TIME },
    ]);

    assert.throws(() => createDatabases({ dataDir }), /legacy copy failure/);

    const superChatDb = new DatabaseSync(path.join(dataDir, DB_FILE_NAMES.superChatDb));
    try {
      assert.equal(superChatDb.prepare('SELECT COUNT(*) AS count FROM super_chats').get().count, 0);
      assert.equal(superChatDb.prepare('SELECT COUNT(*) AS count FROM super_chat_receipts').get().count, 0);
      superChatDb.exec('DROP TRIGGER fail_legacy_copy');
    } finally {
      superChatDb.close();
    }
    const songDb = new DatabaseSync(path.join(dataDir, DB_FILE_NAMES.songDb));
    try {
      assert.equal(songDb.prepare('SELECT COUNT(*) AS count FROM super_chats').get().count, 4);
    } finally {
      songDb.close();
    }

    databases = createDatabases({ dataDir });
    assert.equal(hasLegacySuperChatTable(databases), false);
    assert.deepEqual(
      databases.superChatDb.prepare('SELECT * FROM super_chat_receipts').all().map((row) => ({ ...row })),
      [{ platform_id: 'sc-removed' }],
    );
    assert.deepEqual(
      readSuperChats(databases).map((row) => row.platform_id),
      ['', 'sc-before', 'sc-fail'],
    );
  } finally {
    if (databases) closeDatabases(databases);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
