'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { loadModuleExports } = require('../helpers/frontend-modules');

async function createFixture({ json = JSON } = {}) {
  const requests = [];
  const urls = [];
  const timers = new Map();
  const events = [];
  class Socket {
    constructor() {
      this.handlers = new Map();
    }
    addEventListener(name, handler) {
      this.handlers.set(name, handler);
    }
    receive(payload) {
      this.handlers.get('message')({ data: JSON.stringify(payload) });
    }
  }
  const window = {
    dispatchEvent(event) {
      events.push(event);
    },
  };
  const [{ StateService }, { eventBus }] = await loadModuleExports([
    path.resolve('public/js/admin/state.js'), path.resolve('public/js/shared/event-bus.js'),
  ], {
    JSON: json,
    window,
    location: { protocol: 'http:', host: '127.0.0.1:3000' },
    WebSocket: Socket,
    Event,
    CustomEvent: class {
      constructor(type, options) {
        this.type = type;
        this.detail = options.detail;
      }
    },
    URLSearchParams,
    fetch: (url) => {
      urls.push(url);
      return new Promise((resolve) => requests.push((data) => resolve({ json: async () => ({ ok: true, data }) })));
    },
    setTimeout(callback) { const id = {}; timers.set(id, callback); return id; },
    clearTimeout(id) { timers.delete(id); },
  });
  const service = new StateService();
  service.connectSocket();
  return { service, requests, urls, timers, events, eventBus };
}

test('song filters only read songs and identical pending refreshes share a request', async () => {
  const { service, requests, urls } = await createFixture();
  const options = { filters: { query: 'example' } };
  const first = service.reloadSongs(options);
  const second = service.reloadSongs(options);
  assert.deepEqual(urls, ['/api/songs?query=example']);
  requests[0]([{ id: 1 }]);
  await Promise.all([first, second]);
  assert.equal(urls.length, 1);
  assert.equal(service.getSongs()[0].id, 1);
});

test('snapshot comparison avoids serializing large fields and sees mutable and realtime updates', async () => {
  let serialized = 0;
  const { service, eventBus } = await createFixture({ json: { parse: JSON.parse,
    stringify(value) { serialized++; return JSON.stringify(value); } } });
  const changes = [];
  eventBus.on('state:loaded', (payload) => changes.push(Array.from(payload.changedKeys)));
  const snapshot = { settings: { roomId: '123' }, lyricTimeline: { lines: Array.from({ length: 2000 }, (_, i) => [i, '歌词']) } };
  service.applySnapshot(snapshot);
  service.applySnapshot(structuredClone(snapshot));
  assert.equal(changes.length, 1);
  service.getAppState().settings.roomId = 'local';
  service.applySnapshot(structuredClone(snapshot));
  assert.deepEqual(changes.at(-1), ['settings']);
  service.applyRealtimeField('lyricTimeline', { lines: [[1, '更新']] });
  service.applySnapshot(structuredClone(snapshot));
  assert.deepEqual(changes.at(-1), ['lyricTimeline']);
  assert.equal(serialized, 0);
});

test('mutation refresh consumes its queued song notification but preserves later invalidation', async () => {
  const { service, requests, urls, timers } = await createFixture();
  service.ws.receive({ type: 'snapshot', reason: 'songs:add', state: { categories: [] } });
  const mutationRefresh = service.reloadAll();
  requests[0]({ categories: [] });
  await new Promise(setImmediate);
  assert.equal(timers.size, 0);
  assert.deepEqual(urls, ['/api/state', '/api/songs?']);
  service.ws.receive({ type: 'snapshot', reason: 'cloud:songs', state: { categories: [] } });
  const [id, refresh] = [...timers][0];
  timers.delete(id);
  refresh();
  assert.equal(urls.length, 3);
  requests[2]([{ id: 2 }]);
  await new Promise(setImmediate);
  requests[1]([{ id: 1 }]);
  await mutationRefresh;
  assert.equal(service.getSongs()[0].id, 2);
});

test('a mutation without a socket echo cannot reuse a pre-mutation song request', async () => {
  const { service, requests, urls } = await createFixture();
  const old = service.reloadSongs();
  const mutationRefresh = service.reloadAll();
  requests[1]({ categories: [] });
  await new Promise(setImmediate);
  assert.deepEqual(urls, ['/api/songs?', '/api/state', '/api/songs?']);
  requests[2]([{ id: 2 }]);
  await mutationRefresh;
  requests[0]([{ id: 1 }]);
  await old;
  assert.equal(service.getSongs()[0].id, 2);
});

test('an older HTTP snapshot cannot replace a newer WebSocket snapshot', async () => {
  const { service, requests } = await createFixture();
  const reload = service.reloadState();
  service.ws.receive({
    type: 'snapshot',
    state: {
      settings: { roomId: 'new' },
      categories: [{ name: 'new' }],
      overtime: { revision: 8 },
    },
  });
  requests[0]({
    settings: { roomId: 'old' },
    categories: [],
    overtime: { revision: 7 },
  });
  await reload;
  assert.equal(service.getAppState().settings.roomId, 'new');
  assert.equal(service.getAppState().categories[0].name, 'new');
  assert.equal(service.getAppState().overtime.revision, 8);
});

test('HTTP hydration keeps newer partial updates while accepting unrelated fields', async () => {
  const { service, requests } = await createFixture();
  const reload = service.reloadState();
  service.ws.receive({ type: 'overtime:update', state: { revision: 8 } });
  service.ws.receive({ type: 'wesing-state', state: { track: 'new' } });
  service.ws.receive({ type: 'lyric-timeline', timeline: { sequence: 9 } });
  requests[0]({
    settings: { roomId: '123' },
    overtime: { revision: 7 },
    weSing: { track: 'old' },
    lyricTimeline: { sequence: 8 },
  });
  await reload;
  assert.equal(service.getAppState().settings.roomId, '123');
  assert.equal(service.getAppState().overtime.revision, 8);
  assert.equal(service.getAppState().weSing.track, 'new');
  assert.equal(service.getAppState().lyricTimeline.sequence, 9);
});

test('reconnect receipts and socket statuses keep the newest live status and preserve unrelated queue updates', async () => {
  const { service, requests, eventBus } = await createFixture();
  const status = i => ({ revision: i, updatedAt: '2026-12-01T00:00:00.000Z', message: `状态 ${i}` });
  const changes = [];
  eventBus.on('state:loaded', payload => changes.push(Array.from(payload.changedKeys)));
  service.applySnapshot({ liveStatus: status(1) });
  const first = service.beginLiveStatusRefresh();
  const apply = service.beginLiveStatusRefresh();
  const hydration = service.reloadState();
  service.ws.receive({ type: 'snapshot:patch', state: { liveStatus: status(2) } });
  apply(status(4));
  first(status(3));
  assert.deepEqual(changes.at(-1), ['liveStatus']);
  requests[0]({ liveStatus: status(1) }); await hydration;
  service.ws.receive({ type: 'snapshot:patch', state: { liveStatus: status(3), queue: { waiting: [{ id: 2 }] } } });
  assert.deepEqual(changes.at(-1), ['queue']);
  assert.equal(service.getAppState().liveStatus.message, status(4).message);
  const applyNext = service.beginLiveStatusRefresh();
  const newerRequest = service.beginLiveStatusRefresh();
  const freshHydration = service.reloadState();
  newerRequest(status(5));
  applyNext(status(6));
  assert.equal(service.getAppState().liveStatus.revision, 6);
  requests[1]({ liveStatus: status(7) }); await freshHydration;
  service.ws.receive({ type: 'snapshot:patch', state: { liveStatus: status(6) } });
  assert.equal(service.getAppState().liveStatus.revision, 7);
  const late = service.beginLiveStatusRefresh();
  service.ws.receive({ type: 'snapshot:patch', state: { liveStatus: status(9) } });
  late(status(8));
  assert.equal(service.getAppState().liveStatus.message, status(9).message);
  const oldRuntime = service.beginLiveStatusRefresh();
  service.ws.receive({ type: 'snapshot', reason: 'connect', state: { liveStatus: status(1) } });
  oldRuntime(status(7));
  assert.equal(service.getAppState().liveStatus.message, status(1).message);
});

test('legacy socket delivery survives a wall clock rollback and fences pending HTTP receipts', async () => {
  const { service, requests } = await createFixture();
  const connected = { connected: true, updatedAt: '2026-12-01T12:00:10Z' };
  const disconnected = { connected: false, updatedAt: '2026-12-01T12:00:00Z' };
  service.ws.receive({ type: 'snapshot', reason: 'connect', state: { liveStatus: connected } });
  const receipt = service.beginLiveStatusRefresh();
  const hydration = service.reloadState();
  service.ws.receive({ type: 'snapshot:patch', state: { liveStatus: disconnected } });
  assert.equal(service.getAppState().liveStatus.connected, false);
  receipt(connected);
  requests[0]({ liveStatus: connected });
  await hydration;
  assert.equal(service.getAppState().liveStatus.connected, false);
  const earlier = service.beginLiveStatusRefresh();
  const later = service.beginLiveStatusRefresh();
  earlier(connected);
  assert.equal(service.getAppState().liveStatus.connected, false);
  later(connected);
  assert.equal(service.getAppState().liveStatus.connected, true);
});

test('negotiated snapshot patches preserve music events across HTTP hydration and full reconnects', async () => {
  const { service, requests, events } = await createFixture();
  service.ws.receive({ type: 'snapshot', reason: 'connect', state: { lyricTimeline: { sequence: 1 }, gifts: { count: 0 } } });
  const reload = service.reloadState();
  service.ws.receive({ type: 'lyric-timeline', timeline: { sequence: 2 } });
  service.ws.receive({ type: 'snapshot:patch', reason: 'bilibili:gift', reasons: ['component:styles', 'bilibili:gift'],
    state: { gifts: { count: 1 } } });
  assert.equal(events.filter(event => event.type === 'component-styles:changed').length, 1);
  assert.equal(service.getAppState().lyricTimeline.sequence, 2);
  assert.equal(service.getAppState().gifts.count, 1);
  requests[0]({ lyricTimeline: { sequence: 1 }, gifts: { count: 0 }, settings: { roomId: '123' } });
  await reload;
  assert.equal(service.getAppState().lyricTimeline.sequence, 2);
  assert.equal(service.getAppState().gifts.count, 1);
  assert.equal(service.getAppState().settings.roomId, '123');
  service.ws.receive({ type: 'snapshot', reason: 'connect', state: { lyricTimeline: null, gifts: { count: 0 } } });
  assert.equal(service.getAppState().lyricTimeline, null);
  assert.equal(service.getAppState().gifts.count, 0);
});

test('snapshots preserve newer overtime and lyric revisions', async () => {
  const { service } = await createFixture();
  service.ws.receive({ type: 'overtime:update', state: { revision: 8 } });
  service.ws.receive({
    type: 'lyric-state',
    state: { generation: 1, sequence: 9 },
  });
  service.ws.receive({
    type: 'snapshot',
    state: {
      overtime: { revision: 7 },
      lyricState: { generation: 1, sequence: 8 },
    },
  });
  assert.equal(service.getAppState().overtime.revision, 8);
  assert.equal(service.getAppState().lyricState.sequence, 9);
});

test('same-revision quantity-limit messages update only the settlement counts in shared overtime state', async () => {
  const { service, requests, eventBus } = await createFixture();
  const updates = [];
  eventBus.on('overtime:updated', update => updates.push(update));
  const send = (reason, state, adjustment) => service.ws.receive({ type: 'overtime:update', reason, state, adjustment });
  const baseline = { revision: 4, status: 'running', effectiveRemainingMs: 9000, serverNowMs: 1000,
    rules: [{ giftId: 'A' }], settlements: [{ giftEventId: 7 }], pendingCount: 0, quantityLimitedCount: 0 };
  service.ws.receive({ type: 'snapshot', reason: 'connect', state: { overtime: baseline } });
  const reload = service.reloadState();
  const counts = { revision: 4, pendingCount: 2, quantityLimitedCount: 1 };
  send('quantity-limit', { ...counts, status: 'paused', effectiveRemainingMs: 0, serverNowMs: 800,
    rules: [], settlements: [] }, { giftEventId: 7 });

  const current = service.getAppState().overtime;
  assert.equal(current.pendingCount, 2);
  assert.equal(current.quantityLimitedCount, 1);
  assert.equal(current.status, 'running');
  assert.equal(current.effectiveRemainingMs, 9000);
  assert.equal(current.serverNowMs, 1000);
  assert.equal(current.rules[0].giftId, 'A');
  assert.equal(current.settlements[0].giftEventId, 7);
  assert.equal(updates.length, 1);
  assert.deepEqual({ ...updates[0].state }, counts);
  assert.equal(updates[0].adjustment, undefined);

  send('quantity-limit', counts);
  send('quantity-limit', { ...counts, revision: 3, pendingCount: 5 });
  send('quantity-limit', { revision: 4, pendingCount: 5 });
  send('quantity-limit', { ...counts, quantityLimitedCount: 3 });
  send('gift', { ...counts, pendingCount: 5 }, { giftEventId: 7 });
  requests[0]({ overtime: baseline, settings: { roomId: '123' } });
  await reload;
  assert.equal(service.getAppState().overtime, current);
  assert.equal(service.getAppState().settings.roomId, '123');
  assert.equal(updates.length, 1);

  const applied = { revision: 5, effectiveRemainingMs: 14000 };
  send('gift', applied, { giftEventId: 8 });
  send('gift', applied, { giftEventId: 8 });
  assert.equal(service.getAppState().overtime.revision, 5);
  assert.equal(updates.length, 2);
  assert.equal(updates[1].adjustment.giftEventId, 8);
});

test('gift-only snapshots do not redispatch unchanged settings', async () => {
  const { service, events, eventBus } = await createFixture();
  const changes = [];
  eventBus.on('state:loaded', (payload) => changes.push(payload.changedKeys));
  const state = { settings: { roomId: '123' }, gifts: { recent: [] } };
  service.ws.receive({ type: 'snapshot', state });
  service.ws.receive({
    type: 'snapshot',
    state: { ...state, gifts: { recent: [{ id: 1 }] } },
  });
  assert.equal(events.filter((event) => event.type === 'app:settings-state').length, 1);
  assert.deepEqual(Array.from(changes[1]), ['gifts']);
});

test('gift events are forwarded only for gift snapshot reasons', async () => {
  const { service, eventBus } = await createFixture();
  const reasons = [];
  eventBus.on('gift:received', (payload) => reasons.push(payload.reason));
  for (const reason of [
    'bilibili:gift', 'gift:clear-recent', 'database:clear-gifts', 'database:clear-all',
    'gift:source', 'connect', 'cloud:songs', 'settings:update', 'gift:unknown', undefined,
  ]) {
    service.ws.receive({ type: 'snapshot', reason, state: { gifts: { recent: [] } } });
  }
  assert.deepEqual(reasons, ['bilibili:gift', 'gift:clear-recent', 'database:clear-gifts', 'database:clear-all', 'gift:source', 'connect']);
});

test('song statistics distinguish a successful board entry from ordinary SC updates and retractions', async () => {
  const { service, eventBus } = await createFixture();
  let changes = 0;
  eventBus.on('queue:song-statistics-changed', () => changes++);
  const sc = (requestResults, superChats) => service.ws.receive({
    type: 'snapshot:patch', reason: 'bilibili:superchat', state: { queue: { requestResults }, superChats },
  });
  const rejected = { id: 'first', accepted: false };
  const accepted = { id: 'second', accepted: true };
  sc([rejected], [{ id: 1 }]);
  assert.equal(changes, 0);
  sc([rejected, accepted], [{ id: 1 }]);
  sc([accepted], []);
  assert.equal(changes, 1);
  service.ws.receive({ type: 'snapshot', reason: 'connect', state: { queue: { requestResults: [accepted] } } });
  service.ws.receive({ type: 'snapshot', reasons: ['database:clear', 'queue:add'], state: { queue: {} } });
  assert.equal(changes, 3);
});

test('catalog changes forward new asset revisions once and reject unversioned frames', async () => {
  const { service, eventBus } = await createFixture();
  const updates = [];
  eventBus.on('gift:catalog_updated', ({ snapshot }) => updates.push(snapshot.assetsUpdatedAt));
  const snapshot = { version: 'catalog-1', gifts: [{ id: '1', imagePath: '/gift.webp' }], assetsUpdatedAt: 'assets-1' };
  for (const current of [{ gifts: [] }, snapshot, snapshot, { ...snapshot, assetsUpdatedAt: 'assets-2' }]) {
    service.ws.receive({ type: 'gift-catalog:update', snapshot: current });
  }
  assert.deepEqual(updates, ['assets-1', 'assets-2']);
});

test('a reconnect snapshot accepts restarted overtime without letting old HTTP restore the previous server', async () => {
  const { service, requests, eventBus } = await createFixture();
  service.ws.receive({ type: 'overtime:update', state: { revision: 90 } });
  const pending = service.reloadState();
  service.ws.receive({
    type: 'snapshot',
    reason: 'connect',
    state: { overtime: { revision: 1, enabled: false } },
  });
  requests[0]({ overtime: { revision: 90, enabled: true } });
  await pending;
  assert.equal(service.getAppState().overtime.revision, 1);
  assert.equal(service.getAppState().overtime.enabled, false);
  const baselines = [];
  eventBus.on('state:loaded', event => baselines.push(event));
  service.ws.receive({ type: 'snapshot', reason: 'connect', state: service.getAppState() });
  assert.equal(baselines.length, 1, 'a reconnect establishes a clock anchor even if every value compares equal');
  assert.equal(baselines[0].isConnectionSnapshot, true);
  assert.deepEqual([...baselines[0].changedKeys], []);
  service.ws.receive({ type: 'overtime:update', state: { revision: 2 } });
  assert.equal(service.getAppState().overtime.revision, 2);
});
