'use strict';

const assert = require('node:assert/strict');

const path = require('node:path');
const test = require('node:test');
const { FakeNode, allNodes } = require('../helpers/fake-dom');
const { loadModuleExports } = require('../helpers/frontend-modules');

const ROOT_DIR = path.join(__dirname, '../..');

test('wheel admin applies entry, label and weight limits from server state', async () => {
  const nodes = new Map();
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, Object.assign(new FakeNode('div'), { classList: { add() {}, toggle() {} } }));
    return nodes.get(id);
  };
  const limits = { minEntries: 2, maxEntries: 3, minWeight: 1, maxWeight: 7, maxLabelLength: 9 };
  const wheel = await loadModuleExports(path.join(ROOT_DIR, 'public', 'js', 'admin', 'games-wheel.js'), {
    AbortController,
    document: {
      getElementById: node,
      querySelector: () => node('wheelCard'),
      createElement: (tag) => new FakeNode(tag),
    },
    window: { addEventListener() {} },
    location: { protocol: 'http:', host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000' },
    fetch: async (url) => {
      assert.equal(url, '/api/wheel');
      const body = {
        ok: true,
        data: { entries: [{ label: '唱歌', weight: 2 }], totalWeight: 2, spin: null, lastResult: null, limits },
      };
      return { ok: true, status: 200, text: async () => JSON.stringify(body) };
    },
  });
  wheel.renderWheelState({ entries: [], totalWeight: 0, spin: null, lastResult: null }, { syncEntries: true });
  assert.equal(node('wheelEntries').children.length, 0, 'no editor rows before the server reports limits');
  assert.equal(node('wheelAddEntryBtn').disabled, true);
  assert.equal(node('wheelSpinBtn').disabled, true);

  await wheel.initWheelAdmin();
  const rows = () => node('wheelEntries').children;
  const input = (row, className) => row.querySelector(`.${className}`);
  assert.equal(rows().length, 1);
  assert.equal(input(rows()[0], 'wheel-label-input').maxLength, 9);
  assert.equal(input(rows()[0], 'wheel-weight-input').min, '1');
  assert.equal(input(rows()[0], 'wheel-weight-input').max, '7');
  assert.equal(node('wheelSpinBtn').disabled, true, 'spinning needs the minimum entry count');
  const draftWeight = input(rows()[0], 'wheel-weight-input');
  draftWeight.value = '';
  for (const expected of [2, 3, 3]) {
    node('wheelAddEntryBtn').listeners.click();
    assert.equal(rows().length, expected, 'adding stops at the server maximum');
  }
  assert.ok(rows().every((row) => input(row, 'wheel-remove-entry').disabled === false));
  assert.equal(input(rows()[2], 'wheel-weight-input').value, '1', 'new entries start at the minimum weight');
  assert.equal(input(rows()[0], 'wheel-weight-input').value, '', 'adding leaves the existing draft untouched');

  wheel.renderWheelState(
    {
      entries: [
        { label: 'a', weight: 1 },
        { label: 'b', weight: 1 },
      ],
      totalWeight: 2,
      spin: null,
      lastResult: null,
      limits: { ...limits, maxEntries: 2, maxWeight: 3 },
    },
    { syncEntries: true },
  );
  assert.equal(node('wheelAddEntryBtn').disabled, true);
  assert.equal(node('wheelSpinBtn').disabled, false);
  assert.equal(input(rows()[0], 'wheel-weight-input').max, '3');
  assert.ok(
    rows().every((row) => input(row, 'wheel-remove-entry').disabled),
    'the minimum entry count cannot be removed',
  );
});

test('games admin retries an empty viewer list with backoff and fills both viewer pickers once', async () => {
  const nodes = new Map();
  // Elements are created on first lookup; parents stop after one level so ancestor walks terminate.
  class PageNode extends FakeNode {
    constructor(tag, id = '') {
      super(tag);
      Object.assign(this, { id, value: '', hidden: false, disabled: false, checked: false });
      this.classList = { toggle() {}, add() {}, remove() {}, contains: () => false };
    }
    get options() {
      return this.children;
    }
    get parentElement() {
      return this.id.endsWith(':parent') ? null : node(`${this.id}:parent`);
    }
    closest() {
      return null;
    }
    querySelector(selector) {
      return node(`${this.id} ${selector}`);
    }
    querySelectorAll() {
      return [];
    }
    getBoundingClientRect() {
      return { top: 0, left: 0, width: 0, height: 0 };
    }
    focus() {}
    after() {}
    prepend(child) {
      this.children.unshift(child);
    }
  }
  function node(id) {
    if (!nodes.has(id)) nodes.set(id, new PageNode('div', id));
    return nodes.get(id);
  }
  const viewerBodies = [];
  let viewerRequests = 0;
  const timers = [];
  const fetch = async (url) => {
    if (url === '/api/games/viewers') viewerRequests += 1;
    const body =
      url === '/api/games/viewers'
        ? viewerBodies.shift()
        : url.startsWith('/api/interactions/')
          ? { ok: true, data: { runtimeId: 'runtime', revision: 0, session: null } }
          : { ok: true, data: null };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const location = { origin: 'http://127.0.0.1:3000', protocol: 'http:', host: '127.0.0.1:3000', search: '' };
  const games = await loadModuleExports(path.join(ROOT_DIR, 'public', 'js', 'admin', 'games.js'), {
    AbortController,
    document: {
      hidden: false,
      getElementById: node,
      querySelector: (selector) => node(selector),
      querySelectorAll: () => [],
      createElement: (tag) => new PageNode(tag),
      addEventListener() {},
    },
    window: { addEventListener() {}, removeEventListener() {}, open() {}, location },
    location,
    fetch,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    setTimeout: (callback, delay) => timers.push({ callback, delay }),
    clearTimeout() {},
    setInterval: () => 1,
    clearInterval() {},
  });
  const settle = async () => {
    for (let index = 0; index < 30; index += 1) await new Promise(setImmediate);
  };
  const runRetry = async (delay) => {
    const timer = timers.findLast((item) => item.delay === delay);
    assert.ok(timer, `a ${delay} ms retry is scheduled`);
    timers.splice(timers.indexOf(timer), 1);
    timer.callback();
    await settle();
  };
  const pickerTexts = (id) => node(id).children.map((option) => option.textContent);

  viewerBodies.push({ ok: true, data: [] }, { ok: true, data: [] }, { ok: true, data: [{ uid: '7', name: '观众' }] });
  games.initGames();
  await settle();
  assert.equal(viewerRequests, 1);
  assert.deepEqual(pickerTexts('numberBombViewer'), [], 'an empty first answer is not rendered while retrying');
  await runRetry(250);
  assert.equal(viewerRequests, 2);
  node('gamesRefreshViewersBtn').listeners.click();
  await settle();
  assert.equal(viewerRequests, 2, 'a manual refresh joins the retry already in flight');
  const pendingTimers = timers.length;
  await runRetry(500);
  assert.equal(viewerRequests, 3);
  for (const id of ['numberBombViewer', 'gomokuViewer']) {
    assert.deepEqual(pickerTexts(id), ['请选择观众', '观众']);
    assert.equal(node(id).children[1].value, '7');
    assert.equal(node(id).children[0].disabled, true);
    assert.equal(node(id).value, '', 'refresh must not choose an opponent for the host');
    node(id).value = '7';
  }
  assert.equal(timers.length, pendingTimers - 1, 'a non-empty answer schedules no further retry');

  viewerBodies.push({ ok: false, error: 'Internal server error.' });
  node('gamesRefreshViewersBtn').listeners.click();
  assert.equal(node('gamesRefreshViewersBtn').disabled, true);
  await settle();
  assert.equal(node('gamesRefreshViewersBtn').disabled, false);
  assert.equal(node('numberBombViewer').value, '7', 'failure preserves the selected known viewer');
  assert.equal(node('gomokuViewer').children.length, 2);
  assert.equal(timers.filter(timer => [250, 500, 1000, 2000].includes(timer.delay)).length, 0,
    'a failed response does not start the empty-list retry loop');
  assert.match(node('gamesViewerStatus').textContent, /刷新失败/);

  viewerBodies.push(...Array.from({ length: 5 }, () => ({ ok: true, data: [] })));
  node('gamesRefreshViewersBtn').listeners.click();
  await settle();
  for (const delay of [250, 500, 1000, 2000]) await runRetry(delay);
  assert.equal(viewerRequests, 9, 'an empty room stops after the last backoff step');
  assert.equal(viewerBodies.length, 0);
  assert.equal(node('gomokuViewer').children.length, 1, 'an empty list leaves only the placeholder');
  for (const id of ['numberBombViewer', 'gomokuViewer']) {
    assert.equal(node(id).children[0].disabled, true);
    assert.equal(node(id).value, '', 'an unavailable opponent returns to the placeholder');
  }
});

test('games admin marks stale data once after a failed refresh and clears it on recovery', async () => {
  const nodes = new Map();
  class PageNode extends FakeNode {
    constructor(tag, id = '') {
      super(tag);
      Object.assign(this, { id, value: '', hidden: false, disabled: false, checked: false });
      this.classList = { toggle() {}, add() {}, remove() {}, contains: () => false };
    }
    get options() {
      return this.children;
    }
    get parentElement() {
      return this.id.endsWith(':parent') ? null : node(`${this.id}:parent`);
    }
    closest() {
      return null;
    }
    querySelector(selector) {
      return node(`${this.id} ${selector}`);
    }
    querySelectorAll() {
      return [];
    }
    getBoundingClientRect() {
      return { top: 0, left: 0, width: 0, height: 0 };
    }
    focus() {}
    after() {}
    prepend(child) {
      this.children.unshift(child);
    }
  }
  function node(id) {
    if (!nodes.has(id)) nodes.set(id, new PageNode('div', id));
    return nodes.get(id);
  }
  let sessionReadsFail = true;
  const fetch = async (url) => {
    if (sessionReadsFail && (url === '/api/games/session' || url === '/api/games/host-state')) {
      return { ok: false, status: 503, text: async () => JSON.stringify({ ok: false, error: '游戏状态读取失败' }) };
    }
    const body = url.startsWith('/api/interactions/')
      ? { ok: true, data: { runtimeId: 'runtime', revision: 0, session: null } }
      : { ok: true, data: null };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const location = { origin: 'http://127.0.0.1:3000', protocol: 'http:', host: '127.0.0.1:3000', search: '' };
  const sandbox = {
    AbortController,
    document: {
      hidden: false,
      getElementById: node,
      querySelector: (selector) => node(selector),
      querySelectorAll: () => [],
      createElement: (tag) => new PageNode(tag),
      addEventListener() {},
    },
    window: { addEventListener() {}, removeEventListener() {}, open() {}, location },
    location,
    fetch,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    setTimeout: () => 1,
    clearTimeout() {},
    setInterval: () => 1,
    clearInterval() {},
  };
  const [games, { eventBus }] = await loadModuleExports([
    path.join(ROOT_DIR, 'public/js/admin/games.js'), path.join(ROOT_DIR, 'public/js/shared/event-bus.js'),
  ], sandbox);
  const settle = async () => {
    for (let index = 0; index < 30; index += 1) await new Promise(setImmediate);
  };
  games.initGames();
  await settle();

  const status = node('gamesSessionStatus');
  eventBus.emit('ws:connected');
  await settle();
  assert.match(status.textContent, /数据可能已过期/, 'a failed auto refresh tells the user the data may be stale');
  const staleText = status.textContent;
  eventBus.emit('ws:connected');
  await settle();
  assert.equal(status.textContent, staleText, 'a repeated failure must not stack another warning');

  sessionReadsFail = false;
  eventBus.emit('ws:connected');
  await settle();
  assert.doesNotMatch(status.textContent, /数据可能已过期/, 'a successful refresh clears the warning');
  assert.equal(status.textContent, '当前没有进行中的游戏');
});

async function createGamePanelFixture() {
  const nodes = new Map();
  const listeners = new Map();
  function node(id) {
    if (!nodes.has(id)) {
      const value = new FakeNode('div');
      Object.assign(value, { id, value: '', classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
        closest: () => null, querySelector: selector => node(`${id} ${selector}`), querySelectorAll: () => [] });
      Object.defineProperty(value, 'options', { get: () => value.children });
      nodes.set(id, value);
    }
    return nodes.get(id);
  }
  const reads = [];
  const response = data => ({ ok: true, status: 200, text: async () => JSON.stringify({ ok: true, data }) });
  const games = await loadModuleExports(path.join(ROOT_DIR, 'public/js/admin/games.js'), {
    AbortController,
    document: { hidden: false, getElementById: node, querySelector: node, querySelectorAll: () => [],
      createElement: tag => new FakeNode(tag), addEventListener() {}, removeEventListener() {} },
    window: { addEventListener: (type, fn) => listeners.set(type, fn), removeEventListener() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    location: { protocol: 'http:', host: '127.0.0.1', origin: 'http://127.0.0.1' },
    performance: { now: () => 0 }, setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {},
    fetch: async url => {
      if (url === '/api/games/host-state') return new Promise(resolve => reads.push(data => resolve(response(data))));
      return response(url === '/api/games/viewers' ? [{ uid: '1', name: 'Viewer' }]
        : url.startsWith('/api/interactions/') ? { runtimeId: 'one', revision: 1, session: null } : null);
    },
  });
  const flush = () => new Promise(setImmediate);
  games.initGames(); await flush();
  return { node, listeners, reads, flush };
}

test('the games panel shows board outcomes while the result session can still be stopped', async () => {
  const { node, listeners } = await createGamePanelFixture();
  for (const [game, winner, expected] of [
    ['number-bomb', '', '进行中'], ['number-bomb', 'viewer', '观众获胜'],
    ['gomoku', 'host', '主播获胜'], ['gomoku', 'draw', '和棋'],
  ]) {
    listeners.get('app:game-update')({ detail: { game, sessionId: 'board', mode: 'multi', state: { winner } } });
    assert.ok(node('gamesSessionStatus').textContent.includes(expected), node('gamesSessionStatus').textContent);
    assert.equal(node('gamesStopBtn').disabled, false);
  }
});

test('the final draw round marks both shared indicators finished and can still be dismissed', async t => {
  const { node, listeners } = await createGamePanelFixture();
  const { createGameSessionService } = require('../../src/games/game-session-service');
  const { chooseGameWord } = require('../helpers/draw-guess');
  const games = createGameSessionService();
  t.after(() => games.dispose());
  games.start({ game: 'draw-guess', totalRounds: 1 });
  chooseGameWord(games);
  games.move({ value: { action: 'finish-round' } });
  const { session } = games.move({ value: { action: 'reveal-answer' } });
  listeners.get('app:game-update')({ detail: session });
  assert.match(node('gamesSessionStatus').textContent, /结束/);
  assert.match(node('gamesRunningBadge').textContent, /结束/);
  assert.equal(node('gamesStopBtn').disabled, false);
});

test('a score patch preserves a collapsed host card and a new game opens it', async () => {
  const { node, listeners } = await createGamePanelFixture();
  const game = { game: 'draw-guess', sessionId: 'first', eventRevision: 1,
    state: { round: 1, totalRounds: 2, phase: 'drawing', correct: [], scores: [] } };
  const update = detail => listeners.get('app:game-update')({ detail });
  update(game);
  assert.equal(node('drawCardDetails').hidden, false);
  node('drawCardTrigger').listeners.click();
  listeners.get('app:game-patch')({ detail: { sessionId: 'first', eventRevision: 2,
    state: { ...game.state, correct: [{ uid: '1', points: 10 }] } } });
  assert.equal(node('drawCardDetails').hidden, true);
  assert.match(node('drawCardStatus').textContent, /1 人答对/);
  update({ ...game, sessionId: 'second' });
  assert.equal(node('drawCardDetails').hidden, false);
});

test('host words follow the current round and ignore late reads after a round change or stop', async () => {
  const { node, listeners, reads, flush } = await createGamePanelFixture();
  const session = (round, sessionId = 'game-one') => ({ game: 'draw-guess', sessionId, state: { round, totalRounds: 3,
    phase: 'drawing', roundDurationMs: 30000, remainingMs: 30000, correct: [], category: '词库', wordLength: 2 } });
  const word = (round, text) => ({ game: 'draw-guess', round, word: text });
  listeners.get('app:game-update')({ detail: session(1) });
  listeners.get('app:game-update')({ detail: session(2) });
  reads.pop()(word(2, '第二题')); await flush();
  reads.shift()(word(1, '第一题')); await flush();
  assert.equal(node('drawHostWord').textContent, '第二题');
  listeners.get('app:game-update')({ detail: session(2) });
  listeners.get('app:game-update')({ detail: null });
  reads.shift()(word(2, '迟到题词')); await flush();
  assert.notEqual(node('drawHostWord').textContent, '迟到题词', 'a stopped game ignores late word reads');
  listeners.get('app:game-update')({ detail: session(1, 'game-two') });
  reads.shift()(word(2, '错误局次')); await flush();
  assert.notEqual(node('drawHostWord').textContent, '错误局次', 'a new game ignores words for another round');
  listeners.get('app:game-update')({ detail: session(1, 'game-two') });
  reads.shift()(word(1, '新比赛')); await flush();
  assert.equal(node('drawHostWord').textContent, '新比赛');
  const choosing = session(1, 'game-two');
  choosing.state.phase = 'choosing';
  listeners.get('app:game-update')({ detail: choosing });
  listeners.get('app:game-update')({ detail: session(1, 'game-two') });
  reads.pop()(word(1, '已选题词')); await flush();
  reads.shift()({ game: 'draw-guess', phase: 'choosing', round: 1, choices: [] }); await flush();
  assert.equal(node('drawHostWord').textContent, '已选题词', 'a late choice list cannot replace the selected word in the same round');
});

async function createGameCommandFixture({ loadCategories, loadViewers, loadSession, initialState } = {}) {
  const nodes = new Map();
  const listeners = new Map();
  function node(id) {
    if (!nodes.has(id)) {
      const value = new FakeNode('div');
      Object.assign(value, { id, value: '', selectedOptions: [], disabled: false, open: false,
        showModal() { this.open = true; }, close() { this.open = false; }, focus() {},
        classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
        closest: () => null, querySelector: selector => node(`${id} ${selector}`), querySelectorAll: () => [] });
      Object.defineProperty(value, 'options', { get: () => value.children });
      nodes.set(id, value);
    }
    return nodes.get(id);
  }
  const starts = ['number-bomb', 'gomoku', 'draw-guess'].map(game => {
    const button = node(`start-${game}`);
    button.dataset.startGame = game;
    return button;
  });
  const start = game => starts.find(button => button.dataset.startGame === game);
  const categories = () => allNodes(node('drawWordCategories')).filter(item => item.tag === 'input');
  node('numberBombMode').value = 'multi';
  node('drawTotalRounds').value = '3';
  node('drawRoundDuration').value = '90';
  const commands = [];
  const reads = [];
  const messages = [];
  const response = data => ({ ok: true, status: 200, text: async () => JSON.stringify({ ok: true, data }) });
  const [games, { eventBus, Events }] = await loadModuleExports([
    path.join(ROOT_DIR, 'public/js/admin/games.js'), path.join(ROOT_DIR, 'public/js/shared/event-bus.js'),
  ], {
    AbortController,
    document: { hidden: false, getElementById: node,
      querySelector: selector => selector === '[data-start-game="draw-guess"]' ? start('draw-guess') : node(selector),
      querySelectorAll: selector => selector === '[data-start-game]' ? starts
        : selector === '[data-draw-category]' ? categories()
          : selector === '[data-draw-category]:checked' ? categories().filter(input => input.checked) : [],
      createElement: tag => Object.assign(new FakeNode(tag), { closest: () => null }),
      addEventListener() {}, removeEventListener() {} },
    window: { addEventListener: (type, fn) => listeners.set(type, fn), removeEventListener() {} },
    location: { protocol: 'http:', host: '127.0.0.1', origin: 'http://127.0.0.1' },
    MutationObserver: class { observe() {} disconnect() {} },
    performance: { now: () => 0 },
    setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {},
    fetch: async (url, options) => {
      if (['/api/games/session', '/api/games/session/move'].includes(url) && options?.method === 'POST') {
        return new Promise(resolve => commands.push({
          input: JSON.parse(options.body), reply: data => resolve(response(data)),
        }));
      }
      if (url === '/api/games/host-state') return new Promise((resolve, reject) => reads.push(data =>
        data instanceof Error ? reject(data) : resolve(response(data))));
      if (url === '/api/games/draw-guess/categories') return response(loadCategories
        ? await loadCategories() : [{ id: 'food', label: '食物', count: 1 }]);
      if (url === '/api/games/viewers' && loadViewers) return response(await loadViewers());
      if (url === '/api/games/session' && loadSession) return response(await loadSession());
      return response(url === '/api/games/viewers' ? [{ uid: '1', name: 'Viewer' }]
        : url.startsWith('/api/interactions/') ? { runtimeId: 'one', revision: 1, session: null } : null);
    },
  }, { moduleFixtures: new Map([[path.join(ROOT_DIR, 'public/js/shared/toast.js'), {
    toast: message => messages.push(message), showStackedToast() {},
  }]]) });
  const flush = () => new Promise(setImmediate);
  const broadcast = session => listeners.get('app:game-update')({ detail: session });
  const hostState = session => ({ game: 'draw-guess', sessionId: session.sessionId, phase: session.state.phase, round: session.state.round,
    categoryIds: ['food'], choices: [{ word: '苹果', category: '食物' }] });
  games.initGames(initialState); await flush();
  return { node, start, commands, reads, messages, flush, broadcast, hostState,
    patch: detail => listeners.get('app:game-patch')({ detail }),
    reconnect: () => eventBus.emit('ws:connected'),
    room: (roomId, changedKeys = ['liveStatus']) =>
      eventBus.emit(Events.STATE_LOADED, { state: { liveStatus: { roomId, connected: true } }, changedKeys }) };
}

test('reconnect retries the missing word catalog once and enables draw start', async () => {
  let requests = 0;
  const catalog = Promise.withResolvers();
  const f = await createGameCommandFixture({ loadCategories() {
    if (++requests === 1) throw new Error('offline');
    return catalog.promise;
  } });
  assert.equal(f.start('draw-guess').disabled, true);
  f.reconnect();
  f.reconnect();
  catalog.resolve([{ id: 'food', label: '食物', count: 2 }]);
  await f.flush();
  f.reconnect();
  await f.flush();
  assert.equal(requests, 2);
  assert.equal(f.start('draw-guess').disabled, false);
  f.start('draw-guess').listeners.click();
  assert.deepEqual(f.commands[0].input.categoryIds, ['food']);
});

test('switching rooms immediately drops the opponent and ignores the outstanding old roster', async () => {
  const requests = [];
  const f = await createGameCommandFixture({ loadViewers() {
    const read = Promise.withResolvers();
    requests.push(read);
    return read.promise;
  } });
  f.room('101');
  requests.at(-1).resolve([{ uid: '197', name: 'old' }]);
  await f.flush();
  const picker = f.node('gomokuViewer');
  picker.value = '197';
  f.node('gamesRefreshViewersBtn').listeners.click();
  const oldRefresh = requests.at(-1);
  f.room('202');
  const newRefresh = requests.at(-1);
  oldRefresh.resolve([{ uid: '197', name: 'old' }]);
  await f.flush();
  f.start('gomoku').listeners.click();
  assert.equal(f.commands.length, 0);
  assert.equal(picker.value, '');
  newRefresh.resolve([{ uid: '283', name: 'new' }]);
  requests[0].resolve([{ uid: '197', name: 'old' }]);
  await f.flush();
  assert.deepEqual(picker.children.map(option => option.value), ['', '283']);
  picker.value = '283';
  f.start('gomoku').listeners.click();
  assert.equal(f.commands[0].input.targetUid, '283');
  assert.equal(f.commands[0].input.viewerRoomId, '202');
});

test('opening games in the current room keeps the chosen opponent through unrelated snapshots', async () => {
  let reads = 0;
  const f = await createGameCommandFixture({ initialState: { liveStatus: { connected: true, roomId: '101' } },
    loadViewers() { reads++; return [{ uid: '197', name: 'Viewer' }]; } });
  const picker = f.node('gomokuViewer');
  picker.value = '197';
  f.room('101', ['queue']);
  await f.flush();
  assert.equal(picker.value, '197');
  assert.equal(reads, 1);
});

for (const game of ['number-bomb', 'draw-guess']) {
  test(`${game} command replies preserve a later stop or replacement session`, async () => {
    const { node, start, commands, reads, messages, flush, broadcast, hostState } = await createGameCommandFixture();
    const first = { sessionId: 'first', eventRevision: 1, game, mode: 'multi', state: game === 'draw-guess'
      ? { phase: 'choosing', round: 1, totalRounds: 3, roundDurationMs: 90000 }
      : { phase: 'playing' } };

    start(game).listeners.click();
    const firstStart = commands.shift();
    broadcast(first);
    assert.equal(node('gamesStopBtn').disabled, false, 'the start broadcast enables stopping before its HTTP response');
    assert.equal(node('gamesStopBtn').hidden, false);
    assert.equal(node('gamesRunningBadge').hidden, false);
    node('gamesStopBtn').listeners.click();
    const firstStop = commands.shift();
    assert.equal(firstStop.input.action, 'stop');
    assert.equal(firstStop.input.sessionId, first.sessionId);
    broadcast(null);
    firstStop.reply(null); await flush();
    firstStart.reply(first); await flush();
    assert.equal(start(game).disabled, false, 'a late start reply must not resurrect the stopped game');
    assert.equal(node('gamesStopBtn').disabled, true);
    assert.equal(node('gamesStopBtn').hidden, true);
    assert.equal(node('gamesRunningBadge').hidden, true);
    if (game === 'draw-guess') {
      assert.equal(messages.length, 0, 'an obsolete start must not prompt the host to choose a word');
      reads.shift()(null); await flush();
    }

    start(game).listeners.click();
    const second = { ...first, sessionId: 'second' };
    commands.shift().reply(second); await flush();
    assert.equal(node('gamesStopBtn').disabled, false, 'an uncontested HTTP response still applies without a broadcast');
    if (game === 'draw-guess') {
      reads.shift()(hostState(second)); await flush();
      assert.equal(node('drawWordPicker').open, true, 'a normal start opens the current word choices');
      assert.equal(messages.length, 1, 'a normal start still prompts the host to choose');
    }
    node('gamesStopBtn').listeners.click();
    const lateStop = commands.shift();
    broadcast(null);
    start('number-bomb').listeners.click();
    const replacement = { sessionId: 'replacement', eventRevision: 1, game: 'number-bomb',
      mode: 'single', targetName: 'Next opponent', state: { phase: 'playing' } };
    broadcast(replacement);
    commands.shift().reply(replacement); await flush();
    lateStop.reply(null); await flush();
    assert.equal(start(game).disabled, true, 'a late stop reply must not clear the replacement game');
    assert.equal(node('gamesStopBtn').disabled, false);
    assert.ok(node('gamesSessionStatus').textContent.includes(replacement.targetName));
  });
}

test('a late draw start preserves a replacement game and a newer phase of its own session', async () => {
  const { node, start, commands, reads, messages, flush, broadcast } = await createGameCommandFixture();
  const first = { sessionId: 'first', eventRevision: 1, game: 'draw-guess',
    state: { phase: 'choosing', round: 1, totalRounds: 3, roundDurationMs: 90000 } };
  start('draw-guess').listeners.click();
  const lateStart = commands.shift();
  broadcast(first);
  broadcast(null);
  const replacement = { sessionId: 'replacement', eventRevision: 1, game: 'number-bomb', mode: 'single',
    targetName: 'Replacement viewer', state: { phase: 'playing' } };
  broadcast(replacement);
  lateStart.reply(first); await flush();
  assert.ok(node('gamesSessionStatus').textContent.includes(replacement.targetName), 'the late start cannot replace another game');
  assert.equal(messages.length, 0);
  reads.shift()(null); await flush();

  broadcast(null);
  start('draw-guess').listeners.click();
  const progressingStart = commands.shift();
  const next = { ...first, sessionId: 'next' };
  broadcast({ ...next, eventRevision: 2, state: { ...next.state, phase: 'drawing', correct: [], remainingMs: 90000 } });
  progressingStart.reply(next); await flush();
  reads.shift()({ game: 'draw-guess', phase: 'drawing', round: 1, word: '苹果' }); await flush();
  assert.equal(node('drawFinishRoundBtn').disabled, false, 'the newer broadcast keeps the drawing controls active');
  assert.equal(node('drawWordPicker').open, false);
  assert.equal(messages.length, 0, 'a host already drawing must not receive the old choose-word prompt');
});

test('draw start accepts its own broadcast and drops a choose-word prompt after stopping during the host read', async () => {
  const { node, start, commands, reads, messages, flush, broadcast, hostState } = await createGameCommandFixture();
  const session = { sessionId: 'draw', eventRevision: 1, game: 'draw-guess',
    state: { phase: 'choosing', round: 1, totalRounds: 3, roundDurationMs: 90000 } };
  start('draw-guess').listeners.click();
  broadcast(session);
  commands.shift().reply(session); await flush();
  assert.equal(reads.length, 1, 'the acknowledgement joins the matching broadcast read');
  reads.shift()(hostState(session)); await flush();
  assert.equal(node('drawWordPicker').open, true, 'a matching start broadcast must not block the word picker');
  assert.equal(messages.length, 1);
  node('gamesStopBtn').listeners.click();
  commands.shift().reply(null); await flush();
  start('draw-guess').listeners.click();
  const next = { ...session, sessionId: 'next' };
  commands.shift().reply(next); await flush();
  node('gamesStopBtn').listeners.click();
  commands.shift().reply(null); await flush();
  reads.shift()(hostState(next)); await flush();
  assert.equal(node('drawWordPicker').open, false, 'stopping while the host read is pending keeps the picker closed');
  assert.equal(messages.length, 1, 'the completed old host read must not add a choose-word prompt');
});

test('matching draw start retries a failed broadcast read and an explicit picker refresh stays fresh', async () => {
  const { node, start, commands, reads, messages, flush, broadcast, hostState } = await createGameCommandFixture();
  const session = { sessionId: 'draw', eventRevision: 1, game: 'draw-guess',
    state: { phase: 'choosing', round: 1, totalRounds: 3, roundDurationMs: 90000 } };
  start('draw-guess').listeners.click();
  broadcast(session);
  commands.shift().reply(session); await flush();
  reads.shift()(new Error('offline')); await flush();
  assert.equal(reads.length, 1);
  reads.shift()(hostState(session)); await flush();
  assert.equal(node('drawWordPicker').open, true);
  assert.equal(messages.length, 1);
  node('drawWordPicker').close();
  node('drawOpenWordPickerBtn').listeners.click();
  assert.equal(reads.length, 1);
  reads.shift()(hostState(session)); await flush();
  assert.equal(node('drawWordPicker').open, true);
});

test('a manual picker never offers cached words when the host endpoint is already on another session', async () => {
  const game = { game: 'draw-guess', sessionId: 'old', eventRevision: 1, state: { phase: 'choosing', round: 1, totalRounds: 2 } };
  let current = game;
  const { node, reads, flush, hostState } = await createGameCommandFixture({ loadSession: () => current });
  reads.shift()(hostState(game)); await flush();
  node('drawWordPicker').close();
  current = { ...game, sessionId: 'new' };
  const replacement = { ...hostState(current), choices: [{ word: '新场题词', category: '食物' }] };
  node('drawOpenWordPickerBtn').listeners.click();
  reads.shift()(replacement); await flush();
  assert.equal(node('drawWordPicker').open, false);
  reads.shift()(replacement); await flush();
  assert.equal(node('drawWordPicker').open, true);
  assert.equal(allNodes(node('drawWordChoices')).find(el => el.dataset.word)?.dataset.word, '新场题词');
});

test('a superseded manual host read leaves a dismissed replacement picker closed', async () => {
  const old = { game: 'draw-guess', sessionId: 'old', eventRevision: 1, state: { phase: 'choosing', round: 1, totalRounds: 2 } };
  let current = old, publicReads = 0;
  const { node, reads, flush, broadcast, hostState } = await createGameCommandFixture({
    loadSession: () => { publicReads++; return current; },
  });
  reads.shift()(hostState(old)); await flush();
  node('drawWordPicker').close();
  node('drawOpenWordPickerBtn').listeners.click();
  const manual = reads.shift();
  current = { ...old, sessionId: 'replacement' };
  broadcast(current);
  reads.shift()(hostState(current)); await flush();
  node('drawWordPicker').close();
  const before = publicReads;
  manual(hostState(old)); await flush();
  assert.equal(publicReads, before);
  assert.equal(node('drawWordPicker').open, false);
});

test('only the current manual picker reports a failed public reconciliation', async () => {
  const old = { game: 'draw-guess', sessionId: 'old', eventRevision: 1, state: { phase: 'choosing', round: 1, totalRounds: 2 } };
  const current = { ...old, sessionId: 'current' };
  let pending;
  const { node, reads, messages, flush, broadcast, hostState } = await createGameCommandFixture({
    loadSession: () => pending?.promise ?? old,
  });
  reads.shift()(hostState(old)); await flush();
  node('drawWordPicker').close();
  for (const superseded of [true, false]) {
    pending = Promise.withResolvers();
    node('drawOpenWordPickerBtn').listeners.click();
    reads.shift()(null); await flush();
    if (superseded) {
      broadcast(current);
      reads.shift()(hostState(current)); await flush();
      node('drawWordPicker').close();
    }
    pending.reject(new Error('offline')); await flush();
    assert.equal(messages.length, superseded ? 0 : 1);
    assert.equal(node('drawWordPicker').open, false);
  }
});

test('a superseded reconnect cannot replace the host read issued by the new session broadcast', async () => {
  let pending;
  const { reconnect, node, reads, flush, broadcast, hostState } = await createGameCommandFixture({
    loadSession: () => pending?.promise ?? null,
  });
  pending = Promise.withResolvers();
  reconnect();
  const replacement = { game: 'draw-guess', sessionId: 'new', eventRevision: 1, state: { phase: 'choosing', round: 1, totalRounds: 2 } };
  broadcast(replacement);
  pending.reject(new Error('old connection')); await flush();
  assert.equal(reads.length, 1);
  reads.shift()(hostState(replacement)); await flush();
  assert.equal(node('drawWordPicker').open, true);
});

test('a completed start host read satisfies the pending reconnect before the matching broadcast', async () => {
  let pending;
  const { reconnect, start, commands, node, reads, flush, broadcast, hostState } = await createGameCommandFixture({
    loadSession: () => pending?.promise ?? null,
  });
  pending = Promise.withResolvers();
  reconnect();
  const session = { game: 'draw-guess', sessionId: 'new', eventRevision: 1, state: { phase: 'choosing', round: 1, totalRounds: 2 } };
  start('draw-guess').listeners.click();
  commands.shift().reply(session); await flush();
  reads.shift()(hostState(session)); await flush();
  broadcast(session);
  pending.resolve(null); await flush();
  assert.equal(node('drawWordPicker').open, true);
  assert.equal(reads.length, 0);
});

test('the first score patch after reconnect recovers a missing host word even before the public response', async () => {
  const game = { game: 'draw-guess', sessionId: 'draw', eventRevision: 1,
    state: { phase: 'drawing', round: 1, totalRounds: 2, correct: [], scores: [], roundDurationMs: 90000 } };
  let current = game, pending;
  const { node, reads, flush, reconnect, patch, hostState } = await createGameCommandFixture({
    loadSession: () => pending?.promise ?? current,
  });
  reads.shift()(new Error('offline')); await flush();
  for (const round of [1, 2]) {
    pending = Promise.withResolvers();
    reconnect();
    current = { ...current, eventRevision: current.eventRevision + 1, state: { ...current.state, round } };
    patch(current);
    pending.resolve(current); await flush();
    assert.equal(reads.length, 1);
    reads.shift()({ ...hostState(current), word: `题词${round}` }); await flush();
    assert.equal(node('drawHostWord').textContent, `题词${round}`);
  }
});

test('score patches coalesce a failed host word read in the same drawing phase', async () => {
  const game = { game: 'draw-guess', sessionId: 'draw', eventRevision: 1,
    state: { phase: 'drawing', round: 1, totalRounds: 2, correct: [], scores: [] } };
  const { node, reads, flush, patch, hostState } = await createGameCommandFixture({ loadSession: () => game });
  reads.shift()(new Error('offline')); await flush();
  for (const eventRevision of [2, 3, 4]) patch({ ...game, eventRevision });
  assert.equal(reads.length, 1);
  reads.shift()({ ...hostState(game), word: '苹果' }); await flush();
  patch({ ...game, eventRevision: 5 });
  assert.equal(node('drawHostWord').textContent, '苹果');
  assert.equal(reads.length, 0);
});

test('reconciling an unknown patch preserves an in-flight manual picker read for the current session', async () => {
  const current = { game: 'draw-guess', sessionId: 'draw', eventRevision: 1, state: { phase: 'choosing', round: 1, totalRounds: 2 } };
  let pending;
  const { node, reads, flush, patch, hostState } = await createGameCommandFixture({
    loadSession: () => pending?.promise ?? current,
  });
  reads.shift()(hostState(current)); await flush();
  node('drawWordPicker').close();
  pending = Promise.withResolvers();
  patch({ sessionId: 'old', eventRevision: 9, state: {} });
  node('drawOpenWordPickerBtn').listeners.click();
  pending.resolve(current); await flush();
  assert.equal(reads.length, 1);
  reads.shift()(hostState(current)); await flush();
  assert.equal(node('drawWordPicker').open, true);
});

test('the reveal receipt uses the host read triggered by the matching result patch', async () => {
  const current = { game: 'draw-guess', sessionId: 'draw', eventRevision: 2, state: {
    phase: 'round-result', round: 1, totalRounds: 2, answerRevealed: false, scores: [],
  } };
  const { commands, node, reads, flush, patch, hostState } = await createGameCommandFixture({ loadSession: () => current });
  reads.shift()({ ...hostState(current), word: '苹果' }); await flush();
  node('drawRevealAnswerBtn').listeners.click();
  const revealed = { ...current, eventRevision: 3, state: { ...current.state, answerRevealed: true, revealedAnswer: '苹果' } };
  patch(revealed);
  commands.shift().reply(revealed); await flush();
  assert.equal(reads.length, 1);
  reads.shift()({ ...hostState(revealed), word: '苹果' }); await flush();
  assert.equal(node('drawHostWord').textContent, '苹果');
  assert.equal(node('drawNextRoundBtn').disabled, false);
});

test('a second manual read owns the picker while the previous public reconciliation is still in flight', async () => {
  const current = { game: 'draw-guess', sessionId: 'draw', eventRevision: 1, state: { phase: 'choosing', round: 1, totalRounds: 2 } };
  let pending;
  const { node, reads, messages, flush, hostState } = await createGameCommandFixture({
    loadSession: () => pending?.promise ?? current,
  });
  reads.shift()(hostState(current)); await flush();
  for (const fail of [true, false]) {
    node('drawWordPicker').close();
    pending = Promise.withResolvers();
    node('drawOpenWordPickerBtn').listeners.click();
    reads.shift()(null); await flush();
    node('drawOpenWordPickerBtn').listeners.click();
    if (fail) pending.reject(new Error('superseded'));
    else pending.resolve(null);
    await flush();
    assert.equal(messages.length, 0);
    assert.equal(reads.length, 1);
    reads.shift()(hostState(current)); await flush();
    assert.equal(node('drawWordPicker').open, true);
  }
});

test('two failed host reads keep a recoverable warning even when a public session refresh succeeds', async () => {
  const session = { game: 'draw-guess', sessionId: 'draw', eventRevision: 1, state: { phase: 'choosing', round: 1, totalRounds: 2 } };
  let current = null;
  const { start, node, commands, reads, flush, broadcast, reconnect, hostState } = await createGameCommandFixture({ loadSession: () => current });
  start('draw-guess').listeners.click();
  current = session;
  commands.shift().reply(session); await flush();
  broadcast(session);
  reads.shift()(new Error('offline')); await flush();
  reads.shift()(new Error('offline')); await flush();
  reconnect(); await flush();
  assert.match(node('gamesSessionStatus').textContent, /数据可能已过期/);
  reads.shift()(hostState(session)); await flush();
  assert.doesNotMatch(node('gamesSessionStatus').textContent, /数据可能已过期/);
  assert.equal(node('drawWordPicker').open, true);
});
