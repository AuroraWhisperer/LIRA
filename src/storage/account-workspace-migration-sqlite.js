'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { pathToFileURL } = require('node:url');

function fileState(file) {
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1n) throw new Error('Unsafe legacy database file.');
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

// The desktop holds the device lock and has stopped the old backend. A WAL reader can
// create or change -shm even on a read-only connection. Keep that work in device staging.
function sourceUri(file, scratch) {
  const files = [file, `${file}-wal`, `${file}-journal`];
  const before = files.map(fileState);
  function assertUnchanged() {
    if (files.some((name, i) => fileState(name) !== before[i])) {
      throw Object.assign(new Error('Legacy database changed during workspace preparation.'), { code: 'LEGACY_DATABASE_UNAVAILABLE' });
    }
  }
  if (!before[0]) {
    if (before.some(Boolean)) {
      throw Object.assign(new Error('Legacy database is missing beside its journal.'), { code: 'LEGACY_DATABASE_UNAVAILABLE' });
    }
    return null;
  }
  if (!before[1] && !before[2]) {
    return { uri: `${pathToFileURL(file)}?mode=ro&immutable=1`, assertUnchanged };
  }
  for (const [i, name] of files.entries()) {
    if (before[i]) fs.copyFileSync(name, path.join(scratch, path.basename(name)), fs.constants.COPYFILE_EXCL);
  }
  assertUnchanged();
  const copy = path.join(scratch, path.basename(file));
  if (before[2]) {
    // SQLite may need to roll back a hot journal on the disposable copy.
    const recovery = new DatabaseSync(copy);
    try { recovery.prepare('SELECT count(*) FROM sqlite_schema').get(); } finally { recovery.close(); }
  }
  return { uri: `${pathToFileURL(copy)}?mode=ro`, assertUnchanged };
}

function migrateDatabase(db, source, versionKey, migrate, rows) {
  db.prepare('ATTACH DATABASE ? AS legacy').run(source.uri);
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; BEGIN');
    const tables = new Set(db.prepare("SELECT name FROM pragma_table_list WHERE schema='legacy' AND type='table'").all().map(r => r.name));
    const columns = table => tables.has(table) ? db.prepare(`PRAGMA legacy.table_info(${table})`).all().map(r => r.name) : [];
    const sourceVersion = tables.has('schema_version')
      ? db.prepare('SELECT version FROM legacy.schema_version WHERE key=?').get(versionKey)?.version ?? 0 : 0;
    const targetVersion = db.prepare('SELECT version FROM main.schema_version WHERE key=?').get(versionKey).version;
    if (sourceVersion > targetVersion) throw Object.assign(new Error('Legacy database requires a newer LIRA version.'), { code: 'DATABASE_SCHEMA_TOO_NEW' });

    // Names and predicates come only from migration code. Intersect with the current
    // target schema so columns introduced after the source version get their defaults.
    function copy(table, where, params = [], replacements = {}) {
      const available = columns(table);
      if (!available.length) return;
      const names = db.prepare(`PRAGMA main.table_info(${table})`).all()
        .map(r => r.name).filter(name => available.includes(name) && name !== 'body_token');
      const select = names.map(name => replacements[name] || `s."${name}"`);
      const result = db.prepare(`INSERT INTO main.${table} (${names.map(name => `"${name}"`).join(',')})
        SELECT ${select.join(',')} FROM legacy.${table} AS s WHERE ${where}`).run(...params);
      if (result.changes) rows[table] = (rows[table] || 0) + Number(result.changes);
    }
    migrate({ db, tables, columns, copy, sourceVersion });
    if (db.prepare('PRAGMA main.foreign_key_check').get()) throw new Error('Incomplete account workspace references.');
    source.assertUnchanged();
    db.exec('COMMIT');
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK');
    db.exec('DETACH DATABASE legacy');
  }
}

module.exports = { sourceUri, migrateDatabase };
