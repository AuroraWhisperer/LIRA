'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createCloudAccountEndpoints } = require('../../src/electron/license/cloud-account-protocol');
const { createFixture } = require('../helpers/cloud-sync-controller-fixture');

function summary(revision) {
  return {
    settings: { initialized: true, revision: 2, values: { giftBlindBoxConfig: [] } },
    songs: { initialized: true, revision: 3 },
    bilibili: { initialized: false, revision: 0 },
    ...(revision !== undefined && { planner: { revision } }),
  };
}

function setup(t, licenseManager) {
  const f = createFixture({ licenseManager });
  const signals = [];
  const planner = f.controller.planner;
  const off = planner.onChange(data => signals.push(data));
  t.after(() => { off(); f.controller.dispose(); });
  return { ...f, planner, signals };
}

test('planner revisions use one cloud stream, resume, reconnect and the existing recovery deadline', async t => {
  let revision = 0, reads = 0;
  const streams = [];
  const remote = createCloudAccountEndpoints({
    readEventStream(path, token, { signal }, onOpen, onBlock) {
      const closed = Promise.withResolvers();
      signal.addEventListener('abort', closed.resolve, { once: true });
      streams.push({ path, signal, close: closed.resolve, emit: scopes => onBlock(`event: cloud-state-changed\ndata: ${JSON.stringify({ scopes })}`) });
      onOpen();
      return closed.promise;
    },
  });
  const f = setup(t, {
    watchCloudStateChangesInternal: options => remote.watchCloudStateChanges('fixture', options),
    async getCloudState() { reads++; return summary(revision); },
  });
  await f.controller.start();
  const { owner } = f.planner.getAccount();
  assert.deepEqual(f.signals, [{ owner, revision: 0 }]);
  const [stream] = streams;
  assert.equal(stream.path, '/api/device/cloud-state/events');
  stream.emit({ planner: 2 });
  stream.emit({ planner: 2 });
  stream.emit({ planner: 1 });
  stream.emit({ planner: '3' });
  await f.controller.whenIdle();
  assert.equal(reads, 1);
  assert.deepEqual(f.signals.map(s => s.revision), [0, 2]);
  revision = 3;
  stream.emit({ planner: 3, settings: 4 });
  await f.controller.whenIdle();
  assert.equal(reads, 2);
  assert.equal(streams.length, 1);
  revision = 4;
  await f.controller.syncNow();
  stream.close();
  await new Promise(setImmediate);
  revision = 5;
  const retry = [...f.timers.values()].find(timer => timer.delay === 1000);
  f.timers.delete(retry.id);
  retry.callback();
  await f.controller.whenIdle();
  assert.equal(streams.length, 2);
  stream.emit({ planner: 99 });
  revision = undefined;
  const [fallback] = f.timers.values();
  assert.equal(fallback.delay, 600_000);
  f.timers.delete(fallback.id);
  fallback.callback();
  await f.controller.whenIdle();
  assert.equal(reads, 5);
  assert.deepEqual(f.signals.map(s => s.revision), [0, 2, 3, 4, 5, null]);
  f.controller.dispose();
  assert.equal(streams[1].signal.aborted, true);
  assert.equal(f.timers.size, 0);
  assert.deepEqual(f.signals.at(-1), { owner: null, revision: null });
});

test('reauthorization restores planner access even while the cloud summary is backed off', async t => {
  let reads = 0;
  const f = setup(t, {
    async getCloudState() { reads++; throw Object.assign(new Error(), { retryAfterMs: 60_000 }); },
  });
  await assert.rejects(f.controller.start(), { retryAfterMs: 60_000 });
  const { owner } = f.planner.getAccount();
  f.emitState('blocked');
  f.emitState('authorized');
  await f.controller.whenIdle();
  assert.equal(reads, 1);
  assert.deepEqual(f.signals.at(-1), { owner, revision: null });
});

test('concurrent reads merge and a write echo is suppressed without losing a newer invalidation', async t => {
  let reads = 0, writes = 0;
  const f = setup(t, {
    async getPlanner() { reads++; return { revision: 0, unchanged: true }; },
    async updatePlanner() {
      writes++;
      f.emitCloud({ scopes: { planner: writes } });
      if (writes === 2) f.emitCloud({ scopes: { planner: 3 } });
      return { revision: writes, events: [], notes: [], tasks: [] };
    },
  });
  await f.controller.start();
  const { owner } = f.planner.getAccount();
  f.signals.length = 0;
  await Promise.all([f.planner.read(owner, 0), f.planner.read(owner, 0)]);
  assert.equal(reads, 1);
  const changes = [{ collection: 'tasks', id: 'old', value: null }];
  const update = () => f.planner.update(owner, { baseRevision: 0, changes });
  await Promise.all([update(), update()]);
  f.emitCloud({ scopes: { planner: 1 } });
  assert.equal(writes, 1);
  assert.equal(f.signals.length, 0);
  await f.planner.update(owner, { baseRevision: 1, changes });
  assert.deepEqual(f.signals, [{ owner, revision: 3 }]);
});

test('switching accounts aborts outstanding requests, rejects queued writes and isolates late replies even when the owner returns', async t => {
  let identity = { accountName: 'Alice', streamerId: 1 };
  let origin = 'https://one.example.test';
  const entered = Promise.withResolvers();
  const reply = Promise.withResolvers();
  let writes = 0;
  const f = setup(t, {
    getCloudSyncIdentity: () => identity,
    getRemoteBaseUrl: () => origin,
    getPlanner(since, { signal }) { entered.resolve(signal); return reply.promise; },
    async updatePlanner() { writes++; },
  });
  await f.controller.start();
  const { owner } = f.planner.getAccount();
  const late = assert.rejects(f.planner.read(owner, null), { code: 'PLANNER_OWNER_CHANGED' });
  const signal = await entered.promise;
  const update = () => f.planner.update(owner, { baseRevision: 0, changes: [{ collection: 'notes', id: 'old', value: null }] });
  const queued = assert.rejects(update(), { code: 'PLANNER_OWNER_CHANGED' });
  identity = { ...identity, streamerId: 2 };
  f.emitState('authorized');
  assert.equal(signal.aborted, true);
  assert.notEqual(f.planner.getAccount().owner, owner);
  await assert.rejects(update(), { code: 'PLANNER_OWNER_CHANGED' });
  f.emitState('blocked');
  assert.equal(f.planner.getAccount(), null);
  assert.deepEqual(f.signals.at(-1), { owner: null, revision: null });
  identity = { accountName: 'alice', streamerId: 1 };
  f.emitState('authorized');
  assert.equal(f.planner.getAccount().owner, owner);
  reply.resolve({ revision: 90, tasks: [], notes: [], events: [] });
  await Promise.all([late, queued, f.controller.whenIdle()]);
  assert.equal(writes, 0);
  f.emitCloud({ scopes: { planner: 1 } });
  assert.deepEqual(f.signals.at(-1), { owner, revision: 1 });
  origin = 'https://two.example.test';
  await f.controller.start();
  assert.notEqual(f.planner.getAccount().owner, owner);
});
