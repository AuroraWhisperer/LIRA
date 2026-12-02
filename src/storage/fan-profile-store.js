'use strict';

const { createPublicError } = require('../shared/public-error');

const { randomUUID } = require('node:crypto');
const { createFanRecordStore } = require('./fan-record-store');
const { pruneFanRestoreSnapshots } = require('./fan-snapshot-retention');

function decodeProfile(row) {
  return row
    ? {
        ...JSON.parse(row.data),
        id: row.id,
        revision: row.revision,
        updatedAt: row.updated_at,
      }
    : null;
}

function createFanProfileStore(db) {
  const records = createFanRecordStore(db);

  function transaction(work) {
    db.exec('SAVEPOINT fan_operation');
    try {
      const result = work();
      db.exec('RELEASE fan_operation');
      return result;
    } catch (error) {
      db.exec('ROLLBACK TO fan_operation');
      db.exec('RELEASE fan_operation');
      throw error;
    }
  }

  function get(scope, id) {
    return decodeProfile(db.prepare('SELECT * FROM fan_profiles WHERE scope = ? AND id = ?').get(scope, id));
  }

  function list(scope, { includeSuppressed = false } = {}) {
    return db
      .prepare(`SELECT * FROM fan_profiles WHERE scope = ? AND (? = 1 OR NOT EXISTS (
        SELECT 1 FROM fan_suppressions WHERE scope = fan_profiles.scope AND identity_key = fan_profiles.identity_key
      )) ORDER BY updated_at DESC, id`)
      .all(scope, Number(includeSuppressed))
      .map(decodeProfile);
  }

  function byIdentity(scope, key) {
    return decodeProfile(db.prepare('SELECT * FROM fan_profiles WHERE scope = ? AND identity_key = ?').get(scope, key));
  }

  function byIdentities(scope, keys) {
    const rows = db.prepare(`SELECT * FROM fan_profiles WHERE scope = ?
      AND identity_key IN (SELECT value FROM json_each(?))`).all(scope, JSON.stringify(keys));
    return new Map(rows.map(row => [row.identity_key, decodeProfile(row)]));
  }

  function save(scope, profile, key, now) {
    const duplicate = key ? byIdentity(scope, key) : null;
    if (duplicate && duplicate.id !== profile.id) {
      const error = createPublicError('该身份已有档案，请打开已有档案或明确合并。');
      error.existingId = duplicate.id;
      throw error;
    }
    if (profile.id) {
      const result = db
        .prepare(
          `UPDATE fan_profiles SET identity_key = ?, data = ?, revision = revision + 1,
        updated_at = ? WHERE scope = ? AND id = ? AND revision = ?`,
        )
        .run(key, JSON.stringify(profile), now, scope, profile.id, profile.revision);
      if (result.changes !== 1) throw createPublicError('档案已更新，请重新加载后核对；未保存的输入仍保留。');
      return get(scope, profile.id);
    }
    const id = randomUUID();
    db.prepare('INSERT INTO fan_profiles (id, scope, identity_key, data, updated_at) VALUES (?, ?, ?, ?, ?)').run(
      id,
      scope,
      key,
      JSON.stringify(profile),
      now,
    );
    return get(scope, id);
  }

  function getScope(scope) {
    const row = db.prepare('SELECT data FROM fan_scopes WHERE scope = ?').get(scope);
    return row
      ? JSON.parse(row.data)
      : {
          initialized: false,
          autoUpdate: true,
          autoCreate: true,
          cursor: 0,
          epoch: null,
        };
  }

  function saveScope(scope, data) {
    db.prepare(
      'INSERT INTO fan_scopes (scope, data) VALUES (?, ?) ON CONFLICT(scope) DO UPDATE SET data = excluded.data',
    ).run(scope, JSON.stringify(data));
  }

  function states(scope, profileId) {
    return db
      .prepare('SELECT item_key, data FROM fan_reminder_states WHERE scope = ? AND profile_id = ?')
      .all(scope, profileId)
      .map((row) => ({ key: row.item_key, ...JSON.parse(row.data) }));
  }

  function saveState(scope, profileId, key, data) {
    if (!get(scope, profileId)) throw createPublicError('档案不存在。');
    db.prepare(
      `INSERT INTO fan_reminder_states (scope, profile_id, item_key, data) VALUES (?, ?, ?, ?)
      ON CONFLICT(scope, profile_id, item_key) DO UPDATE SET data = excluded.data`,
    ).run(scope, profileId, key, JSON.stringify(data));
  }

  function statesForProfiles(scope, profileIds) {
    const grouped = new Map();
    for (let offset = 0; offset < profileIds.length; offset += 500) {
      const batch = profileIds.slice(offset, offset + 500);
      const rows = db
        .prepare(
          `
        SELECT profile_id, item_key, data FROM fan_reminder_states WHERE scope = ?
          AND profile_id IN (${batch.map(() => '?').join(', ')})
        ORDER BY profile_id, item_key
      `,
        )
        .all(scope, ...batch);
      for (const row of rows) {
        if (!grouped.has(row.profile_id)) grouped.set(row.profile_id, []);
        grouped.get(row.profile_id).push({ key: row.item_key, ...JSON.parse(row.data) });
      }
    }
    return grouped;
  }

  function remove(scope, id, suppress) {
    return transaction(() => {
      const row = db.prepare('SELECT identity_key FROM fan_profiles WHERE scope = ? AND id = ?').get(scope, id);
      if (!row) throw createPublicError('档案不存在。');
      if (suppress && row.identity_key) {
        db.prepare('INSERT OR IGNORE INTO fan_suppressions VALUES (?, ?)').run(scope, row.identity_key);
      }
      db.prepare('DELETE FROM fan_profiles WHERE scope = ? AND id = ?').run(scope, id);
      records.pruneRosterTemplates(scope);
    });
  }

  function removeAll(scope) {
    return transaction(() => {
      const result = db.prepare('DELETE FROM fan_profiles WHERE scope = ?').run(scope);
      records.pruneRosterTemplates(scope);
      return Number(result.changes) || 0;
    });
  }

  function removeMany(scope, ids) {
    return transaction(() => {
      for (let offset = 0; offset < ids.length; offset += 500) {
        const batch = ids.slice(offset, offset + 500);
        const result = db.prepare(`DELETE FROM fan_profiles WHERE scope = ? AND id IN (${batch.map(() => '?').join(', ')})`)
          .run(scope, ...batch);
        if (Number(result.changes) !== batch.length) throw createPublicError('档案不存在。');
      }
      if (ids.length) records.pruneRosterTemplates(scope);
      return ids.length;
    });
  }

  function suppressions(scope) {
    return db.prepare('SELECT identity_key FROM fan_suppressions WHERE scope = ?').all(scope).map((row) => row.identity_key);
  }

  function exportScope(scope) {
    const profiles = list(scope, { includeSuppressed: true });
    const profileIds = profiles.map((profile) => profile.id);
    const recordsByProfile = records.listForProfiles(scope, profileIds);
    const statesByProfile = statesForProfiles(scope, profileIds);
    return {
      profiles: profiles.map((profile) => ({
        ...profile,
        records: recordsByProfile.get(profile.id) || [],
        reminders: statesByProfile.get(profile.id) || [],
      })),
      settings: getScope(scope),
      suppressions: suppressions(scope),
    };
  }

  function snapshot(scope, data, now) {
    return transaction(() => {
      const id = randomUUID();
      db.prepare('INSERT INTO fan_restore_snapshots VALUES (?, ?, ?, ?)').run(id, scope, now, JSON.stringify(data));
      pruneFanRestoreSnapshots(db, scope);
      return id;
    });
  }

  function restoreProfile(scope, profile, key, now) {
    db.prepare(
      'INSERT INTO fan_profiles (id, scope, identity_key, data, revision, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(profile.id, scope, key, JSON.stringify(profile), profile.revision || 1, now);
    return get(scope, profile.id);
  }

  function moveRecords(scope, from, to, at) {
    if (!get(scope, from) || !get(scope, to)) throw createPublicError('待合并档案不存在。');
    const songs = records.list(scope, from).filter((record) => record.kind === 'song');
    db.prepare("DELETE FROM fan_records WHERE scope = ? AND profile_id = ? AND kind = 'song'").run(scope, from);
    for (const song of songs) records.moveSong(scope, to, song, at);
    db.prepare('UPDATE fan_records SET profile_id = ? WHERE scope = ? AND profile_id = ?').run(to, scope, from);
  }

  function snapshots(scope) {
    return db
      .prepare(
        'SELECT id, created_at, data FROM fan_restore_snapshots WHERE scope = ? ORDER BY created_at DESC, rowid DESC',
      )
      .all(scope)
      .map((row) => ({
        id: row.id,
        createdAt: row.created_at,
        reason: JSON.parse(row.data).reason || '恢复完整备份之前',
      }));
  }

  function findSnapshot(scope, id) {
    const row = db.prepare('SELECT data FROM fan_restore_snapshots WHERE scope = ? AND id = ?').get(scope, id);
    return row ? JSON.parse(row.data) : null;
  }

  function getSnapshot(scope, id) {
    const snapshot = findSnapshot(scope, id);
    if (!snapshot) throw createPublicError('恢复点不存在或不属于当前账号。');
    return snapshot;
  }

  function legacy(scope, identityValue, from, to) {
    return db
      .prepare(
        `SELECT * FROM requests WHERE requester_uid = ? AND (owner_scope IS NULL OR owner_scope = ?)
      AND julianday(created_at) >= julianday(?) AND julianday(created_at) < julianday(?) ORDER BY created_at, id`,
      )
      .all(identityValue, scope, from, to)
      .map((row) => ({
        id: row.id,
        stableId: row.stable_id,
        scope: row.owner_scope,
        identityType: row.identity_type,
        queueId: row.queue_id,
        songName: row.song_name,
        artist: row.artist,
        category: row.category_name,
        occurredAt: row.created_at,
        userName: row.requester_name,
        source: row.source,
      }));
  }

  function claimRequest(id, scope) {
    const row = db.prepare('SELECT stable_id, owner_scope FROM requests WHERE id = ?').get(id);
    if (!row || (row.owner_scope && row.owner_scope !== scope)) throw createPublicError('点歌归属已变化，请重新预览。');
    const stableId = row.stable_id || randomUUID();
    db.prepare('UPDATE requests SET stable_id = ?, owner_scope = ?, identity_type = ? WHERE id = ?').run(
      stableId,
      scope,
      'uid',
      id,
    );
    return stableId;
  }

  return {
    transaction,
    get,
    list,
    byIdentity,
    byIdentities,
    save,
    records,
    markSongRequest(scope, stableId) {
      return db.prepare(`UPDATE requests SET fan_recorded = 1
        WHERE owner_scope = ? AND stable_id = ? AND fan_recorded = 0`).run(scope, stableId).changes > 0;
    },
    getScope,
    saveScope,
    states,
    statesForProfiles,
    saveState,
    remove,
    removeAll,
    removeMany,
    exportScope,
    snapshot,
    restoreProfile,
    legacy,
    claimRequest,
    moveRecords,
    snapshots,
    findSnapshot,
    getSnapshot,
    suppressions,
    suppressed: (scope, key) =>
      Boolean(db.prepare('SELECT 1 FROM fan_suppressions WHERE scope = ? AND identity_key = ?').get(scope, key)),
    suppress: (scope, key) => db.prepare('INSERT OR IGNORE INTO fan_suppressions VALUES (?, ?)').run(scope, key),
    unsuppress: (scope, key) =>
      db.prepare('DELETE FROM fan_suppressions WHERE scope = ? AND identity_key = ?').run(scope, key),
  };
}

module.exports = { createFanProfileStore };
