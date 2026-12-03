'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate: settle } = require('node:timers/promises');
const { createLiveRankProvider } = require('../../src/bilibili/live-rank-provider');
const { createLiveRankService } = require('../../src/bilibili/live-rank-service');
const { createDisplayDemand } = require('../../src/scenes/display-demand');
const { routes } = require('../../src/server/routes/bilibili-routes');
const { createBilibiliRuntime } = require('../../src/server/bilibili-runtime');
const { BilibiliApiClient } = require('../../src/bilibili/danmaku/api-client');

function fixture(t, getBoard, idleTimeoutMs = 3000,
  { provider, getArea = () => ({ title: '虚拟', type: 2 }), getRoomProfile = ({ roomId }) => ({ roomId, uid: roomId }) } = {}) {
  const start = Date.UTC(2026, 8, 1, 12);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
  let scope = { owner: { scope: 'account-a', epoch: 1 }, roomId: '88' };
  let profiles = 0;
  let wallOffset = 0;
  const timerNow = Date.now.bind(Date);
  t.mock.method(Date, 'now', () => timerNow() + wallOffset);
  t.mock.method(performance, 'now', () => timerNow() - start);
  const calls = [];
  const service = createLiveRankService({ demand: createDisplayDemand({ idleTimeoutMs }),
    getScope: () => scope,
    getRoomProfile: async () => { profiles++; return getRoomProfile(scope); },
    provider: provider ?? {
      getArea,
      async getBoard(definition, context, signal) {
        calls.push({ id: definition.id, roomId: context.room.roomId, at: Date.now(), signal });
        const score = (await getBoard?.(definition, context, signal)) ?? 42;
        return { id: definition.id, status: 'ready', rows: [{ roomId: context.room.roomId, rank: 3, score }],
          updatedAt: Date.now(), current: { roomId: context.room.roomId, rank: 3, score } };
      },
    },
  });
  t.after(() => service.dispose());
  return { service, calls, setScope: value => { scope = value; }, setWallOffset: value => { wallOffset = value; },
    get profiles() { return profiles; } };
}

test('rolling the wall clock back does not stall healthy boards or shorten the failed board retry', async t => {
  let score = 1;
  const f = fixture(t, definition => {
    if (definition.id === 'hot' && score === 1) throw Object.assign(new Error('retry'), { retryAfterMs: 2000 });
    return score;
  });
  f.service.touch(); await settle();
  const initial = f.service.getSnapshot();
  assert.equal(initial.boards[0].retryAt, initial.serverNow + 2000);
  f.setWallOffset(-60000);
  score = 2;
  t.mock.timers.tick(500); await settle();
  const snapshot = f.service.getSnapshot();
  assert.equal(snapshot.serverNow, initial.serverNow - 59500);
  assert.equal(snapshot.boards[1].current.score, 2);
  assert.equal(f.calls.filter(call => call.id === 'hot').length, 1);
  t.mock.timers.tick(1500); await settle();
  assert.equal(f.service.getSnapshot().boards[0].current.score, 2);
  for (let ms = 2500; ms <= 60000; ms += 500) {
    score = 100 + ms / 500;
    f.service.touch();
    t.mock.timers.tick(500); await settle();
    if (ms === 30500) assert.deepEqual(f.service.getSnapshot().boards.map(b => b.current.score), [161, 161, 161, 161]);
  }
  assert.equal(f.profiles, 2, 'the minute-long context TTL also uses elapsed time');
});

test('a versioned read receives the three completed boards while the area request is pending', async t => {
  const area = Promise.withResolvers();
  let score = 1;
  const f = fixture(t, definition => score === 2 && definition.id === 'popular-area' ? area.promise : score, 65000);
  const read = version => {
    let data;
    routes['GET /api/bilibili/live-rankings']({ liveRankings: f.service }, { query: new URLSearchParams({ version }) }, {
      setHeader() {}, writeHead() {}, end(body) { data = JSON.parse(body).data; },
    });
    return data;
  };
  f.service.touch(); await settle();
  const first = read('');
  score = 2;
  t.mock.timers.tick(59500); await settle();
  const partial = read(first.version);
  assert.deepEqual(partial.boards?.map(board => board.current.score), [2, 2, 2, 1]);
  assert.ok(first.boards[3].version);
  assert.equal(partial.boards[3].version, first.boards[3].version);
  assert.notEqual(partial.boards[0].version, first.boards[0].version);
  assert.equal(read(partial.version).unchanged, true);
  score = 3;
  t.mock.timers.tick(500); await settle();
  const next = read(partial.version);
  assert.deepEqual(next.boards?.map(board => board.current.score), [3, 3, 3, 1]);
  assert.equal(f.calls.filter(call => call.id === 'popular-area').length, 2);
  area.resolve(2); await settle();
  const completed = read(next.version);
  assert.equal(completed.boards[3].current.score, 2);
  assert.notEqual(completed.boards[3].version, next.boards[3].version);
});

test('many consumers share exactly two four-board fetches per second, then stop when idle', async t => {
  const f = fixture(t);
  assert.equal(f.calls.length, 0);
  for (let i = 0; i < 20; i++) f.service.getSnapshot();
  await settle();
  assert.equal(f.calls.length, 4);
  t.mock.timers.tick(499); await settle();
  assert.equal(f.calls.length, 4);
  t.mock.timers.tick(1); await settle();
  assert.equal(f.calls.length, 8);
  assert.equal(f.profiles, 1);
  f.setWallOffset(-60000);
  t.mock.timers.tick(2500); await settle();
  const stoppedAt = f.calls.length;
  t.mock.timers.tick(10000); await settle();
  assert.equal(f.calls.length, stoppedAt);
  assert.ok(f.calls.every(call => call.signal.aborted));
  f.service.getSnapshot(); await settle();
  assert.equal(f.calls.length, stoppedAt + 4);
});

test('a slow or failed category recheck backs off only the area board', async t => {
  const recheck = Promise.withResolvers();
  const hotList = Promise.withResolvers();
  const newAreaList = Promise.withResolvers();
  let score = 1;
  let checks = 0;
  const f = fixture(t, board => {
    if (board.id === 'hot' && score === 2) return hotList.promise;
    if (board.id === 'popular-area' && checks >= 3) return newAreaList.promise;
    return score;
  }, 65000, {
    async getArea() {
      checks++;
      if (checks === 2) await recheck.promise;
      return { type: checks >= 3 ? 3 : 2 };
    },
  });
  const scores = () => f.service.getSnapshot().boards.map(b => b.current?.score);
  f.service.touch(); await settle();
  score = 2;
  t.mock.timers.tick(60000); await settle();
  assert.deepEqual(scores(), [1, 2, 2, 1]);
  hotList.resolve(2); await settle();
  assert.deepEqual(scores(), [2, 2, 2, 1]);
  recheck.reject(Object.assign(new Error('category unavailable'), { retryAfterMs: 2000 }));
  await settle();
  const partial = f.service.getSnapshot();
  assert.equal(partial.status, 'ready');
  assert.equal(partial.boards[3].status, 'stale');
  assert.equal(partial.boards[3].retryAt, partial.serverNow + 2000);
  for (score = 3; score <= 5; score++) {
    t.mock.timers.tick(500); await settle();
    assert.deepEqual(scores(), [score, score, score, 1]);
  }
  assert.equal(checks, 2);
  assert.equal(f.calls.filter(c => c.id === 'popular-area').length, 1);
  t.mock.timers.tick(500); await settle();
  assert.equal(checks, 3);
  assert.equal(f.service.getSnapshot().boards[3].current, null, 'the old category cannot supply the new category while its list is pending');
  newAreaList.resolve(6); await settle();
  assert.deepEqual(scores(), [6, 6, 6, 6]);
});

test('cold and newly confirmed UIDs fetch their national boards through category outages', async t => {
  let uid = '9';
  let categoryDown = true;
  let holdOldList = false;
  const oldAreaList = Promise.withResolvers();
  const newCategory = Promise.withResolvers();
  const requests = [];
  const provider = createLiveRankProvider({ fetch: async (url, { signal }) => {
    const ruid = url.searchParams.get('ruid');
    requests.push({ ruid, signal });
    if (url.pathname.endsWith('getRankTabConfigWithList')) {
      if (ruid === '17') await newCategory.promise;
      if (categoryDown) return new Response(null, { status: 503 });
      return Response.json({ code: 0, data: { popular_rank_tab_list: [{ type: 1, sub_tab_list: [{ type: 3, rank_id: 7 }] }] } });
    }
    if (holdOldList && ruid === '9' && url.searchParams.get('rank_type') === '3') await oldAreaList.promise;
    const row = { room_id: 88, uid: ruid, rank: 1 };
    return Response.json({ code: 0, data: { current_room: row, anchor_info: row, list: [row] } });
  } });
  const f = fixture(t, undefined, 65000, { getRoomProfile: ({ roomId }) => ({ roomId, uid }), provider });
  f.service.touch(); await settle();
  const cold = f.service.getSnapshot();
  assert.equal(cold.status, 'ready');
  assert.deepEqual(cold.boards.map(b => b.current?.uid), ['9', '9', '9', undefined]);
  assert.equal(cold.boards[3].status, 'stale');
  categoryDown = false;
  t.mock.timers.tick(1000); await settle();
  assert.equal(f.service.getSnapshot().boards[3].current.uid, '9');

  holdOldList = true;
  t.mock.timers.tick(58500); await settle();
  uid = '17';
  t.mock.timers.tick(500); await settle();
  assert.ok(requests.filter(r => r.ruid === '9').every(r => r.signal.aborted));
  oldAreaList.resolve(); await settle();
  const current = f.service.getSnapshot();
  assert.equal(current.room.uid, '17');
  assert.deepEqual(current.boards.map(b => b.current?.uid), ['17', '17', '17', undefined]);
  assert.deepEqual(current.boards.map(b => b.rows.map(row => row.uid)), [['17'], ['17'], ['17'], []]);
  assert.equal(requests.filter(r => r.ruid === '17').length, 4, 'three national boards and one category lookup');
  newCategory.resolve(); await settle();
  assert.equal(f.service.getSnapshot().boards[3].current.uid, '17');
});

test('a failed room profile is a global failure and cannot reuse the last account on the same room', async t => {
  let uid = '9';
  const area = t.mock.fn(() => ({ type: 2 }));
  const f = fixture(t, undefined, 65000, { getArea: area, getRoomProfile: ({ roomId }) => {
    if (uid === null) throw new Error('profile unavailable');
    return { roomId, uid };
  } });
  f.service.touch(); await settle();
  assert.ok(f.service.getSnapshot().boards.every(board => board.rows.length));
  f.setScope({ owner: { scope: 'account-b', epoch: 2 }, roomId: '88' });
  uid = null;
  f.service.touch(); await settle();
  const failed = f.service.getSnapshot();
  assert.equal(failed.status, 'stale');
  assert.equal(failed.room, null);
  assert.ok(failed.boards.every(board => !board.current && !board.rows.length));
  uid = '';
  t.mock.timers.tick(1000); await settle();
  assert.equal(f.service.getSnapshot().status, 'stale');
  assert.equal(area.mock.callCount(), 1);
  assert.equal(f.calls.length, 4);
  uid = '17';
  t.mock.timers.tick(2000); await settle();
  assert.equal(f.service.getSnapshot().room.uid, '17');
  assert.equal(f.calls.length, 8);
});

test('a room_init without a UID retains rankings only for the same resolved room', async t => {
  const upstream = { room_id: 880, uid: 9 };
  t.mock.method(BilibiliApiClient.prototype, 'fetchJson', async endpoint => {
    if (endpoint === 'room_init') return { payload: { code: 0, data: { ...upstream } } };
    assert.equal(endpoint, 'master_info');
    return { payload: { code: 0, data: { info: { uname: '主播' } } } };
  });
  t.mock.method(BilibiliApiClient.prototype, 'fetchUserProfile', async () => ({ name: '主播' }));
  const bili = createBilibiliRuntime({ settingsStore: { getSettings: () => ({ roomId: '88' }) }, domainServices: {} });
  const f = fixture(t, undefined, 65000, { getRoomProfile: () => bili.getRoomProfile() });
  f.service.touch(); await settle();
  const initial = f.service.getSnapshot();
  assert.equal(initial.room.uid, '9');
  delete upstream.uid;
  t.mock.timers.tick(60000); await settle();
  const stale = f.service.getSnapshot();
  assert.equal(stale.room?.roomId, '880');
  assert.equal(stale.status, 'stale');
  assert.deepEqual(stale.boards.map(b => b.rows), initial.boards.map(b => b.rows));
  assert.equal(f.calls.length, 4);
  upstream.room_id = 990; // The configured short ID now resolves to a different room.
  t.mock.timers.tick(1000); await settle();
  const changed = f.service.getSnapshot();
  assert.equal(changed.room, null);
  assert.ok(changed.boards.every(b => !b.current && !b.rows.length));
  assert.equal(f.calls.length, 4);
  upstream.uid = 17;
  t.mock.timers.tick(2000); await settle();
  assert.equal(f.service.getSnapshot().room.uid, '17');
  assert.ok(f.service.getSnapshot().boards.every(b => b.current.roomId === '990'));
});

for (const failure of ['503', 'pending', '429', '503 with Retry-After']) {
  test(`a ${failure} area list cannot delay the category lookup or publish old ranks`, async t => {
    const held = Promise.withResolvers();
    let areaId = 8;
    const requests = [];
    const provider = createLiveRankProvider({ fetch: async (url, { signal }) => {
      const config = url.pathname.endsWith('getRankTabConfigWithList');
      const id = Number(url.searchParams.get('area_id'));
      requests.push({ kind: config ? 'config' : id || 'national', at: performance.now(), signal });
      if (config) return Response.json({ code: 0, data: { popular_rank_tab_list: [
        { type: 1, sub_tab_list: [{ type: 2, title: `分区${areaId}`, area_id: areaId }] },
      ] } });
      if (id === 8 && performance.now() > 0) {
        if (failure === 'pending') await held.promise;
        else return new Response(null, { status: failure === '429' ? 429 : 503,
          headers: failure === '503 with Retry-After' ? { 'Retry-After': '3' } : {} });
      }
      const row = { room_id: 88, rank: 1, score: id || 42 };
      return Response.json({ code: 0, data: { current_room: row, anchor_info: row, list: [row] } });
    } });
    const f = fixture(t, undefined, 65000, { provider });
    const times = kind => requests.filter(r => r.kind === kind).map(r => r.at);
    const board = () => f.service.getSnapshot().boards[3];
    f.service.touch(); await settle();
    assert.equal(board().current.score, 8);
    t.mock.timers.tick(59500); await settle();
    areaId = 9;
    t.mock.timers.tick(500); await settle();
    assert.deepEqual(times('config'), [0, 60000]);
    assert.equal(board().title, '人气 · 分区9');
    assert.deepEqual(times(8), [0, 59500]);
    if (failure === '429' || failure === '503 with Retry-After') {
      const retryAt = failure === '429' ? 60500 : 62500;
      assert.deepEqual(times(9), []);
      assert.equal(board().current, null);
      t.mock.timers.tick(retryAt - 60000 - 1); await settle();
      assert.deepEqual(times(9), []);
      t.mock.timers.tick(1); await settle();
      assert.deepEqual(times(9), [retryAt]);
    } else {
      assert.deepEqual(times(9), [60000]);
      if (failure === 'pending') {
        assert.equal(requests.find(r => r.kind === 8 && r.at === 59500).signal.aborted, true);
        held.resolve(); await settle();
      }
    }
    assert.equal(board().current.score, 9);
    assert.equal(times('national').filter(at => at === 60000).length, 3);
    assert.deepEqual(times('config'), [0, 60000]);
  });
}

test('a category rename keeps the retry deadline of the same list request', async t => {
  let title = '旧名称';
  const f = fixture(t, board => {
    if (board.id === 'popular-area' && performance.now() === 59500) throw new Error('list unavailable');
  }, 65000, { getArea: () => ({ type: 2, areaId: 8, title }) });
  f.service.touch(); await settle();
  t.mock.timers.tick(59500); await settle();
  title = '新名称';
  t.mock.timers.tick(500); await settle();
  const area = f.service.getSnapshot().boards[3];
  assert.equal(area.title, '人气 · 新名称');
  assert.equal(area.current.score, 42);
  assert.equal(area.status, 'stale');
  const listCalls = () => f.calls.filter(call => call.id === 'popular-area').length;
  assert.equal(listCalls(), 2);
  t.mock.timers.tick(500); await settle();
  assert.equal(listCalls(), 3);
  assert.equal(f.service.getSnapshot().boards[3].status, 'ready');
});

test('slow requests never overlap and old account results cannot enter a new room', async t => {
  let release;
  let pending = new Promise(resolve => { release = resolve; });
  const f = fixture(t, () => pending);
  f.service.getSnapshot(); await settle();
  t.mock.timers.tick(1500); await settle();
  f.service.getSnapshot(); await settle();
  assert.equal(f.calls.length, 4);
  f.setScope({ owner: { scope: 'account-b', epoch: 2 }, roomId: '99' });
  assert.equal(f.service.getSnapshot().boards[0].current, null);
  assert.equal(f.calls[0].signal.aborted, true);
  pending = null;
  release(); await settle();
  const next = f.service.getSnapshot();
  assert.equal(next.room.roomId, '99');
  assert.equal(next.boards[0].current.roomId, '99');
  f.setScope(null);
  assert.equal(f.service.getSnapshot().boards.length, 0);
});

test('one failed board backs off without discarding healthy boards and recovers with fresh data', async t => {
  let fail = false;
  const f = fixture(t, definition => {
    if (fail && definition.id === 'hot') throw Object.assign(new Error('rate limited'), { retryAfterMs: 2000 });
  });
  f.service.getSnapshot(); await settle();
  fail = true;
  t.mock.timers.tick(500); await settle();
  const stale = f.service.getSnapshot();
  assert.equal(stale.boards[0].status, 'stale');
  assert.equal(stale.boards[0].current.score, 42);
  assert.equal(stale.boards[1].status, 'ready');
  const hotCalls = () => f.calls.filter(call => call.id === 'hot').length;
  t.mock.timers.tick(500); await settle();
  assert.equal(hotCalls(), 2);
  fail = false;
  t.mock.timers.tick(1500); await settle();
  assert.equal(hotCalls(), 3);
  assert.equal(f.service.getSnapshot().boards[0].status, 'ready');
});
