'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { lotteryWorkspaceScope } = require('../shared/account-scope');
const { isOwnedDirectory } = require('../shared/file-retention');
const { sourceUri } = require('./account-workspace-migration-sqlite');
const { parseTimes } = require('./dynamic-lottery-budget-store');
const { migrationPlan } = require('./dynamic-lottery-migrations');
const { REQUEST_BUDGET_SCHEMA } = require('./dynamic-lottery-schema');
const { runMigrations } = require('./schema');

const key = 'device_lottery_budget';
const columns = ['scope_key', 'request_times_json', 'consecutive_count', 'last_finished_at_ms',
  'earliest_resume_at_ms', 'hold_reason', 'rate_limit_strikes', 'updated_at_ms'];

// Each old installation/workspace recorded its own physical requests in its local row.
// Account rows were copied from the installation when a workspace was created.
// The v1 row can only hold one reason. v2 also takes the longest finite deadline from the sources.
function mergeLocalV1(a, b) {
  const holdUntil = row => row.hold_reason && !row.earliest_resume_at_ms ? Infinity : row.earliest_resume_at_ms;
  const hold = holdUntil(a) >= holdUntil(b) ? a : b;
  return {
    scope_key: 'local',
    request_times_json: JSON.stringify([...parseTimes(a.request_times_json), ...parseTimes(b.request_times_json)].sort((x, y) => x - y)),
    consecutive_count: a.consecutive_count + b.consecutive_count,
    last_finished_at_ms: Math.max(a.last_finished_at_ms, b.last_finished_at_ms),
    earliest_resume_at_ms: hold.earliest_resume_at_ms,
    hold_reason: hold.hold_reason,
    rate_limit_strikes: Math.max(a.rate_limit_strikes, b.rate_limit_strikes),
    updated_at_ms: Math.max(a.updated_at_ms, b.updated_at_ms),
  };
}

function readLegacyBudgets({ root, sourceName }, importRow) {
  const reader = new DatabaseSync(':memory:');
  const scratch = path.join(root, '.lottery-budget-import-v1');
  const intent = path.join(scratch, '.importing');
  let ownsSnapshot = false;
  let latestCooldown = null;

  function cleanSnapshot() {
    if (!isOwnedDirectory(root, scratch)) throw new Error('Unsafe lottery import directory.');
    // A terminated WAL snapshot can be retried. Only remove this reader's known files.
    for (const suffix of ['', '-journal', '-wal', '-shm']) {
      const file = path.join(scratch, sourceName + suffix);
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat) continue;
      if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unsafe lottery import file.');
      fs.unlinkSync(file);
    }
  }
  function importSource(directory, accountKey) {
    if (!isOwnedDirectory(root, directory)) throw new Error('Unsafe lottery data directory.');
    const source = sourceUri(path.join(directory, sourceName), scratch);
    if (!source) return;
    reader.prepare('ATTACH DATABASE ? AS legacy').run(source.uri);
    try {
      const table = name => reader.prepare("SELECT 1 FROM legacy.sqlite_schema WHERE type='table' AND name=?").get(name);
      if (table('schema_version') && reader.prepare('SELECT version FROM legacy.schema_version WHERE key=?').get(migrationPlan.key)?.version > migrationPlan.steps.length) {
        throw new Error('Lottery source requires a newer LIRA version.');
      }
      if (table('lottery_request_budget')) {
        const accountFilter = accountKey ? ' OR scope_key=?' : " OR scope_key LIKE 'account:%'";
        const fields = importRow ? columns.join(',') : 'scope_key, earliest_resume_at_ms, hold_reason';
        const query = reader.prepare(`SELECT ${fields} FROM legacy.lottery_request_budget WHERE scope_key='local'${importRow ? accountFilter : ''}`);
        for (const row of query.iterate(...(importRow && accountKey ? [accountKey] : []))) {
          if (row.scope_key === 'local' && row.earliest_resume_at_ms > (latestCooldown?.earliest_resume_at_ms ?? 0)) {
            latestCooldown = row;
          }
          importRow?.(row);
        }
      }
      source.assertUnchanged();
    } finally {
      reader.exec('DETACH DATABASE legacy');
      cleanSnapshot();
    }
  }
  try {
    reader.exec('PRAGMA trusted_schema=OFF');
    fs.mkdirSync(scratch, { recursive: true, mode: 0o700 });
    if (!isOwnedDirectory(root, scratch)) throw new Error('Unsafe lottery import directory.');
    if (!fs.readdirSync(scratch).length) fs.mkdirSync(intent, { mode: 0o700 });
    if (!isOwnedDirectory(scratch, intent)) throw new Error('Unrecognized lottery import directory.');
    ownsSnapshot = true;
    cleanSnapshot();
    importSource(root);
    const workspaces = path.join(root, 'account-workspaces');
    if (!fs.lstatSync(workspaces, { throwIfNoEntry: false })) return latestCooldown;
    if (!isOwnedDirectory(root, workspaces)) throw new Error('Unsafe lottery workspace directory.');
    for (const name of fs.readdirSync(workspaces)) {
      if (!/^[a-f0-9]{64}$/.test(name)) continue;
      const directory = path.join(workspaces, name, 'data');
      if (fs.lstatSync(directory, { throwIfNoEntry: false })) importSource(directory, `account:${lotteryWorkspaceScope(name)}`);
    }
    return latestCooldown;
  } finally {
    reader.close();
    if (ownsSnapshot && isOwnedDirectory(scratch, intent)) {
      cleanSnapshot();
      fs.rmdirSync(intent);
      fs.rmdirSync(scratch);
    }
  }
}

function importV1(db, sources) {
  db.exec(REQUEST_BUDGET_SCHEMA);
  const readLocal = db.prepare("SELECT * FROM lottery_request_budget WHERE scope_key='local'");
  const write = db.prepare(`INSERT OR REPLACE INTO lottery_request_budget (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`);
  sources.latestCooldown = readLegacyBudgets(sources, row => {
    if (row.scope_key === 'local') {
      const previous = readLocal.get();
      if (previous) row = mergeLocalV1(previous, row);
    }
    write.run(...columns.map(column => row[column]));
  });
}

function separateHolds(db, sources) {
  db.exec(`ALTER TABLE lottery_request_budget ADD COLUMN manual_hold_reason TEXT NOT NULL DEFAULT '';
    UPDATE lottery_request_budget SET manual_hold_reason=hold_reason, hold_reason=''
    WHERE earliest_resume_at_ms=0 AND hold_reason<>''`);
  // v1 could discard a finite local deadline. Recover just that deadline, even if a
  // user already cleared the manual hold in v1. A fresh import has it from the same read.
  const cooldown = sources.latestCooldown === undefined ? readLegacyBudgets(sources) : sources.latestCooldown;
  if (cooldown) {
    db.prepare(`INSERT INTO lottery_request_budget (scope_key, earliest_resume_at_ms, hold_reason) VALUES ('local', ?, ?)
      ON CONFLICT(scope_key) DO UPDATE SET earliest_resume_at_ms=excluded.earliest_resume_at_ms, hold_reason=excluded.hold_reason
      WHERE lottery_request_budget.earliest_resume_at_ms < excluded.earliest_resume_at_ms`)
      .run(cooldown.earliest_resume_at_ms, cooldown.hold_reason);
  }
}

const migrations = [importV1, separateHolds];

function initializeDeviceLotteryBudget(db, root, sourceName) {
  const sources = { root, sourceName };
  runMigrations(db, key, migrations.map(step => connection => step(connection, sources)));
  // The device must never fall back to the standalone store's single-hold layout.
  db.prepare(`SELECT ${columns.join(',')}, manual_hold_reason FROM lottery_request_budget LIMIT 0`);
}

module.exports = { key, version: migrations.length, initializeDeviceLotteryBudget };
