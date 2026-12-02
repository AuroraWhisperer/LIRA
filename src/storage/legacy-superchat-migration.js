'use strict';

const { randomUUID } = require('node:crypto');
const {
  now,
  cleanText,
  normalizePositiveInteger,
} = require('../shared/utils');
const { normalizeSuperChatPrice, normalizeGuardLevel } = require('../shared/bilibili-value-contract');

// ── 数据迁移 ──

function isSqliteLock(error) {
  const code = error.errcode & 0xff; // Extended codes include SQLITE_BUSY_SNAPSHOT.
  return code === 5 || code === 6; // SQLITE_BUSY / SQLITE_LOCKED
}

function migrateLegacySuperChatsToDedicatedDatabase(songDb, superChatDb) {
  // Finish a committed source DROP before processing another legacy table.
  const pending = songDb.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'
    AND name IN ('super_chats', 'legacy_super_chat_copy_cleanup') ORDER BY name LIMIT 1`);
  while (pending.get()) {
    // A cursor can still see a table another WAL connection already migrated and dropped.
    // Claim the current source before copying or retiring any of its target receipts.
    try {
      songDb.exec('BEGIN IMMEDIATE');
    } catch (error) {
      if (!isSqliteLock(error)) throw error;
      console.warn('[Startup] legacy super chat source busy; deferring migration:', error.message);
      return;
    }
    let table;
    let sourceKey;
    let copying = false;
    let migrated;
    let lockedMatch;
    try {
      table = pending.get()?.name;
      if (table === 'legacy_super_chat_copy_cleanup') {
        const cleanup = songDb.prepare('SELECT source_key FROM legacy_super_chat_copy_cleanup').get();
        retireSourceCopies(superChatDb, cleanup.source_key);
        songDb.exec('DROP TABLE legacy_super_chat_copy_cleanup');
      } else if (table) {
        const rows = songDb.prepare('SELECT * FROM super_chats ORDER BY id ASC').all();
        sourceKey = songDb.prepare(`SELECT name FROM sqlite_master WHERE type = 'index'
          AND tbl_name = 'super_chats' AND name GLOB 'lira_legacy_sc_origin_*'`).get()?.name;
        if (!sourceKey && rows.some(row => !cleanText(row.platform_id) && cleanText(row.status) !== 'deleted')) {
          // An empty index tags this table without changing its columns or rows. DROP retires it automatically.
          const index = `lira_legacy_sc_origin_${randomUUID().replaceAll('-', '')}`;
          songDb.exec(`CREATE INDEX ${index} ON super_chats(id) WHERE 0`);
          songDb.exec('COMMIT');
          continue; // Persist the origin before the first target receipt can commit.
        }
        copying = true;
        ({ migrated, lockedMatch } = copyLegacySuperChats(rows, superChatDb, sourceKey));
        copying = false;
        if (migrated > 0) console.log(`[Startup] migrated ${migrated} legacy super chat record(s).`);
        if (!dropLegacySuperChatTable(songDb, 0)) {
          if (lockedMatch) throw lockedMatch;
          songDb.exec('ROLLBACK');
          return;
        }
        if (sourceKey) {
          songDb.exec('CREATE TABLE legacy_super_chat_copy_cleanup (source_key TEXT NOT NULL)');
          songDb.prepare('INSERT INTO legacy_super_chat_copy_cleanup (source_key) VALUES (?)').run(sourceKey);
        }
      }
      songDb.exec('COMMIT');
    } catch (error) {
      songDb.exec('ROLLBACK');
      if (copying || lockedMatch || (migrated === undefined && !isSqliteLock(error))) throw error;
      console.warn('[Startup] failed to finish legacy super chat cleanup:', error.message);
      return;
    }
    if (migrated > 0) console.log('[Startup] dropped legacy super_chats table from song database.');
    if (table !== 'legacy_super_chat_copy_cleanup' && !sourceKey) return;
  }
}

function retireSourceCopies(db, sourceKey) {
  db.exec('BEGIN');
  try {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='legacy_super_chat_copies'").get()) {
      db.prepare('DELETE FROM legacy_super_chat_copies WHERE source_key = ?').run(sourceKey);
      if (!db.prepare('SELECT 1 FROM legacy_super_chat_copies LIMIT 1').get()) {
        db.exec('DROP TABLE legacy_super_chat_copies');
      }
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function copyLegacySuperChats(rows, superChatDb, sourceKey) {
  if (!rows.length) return { migrated: 0 };
  superChatDb.exec('BEGIN');
  try {
    const result = copyRows(rows, superChatDb, sourceKey);
    superChatDb.exec('COMMIT');
    return result;
  } catch (error) {
    superChatDb.exec('ROLLBACK');
    throw error;
  }
}

function copyRows(rows, superChatDb, sourceKey) {
  let migrated = 0;
  let copiedIds;
  let lockedMatch;
  const statements = new Map();
  function prepare(sql) {
    let statement = statements.get(sql);
    if (!statement) {
      statement = superChatDb.prepare(sql);
      statements.set(sql, statement);
    }
    return statement;
  }
  function recordCopy(id) {
    if (!copiedIds) {
      superChatDb.exec(`CREATE TABLE IF NOT EXISTS legacy_super_chat_copies (
        source_key TEXT NOT NULL, legacy_id INTEGER NOT NULL, PRIMARY KEY (source_key, legacy_id)
      ) WITHOUT ROWID`);
      const saved = prepare('SELECT legacy_id FROM legacy_super_chat_copies WHERE source_key = ?').all(sourceKey);
      copiedIds = new Set(saved.map(copy => copy.legacy_id));
    }
    if (copiedIds.has(id)) return false;
    prepare('INSERT INTO legacy_super_chat_copies (source_key, legacy_id) VALUES (?, ?)').run(sourceKey, id);
    return true;
  }
  for (const row of rows) {
    const platformId = cleanText(row.platform_id);
    if (cleanText(row.status) === 'deleted') {
      if (platformId) {
        prepare('INSERT OR IGNORE INTO super_chat_receipts (platform_id) VALUES (?)').run(platformId);
        prepare('DELETE FROM super_chats WHERE platform_id = ?').run(platformId);
      }
      continue;
    }
    const createdAt = cleanText(row.created_at);
    if (platformId) {
      if (prepare('SELECT 1 FROM super_chat_receipts WHERE platform_id = ?').get(platformId)) continue;
      if (prepare('SELECT 1 FROM super_chats WHERE platform_id = ?').get(platformId)) continue;
    } else {
      const matched = createdAt && prepare(`SELECT 1 FROM super_chats
        WHERE platform_id = '' AND uid = ? AND message = ? AND created_at = ? AND price = ? LIMIT 1`)
        .get(cleanText(row.uid), cleanText(row.message), createdAt, normalizeSuperChatPrice(row.price));
      if (matched && lockedMatch) continue;
      try {
        if (!recordCopy(row.id)) continue;
      } catch (error) {
        if (!matched || !isSqliteLock(error)) throw error;
        // The target already has this row. With no receipt, the source DROP must commit before startup completes.
        lockedMatch = error;
      }
      if (matched) continue;
    }

    const savedCreatedAt = createdAt || now();
    prepare(`
      INSERT INTO super_chats (
        platform_id, uid, user_name, price, message,
        requester_guard_level, requester_medal_name, requester_medal_level,
        status, source, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      platformId,
      cleanText(row.uid),
      cleanText(row.user_name) || '观众',
      normalizeSuperChatPrice(row.price),
      cleanText(row.message),
      normalizeGuardLevel(row.requester_guard_level),
      cleanText(row.requester_medal_name),
      normalizePositiveInteger(row.requester_medal_level),
      cleanText(row.status) || 'active',
      cleanText(row.source) || 'superchat',
      savedCreatedAt,
      cleanText(row.updated_at) || savedCreatedAt,
    );
    migrated += 1;
  }
  return { migrated, lockedMatch };
}

function dropLegacySuperChatTable(songDb, migrated) {
  try {
    songDb.exec('DROP TABLE IF EXISTS super_chats');
    if (migrated > 0) {
      console.log('[Startup] dropped legacy super_chats table from song database.');
    }
  } catch (error) {
    console.warn('[Startup] failed to drop legacy super_chats table:', error.message);
    return false;
  }
  return true;
}

module.exports = {
  migrateLegacySuperChatsToDedicatedDatabase,
  dropLegacySuperChatTable,
};
