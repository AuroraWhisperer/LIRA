'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { loadModuleScope } = require('../helpers/frontend-modules');

const flush = () => new Promise((resolve) => setImmediate(resolve));

async function fixture(name) {
  const requests = [];
  const sockets = [];
  const timers = new Map();
  const elements = new Map();
  const handlers = new Map();
  let timerId = 0;
  function element(id) {
    if (!elements.has(id)) {
      let html = '';
      elements.set(id, {
        dataset: {},
        textContent: '',
        writes: 0,
        get innerHTML() {
          return html;
        },
        set innerHTML(value) {
          html = value;
          this.writes += 1;
        },
        classList: { add() {}, remove() {}, toggle() {} },
        style: { setProperty() {} },
        setAttribute() {},
        addEventListener() {},
        replaceChildren() {},
      });
    }
    return elements.get(id);
  }
  const observed = [];
  const records = [];
  const context = vm.createContext({
    console: { warn() {} },
    performance,
    URLSearchParams,
    location: { protocol: 'http:', host: 'localhost', search: '' },
    window: {
      addEventListener() {},
      OverlayUtils: { scrollSpeedToDuration: () => 45 },
    },
    document: {
      addEventListener: (type, callback) => handlers.set(type, callback),
      getElementById: element,
      createElement: () => element('created'),
      querySelector: () => element('panel'),
      querySelectorAll: () => [],
      documentElement: element('root'),
      body: element('body'),
    },
    WebSocket: class {
      constructor() {
        this.listeners = new Map();
        sockets.push(this);
      }
      addEventListener(type, callback) {
        this.listeners.set(type, callback);
      }
      emit(type, payload = {}) {
        this.listeners.get(type)?.(payload);
      }
      close() {
        this.emit('close');
      }
    },
    fetch: (url, options = {}) =>
      new Promise((resolve, reject) => {
        requests.push({
          url,
          options,
          resolve: (data) => resolve({ ok: true, json: async () => ({ ok: true, data }) }),
          reject,
        });
      }),
    setTimeout: (callback, delay) => {
      const id = ++timerId;
      timers.set(id, { callback, delay });
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
    observed,
    fakeScroller: {
      captureAnchor: () => null,
      pause() {},
      start() {},
      setPixelsPerSecond() {},
      setRecords: (next) => records.push(next),
    },
  });
  const moduleFixtures = new Map();
  if (name === 'lyric-window') {
    // Observe delivery to the renderer while linking the real socket client.
    moduleFixtures.set(path.join(__dirname, '../../public/js/lyrics/desktop-lyric-renderer.js'), {
      desktopLyricRenderer: {
        init() {},
        applySettings: (value) => observed.push(['settings', value]),
        updateLyricState: (value) => observed.push(['state', value]),
        updateLyricTimeline: (value) => observed.push(['timeline', value]),
      },
    });
  }
  const evaluate = await loadModuleScope(path.join(__dirname, '../../public/js/overlays', `${name}.js`), context, moduleFixtures);
  if (name === 'queue') evaluate('render = () => observed.push(state);');
  if (name === 'games') evaluate('renderGame = (value) => { session = value; observed.push(value); };');
  if (name === 'wheel')
    evaluate('renderState = (value) => { currentState = value; observed.push(value); };');
  if (name === 'songs')
    evaluate(
      `
    scroller = fakeScroller;
    songListElement = document.getElementById('songScrollList');
    applyTheme = () => {};
    scheduleRelayout = () => {};
  `,
    );
  return {
    context,
    evaluate,
    call: (name, ...args) => evaluate(name)(...args),
    requests,
    sockets,
    timers,
    observed,
    records,
    element,
    handlers,
    read: (expression) => JSON.parse(evaluate(`JSON.stringify(${expression})`)),
    message: (payload) => sockets.at(-1).emit('message', { data: JSON.stringify(payload) }),
    async timer(delay) {
      const entry = [...timers].find(([, timer]) => timer.delay === delay);
      assert.ok(entry, `expected ${delay}ms timer`);
      timers.delete(entry[0]);
      entry[1].callback();
      await flush();
    },
  };
}

const snapshot = (settings, reason = 'settings') => ({
  type: 'snapshot',
  reason,
  state: { settings, queue: { waiting: [] } },
});

test('songs retain newer WS settings, discard older HTTP loads and avoid rebuilding unchanged records', async () => {
  const f = await fixture('songs');
  f.call('connectSocket');
  const first = f.call('loadAll');
  f.message(snapshot({ songBoardTitle: '新标题' }));
  f.requests[0].resolve({ settings: { songBoardTitle: '旧标题' } });
  f.requests[1].resolve([{ id: 1, name: '新歌' }]);
  await first;
  assert.equal(f.read('state').settings.songBoardTitle, '新标题');
  const renders = f.records.length;
  const older = f.call('loadAll');
  const newer = f.call('loadAll');
  f.requests[4].resolve({ settings: { songBoardTitle: '最新标题' } });
  f.requests[5].resolve([{ id: 1, name: '新歌' }]);
  await newer;
  f.requests[2].resolve({ settings: { songBoardTitle: '迟到标题' } });
  f.requests[3].resolve([{ id: 2, name: '迟到歌' }]);
  await older;
  assert.equal(f.read('state').settings.songBoardTitle, '最新标题');
  assert.equal(f.read('songs')[0].name, '新歌');
  assert.equal(f.records.length, renders);
});

test('songs invalidation rejects in-flight content immediately and clear-all refreshes the library', async () => {
  const f = await fixture('songs');
  f.call('connectSocket');
  const pending = f.call('loadAll');
  f.message(snapshot({}, 'database:clear-all'));
  f.requests[0].resolve({ settings: {} });
  f.requests[1].resolve([{ id: 1, name: '清空前' }]);
  await pending;
  assert.deepEqual(f.read('songs'), []);
  await f.timer(220);
  assert.deepEqual(f.requests.slice(2).map(request => request.url), ['/api/songs?enabledOnly=true']);
  f.message(snapshot({ songBoardTitle: '清空后的设置' }));
  f.requests[2].resolve([]);
  await flush();
  assert.deepEqual(f.read('songs'), []);
  assert.equal(f.read('state').settings.songBoardTitle, '清空后的设置');
});

test('songs recover both HTTP baselines after losing the settings subscription during a library refresh', async () => {
  const f = await fixture('songs');
  f.call('connectSocket');
  f.sockets[0].emit('open');
  f.message(snapshot({ songBoardTitle: '断线前' }, 'songs:save'));
  f.sockets[0].emit('close');
  await f.timer(220);
  const urls = ['/api/state', '/api/songs?enabledOnly=true'];
  assert.deepEqual(f.requests.map(request => request.url), urls);
  await f.timer(800);
  f.sockets[1].emit('open');
  assert.deepEqual(f.requests.slice(2).map(request => request.url), urls);
  f.requests[2].resolve({ settings: { songBoardTitle: '已恢复' } });
  f.requests[3].resolve([{ id: 2, name: '已恢复' }]);
  await flush();
  f.requests[0].resolve({ settings: { songBoardTitle: '过期' } });
  f.requests[1].resolve([{ id: 1, name: '过期' }]);
  await flush();
  assert.equal(f.read('state').settings.songBoardTitle, '已恢复');
  assert.equal(f.read('songs')[0].id, 2);
});

test('songs schedule a library reload for cloud and local song invalidations only', async () => {
  for (const [reason, reloads] of [['cloud:songs', true], ['songs:created', true], ['live:status', false]]) {
    const f = await fixture('songs');
    f.call('connectSocket');
    f.message(snapshot({}, reason));
    assert.equal([...f.timers.values()].some((timer) => timer.delay === 220), reloads, reason);
  }
});

test('queue keeps newer WS and HTTP state, deduplicates unchanged loads and invalidates deferred refreshes', async () => {
  const f = await fixture('queue');
  f.call('connectSocket');
  const pending = f.call('loadState');
  f.message(snapshot({ overlayTitle: '新队列' }));
  f.requests[0].resolve({ settings: { overlayTitle: '旧队列' } });
  await pending;
  assert.equal(f.read('state').settings.overlayTitle, '新队列');
  const older = f.call('loadState');
  const newer = f.call('loadState');
  f.requests[2].resolve(f.read('state'));
  await newer;
  f.requests[1].resolve({ settings: { overlayTitle: '迟到' } });
  await older;
  assert.equal(f.observed.length, 1);
  const stale = f.call('loadState');
  f.message(snapshot({ overlayTitle: '下一次' }, 'queue:add'));
  f.requests[3].resolve({ settings: { overlayTitle: '无效旧响应' } });
  await stale;
  assert.equal(f.read('state').settings.overlayTitle, '下一次');
  await f.timer(80);
  f.requests[4].resolve({ settings: { overlayTitle: '下一次' }, queue: { waiting: [{ userName: '点歌人' }] } });
  await flush();
  assert.equal(f.read('state').queue.waiting[0].userName, '点歌人');
});

test('queue style refresh survives a live-status patch while retaining the latest live status', async () => {
  const f = await fixture('queue');
  f.call('connectSocket');
  f.message(snapshot({ overlayQueueStyle: 'classic' }));
  f.message(snapshot({ overlayQueueStyle: 'identity' }));
  await f.timer(80);
  f.message({
    ...snapshot({ overlayQueueStyle: 'identity' }, 'live:status'),
    state: { settings: { overlayQueueStyle: 'identity' }, liveStatus: { live: true } },
  });
  f.requests[0].resolve({ settings: { overlayQueueStyle: 'identity' }, liveStatus: { live: false } });
  await flush();
  assert.equal(f.read('state').settings.overlayQueueStyle, 'identity');
  assert.deepEqual(f.read('state').liveStatus, { live: true });
  assert.equal(f.observed.length, 2);
});

test('songs HTTP settings survive a live-status patch without reverting the live status', async () => {
  const f = await fixture('songs');
  f.call('connectSocket');
  f.message(snapshot({ songBoardTitle: '原始标题' }));
  const pending = f.call('loadAll');
  f.message({
    type: 'snapshot',
    reason: 'live:status',
    state: { settings: { songBoardTitle: '新标题' }, liveStatus: { live: true } },
  });
  f.requests[0].resolve({ settings: { songBoardTitle: '新标题' }, liveStatus: { live: false } });
  f.requests[1].resolve([]);
  await pending;
  assert.equal(f.read('state').settings.songBoardTitle, '新标题');
  assert.deepEqual(f.read('state').liveStatus, { live: true });
});

const stats = (profit) => ({ summary: { boxCount: 1, totalCost: 10, totalProfit: profit }, perUser: [] });

test('blindbox applies WS settings without rebuilding unchanged data or accepting late settings', { timeout: 5000 }, async () => {
  const f = await fixture('blindbox');
  f.call('connectSocket');
  const pending = f.call('loadStateThenStats');
  f.call('render', stats(5));
  const writes = f.element('blindboxSummary').writes;
  f.message(snapshot({ blindboxOverlayTitle: '最新盲盒标题', themePrimary: '#123456' }));
  assert.equal(f.element('blindboxTitle').textContent, '最新盲盒标题');
  assert.equal(f.element('blindboxSummary').writes, writes);
  f.requests[0].resolve({ settings: { blindboxOverlayTitle: '旧标题' } });
  await flush();
  assert.equal(f.requests.length, 2);
  f.requests[1].resolve(stats(5));
  await pending;
  await flush();
  assert.equal(f.requests.length, 2, 'late settings do not invalidate statistics requested by the newer snapshot');
  assert.equal(f.element('blindboxTitle').textContent, '最新盲盒标题');
  assert.equal(f.element('blindboxSummary').writes, writes);
  f.message(snapshot({}));
  assert.notEqual(f.element('blindboxTitle').textContent, '最新盲盒标题');
  f.requests[2].resolve(stats(5));
  await flush();
});

test('blindbox gift invalidation queues fresh statistics and discards the in-flight response', async () => {
  const f = await fixture('blindbox');
  f.call('connectSocket');
  const pending = f.call('loadStats');
  f.message(snapshot({}, 'bilibili:gift'));
  assert.equal(f.requests.length, 1);
  f.requests[0].resolve(stats(-1));
  await flush();
  assert.equal(f.element('blindboxSummary').writes, 0, 'the response from before the gift must not render');
  assert.equal(f.requests.length, 2);
  f.requests[1].resolve(stats(20));
  await pending;
  assert.match(f.element('blindboxSummary').innerHTML, /\+¥20\.00/);
});

for (const name of ['games', 'wheel']) {
  const load = name === 'games' ? 'loadSnapshot' : 'loadState';
  const update = (value) =>
    name === 'games' ? { type: 'game:update', session: value } : { type: 'wheel:update', state: value };
  test(`${name} reconciles on first connection after REST failure and reconnects only once`, async () => {
    const f = await fixture(name);
    const pending = f.call(load);
    f.requests[0].reject(new Error('offline'));
    await pending;
    f.call('connectSocket');
    f.call('connectSocket');
    assert.equal(f.sockets.length, 1);
    f.sockets[0].emit('open');
    assert.equal(f.requests.length, 2);
    assert.equal(f.timers.size, 0);
    f.requests[1].resolve({ id: 'restored' });
    await flush();
    f.message(snapshot({}));
    assert.equal(f.observed.at(-1).id, 'restored');
    assert.equal(f.requests.length, 2);
    f.sockets[0].emit('close');
    f.sockets[0].emit('close');
    await f.timer(800);
    assert.equal(f.sockets.length, 2);
    assert.equal(f.requests.length, 2);
    f.sockets[1].emit('open');
    assert.equal(f.requests.length, 3);
    f.requests[2].resolve({ id: 'reconnected' });
    await flush();
    assert.equal(f.observed.at(-1).id, 'reconnected');
  });

  test(`${name} rejects stale REST state and errors after a dedicated WS update`, async () => {
    const f = await fixture(name);
    f.call('connectSocket');
    const first = f.call(load);
    f.message(update({ id: 'new-ws' }));
    f.requests[0].resolve({ id: 'old-http' });
    await first;
    const second = f.call(load);
    f.message(update({ id: 'latest-ws' }));
    f.requests[1].reject(new Error('late failure'));
    await second;
    assert.deepEqual(
      f.observed.map((value) => value.id),
      ['new-ws', 'latest-ws'],
    );
    assert.equal(f.timers.size, 0);
  });

  test(`${name} retires session reads and their retries as soon as the socket closes`, async () => {
    const f = await fixture(name);
    f.call('connectSocket');
    f.sockets[0].emit('open');
    f.requests[0].reject(new Error('temporary failure'));
    await flush();
    const [readRetry] = f.timers.keys();
    assert.ok(readRetry);
    f.sockets[0].emit('close');
    assert.equal(f.timers.has(readRetry), false, 'the failed session read cannot retry after close');
    await f.timer(800);
    f.sockets[1].emit('open');
    f.sockets[1].emit('close');
    f.requests[1].resolve({ id: 'retired' });
    await flush();
    assert.equal(f.observed.length, 0);
    await f.timer(1600);
    f.sockets[2].emit('open');
    f.requests[2].resolve({ id: 'current' });
    await flush();
    assert.deepEqual(f.observed.map((value) => value.id), ['current']);
  });

  test(`${name} bounds REST retry work without reopening a healthy socket`, async () => {
    const f = await fixture(name);
    f.call('connectSocket');
    f.sockets[0].emit('open');
    for (let attempt = 0; attempt < 5; attempt += 1) {
      assert.equal(f.requests.length, attempt + 1);
      f.requests[attempt].reject(new Error('offline'));
      await flush();
      if (attempt < 4) await f.timer(name === 'games' ? Math.min(5000, 350 * 2 ** (attempt + 1)) : 350);
    }
    if (name === 'games') {
      await f.timer(5000);
      f.requests[5].reject(new Error('still offline'));
      await flush();
      assert.equal(f.timers.size, 1, 'recovery keeps one bounded retry alive');
      assert.equal([...f.timers.values()][0].delay, 5000);
    } else {
      assert.equal(f.timers.size, 0);
    }
    assert.equal(f.sockets.length, 1);
    f.message(update({ id: 'event-restored' }));
    assert.equal(f.timers.size, 0);
    assert.equal(f.observed.at(-1).id, 'event-restored');
  });

  test(`${name} keeps newer HTTP results and ignores action responses superseded by WS`, async () => {
    const f = await fixture(name);
    f.call('connectSocket');
    const older = f.call(load);
    const newer = f.call(load);
    f.requests[1].resolve({ id: 'new-http' });
    await newer;
    f.requests[0].resolve({ id: 'old-http' });
    await older;
    assert.deepEqual(
      f.observed.map((value) => value.id),
      ['new-http'],
    );
    const ready = name === 'games' ? { id: 'ready', sessionId: 'game' } : { id: 'ready', entries: [{ weight: 1 }, { weight: 1 }] };
    f.message(update(ready));
    const action = name === 'games' ? f.call('submitMove', 3, ready.sessionId) : f.call('spinFromWheel');
    assert.equal(f.requests[2].url, name === 'games' ? '/api/games/session/move' : '/api/wheel/spin');
    assert.equal(f.requests[2].options.method, 'POST');
    f.message(update({ id: 'after-action' }));
    f.requests[2].resolve({ id: 'action-response' });
    await action;
    assert.equal(f.observed.at(-1).id, 'after-action');
  });
}

for (const name of ['wheel', 'interactions']) {
  test(`${name} keeps its initial HTTP snapshot when the first socket fails before open`, async () => {
    const f = await fixture(name);
    if (name === 'wheel') f.handlers.get('DOMContentLoaded')();
    f.sockets[0].emit('close');
    if (name === 'wheel') {
      f.requests[0].resolve({ id: 'initial' });
      await flush();
      assert.equal(f.observed[0]?.id, 'initial');
    } else {
      f.requests[0].resolve({ runtimeId: 'initial', revision: 0, session: null });
      await flush();
      assert.equal(f.element('interactionStage').hidden, true, 'the empty session reached the stage');
    }
  });
}

test('interactions retry only the current socket session read', async () => {
  const f = await fixture('interactions');
  f.sockets[0].emit('open');
  f.requests[1].reject(new Error('temporary failure'));
  await flush();
  const [readRetry] = f.timers.keys();
  assert.ok(readRetry);
  f.sockets[0].emit('close');
  assert.equal(f.timers.has(readRetry), false);
  await f.timer(800);
  f.sockets[1].emit('open');
  f.requests[2].resolve({ runtimeId: 'current', revision: 0, session: null });
  await flush();
  f.requests[0].reject(new Error('late failure from startup'));
  await flush();
  assert.equal(f.timers.size, 0, 'a superseded rejection cannot schedule another GET');
});

test('games merge chat, avatar and score patches without reloading or replacing the canvas', async () => {
  const f = await fixture('games');
  f.call('connectSocket');
  f.evaluate(
    `drawController = { scheduleDrawDanmakuRender: () => observed.push('chat') };
    renderDrawGuess = (state, redraw) => observed.push({ phase: state.phase, redraw });`,
  );
  f.message({ type: 'game:update', session: {
    sessionId: 'a', eventRevision: 1, game: 'draw-guess', danmaku: [],
    state: { round: 1, phase: 'drawing', canvas: { strokes: [{ id: 'stroke' }] } },
  } });
  f.message({ type: 'game:patch', sessionId: 'a', eventRevision: 2,
    item: { uid: '1', message: 'hello' } });
  f.message({ type: 'game:patch', sessionId: 'a', eventRevision: 3,
    avatar: { uid: '1', avatarUrl: 'https://i0.hdslb.com/avatar.png' } });
  f.message({ type: 'game:patch', sessionId: 'a', eventRevision: 4,
    state: { round: 1, phase: 'drawing', scores: [{ name: 'Viewer', score: 10 }] } });
  assert.equal(f.read('session.danmaku').length, 1);
  assert.equal(f.read('session.danmaku')[0].avatarUrl, 'https://i0.hdslb.com/avatar.png');
  assert.deepEqual(f.read('session.state.canvas'), { strokes: [{ id: 'stroke' }] });
  assert.equal(f.read('session.state.scores')[0].score, 10);
  assert.equal(f.observed.at(-1).redraw, false);
  assert.equal(f.requests.length, 0);
});

test('games replay chat received during reconnect and ignore older complete updates', async () => {
  const f = await fixture('games');
  f.call('connectSocket');
  f.message({ type: 'game:update', session: {
    sessionId: 'a', eventRevision: 1, game: 'draw-guess', danmaku: [], state: {},
  } });
  const pending = f.call('loadSnapshot');
  f.message({ type: 'game:patch', sessionId: 'a', eventRevision: 3,
    item: { uid: '1', message: 'new message' } });
  f.requests[0].resolve({ sessionId: 'a', eventRevision: 2, game: 'draw-guess', danmaku: [], state: {} });
  await pending;
  f.message({ type: 'game:update', session: {
    sessionId: 'a', eventRevision: 1, game: 'draw-guess', danmaku: [], state: {},
  } });
  assert.equal(f.read('session.eventRevision'), 3);
  assert.deepEqual(f.read('session.danmaku'), [{ uid: '1', message: 'new message' }]);
  assert.equal(f.requests.length, 1);
});

test('games accept an authoritative empty session on later reconciliation', async () => {
  const f = await fixture('games');
  f.call('connectSocket');
  f.message({ type: 'game:update', session: { id: 'running' } });
  const pending = f.call('loadSnapshot');
  f.requests[0].resolve(null);
  await pending;
  assert.equal(f.observed.at(-1), null);
  assert.equal(f.timers.size, 0);
});

test('lyrics load settings and timeline from first and reconnected snapshots without invalid GET settings', async () => {
  const f = await fixture('lyric-window');
  f.handlers.get('DOMContentLoaded')();
  f.message({
    type: 'snapshot',
    state: { settings: { size: 32 }, lyricTimeline: { id: 1 }, lyricState: { playing: true } },
  });
  assert.deepEqual(
    f.observed.map(([type]) => type),
    ['settings', 'timeline', 'state'],
  );
  assert.equal(f.observed[0][1].size, 32);
  f.sockets[0].emit('close');
  await f.timer(1000);
  f.message({ type: 'snapshot', state: { settings: { size: 40 } } });
  assert.equal(f.observed[3][1].size, 40);
  assert.equal(f.requests.length, 0);
});
