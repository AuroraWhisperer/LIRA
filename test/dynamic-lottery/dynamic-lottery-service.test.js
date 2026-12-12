'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const path = require('node:path');
const test = require('node:test');
const { commentRecord, openLotteryDatabase } = require('../helpers/dynamic-lottery-fixture');
const { createScratchDirectory } = require('../helpers/scratch-directory');
const { createDynamicLotteryStore } = require('../../src/storage/dynamic-lottery-store');
const { createLotteryDrawStore } = require('../../src/storage/dynamic-lottery-draw-store');
const { createDynamicLotteryService, publicCode } = require('../../src/bilibili/dynamic-lottery/service');
const { normalizeRules, buildCandidatePool, assertSameContext } = require('../../src/bilibili/dynamic-lottery/rules');
const { routes } = require('../../src/server/routes/dynamic-lottery-routes');

const URL = 'https://t.bilibili.com/888';
const RULES = { winnerCount: 1, requireLike: false, requireRepost: false, requireFollow: false };

function verifiedAccountResponse() {
  return Response.json({ code: 0, data: { isLogin: true, mid: '999',
    wbi_img: { img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
      sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png' } } });
}

function seedTask(store, id, streamerId, overrides = {}) {
  store.createTask({
    id,
    streamerId,
    ownerUid: '999',
    dynamicId: '888',
    requestId: overrides.requestId || `request-${id}`,
    target: { kind: 'dynamic', url: URL, ownerUid: '999', description: '图文动态' },
    rules: { version: 2, entryAction: 'comment', requiredActions: [], winnerCount: 1, requireFollow: false,
      endsAtMs: 1_000, ...overrides.rules },
    nowMs: 1_000,
  });
  store.beginScan({ id: `scan-${id}`, taskId: id, sessionEpoch: 1, sources: ['comment'], startedAtMs: 1_000 });
  store.commitPage({
    taskId: id, scanId: `scan-${id}`, source: 'comment', expectedCursor: null, sessionEpoch: 1, committedAtMs: 2_000,
    page: { records: overrides.records || [commentRecord('1', '7')], nextCursor: null, ended: true },
  });
  return store.getTask(id);
}

// The fake upstream never answers by itself: each call waits until the test
// releases it, and an aborted job rejects with its abort reason.
function createFixture(t, database) {
  const db = database ?? openLotteryDatabase();
  const store = createDynamicLotteryStore(db);
  const drawStore = createLotteryDrawStore(db);
  let identity = { streamerId: '42', authorizationEpoch: 3 };
  let contextIdentity = identity;
  const requests = [];
  const paused = [];
  const resumed = [];
  const service = createDynamicLotteryService({
    store,
    drawStore,
    clock: { nowMs: () => 5_000, sleep: async () => {} },
    getIdentity: () => identity,
    getContext: async () => ({ ...contextIdentity, sessionEpoch: 1, cookieHeader: 'DedeUserID=999; SESSDATA=synthetic' }),
    request: (input) => new Promise((resolve, reject) => {
      requests.push({ input, resolve, reject });
      input.signal?.addEventListener('abort', () => reject(input.signal.reason), { once: true });
    }),
    resumeRequests: (streamerId) => resumed.push(streamerId),
    pauseRequests: (streamerId, code) => paused.push([streamerId, code]),
  });
  if (!database) t.after(async () => {
    try { await service.dispose(); } finally { db.close(); }
  });
  return {
    db, store, drawStore, service, requests, paused, resumed,
    // A lagging account context can still report the previous identity.
    setIdentity(value, { contextLags = false } = {}) {
      identity = value;
      if (!contextLags) contextIdentity = value;
    },
    async settle() {
      for (let index = 0; index < 100 && service.getState().job; index += 1) await new Promise(setImmediate);
      assert.equal(service.getState().job, null, 'background job settles');
    },
    async nextRequest() {
      for (let index = 0; index < 100 && !requests.length; index += 1) await new Promise(setImmediate);
      return requests.shift();
    },
  };
}

test('tasks are visible and actionable only by the owning streamer identity', async (t) => {
  const f = createFixture(t);
  const own = seedTask(f.store, 'own-task', '42');
  const foreign = seedTask(f.store, 'foreign-task', '43');
  assert.deepEqual(f.service.getState().tasks.map((task) => task.id), [own.id]);
  const longId = 'x'.repeat(65);
  for (let i = 0; i < 50; i += 1) seedTask(f.store, i === 1 ? longId : `recent-${i}`, '42');
  const history = f.service.getState({ taskId: own.id });
  assert.equal(history.tasks.length, 50);
  assert.ok(!history.tasks.some((task) => task.id === own.id));
  assert.equal(history.task.id, own.id);
  assert.equal(f.service.getState({ taskId: 'recent-0' }).task.id, 'recent-0');
  assert.throws(() => f.service.getState({ taskId: foreign.id }), { code: 'LOTTERY_TASK_NOT_FOUND' });
  for (const action of ['draw', 'resume']) {
    assert.throws(() => f.service.actOnTask({ taskId: foreign.id, action, revision: foreign.revision }),
      { code: 'LOTTERY_TASK_NOT_FOUND' });
  }
  assert.throws(() => f.service.getState({ taskId: longId }), { code: 'LOTTERY_TASK_NOT_FOUND' });
  assert.equal(f.requests.length, 0, 'a foreign task never reaches the upstream account');
  f.setIdentity({ streamerId: '43', authorizationEpoch: 1 });
  assert.deepEqual(f.service.getState().tasks.map((task) => task.id), [foreign.id]);
  f.db.prepare('UPDATE lottery_tasks SET rules_json = ? WHERE id = ?').run('{', own.id);
  assert.throws(() => f.service.getState({ taskId: own.id }), { code: 'LOTTERY_TASK_NOT_FOUND' });
  f.setIdentity({ streamerId: '43' });
  assert.throws(() => f.service.getState(), { code: 'LOTTERY_IDENTITY_UNAVAILABLE' });
});

test('the initial candidate count does not sort a ready pool', t => {
  const f = createFixture(t);
  const records = ['103', '101', '102'].map((uid, i) => commentRecord(String(i + 1), uid));
  const task = seedTask(f.store, 'count-only', '42', { records });
  const sorts = [];
  const sort = Array.prototype.sort;
  Array.prototype.sort = function (compare) {
    if (this.length && this.every(member => member?.source === 'comment' && member.uid)) sorts.push(this.length);
    return sort.call(this, compare);
  };
  try {
    assert.equal(f.service.getState({ taskId: task.id }).task.candidateCount, 3);
  } finally {
    Array.prototype.sort = sort;
  }
  assert.deepEqual(sorts, []);
});

test('progress polling reuses candidate counts only for the current task and authorization', async (t) => {
  const f = createFixture(t);
  const own = seedTask(f.store, 'cached-own', '42');
  const foreign = seedTask(f.store, 'cached-foreign', '43', {
    records: [commentRecord('1', '8'), commentRecord('2', '9')],
  });
  const getEvidence = f.store.getEvidence;
  let evidenceReads = 0;
  f.store.getEvidence = (...args) => {
    evidenceReads += 1;
    return getEvidence(...args);
  };
  assert.equal(f.service.actOnTask({ taskId: own.id, action: 'draw', revision: own.revision }).task.candidateCount, 1);
  assert.ok(await f.nextRequest());
  for (let index = 0; index < 5; index += 1) {
    const state = f.service.getState({ taskId: own.id });
    assert.equal(state.task.candidateCount, 1);
    assert.equal(state.job.kind, 'draw');
  }
  assert.equal(evidenceReads, 1, 'waiting for account verification must not reload an unchanged full candidate pool');
  f.setIdentity({ streamerId: '42', authorizationEpoch: 4 });
  assert.equal(f.service.getState({ taskId: own.id }).task.candidateCount, 1);
  assert.equal(evidenceReads, 2, 're-authorization does not reuse the previous identity snapshot');
  f.setIdentity({ streamerId: '43', authorizationEpoch: 1 });
  assert.equal(f.service.getState({ taskId: foreign.id }).task.candidateCount, 2);
  assert.throws(() => f.service.getState({ taskId: own.id }), { code: 'LOTTERY_TASK_NOT_FOUND' });
  f.setIdentity({ streamerId: '42', authorizationEpoch: 3 });
  assert.equal(f.service.getState({ taskId: own.id }).task.candidateCount, 1);
});

test('candidate count snapshots reflect writes, rollback, other connections and a replacement scan', async (t) => {
  const scratch = createScratchDirectory('lottery-count-', t);
  const dbPath = path.join(scratch, 'lottery.db');
  const f = createFixture(t, openLotteryDatabase(dbPath));
  let other;
  try {
    const task = seedTask(f.store, 'count-invalidation', '42');
    const count = () => f.service.getState({ taskId: task.id }).task.candidateCount;
    assert.equal(count(), 1);
    const setUid = f.db.prepare('UPDATE lottery_evidence SET uid = ? WHERE scan_id = ?');
    setUid.run('999', task.activeScanId);
    assert.equal(count(), 0, 'writes on the owning connection invalidate the snapshot');
    setUid.run('7', task.activeScanId);
    assert.equal(count(), 1);
    f.db.exec('BEGIN');
    setUid.run('999', task.activeScanId);
    assert.equal(count(), 0);
    f.db.exec('ROLLBACK');
    assert.equal(count(), 1, 'a snapshot of uncommitted evidence cannot survive rollback');
    other = openLotteryDatabase(dbPath);
    other.prepare('UPDATE lottery_evidence SET uid = ? WHERE scan_id = ?').run('999', task.activeScanId);
    assert.equal(count(), 0, 'another connection invalidates the snapshot without a task revision change');

    // Switch the active scan on the other connection after this poll has selected its task revision.
    const otherStore = createDynamicLotteryStore(other);
    const getResult = f.drawStore.getResult;
    f.drawStore.getResult = (taskId) => {
      f.drawStore.getResult = getResult;
      otherStore.beginScan({ id: 'replacement-scan', taskId, sessionEpoch: 2, sources: ['comment'], startedAtMs: 3000 });
      return getResult(taskId);
    };
    const selected = f.service.getState({ taskId: task.id }).task;
    assert.equal(selected.revision, task.revision);
    assert.equal(selected.scan.status, 'completed');
    assert.equal(count(), null);
    f.store.commitPage({
      taskId: task.id, scanId: 'replacement-scan', source: 'comment', expectedCursor: null,
      sessionEpoch: 2, committedAtMs: 4000,
      page: { records: [commentRecord('1', '8'), commentRecord('2', '9')], nextCursor: null, ended: true },
    });
    assert.equal(count(), 2);
  } finally {
    await f.service.dispose();
    other?.close();
    f.db.close();
  }
});

test('a create request is idempotent per streamer, conflicts on changed input and runs one job at a time', async (t) => {
  const f = createFixture(t);
  seedTask(f.store, 'stored', '42', { requestId: 'stored-request-0001', rules: { inputSignature: 'other-input' } });
  seedTask(f.store, 'foreign', '43', { requestId: 'request-aaaaaaaa-0001' });
  assert.throws(() => f.service.createTask({ ...RULES, url: URL, requestId: 'stored-request-0001' }),
    { code: 'LOTTERY_DRAW_CONFLICT' });
  assert.throws(() => f.service.createTask({ ...RULES, url: URL, requestId: 'short' }), { code: 'LOTTERY_RULES_INVALID' });

  const input = { ...RULES, url: URL, requestId: 'request-aaaaaaaa-0001' };
  assert.deepEqual(f.service.createTask(input).job, { kind: 'collect', taskId: null },
    'another streamer reusing the request ID does not block a new task');
  assert.deepEqual(f.resumed, ['42']);
  await f.nextRequest();
  assert.deepEqual(f.service.createTask(input).job, { kind: 'collect', taskId: null });
  assert.throws(() => f.service.createTask({ ...input, winnerCount: 2 }), { code: 'LOTTERY_DRAW_CONFLICT' });
  assert.throws(() => f.service.createTask({ ...input, requestId: 'request-bbbbbbbb-0002' }), { code: 'LOTTERY_BUSY' });
  const stored = f.store.getTask('stored');
  assert.throws(() => f.service.actOnTask({ taskId: stored.id, action: 'draw', revision: stored.revision }),
    { code: 'LOTTERY_BUSY' });
  assert.equal(f.requests.length, 0, 'repeated and rejected requests start no upstream work');
  assert.deepEqual(f.resumed, ['42'], 'a rejected request does not resume the paused budget');

  f.service.actOnTask({ action: 'pause' });
  await f.settle();
  assert.equal(f.service.getState().error, 'LOTTERY_OPERATION_PAUSED');
  assert.equal(f.store.listTasks('42').length, 1, 'the paused create stored no task');
});

test('cleared create requests cannot start another draw and conflicting input still fails within the owning streamer', async (t) => {
  const f = createFixture(t);
  const requestId = 'retired-request-0001';
  const inputSignature = createHash('sha256').update(JSON.stringify({
    url: URL, winnerCount: RULES.winnerCount, requiredActions: [], requireFollow: false,
  })).digest('hex');
  const previous = seedTask(f.store, 'retired', '42', { requestId, rules: { inputSignature } });
  f.db.prepare("UPDATE lottery_tasks SET status = 'completed' WHERE id = ?").run(previous.id);
  seedTask(f.store, 'next', '42');
  assert.equal(f.store.getTask(previous.id), null);
  const input = { ...RULES, url: URL, requestId };
  assert.throws(() => f.service.createTask(input), { code: 'LOTTERY_TASK_CLEARED' });
  assert.throws(() => f.service.createTask({ ...input, winnerCount: 2 }), { code: 'LOTTERY_DRAW_CONFLICT' });
  assert.equal(f.requests.length, 0);
  assert.deepEqual(f.resumed, []);
  f.setIdentity({ streamerId: '43', authorizationEpoch: 1 });
  assert.deepEqual(f.service.createTask(input).job, { kind: 'collect', taskId: null });
  assert.ok(await f.nextRequest(), 'another streamer may use the same request ID');
});

test('failed new task inspection preserves the previous completed result', async (t) => {
  const f = createFixture(t);
  const previous = seedTask(f.store, 'completed', '42');
  const evidence = f.store.getEvidence(previous.activeScanId)[0];
  const round = f.drawStore.freeze({ task: previous, members: [evidence], order: [evidence.uid], digest: 'fixture', nowMs: 3_000 });
  f.drawStore.setStatus(previous, 'drawing', '', 3_100);
  f.drawStore.recordCheck({ task: previous, roundId: round.id, index: 0, uid: evidence.uid,
    verification: { state: 'eligible', reason: 'fixture' }, nowMs: 3_200 });
  const before = f.drawStore.getResult(previous.id);
  f.service.createTask({ ...RULES, url: URL, requestId: 'failing-request-0001' });
  (await f.nextRequest()).reject(new Error('fixture inspection failure'));
  await f.settle();
  assert.deepEqual(f.service.getState().result, before);
  assert.equal(f.service.getState().task.id, previous.id);
  assert.equal(f.service.getState().task.requestId, previous.requestId, 'the client can distinguish history from the failed submission');
  assert.equal(f.store.findCreateReceipt('42', previous.requestId), null);
});

test('task actions validate the action and revision before any upstream request', async (t) => {
  const f = createFixture(t);
  const task = seedTask(f.store, 'task', '42');
  assert.throws(() => f.service.actOnTask({ taskId: task.id, action: 'delete', revision: task.revision }),
    { code: 'LOTTERY_RULES_INVALID' });
  for (const revision of [task.revision + 1, undefined, String(task.revision)]) {
    assert.throws(() => f.service.actOnTask({ taskId: task.id, action: 'draw', revision }), { code: 'LOTTERY_DRAW_CONFLICT' });
  }
  const legacy = seedTask(f.store, 'legacy', '42', { rules: { version: 1 } });
  assert.throws(() => f.service.actOnTask({ taskId: legacy.id, action: 'draw', revision: legacy.revision }),
    { code: 'LOTTERY_LEGACY_TASK' });
  assert.equal(f.requests.length, 0);
  assert.deepEqual(f.resumed, []);
});

test('each draw pause is recorded once and retries check the same candidate', async (t) => {
  const f = createFixture(t);
  const task = seedTask(f.store, 'pause-draw', '42', { rules: { requireFollow: true } });
  const act = action => f.service.actOnTask({ taskId: task.id, action, revision: f.store.getTask(task.id).revision });
  const events = () => f.db.prepare(
    "SELECT payload_json FROM lottery_events WHERE task_id = ? AND event_type = 'paused' ORDER BY id",
  ).all(task.id).map(row => JSON.parse(row.payload_json));
  act('draw');
  (await f.nextRequest()).resolve(verifiedAccountResponse());
  const relation = await f.nextRequest();
  assert.equal(relation.input.kind, 'relation');
  const paused = act('pause');
  act('pause');
  await f.settle();
  assert.equal(f.store.getTask(task.id).revision, paused.task.revision);
  assert.deepEqual(events(), [{ reason: 'LOTTERY_OPERATION_PAUSED', nextIndex: 0 }]);

  act('resume');
  (await f.nextRequest()).resolve(Response.json({ code: 0, data: { be_relation: { attribute: 7 } } }));
  await f.settle();
  assert.deepEqual(events(), [
    { reason: 'LOTTERY_OPERATION_PAUSED', nextIndex: 0 },
    { reason: 'LOTTERY_RELATION_UNKNOWN', nextIndex: 0 },
  ]);
  act('resume');
  (await f.nextRequest()).resolve(Response.json({ code: 0, data: { be_relation: { attribute: 2 } } }));
  await f.settle();
  const result = f.drawStore.getResult(task.id);
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.winners.map(winner => winner.uid), ['7']);
});

test('failures expose only a public code to the same identity and pause the shared budget on challenges', async (t) => {
  const f = createFixture(t);
  const task = seedTask(f.store, 'task', '42');
  f.service.actOnTask({ taskId: task.id, action: 'draw', revision: task.revision });
  assert.deepEqual(f.service.getState().job, { kind: 'draw', taskId: task.id });
  (await f.nextRequest()).reject(Object.assign(new Error('SESSDATA=synthetic upstream body'), { code: 'ECONNRESET' }));
  await f.settle();
  assert.equal(f.service.getState().error, 'LOTTERY_OPERATION_FAILED');
  assert.doesNotMatch(JSON.stringify(f.service.getState()), /SESSDATA|upstream body/u);
  f.setIdentity({ streamerId: '43', authorizationEpoch: 1 });
  assert.equal(f.service.getState().error, '', 'another streamer does not see the failure');

  f.setIdentity({ streamerId: '42', authorizationEpoch: 3 });
  f.service.actOnTask({ taskId: task.id, action: 'draw', revision: task.revision });
  (await f.nextRequest()).reject(Object.assign(new Error('challenge'), { code: 'LOTTERY_BILIBILI_CHALLENGE' }));
  await f.settle();
  assert.equal(f.service.getState().error, 'LOTTERY_BILIBILI_CHALLENGE');
  const other = seedTask(f.store, 'ready-other', '42');
  assert.equal(f.service.getState({ taskId: other.id }).error, '');
  assert.deepEqual(f.paused, [['42', 'LOTTERY_BILIBILI_CHALLENGE']]);

  for (const [code, expected] of [['LOTTERY_BUSY', 'LOTTERY_BUSY'], ['lottery_busy', 'LOTTERY_OPERATION_FAILED'],
    [`LOTTERY_${'A'.repeat(65)}`, 'LOTTERY_OPERATION_FAILED'], ['LOTTERY_BUSY\n', 'LOTTERY_OPERATION_FAILED'],
    [42, 'LOTTERY_OPERATION_FAILED'], [undefined, 'LOTTERY_OPERATION_FAILED']]) {
    assert.equal(publicCode({ code }), expected, String(code));
  }
});

test('an authorization change during a job cannot run it for the new identity', async (t) => {
  const f = createFixture(t);
  const task = seedTask(f.store, 'task', '42');
  f.service.actOnTask({ taskId: task.id, action: 'draw', revision: task.revision });
  f.setIdentity({ streamerId: '42', authorizationEpoch: 4 }, { contextLags: true });
  for (let index = 0; index < 20; index += 1) await new Promise(setImmediate);
  assert.equal(f.requests.length, 0, 'a job queued before re-authorization never runs with the stale account context');
  f.setIdentity({ streamerId: '42', authorizationEpoch: 3 });
  await f.settle();
  assert.equal(f.service.getState().error, 'LOTTERY_SESSION_CHANGED');

  f.service.actOnTask({ taskId: task.id, action: 'draw', revision: task.revision });
  const pending = await f.nextRequest();
  f.setIdentity({ streamerId: '42', authorizationEpoch: 4 });
  assert.equal(f.service.getState().job, null, 'the old job is not reported to the new authorization');
  pending.resolve(new Response(JSON.stringify({ code: 0, data: { isLogin: true, mid: '999',
    wbi_img: { img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
      sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png' } } }),
  { headers: { 'content-type': 'application/json' } }));
  for (let index = 0; index < 100 && f.requests.length === 0; index += 1) await new Promise(setImmediate);
  await f.service.dispose();
  assert.equal(f.requests.length, 0, 'no request is made after the identity changed');
  assert.equal(f.drawStore.getResult(task.id), null, 'no draw result is written');
});

test('identity cancellation reaches a collecting page and drains it without storing stale evidence', async (t) => {
  const f = createFixture(t);
  const authorization = new AbortController();
  f.setIdentity({ streamerId: '42', authorizationEpoch: 3, signal: authorization.signal });
  const task = f.store.createTask({
    id: 'pending-page', streamerId: '42', ownerUid: '999', dynamicId: '888', requestId: 'pending-page-request',
    target: { kind: 'dynamic', url: URL, ownerUid: '999', commentOid: '777', commentType: 11 },
    rules: { version: 2, entryAction: 'comment', requiredActions: [], winnerCount: 1, requireFollow: false, endsAtMs: 1_000 },
    nowMs: 1_000,
  });
  f.service.actOnTask({ taskId: task.id, action: 'resume', revision: task.revision });
  (await f.nextRequest()).resolve(verifiedAccountResponse());
  const page = await f.nextRequest();
  assert.equal(page.input.kind, 'comment_page');
  authorization.abort(Object.assign(new Error('identity changed'), { code: 'LOTTERY_SESSION_CHANGED' }));
  await f.service.drainInvalidated();
  assert.equal(page.input.signal.aborted, true);
  assert.equal(f.service.getState().job, null);
  const scan = f.store.getActiveScan(task.id);
  assert.equal(scan.status, 'paused');
  assert.equal(f.store.getEvidence(scan.id).length, 0);
});

test('routes map public lottery codes to HTTP statuses without raw errors', async () => {
  const call = async (dynamicLottery) => {
    const res = { headers: {}, setHeader(name, value) { this.headers[name] = value; },
      writeHead(status) { this.status = status; }, end(body) { this.body = JSON.parse(body); } };
    await routes['GET /api/bilibili/dynamic-lottery/state']({ dynamicLottery }, { query: new URLSearchParams() }, res);
    return res;
  };
  const failing = (error) => ({ getState() { throw error; } });
  for (const [error, status, code] of [
    [{ code: 'LOTTERY_IDENTITY_UNAVAILABLE' }, 403, 'LOTTERY_IDENTITY_UNAVAILABLE'],
    [{ code: 'LOTTERY_TASK_NOT_FOUND' }, 404, 'LOTTERY_TASK_NOT_FOUND'],
    [{ code: 'LOTTERY_BUSY' }, 409, 'LOTTERY_BUSY'],
    [{ code: 'LOTTERY_DRAW_CONFLICT' }, 409, 'LOTTERY_DRAW_CONFLICT'],
    [new Error('/data/lottery.sqlite is locked'), 400, 'LOTTERY_OPERATION_FAILED'],
  ]) {
    const res = await call(failing(Object.assign(new Error('raw detail'), error)));
    assert.equal(res.status, status, code);
    assert.deepEqual(res.body, { ok: false, error: code });
    assert.equal(res.headers['Cache-Control'], 'no-store');
  }
  assert.equal((await call(null)).status, 503);
});

test('rules accept only bounded winners and boolean requirements', () => {
  assert.equal(normalizeRules({ ...RULES, submittedAtMs: 1999 }, 2001).endsAtMs, 1999);
  assert.equal(normalizeRules({ ...RULES, submittedAtMs: 2005 }, 2001).endsAtMs, 2001);
  for (const winnerCount of [1, 100]) {
    assert.equal(normalizeRules({ ...RULES, winnerCount }, 10).winnerCount, winnerCount);
  }
  assert.deepEqual(normalizeRules({ ...RULES, requireLike: true, requireRepost: true }, 10).requiredActions, ['like', 'repost']);
  for (const input of [null, [], { ...RULES, winnerCount: 0 }, { ...RULES, winnerCount: 101 }, { ...RULES, winnerCount: 1.5 },
    { ...RULES, winnerCount: '1' }, { ...RULES, requireLike: 'true' }, { ...RULES, requireFollow: undefined }]) {
    assert.throws(() => normalizeRules(input, 10), { code: 'LOTTERY_RULES_INVALID' });
  }
});

test('the comment pool and winners include the entire submitted second and exclude the next one', async t => {
  const f = createFixture(t);
  const submittedAtMs = 2_200;
  f.service.createTask({ ...RULES, url: URL, requestId: 'cutoff-second-0001', winnerCount: 4, submittedAtMs });
  (await f.nextRequest()).resolve(verifiedAccountResponse());
  (await f.nextRequest()).resolve(Response.json({ code: 0, data: { item: {
    id_str: '888', type: 'DYNAMIC_TYPE_DRAW', basic: { comment_id_str: '888', comment_type: 11 },
    modules: { module_author: { mid: '999', pub_ts: 1 } },
  } } }));
  const replies = [-1100, -100, 600, 1100].map((offset, index) => ({
    rpid_str: String(10 + index), member: { mid: String(101 + index) }, content: { message: '参加' },
    ctime: Math.floor((submittedAtMs + offset) / 1000),
  }));
  (await f.nextRequest()).resolve(Response.json({ code: 0, data: { replies, cursor: { is_end: true } } }));
  await f.settle();
  const { task } = f.service.getState();
  assert.equal(task.candidateCount, 3);
  f.service.actOnTask({ taskId: task.id, revision: task.revision, action: 'draw' });
  await f.settle();
  assert.deepEqual(f.service.getState().result.winners.map(winner => winner.uid).sort(), ['101', '102', '103']);
});

test('the candidate pool requires every selected reaction and excludes the owner and late comments', () => {
  const comment = (uid, occurredAtMs = 900) => ({ source: 'comment', uid, recordId: `c-${uid}`, occurredAtMs });
  const reaction = (source, uid) => ({ source, uid, recordId: `${source}-${uid}`, occurredAtMs: null });
  const sources = { comment: { coverage: 'exhausted' }, like: { coverage: 'exhausted' }, repost: { coverage: 'exhausted' } };
  const evidence = [comment('1'), comment('22', 1_000), comment('3'), comment('4', 1_001), comment('999'), comment('1'),
    reaction('like', '1'), reaction('like', '22'), reaction('like', '4'), reaction('like', '999'),
    reaction('repost', '1'), reaction('repost', '3'), reaction('repost', '4'), reaction('repost', '999')];
  const pool = (requiredActions, scanSources = sources) => buildCandidatePool({
    task: { ownerUid: '999', rules: { requiredActions, endsAtMs: 1_000 } },
    scan: { status: 'completed', sources: scanSources },
    evidence,
  }).map((candidate) => candidate.uid);
  assert.deepEqual(pool([]), ['1', '3', '22']);
  assert.deepEqual(pool(['like']), ['1', '22']);
  assert.deepEqual(pool(['repost']), ['1', '3']);
  assert.deepEqual(pool(['like', 'repost']), ['1']);
  assert.throws(() => pool(['like'], { ...sources, like: { coverage: 'partial' } }), { code: 'LOTTERY_COLLECTION_INCOMPLETE' });
  assert.throws(() => buildCandidatePool({ task: { ownerUid: '999', rules: { requiredActions: [], endsAtMs: 1 } },
    scan: { status: 'completed', sources }, evidence: [comment('1', null)] }), { code: 'LOTTERY_UPSTREAM_INVALID' });
});

test('the request context must keep streamer, authorization and session epochs', () => {
  const context = { streamerId: '42', authorizationEpoch: 3, sessionEpoch: 1 };
  assert.doesNotThrow(() => assertSameContext(context, { ...context }));
  for (const change of [{ streamerId: '43' }, { authorizationEpoch: 4 }, { sessionEpoch: 2 }]) {
    assert.throws(() => assertSameContext(context, { ...context, ...change }), { code: 'LOTTERY_SESSION_CHANGED' });
  }
  assert.throws(() => assertSameContext(null, context), { code: 'LOTTERY_SESSION_CHANGED' });
});
