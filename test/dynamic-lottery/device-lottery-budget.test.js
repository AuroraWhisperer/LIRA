'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { createRequestScheduler } = require('../../src/bilibili/dynamic-lottery/request-scheduler');
const { lotteryWorkspaceScope } = require('../../src/shared/account-scope');
const { createDynamicLotteryRuntime } = require('../../src/server/dynamic-lottery-runtime');
const { createDatabases, closeDatabases, DB_FILE_NAMES } = require('../../src/storage/database');
const { createRequestBudgetStore } = require('../../src/storage/dynamic-lottery-budget-store');
const { REQUEST_BUDGET_SCHEMA } = require('../../src/storage/dynamic-lottery-schema');
const { getSchemaVersion, runMigrations } = require('../../src/storage/schema');
const { openLotteryDatabase } = require('../helpers/dynamic-lottery-fixture');
const { createScratchDirectory } = require('../helpers/scratch-directory');

const account = (letter) => lotteryWorkspaceScope(letter.repeat(64));
const workspace = (root, letter) => path.join(root, 'account-workspaces', letter.repeat(64), 'data');
const deadline = 4_000_000;
const manual = 'RATE_LIMIT_REPEATED';

function seed(db, scope, times, holdReason = '', untilMs = 0) {
  db.prepare(`INSERT INTO lottery_request_budget (scope_key, request_times_json, consecutive_count,
    last_finished_at_ms, hold_reason, earliest_resume_at_ms, rate_limit_strikes, updated_at_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(scope, JSON.stringify(times), times.length, times.at(-1),
    holdReason, untilMs, holdReason ? 1 : 0, times.at(-1));
}

function seedLegacy(directory, letter, localTime, manualHold) {
  fs.mkdirSync(directory, { recursive: true });
  const db = openLotteryDatabase(path.join(directory, DB_FILE_NAMES.lotteryDb));
  try {
    seed(db, 'local', [localTime], manualHold ? manual : 'RATE_LIMIT_COOLDOWN', manualHold ? 0 : deadline);
    seed(db, `account:${account(letter)}`, [localTime]);
  } finally { db.close(); }
}

function seedDeviceV1(root, localHold = manual) {
  const db = new DatabaseSync(path.join(root, 'lottery-request-budget.db'));
  try {
    runMigrations(db, 'device_lottery_budget', [conn => conn.exec(REQUEST_BUDGET_SCHEMA)]);
    // v1 has already counted the old sources and a subsequent physical request.
    seed(db, 'local', [100_000, 200_000, 300_000], localHold);
    seed(db, `account:${account('a')}`, [100_000, 300_000]);
    seed(db, `account:${account('b')}`, [200_000]);
  } finally { db.close(); }
}

for (const existingV1 of [false, true]) {
  test(`${existingV1 ? 'upgrade of a used v1' : 'first import'} keeps a device deadline through a third account's create and reopen`, async t => {
    const root = createScratchDirectory('device-lottery-holds-', t);
    seedLegacy(root, 'a', 100_000, !existingV1);
    seedLegacy(workspace(root, 'b'), 'b', 200_000, existingV1);
    if (existingV1) seedDeviceV1(root);

    const options = { dataDir: workspace(root, 'c'), deviceDataDir: root };
    const identity = { streamerId: account('c'), authorizationEpoch: 1 };
    const input = { url: 'https://t.bilibili.com/888', requestId: 'device-budget-create-0001',
      winnerCount: 1, requireLike: false, requireRepost: false, requireFollow: false };
    let nowMs = 410_000;
    t.mock.method(Date, 'now', () => nowMs);
    const calls = [];
    function openRuntime() {
      const databases = createDatabases(options);
      const budget = createRequestBudgetStore(databases.lotteryBudgetDb);
      const runtime = createDynamicLotteryRuntime({
        db: databases.lotteryDb, budgetDb: databases.lotteryBudgetDb,
        auth: { getIdentity: () => identity, getContext: async () => ({ ...identity, sessionEpoch: 1, cookieHeader: 'synthetic=1' }) },
        fetchImpl: async () => {
          calls.push(nowMs);
          return Response.json({ code: -101 });
        },
      });
      return { databases, budget, runtime, async close() { await runtime.dispose(); closeDatabases(databases); } };
    }

    let f = openRuntime();
    try {
      const early = await f.runtime.createTask(input).catch(error => error.code);
      await new Promise(setImmediate);
      assert.deepEqual(calls, [], 'creating the task must not send the first account request at 410000');
      assert.equal(early, 'LOTTERY_COOLING_DOWN');
      const state = f.budget.get({ scope: identity.streamerId, nowMs });
      assert.equal(state.holdReason, manual);
      assert.equal(state.waitUntilMs, deadline);
      assert.equal(state.requestCount, 0);
      if (existingV1) f.budget.clearHold({ scope: '*', nowMs });
    } finally { await f.close(); }

    f = openRuntime();
    try {
      const local = f.databases.lotteryBudgetDb.prepare("SELECT * FROM lottery_request_budget WHERE scope_key='local'").get();
      assert.deepEqual(JSON.parse(local.request_times_json), existingV1 ? [100_000, 200_000, 300_000] : [100_000, 200_000]);
      assert.equal(local.consecutive_count, existingV1 ? 3 : 2);
      assert.equal(f.budget.get({ scope: account('a'), nowMs }).requestCount, existingV1 ? 2 : 1);
      assert.equal(f.budget.get({ scope: account('b'), nowMs }).requestCount, 1);
      nowMs = deadline - 1;
      await assert.rejects(f.runtime.createTask(input), { code: 'LOTTERY_COOLING_DOWN' });
      assert.equal(calls.length, 0);
      nowMs = deadline;
      if (!existingV1) {
        assert.equal(f.budget.reserve({ scope: identity.streamerId, kind: 'probe', nowMs }).holdReason, manual);
      }
      await f.runtime.createTask(input);
      await new Promise(setImmediate);
      assert.deepEqual(calls, [deadline]);
      assert.equal(f.budget.get({ scope: identity.streamerId, nowMs }).requestCount, 1);
    } finally { await f.close(); }
  });
}

test('v1 repair rolls back on an incompatible source and retries without restoring cleared manual holds', t => {
  const root = createScratchDirectory('device-lottery-repair-', t);
  seedLegacy(root, 'a', 100_000, true);
  const second = workspace(root, 'b');
  seedLegacy(second, 'b', 200_000, false);
  seedDeviceV1(root, '');
  const options = { dataDir: workspace(root, 'c'), deviceDataDir: root };
  function setSourceVersion(version) {
    const db = new DatabaseSync(path.join(second, DB_FILE_NAMES.lotteryDb));
    try { db.prepare("UPDATE schema_version SET version=? WHERE key='lottery_db'").run(version); }
    finally { db.close(); }
  }
  t.mock.method(console, 'warn', () => {});
  setSourceVersion(999);
  let db = createDatabases(options);
  try {
    assert.equal(db.lotteryBudgetDb, null);
    assert.ok(db.lotteryDb);
    const runtime = createDynamicLotteryRuntime({ db: db.lotteryDb, budgetDb: db.lotteryBudgetDb, auth: {} });
    assert.throws(() => runtime.createTask({}), { code: 'LOTTERY_STORAGE_UNAVAILABLE' });
  } finally { closeDatabases(db); }
  const failed = new DatabaseSync(path.join(root, 'lottery-request-budget.db'), { readOnly: true });
  try {
    assert.equal(getSchemaVersion(failed, 'device_lottery_budget'), 1);
    assert.equal(failed.prepare("SELECT hold_reason FROM lottery_request_budget WHERE scope_key='local'").get().hold_reason, '');
  } finally { failed.close(); }

  setSourceVersion(2);
  for (const warm of [false, true]) {
    if (warm) setSourceVersion(999); // A completed v2 must no longer reopen this source.
    db = createDatabases(options);
    try {
      assert.equal(getSchemaVersion(db.lotteryBudgetDb, 'device_lottery_budget'), 2);
      const budget = createRequestBudgetStore(db.lotteryBudgetDb);
      const decision = budget.reserve({ scope: account('c'), kind: 'probe', nowMs: 410_000 });
      assert.equal(decision.holdReason, '');
      assert.equal(decision.waitUntilMs, deadline);
      assert.equal(budget.get({ scope: account('a'), nowMs: 410_000 }).requestCount, 2);
    } finally { closeDatabases(db); }
  }
});

test('a device claiming v2 with a single-hold table disables its budget', t => {
  const root = createScratchDirectory('device-lottery-layout-', t);
  seedDeviceV1(root);
  const damaged = new DatabaseSync(path.join(root, 'lottery-request-budget.db'));
  try { damaged.prepare("UPDATE schema_version SET version=2 WHERE key='device_lottery_budget'").run(); }
  finally { damaged.close(); }
  t.mock.method(console, 'warn', () => {});
  const db = createDatabases({ dataDir: workspace(root, 'c'), deviceDataDir: root });
  try {
    assert.equal(db.lotteryBudgetDb, null);
    assert.ok(db.lotteryDb);
  } finally { closeDatabases(db); }
});

test('a repeated 429 keeps its own Retry-After across manual recovery on a fresh device', async t => {
  const root = createScratchDirectory('device-lottery-live-budget-', t);
  const db = createDatabases({ dataDir: workspace(root, 'c'), deviceDataDir: root });
  const budget = createRequestBudgetStore(db.lotteryBudgetDb);
  let nowMs = 100_000;
  const calls = [];
  const scheduler = createRequestScheduler({
    budgetStore: budget,
    clock: { nowMs: () => nowMs, sleep: async ms => { nowMs += ms; } },
    fetchImpl: async () => {
      calls.push(nowMs);
      if (calls.length > 2) return Response.json({});
      return Response.json({}, { status: 429, headers: { 'retry-after': calls.length === 1 ? '600' : '3300' } });
    },
  });
  const request = letter => scheduler.request({ scope: account(letter), kind: 'probe', url: 'https://example.invalid/' });
  try {
    assert.equal(db.lotteryBudgetDb.prepare('SELECT COUNT(*) AS n FROM lottery_request_budget').get().n, 0);
    await request('a');
    scheduler.pause(account('a'), 'LOTTERY_BILIBILI_RATE_LIMITED');
    nowMs = 700_000;
    scheduler.resume(account('b'));
    await request('b');
    assert.deepEqual(calls, [100_000, 700_000]);
    assert.equal(budget.get({ scope: account('c'), nowMs }).holdReason, manual);
    budget.clearHold({ scope: '*', nowMs });
    assert.throws(() => scheduler.resume(account('c')), { code: 'LOTTERY_COOLING_DOWN' });
    await request('c');
    assert.deepEqual(calls, [100_000, 700_000, deadline]);
    assert.equal(budget.get({ scope: account('a'), nowMs }).holdReason, 'LOTTERY_BILIBILI_RATE_LIMITED');
  } finally { await scheduler.dispose(); closeDatabases(db); }
});
