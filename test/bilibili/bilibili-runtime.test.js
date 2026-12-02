'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createBilibiliRuntime } = require('../../src/server/bilibili-runtime');

test('different live statuses retain their order within a single millisecond', t => {
  t.mock.method(require('../../src/shared/utils'), 'now', () => '2026-12-01T00:00:00.000Z');
  const runtime = createBilibiliRuntime({ settingsStore: {}, domainServices: {}, broadcastSnapshot() {} });
  t.after(() => runtime.stop());
  runtime.updateStatus({ connected: false });
  const before = { ...runtime.getLiveStatus() };
  runtime.updateStatus({ connected: true });
  const after = runtime.getLiveStatus();
  assert.equal(before.updatedAt, after.updatedAt);
  assert.ok(after.revision > before.revision);
});

test('configured-room guard counts update even while local danmaku monitoring is disabled', async (t) => {
  const settings = { roomId: '52030', enableBilibili: 'false' };
  const broadcasts = [];
  const pending = [];
  const setActiveDanmakuRoom = t.mock.fn();
  const runtime = createBilibiliRuntime({
    settingsStore: { getSettings: () => settings }, domainServices: {},
    broadcastSnapshot: reason => broadcasts.push(reason),
    setActiveDanmakuRoom,
    readRoomGuardCount(roomId, { signal }) {
      const read = Promise.withResolvers();
      pending.push({ ...read, roomId, signal });
      return read.promise;
    },
  });
  t.after(() => runtime.stop());
  runtime.configure();
  pending[0].resolve(1000);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(runtime.getRoomGuardState(), { roomId: '52030', count: 1000 });
  settings.roomId = '42';
  runtime.configure();
  assert.deepEqual(runtime.getRoomGuardState(), { roomId: '42', count: null });
  assert.equal(pending[0].signal.aborted, true);
  pending[1].resolve(999);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(runtime.getRoomGuardState(), { roomId: '42', count: 999 });
  assert.ok(broadcasts.includes('bilibili:room-guard'));
  setActiveDanmakuRoom.mock.resetCalls();
  const { liveStatus } = await runtime.reconnect();
  assert.equal(liveStatus.enabled, false);
  assert.deepEqual(setActiveDanmakuRoom.mock.calls.map(call => call.arguments[0]), ['']);
  assert.equal(pending[1].signal.aborted, true);
  assert.equal(pending[2].roomId, '42');
});

test('switching rooms with monitoring disabled clears only the previous owner profile', async (t) => {
  const { BilibiliApiClient } = require('../../src/bilibili/danmaku/api-client');
  const settings = { roomId: '44', danmakuMonitoringEnabled: 'false' };
  const lookup = t.mock.method(BilibiliApiClient.prototype, 'resolveRoomInfo', async () => ({
    ownerName: '新房主播', ownerAvatarUrl: 'fixture:new',
  }));
  const runtime = createBilibiliRuntime({
    settingsStore: { getSettings: () => settings },
    domainServices: { requesterTargets: { getLatestRandomRequester: () => null } },
    broadcastSnapshot() {}, readRoomGuardCount: async () => null,
  });
  t.after(() => runtime.stop());
  runtime.updateStatus({ roomId: '44', ownerName: '原房主播', ownerAvatarUrl: 'fixture:old' });
  runtime.configure();
  const sender = runtime.getDanmakuSender();
  assert.equal((await sender.getState()).roomName, '原房主播');
  assert.equal(lookup.mock.callCount(), 0);
  settings.roomId = '55';
  runtime.configure();
  const status = runtime.getLiveStatus();
  assert.deepEqual([status.roomId, status.ownerName, status.ownerAvatarUrl], ['55', '', '']);
  const room = await sender.getState();
  assert.deepEqual([room.roomId, room.roomName, room.roomAvatarUrl], ['55', '新房主播', 'fixture:new']);
  assert.equal(lookup.mock.callCount(), 1);
  settings.roomId = '';
  runtime.configure();
  assert.equal((await sender.getState()).roomName, '');
});

test('Bilibili runtime owns auth refresh, client replacement, and shutdown', async (t) => {
  const logs = [];
  t.mock.method(console, 'info', (line) => logs.push(line));
  const settings = {
    roomId: '123',
    enableBilibili: 'true',
  };
  const clients = [];
  const activeRooms = [];
  const runtime = createBilibiliRuntime({
    readRoomGuardCount: async () => null,
    settingsStore: { getSettings: () => settings },
    domainServices: {
      requesterTargets: { getLatestRandomRequester: () => null },
    },
    broadcastSnapshot() {},
    setActiveDanmakuRoom: (roomId) => activeRooms.push(roomId),
    buildClient(roomId, context) {
      const client = {
        roomId,
        context,
        restartCount: 0,
        stopCount: 0,
        apiClient: { updateAuth() {} },
        start() {},
        async restart() {
          this.restartCount += 1;
        },
        stop() {
          this.stopCount += 1;
        },
      };
      clients.push(client);
      return client;
    },
  });
  runtime.setAuthProvider({
    getAuthState: async () => ({ loggedIn: true, uid: 42 }),
    getCookieHeader: async () => 'SESSDATA=test',
    getUid: async () => 42,
  });

  await runtime.reconnect();

  assert.equal(clients.length, 1);
  assert.equal(clients[0].roomId, '123');
  assert.equal(clients[0].restartCount, 1);
  assert.deepEqual(clients[0].context.bilibiliAuthCache, {
    cookieHeader: 'SESSDATA=test',
    uid: 42,
  });
  assert.deepEqual(activeRooms, ['123']);
  const events = logs.map((line) => JSON.parse(line.split('[Bilibili][Diagnostic] ')[1]));
  assert.equal(events[0].event, 'refresh-requested');
  assert.ok(events.some((event) => event.event === 'auth-cache-changed'));
  const created = events.find((event) => event.event === 'listener-created');
  assert.equal(created.hasSessdata, true);
  assert.equal(created.clientGeneration, clients[0].context.bilibiliClientGeneration);
  assert.doesNotMatch(logs.join('\n'), /SESSDATA=test/);

  settings.enableBilibili = 'false';
  runtime.configure(true);
  assert.equal(activeRooms.at(-1), '');

  runtime.stop();
  assert.equal(clients[0].stopCount, 1);
  await assert.rejects(runtime.reconnect(), /shutting down/);
});

for (const cancellation of ['disable', 'disconnect', 'stop']) {
  test(`pending auth cannot start a client after ${cancellation}`, async (t) => {
    const auth = Promise.withResolvers();
    const fixture = createReplacementFixture({
      getCookieHeader: () => auth.promise,
    });
    t.after(() => fixture.runtime.stop());
    const pending = fixture.runtime.reconnect();
    await new Promise((resolve) => setImmediate(resolve));

    if (cancellation === 'disable') {
      fixture.settings.enableBilibili = 'false';
      fixture.runtime.configure();
    } else {
      fixture.runtime[cancellation]();
    }
    auth.resolve('synthetic-cookie');
    await pending;

    assert.equal(fixture.clients.length, 0);
  });
}

test('queued reconnect is invalidated before it starts and can be enabled again', async (t) => {
  const fixture = createReplacementFixture();
  t.after(() => fixture.runtime.stop());
  const pending = fixture.runtime.reconnect();
  fixture.settings.enableBilibili = 'false';
  fixture.runtime.configure();
  fixture.settings.enableBilibili = 'true';
  const resumed = fixture.runtime.reconnect();
  await Promise.all([pending, resumed]);

  assert.equal(fixture.clients.length, 1);
  assert.equal(fixture.clients[0].restartCount, 1);
});

test('a settings save during credential loading preserves the manual reconnect and its failure', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const read = Promise.withResolvers();
  const cookie = t.mock.fn(() => read.promise);
  const fixture = createReplacementFixture({
    getCookieHeader: cookie, async getAuthState() { throw new Error('account state unavailable'); },
  });
  t.after(() => fixture.runtime.stop());
  const manual = fixture.runtime.reconnect();
  await new Promise(resolve => setImmediate(resolve));
  // An independent sender status read fails without owning the pending listener.
  await assert.rejects(fixture.runtime.getDanmakuSender().getState(), { code: 'BILIBILI_AUTH_UNAVAILABLE' });
  t.mock.timers.tick(1000);
  await new Promise(resolve => setImmediate(resolve));
  fixture.runtime.configure(false, { onlyIfNeeded: true });
  const failure = assert.rejects(manual, { code: 'BILIBILI_AUTH_UNAVAILABLE' });
  read.reject(new Error('temporary credential read fault'));
  await failure;
  assert.equal(cookie.mock.callCount(), 2);
  assert.equal(fixture.clients.length, 0);
});

test('a new credential session replaces a same-room client that is still restarting', async t => {
  const restart = Promise.withResolvers();
  const f = createReplacementFixture({ restart: () => restart.promise });
  t.after(() => f.runtime.stop());
  let revision = 1;
  f.runtime.setAuthProvider({
    getSessionRevision: () => revision, getUid: async () => revision, getCookieHeader: async () => '',
  });
  const old = f.runtime.reconnect();
  await new Promise(resolve => setImmediate(resolve));
  revision++;
  f.runtime.configure(false, { onlyIfNeeded: true });
  restart.resolve();
  await old;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.clients[0].stopCount, 1);
  assert.equal(f.clients[1].context.bilibiliAuthCache.uid, 2);
});

test('a sender fault in a new credential session schedules recovery despite an obsolete pending read', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const obsolete = Promise.withResolvers();
  let revision = 1;
  let available = false;
  const f = createReplacementFixture();
  t.after(() => f.runtime.stop());
  f.runtime.setAuthProvider({
    getSessionRevision: () => revision, getUid: async () => revision, getAuthState: async () => ({}),
    async getCookieHeader() {
      if (revision === 1) return obsolete.promise;
      if (!available) throw new Error('new credentials temporarily unavailable');
      return 'recovered-cookie';
    },
  });
  const manual = assert.rejects(f.runtime.reconnect(), { code: 'BILIBILI_AUTH_UNAVAILABLE' });
  await new Promise(resolve => setImmediate(resolve));
  revision++;
  await assert.rejects(f.runtime.getDanmakuSender().getState(), { code: 'BILIBILI_AUTH_UNAVAILABLE' });
  obsolete.resolve('');
  await manual;
  available = true;
  t.mock.timers.tick(1000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.clients[0]?.context.bilibiliAuthCache.uid, 2);
});

test('a pending listener recovers if its session changes after a sender credential fault', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const oldCookie = Promise.withResolvers();
  let revision = 1;
  const f = createReplacementFixture();
  t.after(() => f.runtime.stop());
  f.runtime.setAuthProvider({
    getSessionRevision: () => revision, getUid: () => revision,
    getCookieHeader: () => revision === 1 ? oldCookie.promise : 'new-cookie',
    async getAuthState() { throw new Error('temporary sender failure'); },
  });
  const manual = assert.rejects(f.runtime.reconnect(), { code: 'BILIBILI_AUTH_UNAVAILABLE' });
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(f.runtime.getDanmakuSender().getState(), { code: 'BILIBILI_AUTH_UNAVAILABLE' });
  revision = 42;
  oldCookie.resolve('old-cookie');
  await manual;
  assert.equal(f.clients.length, 0);
  t.mock.timers.tick(1000);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.clients.map(client => client.context.bilibiliAuthCache.uid), [42]);
});

test('a sender credential fault survives a settings read failure until monitoring can be checked again', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const cookie = Promise.withResolvers();
  const f = createReplacementFixture({
    getCookieHeader: () => cookie.promise,
    async getAuthState() { throw new Error('temporary sender failure'); },
  });
  t.after(() => f.runtime.stop());
  const manual = assert.rejects(f.runtime.reconnect(), /diagnostic read failed/);
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(f.runtime.getDanmakuSender().getState(), { code: 'BILIBILI_AUTH_UNAVAILABLE' });
  Object.defineProperty(f.settings, 'paused', { configurable: true, get() { throw new Error('diagnostic read failed'); } });
  Object.defineProperty(f.settings, 'enableBilibili', { configurable: true, get() { throw new Error('monitoring read failed'); } });
  cookie.resolve('synthetic-cookie');
  await manual;
  t.mock.timers.tick(1000);
  assert.equal(f.clients.length, 0);
  delete f.settings.paused;
  Object.defineProperty(f.settings, 'enableBilibili', { value: 'true' });
  t.mock.timers.tick(2000);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.clients.map(client => client.context.bilibiliAuthCache.uid), [42]);
});

test('a successful listener takeover gives the next credential fault a fresh retry budget', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(console, 'warn', () => {});
  const pending = Promise.withResolvers();
  let readCookie = () => { throw new Error('temporarily unavailable'); };
  const f = createReplacementFixture({
    getCookieHeader: () => readCookie(),
    async getAuthState() { throw new Error('sender unavailable'); },
  });
  t.after(() => f.runtime.stop());
  const settled = () => new Promise(resolve => setImmediate(resolve));
  await assert.rejects(f.runtime.reconnect(), { code: 'BILIBILI_AUTH_UNAVAILABLE' });
  readCookie = () => pending.promise;
  t.mock.timers.tick(1000);
  await settled();
  await assert.rejects(f.runtime.getDanmakuSender().getState(), { code: 'BILIBILI_AUTH_UNAVAILABLE' });
  pending.resolve('synthetic-cookie');
  await settled();
  assert.equal(f.clients.length, 1);
  readCookie = () => { throw new Error('new credential fault'); };
  await assert.rejects(f.runtime.getDanmakuSender().getState(), { code: 'BILIBILI_AUTH_UNAVAILABLE' });
  assert.equal(f.clients[0].stopCount, 1);
  for (let elapsed = 0; elapsed < 6500; elapsed += 500) {
    t.mock.timers.tick(500);
    await settled();
  }
  readCookie = () => 'synthetic-cookie';
  t.mock.timers.tick(500);
  await settled();
  assert.deepEqual(f.clients.map(client => client.context.bilibiliAuthCache.uid), [42, 42]);
});

test('valid credentials on the last retry end the credential failure even if listener setup then fails', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(console, 'warn', () => {});
  let available = false;
  const f = createReplacementFixture({
    getCookieHeader() { if (!available) throw new Error('credentials unavailable'); return 'synthetic-cookie'; },
    async getAuthState() { throw new Error('new sender credential fault'); },
  });
  t.after(() => f.runtime.stop());
  const advance = async ms => { t.mock.timers.tick(ms); await new Promise(resolve => setImmediate(resolve)); };
  await assert.rejects(f.runtime.reconnect(), { code: 'BILIBILI_AUTH_UNAVAILABLE' });
  await advance(1000);
  await advance(2000);
  available = true;
  Object.defineProperty(f.settings, 'paused', { configurable: true, get() { throw new Error('diagnostic read failed'); } });
  await advance(4000);
  delete f.settings.paused;
  await advance(1000);
  assert.equal(f.clients.length, 0);
  await assert.rejects(f.runtime.getDanmakuSender().getState(), { code: 'BILIBILI_AUTH_UNAVAILABLE' });
  await advance(1000);
  assert.deepEqual(f.clients.map(client => client.context.bilibiliAuthCache.uid), [42]);
});

test('completing an old-room listener preserves the retry budget for the current room', async t => {
  const cookie = Promise.withResolvers();
  const timers = [];
  t.mock.method(global, 'setTimeout', (callback, ms) => {
    const timer = { callback, ms, unref() {} };
    if ([1000, 2000, 4000].includes(ms)) timers.push(timer);
    return timer;
  });
  t.mock.method(global, 'clearTimeout', timer => { if (timer) timer.cancelled = true; });
  t.mock.method(console, 'warn', () => {});
  let currentRoomFault = false;
  const f = createReplacementFixture({
    getCookieHeader() { if (currentRoomFault) throw new Error('credentials unavailable'); return cookie.promise; },
    async getAuthState() { throw new Error('sender unavailable'); },
  });
  t.after(() => f.runtime.stop());
  const manual = f.runtime.reconnect();
  await new Promise(resolve => setImmediate(resolve));
  f.settings.roomId = '99';
  await assert.rejects(f.runtime.getDanmakuSender().getState(), { code: 'BILIBILI_AUTH_UNAVAILABLE' });
  cookie.resolve('synthetic-cookie');
  await manual;
  currentRoomFault = true;
  for (const delay of [1000, 2000, 4000]) {
    const timer = timers.find(candidate => !candidate.cancelled && !candidate.ran);
    assert.equal(timer?.ms, delay);
    timer.ran = true;
    timer.callback();
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(timers.length, 3);
});

for (const changedRoom of ['99', '']) {
  test(`recovery rechecks ${changedRoom ? 'a changed room' : 'disabled monitoring'} before waiting for pending auth`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const cookie = Promise.withResolvers();
    const f = createReplacementFixture({
      getCookieHeader: () => cookie.promise,
      async getAuthState() { throw new Error('sender unavailable'); },
    });
    t.after(() => f.runtime.stop());
    const manual = f.runtime.reconnect();
    await new Promise(resolve => setImmediate(resolve));
    await assert.rejects(f.runtime.getDanmakuSender().getState(), { code: 'BILIBILI_AUTH_UNAVAILABLE' });
    if (changedRoom) f.settings.roomId = changedRoom;
    else f.settings.enableBilibili = 'false';
    t.mock.timers.tick(1000);
    cookie.resolve('synthetic-cookie');
    await manual;
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.clients.map(client => client.roomId), changedRoom ? [changedRoom] : []);
  });
}

test('a reconnect waiting at retry expiry installs only the room requested when credentials return', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = Promise.withResolvers();
  let allowed = false;
  let reads = 0;
  const f = createReplacementFixture({
    getCookieHeader() {
      if (++reads === 1) return pending.promise;
      if (!allowed) throw new Error('temporary credential failure');
      return 'current-cookie';
    },
    async getAuthState() { return { loggedIn: true, uid: 42 }; },
  });
  t.after(() => f.runtime.stop());
  const manual = f.runtime.reconnect();
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(f.runtime.getDanmakuSender().getState(), { code: 'BILIBILI_AUTH_UNAVAILABLE' });
  t.mock.timers.tick(1000);
  f.settings.roomId = '99';
  pending.resolve('first-cookie');
  await manual;
  allowed = true;
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.clients.map(client => client.roomId), ['99']);
});

test('a sender fault between credential refresh and listener creation recovers without starting anonymously', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const cookie = Promise.withResolvers();
  const account = Promise.withResolvers();
  const f = createReplacementFixture();
  t.after(() => f.runtime.stop());
  f.runtime.setAuthProvider({
    getSessionRevision: () => 1, getUid: () => 42,
    getCookieHeader: () => cookie.promise, getAuthState: () => account.promise,
  });
  const manual = f.runtime.reconnect();
  await new Promise(resolve => setImmediate(resolve));
  const sender = assert.rejects(f.runtime.getDanmakuSender().getState(), { code: 'BILIBILI_AUTH_UNAVAILABLE' });
  await new Promise(resolve => setImmediate(resolve));
  cookie.resolve('synthetic-cookie');
  account.reject(new Error('temporary account state failure'));
  await sender;
  await assert.rejects(manual, { code: 'BILIBILI_AUTH_UNAVAILABLE' });
  assert.equal(f.clients.length, 0);
  t.mock.timers.tick(1000);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.clients.map(client => client.context.bilibiliAuthCache.uid), [42]);
});

test('only the latest requested room starts after pending auth resolves', async (t) => {
  const auth = Promise.withResolvers();
  const fixture = createReplacementFixture({
    getCookieHeader: () => auth.promise,
  });
  t.after(() => fixture.runtime.stop());
  const first = fixture.runtime.reconnect();
  await new Promise((resolve) => setImmediate(resolve));
  fixture.settings.roomId = '456';
  const second = fixture.runtime.reconnect();
  auth.resolve('synthetic-cookie');
  await Promise.all([first, second]);

  assert.deepEqual(
    fixture.clients.map((client) => client.roomId),
    ['456'],
  );
});

test('local commands follow danmaku monitoring independently of gift monitoring', async (t) => {
  const fixture = createReplacementFixture();
  t.after(() => fixture.runtime.stop());
  fixture.settings.danmakuMonitoringEnabled = 'true';
  fixture.settings.giftMonitoringEnabled = 'true';
  await fixture.runtime.reconnect();
  const client = fixture.clients[0];
  fixture.settings.giftMonitoringEnabled = 'false';
  fixture.runtime.configure();
  assert.equal(fixture.clients.length, 1);
  assert.equal(client.stopCount, 0);
  fixture.settings.giftMonitoringEnabled = 'true';
  fixture.settings.danmakuMonitoringEnabled = 'false';
  fixture.runtime.configure();
  assert.equal(client.stopCount, 1);
  assert.equal(client.context.isShuttingDown(), true);
  assert.equal(fixture.runtime.getLiveStatus().enabled, false);
  await fixture.runtime.reconnect();
  assert.equal(fixture.clients.length, 1);
  fixture.settings.danmakuMonitoringEnabled = 'true';
  await fixture.runtime.reconnect();
  assert.equal(fixture.clients.length, 2);
});

test('missing room status is distinct from disabled listening', async (t) => {
  const fixture = createReplacementFixture();
  t.after(() => fixture.runtime.stop());
  fixture.settings.roomId = '';
  fixture.runtime.configure();
  const missingRoomMessage = fixture.runtime.getLiveStatus().message;
  assert.ok(missingRoomMessage);
  const { liveStatus } = await fixture.runtime.reconnect();
  assert.equal(liveStatus.message, missingRoomMessage);
  assert.equal(fixture.clients.length, 0);

  fixture.settings.roomId = '123';
  fixture.settings.enableBilibili = 'false';
  fixture.runtime.configure();
  assert.ok(fixture.runtime.getLiveStatus().message);
  assert.notEqual(fixture.runtime.getLiveStatus().message, missingRoomMessage);
});

test('disabled client cannot report late status or restart failure', async (t) => {
  const restart = Promise.withResolvers();
  const fixture = createReplacementFixture({ restart: () => restart.promise });
  t.after(() => fixture.runtime.stop());
  const pending = fixture.runtime.reconnect();
  await new Promise((resolve) => setImmediate(resolve));
  const client = fixture.clients[0];
  fixture.settings.enableBilibili = 'false';
  fixture.runtime.configure();
  client.context.updateLiveStatus({ connected: true, enabled: true });
  restart.reject(new Error('obsolete restart failed'));
  await pending;

  assert.equal(client.stopCount, 1);
  assert.equal(client.context.isShuttingDown(), true);
  assert.equal(fixture.runtime.getLiveStatus().enabled, false);
});

test('unchanged settings keep the active client and rapid room changes use the latest room', async (t) => {
  const fixture = createReplacementFixture();
  t.after(() => fixture.runtime.stop());
  await fixture.runtime.reconnect();
  const original = fixture.clients[0];
  fixture.runtime.configure();
  assert.equal(original.stopCount, 0);
  assert.equal(original.context.isShuttingDown(), false);

  fixture.settings.roomId = '456';
  const intermediate = fixture.runtime.reconnect();
  fixture.settings.roomId = '123';
  fixture.runtime.configure();
  await intermediate;
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(original.stopCount, 1);
  assert.deepEqual(
    fixture.clients.map((client) => client.roomId),
    ['123', '123'],
  );
});

test('current restart errors still reject without blocking a later reconnect', async (t) => {
  let attempts = 0;
  const fixture = createReplacementFixture({
    restart() {
      if (++attempts === 1) throw new Error('current restart failed');
    },
  });
  t.after(() => fixture.runtime.stop());
  await assert.rejects(fixture.runtime.reconnect(), /current restart failed/);
  await fixture.runtime.reconnect();
  assert.equal(attempts, 2);
  assert.equal(fixture.clients[0].stopCount, 1);
});

test('like state follows the configured room and is unavailable after disconnect', async (t) => {
  t.mock.method(console, 'info', () => {});
  const fixture = createReplacementFixture();
  t.after(() => fixture.runtime.stop());
  const unknown = { roomId: '123', count: null, updatedAt: null, connected: false };
  assert.deepEqual(fixture.runtime.getLikeState(), unknown);
  await fixture.runtime.reconnect();
  const state = { roomId: '100123', count: 42, updatedAt: '2026-10-10T01:00:00.000Z', connected: true };
  fixture.clients[0].getLikeState = () => state;
  assert.deepEqual(fixture.runtime.getLikeState(), state);

  fixture.settings.roomId = '456';
  assert.deepEqual(fixture.runtime.getLikeState(), { ...unknown, roomId: '456' });
  await fixture.runtime.reconnect();
  const nextState = { ...state, roomId: '456', count: 0 };
  fixture.clients[1].getLikeState = () => nextState;
  assert.deepEqual(fixture.runtime.getLikeState(), nextState);
  fixture.runtime.disconnect();
  assert.deepEqual(fixture.runtime.getLikeState(), { ...unknown, roomId: '456' });
});

test('lottery subscriptions survive replacement and reject disabled, obsolete and unsubscribed deliveries', async (t) => {
  t.mock.method(console, 'info', () => {});
  const fixture = createReplacementFixture();
  t.after(() => fixture.runtime.stop());
  const events = [];
  const unsubscribe = fixture.runtime.subscribeLiveLottery(event => events.push(event));
  await fixture.runtime.reconnect();
  const original = fixture.clients[0];
  const event = { kind: 'anchor-lottery', phase: 'start', id: '1', data: { award_name: '测试奖品' } };
  original.context.onLiveLottery(event);
  assert.equal(events.length, 1);
  fixture.runtime.configure();
  original.context.onLiveLottery(event);
  assert.equal(events.length, 2);

  fixture.settings.roomId = '456';
  original.context.onLiveLottery(event);
  assert.equal(events.length, 2);
  await fixture.runtime.reconnect();
  original.context.onLiveLottery(event);
  assert.equal(events.length, 2);
  const current = fixture.clients[1];
  current.context.onLiveLottery(event);
  assert.equal(events.length, 3);
  fixture.settings.enableBilibili = 'false';
  current.context.onLiveLottery(event);
  assert.equal(events.length, 3);
  fixture.settings.enableBilibili = 'true';
  unsubscribe();
  current.context.onLiveLottery(event);
  assert.equal(events.length, 3);
  fixture.runtime.subscribeLiveLottery(next => events.push(next));
  fixture.runtime.disconnect();
  current.context.onLiveLottery(event);
  assert.equal(events.length, 3);
});

test('lottery subscribers receive independent data and failures do not block other consumers', async (t) => {
  t.mock.method(console, 'info', () => {});
  const warnings = [];
  t.mock.method(console, 'warn', line => warnings.push(line));
  const fixture = createReplacementFixture();
  t.after(() => fixture.runtime.stop());
  await fixture.runtime.reconnect();
  fixture.runtime.subscribeLiveLottery(event => { event.data.award_name = 'changed'; });
  fixture.runtime.subscribeLiveLottery(() => { throw new Error('private payload'); });
  fixture.runtime.subscribeLiveLottery(async () => { throw new Error('private payload'); });
  const received = [];
  fixture.runtime.subscribeLiveLottery(event => received.push(event));
  const event = { id: '1', data: { award_name: '测试奖品' } };
  fixture.clients[0].context.onLiveLottery(event);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(received, [event]);
  assert.equal(event.data.award_name, '测试奖品');
  assert.ok(warnings.every(line => !line.includes('private payload')));
});

test('a lottery consumer disconnecting the session prevents further delivery from that session', async (t) => {
  t.mock.method(console, 'info', () => {});
  const fixture = createReplacementFixture();
  t.after(() => fixture.runtime.stop());
  await fixture.runtime.reconnect();
  fixture.runtime.subscribeLiveLottery(() => fixture.runtime.disconnect());
  let received = 0;
  fixture.runtime.subscribeLiveLottery(() => { received++; });
  fixture.clients[0].context.onLiveLottery({ id: '1' });
  assert.equal(received, 0);
});

function createReplacementFixture(options = {}) {
  const settings = { roomId: '123', enableBilibili: 'true' };
  const clients = [];
  const runtime = createBilibiliRuntime({
    readRoomGuardCount: async () => null,
    settingsStore: { getSettings: () => settings },
    domainServices: {
      requesterTargets: { getLatestRandomRequester: () => null },
    },
    broadcastSnapshot() {},
    buildClient(roomId, context) {
      const client = {
        roomId,
        context,
        restartCount: 0,
        stopCount: 0,
        start() {},
        async restart() {
          this.restartCount += 1;
          await options.restart?.();
        },
        stop() {
          this.stopCount += 1;
        },
      };
      clients.push(client);
      return client;
    },
  });
  runtime.setAuthProvider({
    getAuthState: options.getAuthState,
    getCookieHeader: options.getCookieHeader || (async () => 'synthetic-cookie'),
    getUid: async () => 42,
  });
  return { runtime, settings, clients };
}

test('realtime readiness requires the confirmed listener identity to match the active runtime account', async (t) => {
  const { runtime, clients } = createReplacementFixture();
  t.after(() => runtime.stop());
  await runtime.reconnect();
  const source = { ready: true, roomId: '123', ownerUid: '7', accountUid: '41', connectionKey: 'prior' };
  clients[0].getRealtimeState = () => source;
  let state = runtime.getRealtimeState();
  assert.equal(state.accountUid, '42');
  assert.equal(state.ready, false);
  assert.ok(state.reason);
  Object.assign(source, { accountUid: '42', connectionKey: 'current' });
  state = runtime.getRealtimeState();
  assert.equal(state.ready, true);
  assert.equal(state.connectionKey, 'current');
});

test('credential read failures reject listener replacement and sender state, then recover without anonymous fallback', async (t) => {
  let fail = false;
  const fixture = createReplacementFixture({
    getCookieHeader: async () => {
      if (fail) throw new Error('synthetic secret store failure');
      return 'synthetic-cookie';
    },
  });
  t.after(() => fixture.runtime.stop());
  await fixture.runtime.reconnect();
  fail = true;
  await assert.rejects(fixture.runtime.reconnect(), { code: 'BILIBILI_AUTH_UNAVAILABLE' });
  assert.equal(fixture.clients.length, 1);
  assert.equal(fixture.clients[0].stopCount, 1);
  assert.equal(fixture.runtime.getRealtimeState().accountUid, '');
  await assert.rejects(fixture.runtime.getDanmakuSender().getState(), { code: 'BILIBILI_AUTH_UNAVAILABLE' });
  fail = false;
  await fixture.runtime.reconnect();
  assert.equal(fixture.clients.length, 2);
  assert.equal(fixture.clients[1].context.bilibiliAuthCache.cookieHeader, 'synthetic-cookie');
});

test('credentials captured before an account switch cannot create a listener for the new provider', async (t) => {
  const cookie = Promise.withResolvers();
  const fixture = createReplacementFixture({ getCookieHeader: () => cookie.promise });
  t.after(() => fixture.runtime.stop());
  const old = fixture.runtime.reconnect();
  await new Promise((resolve) => setImmediate(resolve));
  fixture.runtime.setAuthProvider({ getCookieHeader: async () => '', getUid: async () => 0 });
  cookie.resolve('obsolete-cookie');
  await old;
  assert.equal(fixture.clients.length, 0);
  await fixture.runtime.reconnect();
  assert.deepEqual(fixture.clients[0].context.bilibiliAuthCache, { cookieHeader: '', uid: 0 });
});

test('temporary credential failures retry with bounded backoff and stop cancels recovery', async (t) => {
  const scheduled = [];
  const cancelled = [];
  t.mock.method(global, 'setTimeout', (callback, ms) => {
    const timer = { callback, ms, unref() {} };
    scheduled.push(timer);
    return timer;
  });
  t.mock.method(global, 'clearTimeout', (timer) => cancelled.push(timer));
  t.mock.method(console, 'warn', () => {});
  let fail = true;
  const f = createReplacementFixture({ getCookieHeader: async () => {
    if (fail) throw new Error('temporary read fault');
    return 'recovered-cookie';
  } });
  t.after(() => f.runtime.stop());
  await assert.rejects(f.runtime.reconnect(), { code: 'BILIBILI_AUTH_UNAVAILABLE' });
  const first = scheduled.find((timer) => timer.ms === 1000);
  assert.ok(first);
  first.callback();
  await new Promise((resolve) => setImmediate(resolve));
  const second = scheduled.find((timer) => timer.ms === 2000);
  assert.ok(second);
  fail = false;
  second.callback();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.clients.length, 1);
  fail = true;
  await assert.rejects(f.runtime.reconnect(), { code: 'BILIBILI_AUTH_UNAVAILABLE' });
  const pending = scheduled.findLast((timer) => timer.ms === 1000);
  f.runtime.stop();
  pending.callback();
  assert.ok(cancelled.includes(pending));
  assert.equal(f.clients.length, 1);
});

test('an explicit settings confirmation can recover while the last automatic retry is still reading', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(console, 'warn', () => {});
  const last = Promise.withResolvers();
  let reads = 0;
  const f = createReplacementFixture({ async getCookieHeader() {
    if (++reads < 4) throw new Error('temporary read fault');
    return reads === 4 ? last.promise : 'recovered-cookie';
  } });
  t.after(() => f.runtime.stop());
  await assert.rejects(f.runtime.reconnect(), { code: 'BILIBILI_AUTH_UNAVAILABLE' });
  for (const delay of [1000, 2000, 4000]) {
    t.mock.timers.tick(delay);
    await new Promise(resolve => setImmediate(resolve));
  }
  f.runtime.configure(false, { onlyIfNeeded: true });
  last.reject(new Error('last automatic read failed'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.clients.length, 1);
  assert.equal(f.clients[0].context.bilibiliAuthCache.cookieHeader, 'recovered-cookie');
});

test('an obsolete read failure cannot clear credentials loaded for a newer account revision', async (t) => {
  const f = createReplacementFixture();
  f.settings.roomId = ''; // This credential check needs no public room profile.
  t.after(() => f.runtime.stop());
  const oldRead = Promise.withResolvers();
  let revision = 1;
  f.runtime.setAuthProvider({
    getSessionRevision: () => revision,
    getCookieHeader: () => revision === 1 ? oldRead.promise : Promise.resolve('new-cookie'),
    getUid: async () => revision === 1 ? 1 : 2,
    getAuthState: async () => ({ loggedIn: false, uid: revision }),
  });
  const obsolete = f.runtime.getDanmakuSender().getState();
  const rejection = assert.rejects(obsolete, { code: 'BILIBILI_AUTH_UNAVAILABLE' });
  await new Promise((resolve) => setImmediate(resolve));
  revision = 2;
  await f.runtime.getDanmakuSender().getState();
  oldRead.reject(new Error('old read failed'));
  await rejection;
  assert.equal(f.runtime.getRealtimeState().accountUid, '2');
});

test('a sender credential fault also schedules listener recovery without retrying the failed send', async (t) => {
  const scheduled = [];
  t.mock.method(global, 'setTimeout', (callback, ms) => {
    const timer = { callback, ms, unref() {} };
    scheduled.push(timer);
    return timer;
  });
  t.mock.method(global, 'clearTimeout', () => {});
  const f = createReplacementFixture();
  t.after(() => f.runtime.stop());
  let fail = false;
  f.runtime.setAuthProvider({
    getCookieHeader: async () => { if (fail) throw new Error('read fault'); return 'valid-cookie'; },
    getUid: async () => 42,
    getAuthState: async () => ({ loggedIn: true, uid: 42 }),
  });
  await f.runtime.reconnect();
  fail = true;
  await assert.rejects(f.runtime.getDanmakuSender().send({ message: 'never sent' }), { code: 'BILIBILI_AUTH_UNAVAILABLE' });
  assert.equal(f.clients[0].stopCount, 1);
  const retry = scheduled.find((timer) => timer.ms === 1000);
  assert.ok(retry);
  fail = false;
  retry.callback();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.clients.length, 2);
  assert.equal(f.clients[1].context.bilibiliAuthCache.cookieHeader, 'valid-cookie');
});
