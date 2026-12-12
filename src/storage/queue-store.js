'use strict';

const { randomUUID } = require('node:crypto');

const { cleanText, normalizePositiveInteger } = require('../shared/utils');
const { toSimplifiedChinese } = require('../shared/chinese-text');
const { normalizeGuardLevel } = require('../shared/bilibili-value-contract');
const { rememberRandomRequest } = require('./queue-history-store');
const { recordSongRequestStatistic } = require('./song-request-statistics');

// 快照和完成队首共用显示顺序。
const ACTIVE_QUEUE_ORDER = `CASE WHEN ? = 1 THEN queue.is_live ELSE 0 END DESC,
  queue.is_pinned DESC,
  julianday(NULLIF(queue.pinned_at, '')) DESC,
  CASE WHEN ? = 1 AND queue.requester_guard_level IN (1, 2, 3)
    THEN queue.requester_guard_level ELSE 4 END ASC,
  julianday(queue.created_at) ASC, queue.id ASC`;
const FIRST_ACTIVE_ID = `SELECT id FROM queue WHERE status IN ('current', 'waiting')
  ORDER BY ${ACTIVE_QUEUE_ORDER} LIMIT 1`;
const ACTIVE_QUEUE_ROWS = `SELECT queue.*, requests.message AS request_message,
    requests.identity_type AS requester_identity_type
  FROM queue LEFT JOIN requests ON requests.queue_id = queue.id
  WHERE queue.status IN ('current', 'waiting')`;

function queueOrderParams({ livePinEnabled = true, guardPriority = false } = {}) {
  return [Number(livePinEnabled), Number(guardPriority)];
}

function createQueueStore(
  songDb,
  { getFanScope = () => null, archiveAccepted = () => {} } = {},
) {
  songDb.function('lira_simplified_text', { deterministic: true }, toSimplifiedChinese);

  function resolveRequestScope(capturedScope) {
    const currentScope = getFanScope() || null;
    if (capturedScope !== undefined && capturedScope !== currentScope) return null;
    // The empty string owns local cooldowns and quotas when there is no signed-in account.
    return currentScope || '';
  }

  function readSongCooldown(songKey, ownerScope) {
    return songDb.prepare(`SELECT MAX(accepted_at_ms) AS accepted_at_ms FROM song_cooldowns
      WHERE owner_scope = ? AND lira_simplified_text(song_key) = ?`)
      .get(ownerScope, toSimplifiedChinese(songKey))?.accepted_at_ms ?? undefined;
  }

  function updateStatus(where, values, status, updatedAt) {
    songDb.exec('SAVEPOINT queue_status');
    try {
      let result;
      if (['done', 'deleted', 'skipped'].includes(status)) {
        songDb.prepare(`DELETE FROM requests WHERE queue_id IN (SELECT queue.id FROM queue WHERE ${where})`)
          .run(...values);
        result = songDb.prepare(`DELETE FROM queue WHERE ${where}`).run(...values);
      } else {
        result = songDb.prepare(`UPDATE queue SET status = ?, updated_at = ? WHERE ${where}`)
          .run(status, updatedAt, ...values);
      }
      songDb.exec('RELEASE queue_status');
      return result.changes;
    } catch (error) {
      songDb.exec('ROLLBACK TO queue_status');
      songDb.exec('RELEASE queue_status');
      throw error;
    }
  }
  return {
    getSongCooldown(songKey, capturedScope) {
      const scope = resolveRequestScope(capturedScope);
      return scope === null ? undefined : readSongCooldown(songKey, scope);
    },
    listSongCooldowns(capturedScope) {
      const scope = resolveRequestScope(capturedScope);
      if (scope === null) return [];
      return songDb.prepare('SELECT song_key, accepted_at_ms FROM song_cooldowns WHERE owner_scope = ?').all(scope);
    },

    countActive() {
      return songDb
        .prepare(
          `
        SELECT COUNT(*) AS count FROM queue
        WHERE status IN ('current', 'waiting')
      `,
        )
        .get().count;
    },

    findActiveBySongName(songName) {
      return (
        songDb
          .prepare(
            `
        SELECT id FROM queue
        WHERE status IN ('current', 'waiting') AND lira_simplified_text(song_name) = ?
        LIMIT 1
      `,
          )
          .get(toSimplifiedChinese(songName)) || null
      );
    },

    insertRequest(input, { checkCooldown, checkRequesterCount, checkDailyCount } = {}) {
      const stableId = randomUUID();
      songDb.exec('BEGIN IMMEDIATE');
      try {
        const scope = resolveRequestScope(input.fanScope);
        if (scope !== null && input.cooldownKey) checkCooldown?.(readSongCooldown(input.cooldownKey, scope));
        if (checkRequesterCount) {
          const { count } = songDb.prepare(`SELECT COUNT(*) AS count FROM queue
            JOIN requests ON requests.queue_id = queue.id
            WHERE queue.status IN ('current', 'waiting')
              AND queue.requester_uid = ? AND requests.identity_type = ?`)
            .get(input.requesterUid, input.identityType);
          checkRequesterCount(count);
        }
        if (scope !== null && input.requestDay) {
          const key = [scope, input.requestDay, input.identityType, input.requesterUid];
          const count = songDb.prepare(`SELECT accepted_count FROM song_request_daily_counts
            WHERE owner_scope = ? AND request_day = ? AND identity_type = ? AND requester_uid = ?`)
            .get(...key)?.accepted_count || 0;
          checkDailyCount?.(count);
          songDb.prepare('DELETE FROM song_request_daily_counts WHERE owner_scope = ? AND request_day < ?')
            .run(scope, input.requestDay);
          songDb.prepare(`INSERT INTO song_request_daily_counts
            (owner_scope, request_day, identity_type, requester_uid, accepted_count) VALUES (?, ?, ?, ?, 1)
            ON CONFLICT (owner_scope, request_day, identity_type, requester_uid)
            DO UPDATE SET accepted_count = accepted_count + 1`).run(...key);
        }
        if (scope !== null && input.cooldownKey) {
          songDb.prepare(`INSERT INTO song_cooldowns (owner_scope, song_key, accepted_at_ms) VALUES (?, ?, ?)
            ON CONFLICT (owner_scope, song_key) DO UPDATE SET accepted_at_ms = excluded.accepted_at_ms`)
            .run(scope, input.cooldownKey, input.acceptedAt);
        }
        const result = songDb
          .prepare(
            `
          INSERT INTO queue (
            song_id, song_name, artist, category_name,
            requester_uid, requester_name,
            requester_guard_level, requester_medal_name, requester_medal_level,
            source, status, is_pinned, pinned_at,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
          )
          .run(
            input.songId,
            input.songName,
            input.artist,
            input.categoryName,
            input.requesterUid,
            input.requesterName,
            input.requesterGuardLevel,
            input.requesterMedalName,
            input.requesterMedalLevel,
            input.source,
            input.status,
            input.isPinned,
            input.pinnedAt,
            input.createdAt,
            input.createdAt,
          );

        const queueId = Number(result.lastInsertRowid);
        const request = songDb
          .prepare(
            `
          INSERT INTO requests (
            queue_id, song_id, song_name, artist, category_name,
            requester_uid, requester_name,
            requester_guard_level, requester_medal_name, requester_medal_level,
            message, source, created_at, stable_id, owner_scope, identity_type
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
          )
          .run(
            queueId,
            input.songId,
            input.songName,
            input.artist,
            input.categoryName,
            input.requesterUid,
            input.requesterName,
            input.requesterGuardLevel,
            input.requesterMedalName,
            input.requesterMedalLevel,
            input.message,
            input.source,
            input.createdAt,
            stableId,
            scope || null,
            input.identityType || null,
          );

        const requestId = Number(request.lastInsertRowid);
        if (scope) recordSongRequestStatistic(songDb, scope, stableId, input);
        archiveAccepted(scope || null, { ...input, stableId, queueId, requestId });
        rememberRandomRequest(songDb, requestId, input);

        const item = normalizeQueueRow(songDb.prepare('SELECT * FROM queue WHERE id = ?').get(queueId));
        songDb.exec('COMMIT');
        return item;
      } catch (error) {
        songDb.exec('ROLLBACK');
        throw error;
      }
    },

    completeNext(updatedAt, order) {
      return updateStatus(`queue.id = (${FIRST_ACTIVE_ID})`, queueOrderParams(order), 'done', updatedAt) > 0;
    },

    clearActive(updatedAt) {
      return updateStatus("queue.status IN ('current', 'waiting')", [], 'deleted', updatedAt);
    },

    setPinned(id, pinned, updatedAt) {
      const latest = pinned
        ? songDb.prepare('SELECT MAX(pinned_at) AS at FROM queue WHERE is_pinned = 1').get().at
        : '';
      // 同一毫秒的连续置顶仍按操作先后排列。
      const pinnedAt = pinned ? new Date(Math.max(Date.parse(updatedAt), (Date.parse(latest) || 0) + 1)).toISOString() : '';
      songDb
        .prepare('UPDATE queue SET is_pinned = ?, pinned_at = ?, updated_at = ? WHERE id = ?')
        .run(pinned ? 1 : 0, pinnedAt, updatedAt, id);
    },

    setLive(id, live, updatedAt) {
      songDb.exec('BEGIN IMMEDIATE');
      try {
        const target = songDb.prepare(`SELECT is_live FROM queue
          WHERE id = ? AND status IN ('current', 'waiting')`).get(id);
        if (!target) {
          songDb.exec('ROLLBACK');
          return false;
        }
        if (Boolean(target.is_live) !== live) {
          if (live) {
            songDb.prepare('UPDATE queue SET is_live = 0, updated_at = ? WHERE is_live = 1').run(updatedAt);
          }
          songDb.prepare('UPDATE queue SET is_live = ?, updated_at = ? WHERE id = ?').run(Number(live), updatedAt, id);
        }
        songDb.exec('COMMIT');
        return true;
      } catch (error) {
        songDb.exec('ROLLBACK');
        throw error;
      }
    },

    setStatus(id, status, updatedAt) {
      updateStatus('queue.id = ?', [id], status, updatedAt);
    },

    listActive(order) {
      return songDb.prepare(`${ACTIVE_QUEUE_ROWS} ORDER BY ${ACTIVE_QUEUE_ORDER}`)
        .all(...queueOrderParams(order)).map(normalizeQueueRow);
    },

    listActiveByRequester({ uid, type }) {
      // 保留原候选顺序：旧行时间无法解析时，撤歌的时间比较会回退到 ID。
      return songDb.prepare(`${ACTIVE_QUEUE_ROWS} AND queue.requester_uid = ? AND requests.identity_type = ?
        ORDER BY ${ACTIVE_QUEUE_ORDER}`).all(uid, type, ...queueOrderParams()).map(normalizeQueueRow);
    },

    normalizeCurrentToWaiting(updatedAt) {
      songDb
        .prepare(
          `
        UPDATE queue SET status = 'waiting', updated_at = ?
        WHERE status = 'current'
      `,
        )
        .run(updatedAt);
    },
  };
}

function normalizeQueueRow(row) {
  if (!row) return null;
  return {
    ...row,
    is_pinned: Boolean(row.is_pinned),
    is_live: Boolean(row.is_live),
    requester_guard_level: normalizeGuardLevel(row.requester_guard_level),
    requester_medal_name: cleanText(row.requester_medal_name),
    requester_medal_level: normalizePositiveInteger(row.requester_medal_level),
  };
}

module.exports = { createQueueStore };
