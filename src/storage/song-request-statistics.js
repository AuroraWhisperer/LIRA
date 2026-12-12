'use strict';

const { isSongRequestCommand } = require('../bilibili/danmaku/command-text');
const { NUMBERED_SONG_PREFIX } = require('../bilibili/numbered-song-request');
const { normalizeSongStatisticsSelection } = require('../music/song-statistics-filters');
const { workspaceIdentity } = require('../shared/account-scope');
const { toSimplifiedChinese } = require('../shared/chinese-text');
const { cleanText, getInitial, now, timestampToIso } = require('../shared/utils');

const INSERT_STATISTIC = `INSERT INTO main.song_request_statistics (
  owner_scope, stable_id, created_at, song_name, artist, category_name, tags, request_price,
  in_library, name_initial, requester_uid, requester_name, identity_type, request_method, is_sc, is_host, legacy
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
const LEGACY_CHANNELS = new Map([
  ['admin', { isHost: 1, isSc: 0 }],
  ['danmaku', { isHost: 0, isSc: 0 }],
  ['history', { isHost: 0, isSc: 0 }],
  ['superchat', { isHost: 0, isSc: 1 }],
]);

function legacyTimestamp(value) {
  // 旧流水的无时区日期按北京时间解释，保留已有的 UTC 或偏移量。
  const text = cleanText(value).replace(/^(\d{4}-\d\d-\d\d) /, '$1T');
  return timestampToIso(/^\d{4}-\d\d-\d\dT[\d:.]+$/.test(text) ? `${text}+08:00` : text);
}

function verifiedIdentityType(type, uid) {
  if (type === 'open_id' && uid.trim()) return type;
  if (type === 'uid' && /^[1-9]\d{0,24}$/.test(uid)) return type;
  return null;
}

// 在入队事务内，使用刚写入 requests 的稳定标识。
function recordSongRequestStatistic(db, scope, stableId, input) {
  const song = input.songId == null ? null : db.prepare(`SELECT s.name, s.artist, s.tags,
    s.request_price, s.name_initial, COALESCE(c.name, '') AS category_name
    FROM songs s LEFT JOIN song_categories c ON c.id = s.category_id WHERE s.id = ?`).get(input.songId);
  db.prepare(INSERT_STATISTIC).run(
    scope, stableId, new Date(input.acceptedAt ?? Date.now()).toISOString(), song?.name ?? input.songName,
    song?.artist ?? input.artist, song?.category_name ?? input.categoryName, song?.tags ?? '', song?.request_price ?? '',
    song ? 1 : 0, song?.name_initial ?? getInitial(input.songName), input.requesterUid, input.requesterName,
    verifiedIdentityType(input.identityType, input.requesterUid), input.requestMethod ?? 'unknown',
    input.isSc == null ? null : Number(input.isSc), Number(input.isHost ?? false), 0,
  );
}

function deleteSongStatisticsRows(db, scope, stableIds) {
  if (!scope) return 0;
  const ids = normalizeSongStatisticsSelection(stableIds);
  db.exec('BEGIN IMMEDIATE');
  try {
    const deleted = Number(db.prepare(`DELETE FROM song_request_statistics
      WHERE owner_scope = ? AND stable_id IN (SELECT value FROM json_each(?))`).run(scope, JSON.stringify(ids)).changes);
    if (deleted) {
      db.prepare(`INSERT INTO song_request_statistics_deletions (owner_scope, deleted_count) VALUES (?, ?)
        ON CONFLICT(owner_scope) DO UPDATE SET deleted_count = deleted_count + excluded.deleted_count`).run(scope, deleted);
    }
    db.exec('COMMIT');
    return deleted;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function isHistoricalAccountScope(scope) {
  try {
    const [origin, streamerId] = JSON.parse(scope);
    return workspaceIdentity(origin, streamerId).scope === scope;
  } catch { return false; }
}

function legacyRequestMethod(source, message) {
  if (source === 'admin') return 'manual';
  if (/^random(?::|$)/.test(source)) return 'random';
  if (!LEGACY_CHANNELS.has(source)) return 'unknown';
  const command = toSimplifiedChinese(cleanText(message));
  if (!isSongRequestCommand(command)) return 'unknown';
  if (command.startsWith(NUMBERED_SONG_PREFIX)) return 'number';
  return command.startsWith('点歌') && command.length > 2 ? 'named' : 'unknown';
}

function backfillSongRequestStatistics(db, { imported = false } = {}) {
  // 工作区导入可能因两份歌库的归属不同而解除 song_id。原流水非空的关联仍能证明当时在库。
  const rows = db.prepare(`SELECT r.*, ${imported ? 'original' : 'r'}.song_id AS original_song_id
    FROM main.requests r JOIN main.queue q ON q.id = r.queue_id
    ${imported ? 'JOIN legacy.requests original ON original.id = r.id' : ''}
    WHERE q.status IN ('current', 'waiting') AND q.song_name = r.song_name AND q.created_at = r.created_at
      AND trim(r.stable_id) <> '' AND r.owner_scope IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM main.requests other WHERE other.queue_id = q.id AND other.id <> r.id)`);
  const insert = db.prepare(`${INSERT_STATISTIC} ON CONFLICT(stable_id) DO NOTHING`);
  let count = 0;
  for (const r of rows.iterate()) {
    if (!isHistoricalAccountScope(r.owner_scope)) continue;
    const createdAt = legacyTimestamp(r.created_at);
    if (!createdAt) continue;
    // 旧随机来源覆盖了原渠道，无法证明是否来自 SC 或主播按钮。
    const channel = LEGACY_CHANNELS.get(r.source);
    count += Number(insert.run(
      r.owner_scope, r.stable_id, createdAt, r.song_name, r.artist, r.category_name, null, null,
      r.original_song_id == null ? null : 1, null, r.requester_uid, r.requester_name,
      verifiedIdentityType(r.identity_type, r.requester_uid), legacyRequestMethod(r.source, r.message),
      channel?.isSc ?? null, channel?.isHost ?? null, 1,
    ).changes);
  }
  return count;
}

function migrateSongRequestStatistics(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS song_request_statistics (
    owner_scope TEXT NOT NULL, stable_id TEXT NOT NULL PRIMARY KEY, created_at TEXT NOT NULL,
    song_name TEXT NOT NULL, artist TEXT NOT NULL, category_name TEXT NOT NULL, tags TEXT, request_price TEXT,
    in_library INTEGER CHECK (in_library IN (0, 1)), name_initial TEXT,
    requester_uid TEXT NOT NULL, requester_name TEXT NOT NULL, identity_type TEXT CHECK (identity_type IN ('uid', 'open_id')),
    request_method TEXT NOT NULL CHECK (request_method IN ('named', 'number', 'random', 'manual', 'unknown')),
    is_sc INTEGER CHECK (is_sc IN (0, 1)), is_host INTEGER CHECK (is_host IN (0, 1)),
    legacy INTEGER NOT NULL CHECK (legacy IN (0, 1)), CHECK (legacy = 1 OR is_host IS NOT NULL)
  );
  CREATE INDEX IF NOT EXISTS idx_song_request_statistics_owner_time
    ON song_request_statistics(owner_scope, created_at DESC, stable_id DESC);
  CREATE TABLE IF NOT EXISTS song_request_statistics_meta (
    id INTEGER PRIMARY KEY CHECK (id = 1), complete_since TEXT NOT NULL
  )`);
  const initialized = db.prepare(`INSERT INTO song_request_statistics_meta (id, complete_since) VALUES (1, ?)
    ON CONFLICT(id) DO NOTHING`).run(now());
  // 起点和回填在同一迁移事务提交。重跑时，活动队列中可能已有被人工删除的明细。
  if (initialized.changes) backfillSongRequestStatistics(db);
}

module.exports = { migrateSongRequestStatistics, backfillSongRequestStatistics, recordSongRequestStatistic, deleteSongStatisticsRows };
