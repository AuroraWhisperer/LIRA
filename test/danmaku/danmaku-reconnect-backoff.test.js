'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { BilibiliDanmakuClient } = require('../../src/bilibili/danmaku-client');

const flush = () => new Promise((resolve) => setImmediate(resolve));

async function fixture(t, { liveStatus = 1, hosts = ['synthetic.invalid'], autoAuthenticate = true, resolveRoomInfo } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.parse('2026-11-12T00:00:00Z') });
  const sockets = [];
  const control = { autoOpen: true };
  class Socket {
    static OPEN = 1;
    constructor(url) {
      this.host = new URL(url).hostname;
      this.listeners = new Map();
      this.readyState = 0;
      sockets.push(this);
      queueMicrotask(() => {
        if (control.autoOpen && this.readyState === 0) this.open();
      });
    }
    addEventListener(name, handler) {
      if (!this.listeners.has(name)) this.listeners.set(name, new Set());
      this.listeners.get(name).add(handler);
    }
    removeEventListener(name, handler) {
      this.listeners.get(name)?.delete(handler);
    }
    emit(name, value) {
      for (const handler of this.listeners.get(name) || []) handler(value);
    }
    open() {
      this.readyState = 1;
      this.emit('open', {});
      if (autoAuthenticate) this.packet(8, { code: 0 });
    }
    send() {}
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      queueMicrotask(() => this.emit('close', { code: 1000 }));
    }
    disconnect() {
      this.readyState = 3;
      this.emit('close', { code: 1006 });
    }
    packet(operation, body) {
      const payload = Buffer.from(JSON.stringify(body));
      const data = Buffer.alloc(16 + payload.length);
      data.writeUInt32BE(data.length, 0);
      data.writeUInt16BE(16, 4);
      data.writeUInt16BE(1, 6);
      data.writeUInt32BE(operation, 8);
      payload.copy(data, 16);
      this.emit('message', { data: data.buffer.slice(data.byteOffset, data.byteOffset + data.length) });
    }
  }
  const original = global.WebSocket;
  global.WebSocket = Socket;
  const statuses = [];
  const messages = [];
  const historyMessages = [];
  const client = new BilibiliDanmakuClient('123', {
    onStatus: (status) => statuses.push(status),
    onMessage: (message) => messages.push(message),
  });
  t.after(() => {
    client.stop();
    global.WebSocket = original;
  });
  for (const method of ['info', 'warn', 'log']) t.mock.method(console, method, () => {});
  client.apiClient.resolveRoomInfo = resolveRoomInfo || (async () => ({ roomId: 123, uid: 456, liveStatus }));
  client.apiClient.resolveDanmuInfo = async () => ({ token: 'synthetic', host_list: hosts.map((host) => ({ host })) });
  client.apiClient.fetchHistory = async () => ({ room: historyMessages, admin: [] });
  for (const poller of [client.onlineRankPoller, client.fansMedalPoller]) {
    poller.start = () => {};
  }
  client.start();
  await flush();
  return { client, sockets, control, statuses, messages, historyMessages };
}

for (const [failure, fail] of [
  ['rejected', (socket) => socket.packet(8, { code: -101 })],
  ['unanswered', (_socket, timers) => timers.tick(10_000)],
]) {
  test(`${failure} Bilibili authentication resumes history until a retry is authenticated`, async (t) => {
    const { client, sockets, statuses } = await fixture(t, { autoAuthenticate: false });
    const first = sockets[0];
    assert.equal(statuses.at(-1).connected, false);
    first.packet(3, {});
    fail(first, t.mock.timers);
    await flush();
    assert.equal(first.readyState, 3);
    assert.ok(client.historyPoller.timer);
    assert.equal(statuses.filter((status) => status.connected).length, 1, 'one fallback transition per handshake failure');

    t.mock.timers.tick(1000);
    await flush();
    assert.equal(sockets.length, 2);
    assert.ok(client.historyPoller.timer);
    sockets[1].packet(8, { code: 0 });
    await flush();
    assert.equal(client.historyPoller.timer, null);
    assert.equal(statuses.at(-1).connected, true);
  });
}

test('a retry that first identifies the live room starts history once while nodes are unavailable', async (t) => {
  let lookups = 0;
  const { client, statuses } = await fixture(t, { resolveRoomInfo: async () => {
    if (++lookups === 1) throw new Error('room temporarily unavailable');
    return { roomId: 123, uid: 456, liveStatus: 1 };
  } });
  assert.equal(client.historyPoller.timer, null);
  const available = client.apiClient.resolveDanmuInfo;
  client.apiClient.resolveDanmuInfo = async () => { throw new Error('nodes temporarily unavailable'); };
  t.mock.timers.tick(1000);
  await flush();
  assert.ok(client.historyPoller.timer);
  assert.equal(client.historyPoller.context, client.roomRunContext);
  assert.equal(statuses.at(-1).connected, true);
  const generation = client.historyPoller.localGeneration;
  t.mock.timers.tick(2000);
  await flush();
  assert.equal(client.historyPoller.localGeneration, generation);
  client.apiClient.resolveDanmuInfo = available;
  t.mock.timers.tick(4000);
  await flush();
  assert.equal(client.historyPoller.timer, null);
  assert.equal(statuses.at(-1).connected, true);
});

test('connection recovery tries the next available Bilibili host', async (t) => {
  const { client, sockets } = await fixture(t, { hosts: ['first.invalid', 'second.invalid'] });
  sockets[0].disconnect();
  t.mock.timers.tick(1000);
  await flush();
  assert.deepEqual(sockets.map((socket) => socket.host), ['first.invalid', 'second.invalid']);
  assert.equal(client.ws, sockets[1]);
});

test('history fallback follows the resolved room while the replacement socket is authenticating', async (t) => {
  const { client, messages } = await fixture(t, { autoAuthenticate: false });
  client.ws.packet(8, { code: 0 });
  const oldHistory = Promise.withResolvers();
  const command = (text) => ({ uid: 42, nickname: 'Viewer', text, timeline: new Date().toISOString() });
  const rooms = [];
  client.apiClient.fetchHistory = async (roomId) => {
    rooms.push(String(roomId));
    return String(roomId) === '123' ? oldHistory.promise : { room: [command('点歌新房')] };
  };
  client.ws.disconnect();
  t.mock.timers.tick(1);
  await flush();
  assert.deepEqual(rooms, ['123']);

  client.apiClient.resolveRoomInfo = async () => ({ roomId: 789, uid: 987, liveStatus: 1 });
  t.mock.timers.tick(999);
  await flush();
  oldHistory.resolve({ room: [command('点歌旧房')] });
  await flush();
  assert.equal(messages.length, 0, 'late commands from the former room must not reach the new run');
  t.mock.timers.tick(2500);
  await flush();
  assert.deepEqual(rooms, ['123', '789']);
  assert.deepEqual(messages.map(({ message }) => message), ['点歌新房']);
  client.ws.packet(8, { code: 0 });
  assert.equal(client.historyPoller.timer, null);
});

test('open-close failures back off 1/2/4/8/16/30 seconds and remain capped', async (t) => {
  const { client, sockets } = await fixture(t);
  for (const delay of [1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
    client.ws.disconnect();
    const count = sockets.length;
    t.mock.timers.tick(delay - 1);
    await flush();
    assert.equal(sockets.length, count, `no retry before ${delay}ms`);
    assert.ok(client.historyPoller.timer);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(sockets.length, count + 1);
    assert.equal(client.historyPoller.timer, null);
  }
});

test('a stable authenticated connection with heartbeat evidence resets the backoff', async (t) => {
  const { client, sockets } = await fixture(t);
  for (const delay of [1000, 2000]) {
    client.ws.disconnect();
    t.mock.timers.tick(delay);
    await flush();
  }
  const socket = client.ws;
  socket.packet(8, { code: 0 });
  for (let index = 0; index < 2; index += 1) {
    t.mock.timers.tick(30000);
    socket.packet(3, {});
  }
  socket.disconnect();
  const count = sockets.length;
  t.mock.timers.tick(999);
  await flush();
  assert.equal(sockets.length, count);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(sockets.length, count + 1);
});

test('duplicate scheduling retains the deadline, stop cancels and stale generation cannot revive it', async (t) => {
  const { client, sockets } = await fixture(t);
  const generation = client.connectionGeneration;
  client.ws.disconnect();
  const timer = client.reconnectTimer;
  t.mock.timers.tick(500);
  client.scheduleReconnect(generation);
  assert.equal(client.reconnectTimer, timer);
  t.mock.timers.tick(500);
  await flush();
  assert.equal(sockets.length, 2);
  client.ws.disconnect();
  client.stop();
  client.scheduleReconnect(generation);
  t.mock.timers.tick(60000);
  await flush();
  assert.equal(sockets.length, 2);
  assert.equal(client.reconnectTimer, null);
});

test('manual restart cancels the old recovery timer and resets the failure count', async (t) => {
  const { client, sockets } = await fixture(t);
  client.ws.disconnect();
  const staleGeneration = client.connectionGeneration;
  await client.restart();
  assert.equal(sockets.length, 2);
  client.ws.disconnect();
  client.scheduleReconnect(staleGeneration);
  t.mock.timers.tick(999);
  await flush();
  assert.equal(sockets.length, 2);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(sockets.length, 3);
});

test('failed live-start retries keep delivering history while rejecting the previous socket', async (t) => {
  const { client, messages, historyMessages } = await fixture(t, { liveStatus: 0 });
  const previousSocket = client.ws;
  previousSocket.packet(8, { code: 0 });
  await flush();
  let deliveredFrames = 0;
  t.mock.method(client.messageHandlers, 'handlePackets', async (data) => {
    if (data.readUInt32BE(8) === 5) deliveredFrames++;
  });
  client.apiClient.resolveRoomInfo = async () => ({ roomId: 123, uid: 456, liveStatus: 1 });
  const resolveDanmuInfo = client.apiClient.resolveDanmuInfo;
  client.apiClient.resolveDanmuInfo = async () => { throw new Error('synthetic getDanmuInfo failure'); };

  await client.liveStatusMonitor.checkLiveStatus();
  assert.ok(client.historyPoller.timer);
  historyMessages.push({ uid: 42, nickname: 'Viewer', text: '点歌历史', timeline: new Date().toISOString() });
  previousSocket.packet(5, {});
  for (const delay of [1000, 2000, 4000]) {
    t.mock.timers.tick(delay);
    await flush();
    assert.ok(client.historyPoller.timer);
  }
  assert.equal(messages.length, 1);
  assert.equal(messages[0].source, 'history');
  assert.equal(messages[0].message, '点歌历史');
  assert.equal(deliveredFrames, 0, 'the superseded socket cannot deliver during recovery');

  client.apiClient.resolveDanmuInfo = resolveDanmuInfo;
  t.mock.timers.tick(8000);
  await flush();
  assert.notEqual(client.ws, previousSocket);
  assert.equal(client.historyPoller.timer, null);
  client.ws.packet(8, { code: 0 });
  client.ws.packet(5, {});
  await flush();
  assert.equal(deliveredFrames, 1);
});

for (const outcome of ['success', 'failure']) {
  test(`live-start connection survives a superseded room lookup ${outcome}`, async (t) => {
    const { client, sockets, statuses } = await fixture(t, { liveStatus: 0 });
    const monitorLookup = Promise.withResolvers();
    const reconnectLookup = Promise.withResolvers();
    const pendingLookups = [monitorLookup.promise, reconnectLookup.promise];
    const liveRoom = { roomId: 123, uid: 456, liveStatus: 1, ownerName: 'current' };
    client.apiClient.resolveRoomInfo = () => pendingLookups.shift() || Promise.resolve(liveRoom);

    const liveCheck = client.liveStatusMonitor.checkLiveStatus();
    client.ws.disconnect();
    t.mock.timers.tick(1000);
    await flush();
    assert.equal(pendingLookups.length, 0);
    monitorLookup.resolve(liveRoom);
    await liveCheck;
    const healthySocket = client.ws;
    healthySocket.packet(8, { code: 0 });
    const statusCount = statuses.length;

    if (outcome === 'success') reconnectLookup.resolve({ ...liveRoom, ownerName: 'superseded' });
    else reconnectLookup.reject(new Error('superseded request failed'));
    await flush();

    assert.equal(client.ws, healthySocket);
    assert.equal(healthySocket.readyState, 1);
    assert.equal(client.ownerName, 'current');
    assert.equal(statuses.length, statusCount);
    assert.equal(client.reconnectTimer, null);
    assert.equal(client.reconnecting, false);
    t.mock.timers.tick(2000);
    await flush();
    assert.equal(sockets.length, 2);
  });
}

test('a superseded pending socket cannot schedule another retry after live-start reconnect succeeds', async (t) => {
  const { client, sockets, control, statuses } = await fixture(t);
  control.autoOpen = false;
  client.ws.disconnect();
  t.mock.timers.tick(1000);
  await flush();
  const supersededSocket = client.ws;
  assert.equal(supersededSocket.readyState, 0);

  const liveReconnect = client.reconnectAfterLiveStarted(123);
  await flush();
  const healthySocket = client.ws;
  assert.notEqual(healthySocket, supersededSocket);
  assert.equal(supersededSocket.readyState, 3);
  healthySocket.open();
  healthySocket.packet(8, { code: 0 });
  await liveReconnect;
  await flush();

  assert.equal(client.reconnectTimer, null);
  assert.equal(statuses.at(-1).connected, true);
  assert.equal(client.reconnecting, false);
  t.mock.timers.tick(2000);
  await flush();
  assert.equal(client.ws, healthySocket);
  assert.equal(healthySocket.readyState, 1);
  assert.equal(sockets.length, 3);
});

test('closing the previous socket during live-start lookup leaves retry ownership with the new attempt', async (t) => {
  const { client, sockets } = await fixture(t, { liveStatus: 0 });
  const reconnectLookup = Promise.withResolvers();
  const liveRoom = { roomId: 123, uid: 456, liveStatus: 1 };
  let lookups = 0;
  client.apiClient.resolveRoomInfo = () => ++lookups === 1 ? Promise.resolve(liveRoom) : reconnectLookup.promise;
  const previousSocket = client.ws;
  const liveCheck = client.liveStatusMonitor.checkLiveStatus();
  await flush();
  assert.equal(lookups, 2);
  assert.equal(client.getLikeState().connected, false, 'the old authentication cannot make the pending attempt ready');

  previousSocket.disconnect();
  reconnectLookup.resolve(liveRoom);
  await liveCheck;
  const healthySocket = client.ws;
  assert.equal(client.reconnectTimer, null);
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(client.ws, healthySocket);
  assert.equal(healthySocket.readyState, 1);
  assert.equal(sockets.length, 2);
});
