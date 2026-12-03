'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { loadModuleScope } = require('../helpers/frontend-modules');

// Static checks are limited to the overlay's untrusted-content and request boundaries; drawing tools and
// snapshot behavior run in games-drawing.test.js and below.
test('games overlay avoids HTML injection and lets only the authenticated server session choose the game', () => {
  const read = (...parts) => fs.readFileSync(path.join(__dirname, '../..', 'public', ...parts), 'utf8');
  const script = read('js', 'overlays', 'games.js');
  const drawingModule = read('js', 'overlays', 'games-drawing.js');
  const resultModule = read('js', 'overlays', 'games-result.js');
  for (const source of [script, drawingModule, resultModule]) {
    assert.doesNotMatch(source, /innerHTML/);
  }
  assert.doesNotMatch(script, /URLSearchParams|params\.get\(['"]game/, 'the server session selects the game, not the URL');
});

async function createGameOverlayFixture(fetchResult) {
  const nodes = new Map();
  const requests = [];
  let created = 0;
  function node() {
    return {
      children: [], dataset: {}, style: {}, handlers: new Map(), classList: { add() {} },
      setAttribute(name, value) { this[name] = value; },
      removeAttribute(name) { if (name !== 'style') delete this[name]; },
      addEventListener(type, listener) {
        if (!this.handlers.has(type)) this.handlers.set(type, []);
        this.handlers.get(type).push(listener);
      },
      removeEventListener(type, listener) {
        this.handlers.set(type, (this.handlers.get(type) || []).filter(item => item !== listener));
      },
      replaceChildren(...children) { this.children = children; },
      get lastElementChild() { return this.children.at(-1); },
      removeChild(child) { this.children.splice(this.children.indexOf(child), 1); },
      append(...children) { this.children.push(...children); },
      getBoundingClientRect() { return { top: 0, left: 0, width: 100, height: 100 }; },
    };
  }
  const document = {
    body: node(), addEventListener() {},
    createElement() { created++; return node(); },
    getElementById(id) { if (!nodes.has(id)) nodes.set(id, node()); return nodes.get(id); },
  };
  const context = vm.createContext({ document, window: node(), URL, URLSearchParams,
    location: new URL('http://127.0.0.1/games'), setTimeout, clearTimeout,
    fetch: async (url, options) => {
      if (!url.endsWith('/move')) return fetchResult ? fetchResult(url, options) : { json: async () => ({ ok: false }) };
      requests.push(JSON.parse(options.body));
      return { json: async () => ({ ok: true, data: context.incoming.session }) };
    },
  });
  const evaluate = await loadModuleScope(path.join(__dirname, '../../public/js/overlays/games.js'), context);
  let revision = 0;
  const receive = (game, state, fields = {}) => {
    context.incoming = { type: 'game:update', session: state ? {
      sessionId: 'synthetic-game', ...fields, eventRevision: ++revision, game, state: structuredClone(state),
    } : null };
    evaluate('gameStream.receive(incoming)');
  };
  return { nodes, requests, context, evaluate, receive, created: () => created };
}

test('game snapshots retain unchanged boards and refresh moves, turns, results and resets', async () => {
  const { nodes, requests, receive, created } = await createGameOverlayFixture();
  const { createNumberBombState, publicNumberBombState } = require('../../src/games/number-bomb');
  const { createGomokuState } = require('../../src/games/gomoku');
  for (const [game, state, rootId] of [
    ['number-bomb', publicNumberBombState(createNumberBombState(() => 0.5)), 'bombNumbers'],
    ['gomoku', createGomokuState(), 'gomokuBoard'],
  ]) {
    receive(game, state);
    const root = nodes.get(rootId);
    const first = root.children[0];
    const count = created();
    for (let index = 0; index < 60; index++) receive(game, state);
    assert.equal(root.children[0], first);
    assert.equal(created(), count, 'repeated full snapshots must not create board or coordinate nodes');
    receive(game, { ...state, turn: 'viewer' });
    assert.equal(root.children.every(button => button.disabled), true);
    const changed = structuredClone(state);
    if (game === 'number-bomb') Object.assign(changed, { min: 25, max: 90, lastGuess: 24 });
    else changed.board[0][0] = 'black';
    receive(game, changed);
    assert.equal(root.children[0].disabled, true);
    if (game === 'number-bomb') {
      assert.match(root.children[23].className, /is-picked/);
      assert.equal(root.children[24].disabled, false);
      assert.equal(root.children[90].disabled, true);
    } else assert.match(root.children[0].className, /has-black/);
    receive(game, { ...changed, winner: 'draw' });
    assert.equal(root.children.every(button => button.disabled), true);
    const drawResult = nodes.get('gameResultText').textContent;
    assert.ok(drawResult);
    receive(game, { ...changed, winner: 'viewer' });
    assert.ok(nodes.get('gameResultText').textContent);
    assert.notEqual(nodes.get('gameResultText').textContent, drawResult);
    receive(game, state);
    const reset = root.children[0];
    assert.equal(reset.disabled, false);
    assert.equal(reset.handlers.get('click').length, 1);
    receive(game, null);
    receive(game, state);
    assert.equal(root.children[0], reset, 'returning from an empty session reuses the intact board');
    const firstClick = reset.handlers.get('click')[0]();
    receive(game, state, { sessionId: 'replacement' });
    await firstClick;
    await root.children[0].handlers.get('click')[0]();
    const value = game === 'number-bomb' ? 1 : 'A1';
    assert.deepEqual(requests.slice(-2), [{ value, sessionId: 'synthetic-game' }, { value, sessionId: 'replacement' }]);
    if (game === 'gomoku') {
      receive(game, { ...state, size: 9, board: Array.from({ length: 9 }, () => Array(9).fill(null)) });
      assert.equal(root.children.length, 81);
      assert.equal(nodes.get('gomokuColumnLabels').children.length, 9);
      assert.equal(nodes.get('gomokuRowLabels').children.length, 9);
    }
  }
  assert.equal(requests.length, 4, 'each click sends exactly one move');
  receive('draw-guess', { phase: 'finished', round: 7, totalRounds: 7,
    correct: [], scores: [], answerRevealed: true, revealedAnswer: '苹果' });
  assert.match(nodes.get('gameTurn').textContent, /7/);
});

test('scene drawing retains painted history until its revision, session, round or canvas size changes', async () => {
  const { context, evaluate, nodes } = await createGameOverlayFixture();
  let clears = 0;
  let segments = 0;
  const drawing = { fillRect() { clears++; }, beginPath() {}, moveTo() {},
    lineTo() { segments++; }, stroke() {} };
  const canvas = context.document.getElementById('drawCanvas');
  Object.assign(canvas, { width: 800, height: 600, getContext: () => drawing });
  canvas.classList.toggle = () => {};
  context.document.querySelectorAll = () => [];
  Object.assign(context, { crypto: require('node:crypto'), performance });
  context.next = { game: 'draw-guess', sessionId: 'one', state: {
    phase: 'round-result', round: 1, totalRounds: 3, correct: [], scores: [], answerRevealed: true,
    canvas: { revision: 1, strokes: [{ color: 'black', width: 4, points: [{ x: 0, y: 0 }, { x: 1, y: 1 }] }] },
  } };
  evaluate('drawController = createDrawController({ byId, canDraw: () => false, getSession: () => session, renderDanmaku() {} }); componentConfig = { game: "draw-guess" }');
  const render = () => evaluate('componentData = { session: next }; renderComponent()');
  render();
  for (let index = 0; index < 20; index++) render();
  assert.equal(clears, 1, 'disabled tools do not clear an unchanged canvas again');
  assert.equal(segments, 1);
  context.next.state.canvas = { revision: 2, strokes: [] };
  render();
  assert.equal(clears, 2, 'clear and undo revisions replace the painted history');
  assert.equal(segments, 1);
  context.next.state.round++;
  render();
  assert.equal(clears, 3);
  context.next.sessionId = 'two';
  render();
  assert.equal(clears, 4);
  canvas.width = 1000;
  render();
  assert.equal(clears, 5);
  evaluate('componentData = null; renderComponent()');
  render();
  assert.equal(clears, 6, 'restoring a session restores its drawing baseline');
  assert.equal(nodes.get('drawGuessView').hidden, false);
});

test('the drawing clue invites answers only during scoring', async () => {
  const { nodes, receive } = await createGameOverlayFixture();
  const hints = ['choosing', 'drawing', 'round-result', 'finished'].map(phase => {
    receive('draw-guess', { phase, round: 1, totalRounds: 1, wordLength: 2, correct: [], scores: [] });
    return nodes.get('drawClueHint').textContent;
  });
  assert.deepEqual(hints.map(text => text.includes('即可抢答')), [false, true, false, false], hints.join(' / '));
});

test('drawing updates retain the lists and revealing chat renders the latest snapshot once', async () => {
  const { nodes, context, evaluate, receive } = await createGameOverlayFixture();
  const chats = [];
  context.showChat = items => chats.push(items.map(item => item.message).join(','));
  evaluate(`componentConfig = { game: 'draw-guess', showDanmaku: false };
    drawController = { scheduleDrawDanmakuRender: showChat, resetDanmakuRenderScheduler() {},
      setDrawingClock() {}, setToolsEnabled() {}, redrawCanvas() {} }`);
  const state = { phase: 'round-result', round: 1, totalRounds: 2,
    scores: [{ name: 'A', score: 5 }], correct: [{ name: 'A', rank: 1, points: 5 }] };
  const snapshot = message => receive('draw-guess', state, { danmaku: [{ message }] });
  snapshot('first');
  const score = nodes.get('drawScoreboard').children[0];
  const correct = nodes.get('drawCorrectFeed').children[0];
  snapshot('latest');
  assert.equal(chats.length, 0);
  assert.equal(nodes.get('drawScoreboard').children[0], score);
  assert.equal(nodes.get('drawCorrectFeed').children[0], correct);

  evaluate('componentConfig.showDanmaku = true; renderGame(session)');
  snapshot('latest');
  assert.deepEqual(chats, ['latest']);
  state.scores[0].score++;
  context.patch = { type: 'game:patch', eventRevision: 4, state, item: { message: 'answer' } };
  evaluate('applyGameDelta(patch)');
  assert.deepEqual(chats, ['latest', 'latest,answer']);
  assert.equal(nodes.get('drawScoreboard').children[0].children[2].textContent, `${state.scores[0].score} 分`);
  assert.equal(nodes.get('drawCorrectFeed').children[0], correct);
});

test('the final drawing scoreboard and correct-answer list include the last scorer past six', async () => {
  const { nodes, receive } = await createGameOverlayFixture();
  const scores = [10, 7, 5, 3, 3, 3, 3].map((score, index) => ({ name: `观众${index + 1}`, score }));
  const firstRows = new Map();
  for (const count of [6, 7, 3]) {
    const players = scores.slice(0, count);
    receive('draw-guess', {
      phase: 'finished', round: 1, totalRounds: 1, answerRevealed: true, scores: players,
      correct: players.map(({ name, score }, index) => ({ name, rank: index + 1, points: score })),
    });
    const lastScore = players.at(-1).score;
    for (const [list, points] of [['drawScoreboard', `${lastScore} 分`], ['drawCorrectFeed', `+${lastScore}`]]) {
      const rows = nodes.get(list).children;
      assert.equal(rows.length, count);
      if (firstRows.has(list)) assert.equal(rows[0], firstRows.get(list), 'updating the tail retains existing rows');
      else firstRows.set(list, rows[0]);
      assert.deepEqual(rows.at(-1).children.map(cell => cell.textContent), [`#${count}`, `观众${count}`, points]);
    }
  }
});

test('result actions and late winner profiles follow the current game session', async () => {
  const profiles = [];
  const actions = [];
  const snapshots = [];
  const { nodes, context, evaluate, receive } = await createGameOverlayFixture((url, options) => new Promise((resolve, reject) => {
    const request = { options, reject, resolve: (data, ok = true) => resolve({ ok, json: async () => ({ ok, data }) }) };
    if (url === '/api/games/winner-profile') profiles.push(request);
    else if (url === '/api/games/session' && options.method === 'POST') actions.push(request);
    else if (url === '/api/games/session') snapshots.push(request);
    else assert.fail(`Unexpected request: ${url}`);
  }));
  evaluate('window.__API_TOKEN__ = "result-test-token"; gameResult.bind()');
  const { createNumberBombState, publicNumberBombState } = require('../../src/games/number-bomb');
  const state = publicNumberBombState(createNumberBombState(() => 0.5));
  const flush = () => new Promise(setImmediate);
  const result = () => nodes.get('gameResult');
  const avatar = () => nodes.get('gameResultAvatar');
  const click = id => nodes.get(id).handlers.get('click')[0]();

  receive('number-bomb', { ...state, winner: 'host' });
  receive('number-bomb', { ...state, winner: 'viewer' });
  profiles[0].resolve({ avatarUrl: 'https://i0.hdslb.com/bfs/face/old.png' });
  await flush();
  assert.equal(avatar().hidden, true, 'a previous winner cannot supply the current avatar');
  profiles[1].resolve({ avatarUrl: 'https://i0.hdslb.com/bfs/face/current.png' });
  await flush();
  assert.equal(avatar().hidden, false);
  const avatarUrl = new URL(avatar().src, 'http://127.0.0.1');
  assert.equal(avatarUrl.pathname, '/api/bilibili/avatar');
  assert.equal(avatarUrl.searchParams.get('url'), 'https://i0.hdslb.com/bfs/face/current.png');
  assert.equal(avatarUrl.searchParams.get('token'), 'result-test-token');
  assert.equal(profiles[1].options.headers.Authorization, 'Bearer result-test-token');

  receive('number-bomb', { ...state, winner: 'viewer' }, { restartBlocked: true });
  assert.equal(nodes.get('gameResultNext').disabled, true);
  receive('number-bomb', { ...state, winner: 'viewer' }, { restartBlocked: false });
  assert.equal(nodes.get('gameResultNext').disabled, false);
  assert.equal(profiles.length, 2, 'availability updates do not reload the unchanged winner');

  const stop = click('gameResultExit');
  assert.equal(nodes.get('gameResultExit').disabled, true);
  assert.equal(nodes.get('gameResultNext').disabled, true);
  assert.equal(actions.length, 1, 'one click sends one action');
  assert.deepEqual(JSON.parse(actions[0].options.body), { action: 'stop', sessionId: 'synthetic-game' });
  assert.equal(actions[0].options.headers.Authorization, 'Bearer result-test-token');
  actions[0].resolve(null);
  await stop;
  assert.equal(result().hidden, true);

  receive('number-bomb', { ...state, winner: 'host' });
  const restart = click('gameResultNext');
  assert.deepEqual(JSON.parse(actions[1].options.body), { action: 'restart', sessionId: 'synthetic-game' });
  actions[1].resolve(null, false);
  await restart;
  assert.equal(nodes.get('gameResultActionStatus').hidden, false);
  assert.equal(nodes.get('gameResultNext').disabled, false);
  assert.equal(snapshots.length, 1, 'a failed current action starts one snapshot recovery');
  snapshots[0].resolve({ ...context.incoming.session, state });
  await flush();
  assert.equal(result().hidden, true);

  receive('number-bomb', { ...state, winner: 'host' });
  profiles[3].resolve({ avatarUrl: 'https://i0.hdslb.com/bfs/face/next.png' });
  await flush();
  const currentAvatar = avatar().src;
  profiles[2].reject(new TypeError('Obsolete profile request failed'));
  await flush();
  assert.equal(avatar().hidden, false, 'a previous profile failure cannot hide the current avatar');
  assert.equal(avatar().src, currentAvatar);
  const stale = click('gameResultNext');
  receive('number-bomb', { ...state, winner: 'host' }, { restartBlocked: false });
  assert.equal(nodes.get('gameResultNext').disabled, true, 'a same-result update keeps an in-flight action disabled');
  receive('number-bomb', null);
  actions[2].resolve(null, false);
  await stale;
  assert.equal(snapshots.length, 1, 'a superseded action cannot recover over a newer snapshot');
  assert.equal(nodes.get('gameResultActionStatus').hidden, true);
  profiles.slice(2).forEach(request => request.resolve({ avatarUrl: 'https://i0.hdslb.com/bfs/face/late.png' }));
  await flush();
  assert.equal(avatar().hidden, true);
  evaluate('gameResult.dispose()');
  assert.equal(nodes.get('gameResultNext').handlers.get('click').length, 0);
  assert.equal(context.window.handlers.get('resize').length, 0);
});

test('a rejected winner avatar stays hidden without assigning an empty image source', async () => {
  const { nodes, receive } = await createGameOverlayFixture(async () => ({
    json: async () => ({ ok: true, data: { avatarUrl: 'https://example.test/untrusted.png' } }),
  }));
  const { createNumberBombState, publicNumberBombState } = require('../../src/games/number-bomb');
  receive('number-bomb', { ...publicNumberBombState(createNumberBombState(() => 0.5)), winner: 'host' });
  await new Promise(setImmediate);
  const avatar = nodes.get('gameResultAvatar');
  assert.equal(avatar.hidden, true);
  assert.equal(Object.hasOwn(avatar, 'src'), false);
});
