'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { workspaceIdentity } = require('../shared/account-scope');
const { isOwnedDirectory } = require('../shared/file-retention');
const { CLOUD_SYNC_KEYS } = require('../shared/cloud-settings');
const { CLOUD_SETTINGS_ACCOUNT_KEY, CLOUD_SETTINGS_SYNC_PENDING_PREFIX } = require('./cloud-settings-sync-store');
const { CLOUD_SONG_ACCOUNT_KEY, CLOUD_SONG_SYNC_PENDING_PREFIX } = require('./cloud-song-sync-store');
const { CLOUD_BILIBILI_LOGOUT_PENDING_PREFIX } = require('./cloud-bilibili-sync-store');
const { migrateFanSongRetention } = require('./fan-song-migration');
const { migrateFanRosterObservations } = require('./fan-roster-observation-migration');
const { correctSongInitials, correctHInitials } = require('./song-initial-migration');
const { backfillSongRequestStatistics } = require('./song-request-statistics');
const { DB_FILE_NAMES } = require('./database');
const { getMigrationPlan } = require('./database-migrations');
const { assertSchemaCompatible } = require('./schema');
const { sourceUri } = require('./account-workspace-migration-sqlite');

const ROOM_OWNER = 'cloudRoomAccountKey';
const PENDING_PREFIXES = [CLOUD_SONG_SYNC_PENDING_PREFIX, CLOUD_SETTINGS_SYNC_PENDING_PREFIX, CLOUD_BILIBILI_LOGOUT_PENDING_PREFIX];
const normalizeName = name => typeof name === 'string' ? name.trim().toLowerCase() : '';

function verifiedCloudName(value, origin, streamerId) {
  let tuple;
  try { tuple = JSON.parse(value); } catch { return ''; }
  if (!Array.isArray(tuple) || tuple.length !== 3) return '';
  const [server, name, id] = tuple;
  if (server !== origin || !Number.isSafeInteger(id) || String(id) !== streamerId) return '';
  const normalized = normalizeName(name);
  return value === JSON.stringify([origin, normalized, id]) ? normalized : '';
}

function cloudAccounts(store, { origin, streamerId, accountName, legacyIdentity }) {
  const owners = new Map();
  const names = new Set();
  if (store?.tables.has('settings')) {
    for (const { key, value } of store.db.prepare(`SELECT key,value FROM legacy.settings WHERE key IN (?,?,?)`)
      .all(ROOM_OWNER, CLOUD_SONG_ACCOUNT_KEY, CLOUD_SETTINGS_ACCOUNT_KEY)) {
      const name = verifiedCloudName(value, origin, streamerId);
      if (!name) continue;
      owners.set(key, name);
      names.add(name);
    }
  }
  const oldName = legacyIdentity?.origin === origin && String(legacyIdentity.streamerId) === streamerId
    ? normalizeName(legacyIdentity.accountName) : '';
  const currentName = normalizeName(accountName) || oldName || owners.get(ROOM_OWNER)
    || owners.get(CLOUD_SETTINGS_ACCOUNT_KEY) || owners.get(CLOUD_SONG_ACCOUNT_KEY);
  if (oldName) names.add(oldName);
  if (currentName) names.add(currentName);
  const accountKey = name => JSON.stringify([origin, name, Number(streamerId)]);
  return { owners, names, keys: [...names].map(accountKey), current: currentName && accountKey(currentName) };
}

function correctImportedSongGroups({ db, sourceVersion }, songs) {
  if (sourceVersion < 18) return correctSongInitials(db, songs);
  if (sourceVersion < 22) return correctHInitials(db, songs);
  return 0;
}

function copyCloud(store, account, { owners, keys, current }, rows) {
  if (!store.tables.has('settings')) return;
  const { db, copy } = store;
  if (!Number.isSafeInteger(Number(account.streamerId)) || String(Number(account.streamerId)) !== account.streamerId) return;
  if (!current) {
    const pending = db.prepare('SELECT 1 FROM legacy.settings WHERE key GLOB ? LIMIT 1');
    if (PENDING_PREFIXES.some(prefix => pending.get(`${prefix}*`))) {
      throw new Error('The verified account name is required to resolve pending cloud snapshots.');
    }
    return;
  }
  const put = db.prepare('INSERT INTO main.settings(key,value,updated_at) VALUES (?,?,?)');
  const read = db.prepare('SELECT value,updated_at FROM legacy.settings WHERE key=?');
  function write(key, value, updated) {
    put.run(key, value, updated);
    rows.settings = (rows.settings || 0) + 1;
  }
  for (const key of owners.keys()) write(key, current, read.get(key).updated_at);
  if (owners.has(ROOM_OWNER)) copy('settings', "s.key='roomId'");
  if (owners.has(CLOUD_SETTINGS_ACCOUNT_KEY)) {
    const fields = CLOUD_SYNC_KEYS.filter(key => key !== 'roomId');
    copy('settings', `s.key IN (${fields.map(() => '?').join(',')})`, fields);
  }
  if (owners.has(CLOUD_SONG_ACCOUNT_KEY) && store.tables.has('songs')) {
    copy('song_categories', 's.id IN (SELECT category_id FROM legacy.songs)');
    copy('songs', '1');
    correctImportedSongGroups(store);
  }
  const digest = value => createHash('sha256').update(value).digest('hex');
  for (const prefix of PENDING_PREFIXES) {
    const candidates = keys.map(key => prefix + digest(key))
      .map(key => ({ key, ...read.get(key) })).filter(row => row.value !== undefined);
    if (!candidates.length) continue;
    if (prefix === CLOUD_BILIBILI_LOGOUT_PENDING_PREFIX) {
      // This is a revocation receipt, never a Cookie. Only the exact cloud key
      // may trigger a DELETE. Keep historical receipts under their original key.
      for (const row of candidates) {
        const { mutationId } = JSON.parse(row.value);
        if (typeof mutationId !== 'string' || !mutationId) throw new Error('Invalid pending Bilibili logout receipt.');
        write(row.key, JSON.stringify({ mutationId }), row.updated_at);
      }
      continue;
    }
    if (candidates.every(other => other.value === candidates[0].value)) {
      const { value, updated_at: updated } = candidates[0];
      write(prefix + digest(current), value, updated);
    } else {
      // Only an exact account key may select between distinct unacknowledged mutations.
      for (const row of candidates) write(row.key, row.value, row.updated_at);
    }
  }
}

function copyRequests(store, scope) {
  const { copy, columns, tables } = store;
  if (!columns('requests').includes('owner_scope')) return;
  const keepSong = { song_id: '(SELECT id FROM main.songs WHERE id=s.song_id)' };
  if (tables.has('queue')) {
    // Only a queue row for which every receipt names this owner has a unique owner.
    copy('queue', `EXISTS (SELECT 1 FROM legacy.requests r WHERE r.queue_id=s.id AND r.owner_scope=?)
      AND NOT EXISTS (SELECT 1 FROM legacy.requests r WHERE r.queue_id=s.id AND r.owner_scope IS NOT ?)`,
    [scope, scope], keepSong);
  }
  copy('requests', 's.owner_scope=?', [scope], {
    ...keepSong, queue_id: '(SELECT id FROM main.queue WHERE id=s.queue_id)',
  });
  copy('random_request_history', `EXISTS (SELECT 1 FROM main.requests r WHERE r.id=s.request_id
    AND r.created_at=s.created_at AND r.source=s.source AND r.song_name=s.song_name
    AND r.requester_uid=s.requester_uid AND r.requester_name=s.requester_name)`);
}

function importSongDatabase(store, account, accounts, rows) {
  const { db, copy, tables } = store;
  const { scope } = account;
  copyCloud(store, account, accounts, rows);
  copyRequests(store, scope);
  for (const table of ['song_cooldowns', 'song_request_daily_counts', 'component_scenes', 'component_output_sizes', 'danmaku_appearances']) {
    copy(table, 's.owner_scope=?', [scope]);
  }
  copy('component_canvas', `s.owner_scope=? AND s.output_scene_id IN (SELECT id FROM main.component_scenes)
    AND (s.active_scene_id IS NULL OR s.active_scene_id IN (SELECT id FROM main.component_scenes))`, [scope]);
  if (!tables.has('component_canvas') && tables.has('component_scenes')) {
    db.exec(`INSERT INTO main.component_canvas SELECT owner_scope, min(id), min(id)
      FROM main.component_scenes GROUP BY owner_scope`);
  }
  for (const table of ['fan_profiles', 'fan_roster_templates', 'fan_scopes', 'fan_suppressions', 'fan_restore_snapshots']) {
    copy(table, 's.scope=?', [scope]);
  }
  for (const table of ['fan_records', 'fan_reminder_states']) {
    copy(table, 's.scope=? AND s.profile_id IN (SELECT id FROM main.fan_profiles)', [scope]);
  }
  if (tables.has('fan_profiles') && store.sourceVersion >= 6) {
    if (store.sourceVersion < 13) migrateFanSongRetention(db);
    if (store.sourceVersion < 14) migrateFanRosterObservations(db);
  }
  if (store.sourceVersion >= 25) {
    copy('song_request_statistics', 's.owner_scope=?', [scope]);
    if (store.sourceVersion >= 26) copy('song_request_statistics_deletions', 's.owner_scope=?', [scope]);
    db.exec(`UPDATE main.song_request_statistics_meta SET complete_since =
      (SELECT complete_since FROM legacy.song_request_statistics_meta WHERE id = 1) WHERE id = 1`);
  } else if (rows.requests) {
    // 目标库的 v25 先于旧流水导入执行，此时活动队列及其归属已经核实。
    const count = backfillSongRequestStatistics(db, { imported: true });
    if (count) rows.song_request_statistics = count;
  }
}

const SOURCE_READ_ERRORS = new Set([
  'EACCES', 'EPERM', 'EBUSY', 'EAGAIN', 'EINTR', 'EMFILE', 'ENFILE',
  'ENOENT', 'EIO', 'ENODEV', 'ENXIO', 'ESTALE', 'ETIMEDOUT',
]);

// Only source snapshot and read operations belong here. Link checks and workspace errors propagate.
function readOptionalSource(read) {
  try {
    return read();
  } catch (error) {
    if (error.code === 'ERR_SQLITE_ERROR' || error.code === 'LEGACY_DATABASE_UNAVAILABLE' || SOURCE_READ_ERRORS.has(error.code)) {
      return null;
    }
    throw error;
  }
}

function isSongOwner(db, account) {
  const row = db.prepare('SELECT value FROM main.settings WHERE key = ?').get(CLOUD_SONG_ACCOUNT_KEY);
  return Boolean(verifiedCloudName(row?.value, account.origin, account.streamerId));
}

function readLegacySongRows(source, account, importedSongCount, key, targetVersion) {
  const db = new DatabaseSync(source.uri, { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema=OFF; BEGIN');
    const tables = new Set(db.prepare("SELECT name FROM main.sqlite_schema WHERE type='table'").all().map(r => r.name));
    if (!tables.size) return null;
    if (!['schema_version', 'settings', 'songs'].every(table => tables.has(table))) return 0;
    const sourceVersion = db.prepare('SELECT version FROM main.schema_version WHERE key=?').get(key)?.version;
    if (!Number.isSafeInteger(sourceVersion) || sourceVersion < 1 || sourceVersion >= 22 || sourceVersion > targetVersion) return 0;
    if (!isSongOwner(db, account)) return 0;
    const fields = db.prepare('PRAGMA main.table_info(songs)').all().map(r => r.name);
    if (!['id', 'name', 'artist', 'created_at', 'name_pinyin', 'name_initial'].every(field => fields.includes(field))) return 0;
    if (db.prepare('SELECT count(*) AS n FROM main.songs').get().n !== importedSongCount) return 0;
    const songs = db.prepare(`SELECT id, name, artist, created_at, name_initial, name_pinyin FROM main.songs
      WHERE created_at <> '' AND (? < 18 OR (name_initial IN ('G','H') AND name_pinyin IN ('G','H')))`).all(sourceVersion);
    return { sourceVersion, songs };
  } finally { db.close(); }
}

function repairMatchingSongRows(db, account, { sourceVersion, songs }) {
  if (!isSongOwner(db, account)) return 0;
  const match = db.prepare(`SELECT 1 FROM main.songs WHERE id=? AND name=? AND artist=?
    AND created_at=? AND name_initial=? AND name_pinyin=?`);
  const rows = songs.filter(s => match.get(s.id, s.name, s.artist, s.created_at, s.name_initial, s.name_pinyin));
  return correctImportedSongGroups({ db, sourceVersion }, rows);
}

// A row count completes the inspection. null leaves it pending for the next verified startup.
function repairImportedSongInitials({ deviceDataDir, workspaceDir, origin, streamerId, importedSongCount }) {
  if (!Number.isSafeInteger(importedSongCount) || importedSongCount <= 0) return 0;
  const account = workspaceIdentity(origin, streamerId);
  const root = path.resolve(deviceDataDir);
  const parent = path.join(root, 'account-workspaces');
  const target = path.join(parent, account.directoryKey, 'data');
  if (path.relative(target, path.resolve(workspaceDir)) || !isOwnedDirectory(root, target)) {
    throw new Error('Unsafe song repair workspace.');
  }
  const file = path.join(target, DB_FILE_NAMES.songDb);
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const stat = fs.lstatSync(file + suffix, { throwIfNoEntry: suffix === '' });
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('Unsafe workspace song database.');
  }

  // Startup holds the device lock and reclaims this marked staging directory after interruption.
  const stage = path.join(parent, `.legacy-import-v1-${account.directoryKey}`);
  fs.mkdirSync(stage, { mode: 0o700 });
  try {
    fs.mkdirSync(path.join(stage, '.importing-v1'));
    const db = new DatabaseSync(file);
    try {
      db.exec('PRAGMA trusted_schema=OFF');
      const { key, steps } = getMigrationPlan().find(plan => plan.name === 'songDb');
      const targetVersion = assertSchemaCompatible(db, key, steps.length);
      if (!targetVersion) throw new Error('Missing schema version in the imported workspace song database.');
      const source = readOptionalSource(() => sourceUri(path.join(root, DB_FILE_NAMES.songDb), stage));
      if (!source) return null;
      const candidates = readOptionalSource(() => readLegacySongRows(source, account, importedSongCount, key, targetVersion));
      if (candidates === null) return null;
      db.exec('PRAGMA synchronous=FULL; BEGIN');
      try {
        const changed = candidates === 0 ? 0 : repairMatchingSongRows(db, account, candidates);
        if (db.prepare('PRAGMA main.foreign_key_check').get()) throw new Error('Incomplete account workspace references.');
        if (readOptionalSource(source.assertUnchanged) === null) return null;
        db.exec('COMMIT');
        return changed;
      } finally {
        if (db.isTransaction) db.exec('ROLLBACK');
      }
    } finally { db.close(); }
  } finally {
    if (!isOwnedDirectory(root, stage)) throw new Error('Unsafe song repair staging directory.');
    fs.rmSync(stage, { recursive: true, maxRetries: 4, retryDelay: 50 });
  }
}

module.exports = { cloudAccounts, importSongDatabase, repairImportedSongInitials };
