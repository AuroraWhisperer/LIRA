'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const { registerPlannerCloudIpc } = require('../../src/electron/ipc/planner-cloud-ipc');
const { createRemoteLicenseClient } = require('../../src/electron/license/remote-license-client');
const { createFixture } = require('../helpers/cloud-sync-controller-fixture');
const { createHarness } = require('../helpers/license-manager-harness');

const BASE = 'http://127.0.0.1:31001';
const CREATED = '2026-12-12T10:00:00.000Z';
const TASK = { id: 'task_1', createdAt: CREATED, title: 'Sound check', stage: 'before', done: false };
const CHANGE = { collection: 'tasks', id: TASK.id, value: TASK };
const EVENT = { id: 'next', createdAt: CREATED, title: 'Stream', date: '2026-12-30', time: '20:00', reminderTime: '20:00', type: 'live', detail: '' };
const NOTE = { id: 'idea', createdAt: '2026-12-12T18:00:00+08:00', body: 'Test mic', type: 'idea', promotedTaskId: TASK.id, pinned: true };
const SNAPSHOT = { revision: 1, tasks: [TASK], events: [EVENT], notes: [NOTE] };

function desktop(t, licenseManager) {
  const cloud = createFixture({ licenseManager });
  const handlers = new Map();
  const ipcRenderer = new EventEmitter();
  const mainFrame = { url: `${BASE}/admin?desktop=1` };
  const sender = { mainFrame, isDestroyed: () => false, send: (name, data) => ipcRenderer.emit(name, {}, data) };
  const win = { webContents: sender, isDestroyed: () => false };
  const event = { sender, senderFrame: mainFrame };
  ipcRenderer.invoke = async (name, ...args) => handlers.get(name)(event, ...structuredClone(args));
  const dispose = registerPlannerCloudIpc({
    ipcMain: { handle: (name, handler) => handlers.set(name, handler), removeHandler: name => handlers.delete(name) },
    controller: cloud.controller.planner, getMainWindow: () => win, getDesktopBaseUrl: () => BASE,
  });
  t.after(() => { dispose(); cloud.controller.dispose(); });
  const bridges = {};
  const contextBridge = { exposeInMainWorld(name, bridge) { bridges[name] = bridge; } };
  vm.runInNewContext(fs.readFileSync(require.resolve('../../src/electron/preload'), 'utf8'), {
    require: () => ({ contextBridge, ipcRenderer }),
  });
  return { ...cloud, bridge: bridges.plannerCloud, event, mainFrame, dispose, handlers };
}

test('preload to device transport sends only the planner contract and returns public snapshots and error codes', async t => {
  const { manager, remote } = createHarness({ identity: { deviceId: 'd', publicKeyPem: 'public', accountName: 'fixture', streamerId: 1 } });
  t.after(() => manager.dispose());
  await manager.bootstrap();
  const requests = [];
  const responses = [
    Response.json({ revision: 0, tasks: [], events: [], notes: [], accessToken: 'private' }),
    Response.json({ revision: 0, unchanged: true }),
    Response.json({ ...SNAPSHOT, tasks: [{ ...TASK, token: 'private' }], internal: 'private' }),
    Response.json({ error: 'PLANNER_CONFLICT', message: 'private' }, { status: 409 }),
    Response.json({ error: 'PLANNER_LIMIT' }, { status: 400 }),
    Response.json({ error: 'RATE_LIMITED' }, { status: 429, headers: { 'Retry-After': '3' } }),
  ];
  const client = createRemoteLicenseClient({ baseUrl: remote.baseUrl, fetchImpl: async (url, init) => {
    requests.push({ url, ...init });
    return responses.shift();
  } });
  remote.getPlanner = client.getPlanner;
  remote.updatePlanner = client.updatePlanner;
  const { bridge, controller } = desktop(t, { getPlanner: manager.getPlanner, updatePlanner: manager.updatePlanner });
  await controller.start();
  const account = await bridge.getAccount();
  const { owner } = account;
  assert.deepEqual(account, { owner, accountName: 'fixture' });
  assert.ok(typeof owner === 'string' && owner && !owner.includes('fixture') && !owner.includes(remote.baseUrl));
  assert.deepEqual(await bridge.read(owner, null), { ok: true, data: { revision: 0, tasks: [], events: [], notes: [] } });
  assert.deepEqual(await bridge.read(owner, 0), { ok: true, data: { revision: 0, unchanged: true } });
  const body = { baseRevision: 0, changes: [
    CHANGE, { collection: 'events', id: EVENT.id, value: EVENT }, { collection: 'notes', id: NOTE.id, value: NOTE },
    { collection: 'events', id: 'old-event', value: null },
  ] };
  assert.deepEqual(await bridge.update(owner, body), { ok: true, data: SNAPSHOT });
  assert.deepEqual(await bridge.update(owner, body), { ok: false, error: 'PLANNER_CONFLICT' });
  assert.deepEqual(await bridge.update(owner, body), { ok: false, error: 'PLANNER_LIMIT' });
  assert.deepEqual(await bridge.read(owner, 1), { ok: false, error: 'RATE_LIMITED', retryAfterMs: 3000 });
  assert.deepEqual(requests.slice(0, 3).map(({ url, method }) => [method, url.slice(remote.baseUrl.length)]), [
    ['GET', '/api/device/planner'], ['GET', '/api/device/planner?since=0'], ['PUT', '/api/device/planner'],
  ]);
  assert.deepEqual(JSON.parse(requests[2].body), body);
  assert.ok(requests.every(request => request.headers.Authorization === 'Bearer token'));
  assert.equal(requests.length, 6);
});

test('only the live admin frame can request or receive planner data, and listeners detach', async t => {
  const read = Promise.withResolvers();
  let reads = 0;
  const f = desktop(t, { getPlanner() { reads++; return read.promise; } });
  const signals = [];
  const off = f.bridge.onChange(signal => signals.push(signal));
  assert.equal(await f.bridge.getAccount(), null);
  await f.controller.start();
  const { owner } = await f.bridge.getAccount();
  assert.deepEqual(signals, [{ owner, revision: null }]);
  f.mainFrame.url = `${BASE}/songs`;
  assert.equal(await f.bridge.getAccount(), null);
  assert.equal((await f.bridge.read(owner, null)).error, 'IPC_SOURCE_INVALID');
  f.emitCloud({ scopes: { planner: 1 } });
  assert.equal(signals.length, 1);
  f.mainFrame.url = `${BASE}/admin`;
  f.event.senderFrame = { ...f.mainFrame };
  assert.equal((await f.bridge.update(owner, {})).error, 'IPC_SOURCE_INVALID');
  f.event.senderFrame = f.mainFrame;
  assert.equal(f.handlers.get('planner-cloud:read')(f.event, owner, null, {}).error, 'IPC_ARGUMENTS_INVALID');
  assert.equal(reads, 0);
  const pending = f.bridge.read(owner, null);
  await new Promise(setImmediate);
  f.event.sender.mainFrame = { ...f.mainFrame };
  read.resolve(SNAPSHOT);
  assert.equal((await pending).error, 'IPC_SOURCE_INVALID');
  off();
  f.emitCloud({ scopes: { planner: 2 } });
  assert.equal(signals.length, 1);
  f.dispose();
  assert.equal(f.handlers.size, 0);
});

test('invalid owners, cursors and noncanonical or ambiguous batches never reach the license client', async t => {
  let calls = 0;
  const count = async () => { calls++; return SNAPSHOT; };
  const { bridge, controller } = desktop(t, { getPlanner: count, updatePlanner: count });
  await controller.start();
  const { owner } = await bridge.getAccount();
  assert.equal((await bridge.read('other', null)).error, 'PLANNER_OWNER_CHANGED');
  assert.equal((await bridge.read(owner, '0&other=1')).error, 'INVALID_PLANNER');
  for (const body of [
    { baseRevision: 0, changes: [CHANGE], streamerId: 1 },
    { baseRevision: -1, changes: [CHANGE] },
    { baseRevision: 0, changes: [] },
    { baseRevision: 0, changes: Array.from({ length: 101 }, (_, i) => ({ collection: 'notes', id: `n-${i}`, value: null })) },
    { baseRevision: 0, changes: [CHANGE, CHANGE] },
    { baseRevision: 0, changes: [CHANGE, { ...CHANGE, collection: 'settings', value: null }] },
    { baseRevision: 0, changes: [{ ...CHANGE, id: 'bad/id', value: null }] },
    { baseRevision: 0, changes: [{ ...CHANGE, id: 'different' }] },
    { baseRevision: 0, changes: [{ ...CHANGE, value: { ...TASK, createdAt: '2026-02-30T00:00:00Z' } }] },
    { baseRevision: 0, changes: [{ ...CHANGE, value: { ...TASK, history: [] } }] },
  ]) assert.equal((await bridge.update(owner, body)).error, 'INVALID_PLANNER');
  assert.equal(calls, 0);
});

test('incomplete snapshots and mismatched unchanged replies cannot acknowledge local edits', async t => {
  const replies = [{ revision: 2, unchanged: true }, { ...SNAPSHOT, events: null }, { ...SNAPSHOT, tasks: [TASK, TASK] }];
  const { bridge, controller } = desktop(t, {
    getPlanner: async () => replies.shift(), updatePlanner: async () => ({ revision: 1, unchanged: true }),
  });
  await controller.start();
  const { owner } = await bridge.getAccount();
  while (replies.length) assert.deepEqual(await bridge.read(owner, 1), { ok: false, error: 'INVALID_RESPONSE' });
  assert.equal((await bridge.update(owner, { baseRevision: 0, changes: [CHANGE] })).error, 'INVALID_RESPONSE');
});

test('a successful PUT must confirm each submitted edit or deletion to prevent a replay loop', async t => {
  const { bridge, controller } = desktop(t, { updatePlanner: async () => SNAPSHOT });
  await controller.start();
  const { owner } = await bridge.getAccount();
  for (const value of [{ ...TASK, done: true }, null]) {
    const changes = [{ ...CHANGE, value }];
    assert.equal((await bridge.update(owner, { baseRevision: 0, changes })).error, 'INVALID_RESPONSE');
  }
});
