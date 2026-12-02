'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createNumberBombState, guessNumber, publicNumberBombState } = require('../../src/games/number-bomb');
const { createGomokuState, parseCoordinate, placeStone } = require('../../src/games/gomoku');
const { DEFAULT_WORDS } = require('../../src/games/draw-guess-words');
const {
  applyDrawOperation,
  chooseDrawGuessWord,
  createDrawGuessState,
  finishRound,
  publicDrawGuessState,
  startNextRound,
  submitGuess,
} = require('../../src/games/draw-guess');
const { createGameSessionService } = require('../../src/games/game-session-service');
const { chooseGameWord } = require('../helpers/draw-guess');

function createDrawingState(options) {
  return chooseDrawGuessWord(createDrawGuessState(options), options.words[0].word, options.nowMs).state;
}

test('draw guess waits for a private host choice before drawing, scoring or starting its clock', (t) => {
  let now = 1000;
  const timers = [];
  const events = [];
  const service = createGameSessionService({
    drawGuessWords: [
      { word: '苹果', categoryId: 'food', category: '食物' },
      { word: '月亮', categoryId: 'nature', category: '自然' },
    ],
    monotonicNow: () => now,
    setTimeout: (callback, delay) => { timers.push({ callback, delay }); return timers.length; },
    clearTimeout() {},
    broadcast: (event) => events.push(event),
  });
  t.after(() => service.dispose());
  const started = service.start({ game: 'draw-guess', categoryIds: ['nature'], roundDurationSeconds: 30 });
  assert.equal(started.state.phase, 'choosing');
  assert.equal(service.getHostState().sessionId, started.sessionId);
  assert.equal(service.getHostState().word, '');
  assert.deepEqual(service.getHostState().choices, [{ word: '月亮', categoryId: 'nature', category: '自然' }]);
  now += 600000;
  assert.equal(service.getSession().state.phase, 'choosing');
  assert.equal(service.getSession().state.remainingMs, 0);
  assert.equal(timers.length, 0);
  assert.equal(service.draw({ action: 'clear', clientId: 'host' }).accepted, false);
  assert.equal(service.handleDanmaku({ uid: '1', message: '月亮' }).accepted, false);
  assert.deepEqual(service.getSession().state.scores, []);
  const value = { action: 'choose-word', word: '月亮', sessionId: started.sessionId, round: 1 };
  assert.equal(service.move({ value }, 'viewer').accepted, false);
  for (const invalid of [{ word: '苹果' }, { sessionId: 'old' }, { round: 2 }]) {
    assert.equal(service.move({ value: { ...value, ...invalid } }).accepted, false);
  }
  const chosen = service.move({ value });
  assert.equal(chosen.accepted, true);
  assert.equal(chosen.session.state.phase, 'drawing');
  assert.equal(chosen.session.state.remainingMs, 30000);
  assert.equal(timers.at(-1).delay, 30000);
  assert.equal(service.getHostState().word, '月亮');
  assert.deepEqual(service.getHostState().choices, []);
  assert.equal(service.move({ value }).accepted, false);
  for (const event of events.filter((item) => item.type === 'game:update')) {
    assert.equal(JSON.stringify(event.session.state).includes('月亮'), false);
  }
  assert.equal(JSON.stringify(chosen.session.state).includes('choices'), false);
  assert.equal(service.handleDanmaku({ uid: '1', message: '月亮' }).accepted, true);
});

test('draw guess asks again between rounds and only reuses words after exhausting the pool', (t) => {
  const service = createGameSessionService({
    drawGuessWords: [{ word: '苹果', category: '食物' }, { word: '月亮', category: '自然' }],
    monotonicNow: () => 0,
  });
  t.after(() => service.dispose());
  const start = service.start({ game: 'draw-guess', totalRounds: 3 });
  const choose = (word, round) => service.move({ value: { action: 'choose-word', word, round, sessionId: start.sessionId } });
  assert.equal(choose('月亮', 1).accepted, true);
  for (const [round, word, nextWords] of [[1, '苹果', ['苹果']], [2, '月亮', ['苹果', '月亮']]]) {
    service.move({ action: 'finish-round' });
    service.move({ action: 'reveal-answer' });
    const next = service.move({ action: 'next-round' });
    assert.equal(next.session.state.phase, 'choosing');
    assert.equal(next.session.state.round, round + 1);
    assert.deepEqual(service.getHostState().choices.map((entry) => entry.word), nextWords);
    assert.equal(service.getHostState().word, '');
    assert.equal(choose(word, round).accepted, false, 'a delayed choice cannot start another round');
    assert.equal(choose(word, round + 1).accepted, true);
  }
});

test('number bomb narrows range and alternates players without exposing bomb', () => {
  const state = createNumberBombState(() => 0.69);
  const first = guessNumber(state, 50, 'host');
  assert.equal(first.accepted, true);
  assert.deepEqual([first.state.min, first.state.max, first.state.turn], [51, 100, 'viewer']);
  assert.equal(Object.hasOwn(publicNumberBombState(first.state), 'bomb'), false);
});

test('number bomb ends when a player hits the bomb', () => {
  const state = createNumberBombState(() => 0);
  const result = guessNumber(state, 1, 'host');
  assert.equal(result.hit, true);
  assert.equal(result.state.winner, 'viewer');
});

test('gomoku parses viewer coordinates and detects five stones', () => {
  assert.deepEqual(parseCoordinate('b2'), { column: 1, row: 1 });
  let state = createGomokuState();
  for (let i = 0; i < 5; i += 1) {
    state = placeStone(state, `A${i + 1}`, 'host').state;
    if (i < 4) state = placeStone(state, `B${i + 1}`, 'viewer').state;
  }
  assert.equal(state.winner, 'host');
});

test('gomoku rejects malformed object coordinates without advancing or corrupting a session', () => {
  const service = createGameSessionService();
  service.start({ game: 'gomoku', mode: 'multi' });
  const before = structuredClone(service.getSession());
  for (const value of [
    {},
    { row: 0 },
    { row: 0, column: 0.5 },
    { row: 0.5, column: 0 },
    { row: null, column: 0 },
    { row: '0', column: 0 },
    { row: 0, column: NaN },
    { row: NaN, column: 0 },
    { row: 0, column: Infinity },
    [],
    true,
  ]) {
    const result = service.move({ value }, 'host');
    assert.equal(result.accepted, false);
    assert.deepEqual(service.getSession(), before);
  }
  assert.equal(service.move({ value: { row: 0, column: 0 } }, 'host').accepted, true);
  assert.equal(service.getSession().state.board[0][0], 'black');
});

test('game session retains the viewer identity that wins', () => {
  const service = createGameSessionService();
  service.start({ game: 'gomoku', mode: 'multi' });
  const hostMoves = ['A1', 'C1', 'E1', 'G1', 'I1'];
  for (let index = 0; index < 5; index += 1) {
    service.move({ value: hostMoves[index] }, 'host');
    service.handleDanmaku({
      uid: '42',
      userName: 'Alice',
      message: `B${index + 1}`,
    });
  }

  assert.deepEqual(service.getSession().winner, {
    role: 'viewer',
    uid: '42',
    name: 'Alice',
  });
});

test('finished game can restart with the same player configuration', () => {
  const service = createGameSessionService();
  service.start({
    game: 'gomoku',
    mode: 'single',
    targetUid: '42',
    targetName: 'Alice',
  });
  assert.throws(() => service.restart(), { statusCode: 409 });

  for (let index = 1; index <= 5; index += 1) {
    service.move({ value: `A${index}` }, 'host');
    if (index < 5) service.move({ value: `${String.fromCharCode(66 + index)}1` }, 'viewer');
  }
  assert.deepEqual(service.getSession().winner, {
    role: 'host',
    uid: '',
    name: '',
  });
  const restarted = service.restart();

  assert.equal(restarted.game, 'gomoku');
  assert.equal(restarted.mode, 'single');
  assert.equal(restarted.targetUid, '42');
  assert.equal(restarted.targetName, 'Alice');
  assert.equal(restarted.state.winner, '');
  assert.equal(restarted.state.turn, 'host');
  assert.equal(Object.hasOwn(restarted, 'winner'), false);
});

test('draw guess hides the answer while drawing and reveals it after the round', () => {
  const state = createDrawingState({
    words: [{ word: '苹果', category: '食物', aliases: ['蘋果'] }],
    random: () => 0,
    nowMs: 1000,
  });
  const drawingView = publicDrawGuessState(state, {
    nowMs: 1000,
    serverNowMs: 5000,
  });

  assert.equal(drawingView.phase, 'drawing');
  assert.equal(drawingView.wordLength, 2);
  assert.equal(drawingView.remainingMs, 90000);
  assert.equal(JSON.stringify(drawingView).includes('苹果'), false);
  assert.equal(JSON.stringify(drawingView).includes('蘋果'), false);

  const resultView = publicDrawGuessState(finishRound(state, 91000), {
    nowMs: 91000,
    serverNowMs: 95000,
  });
  assert.equal(resultView.phase, 'round-result');
  assert.equal(resultView.revealedAnswer, '苹果');
});

test('draw guess accepts bounded round and duration settings', () => {
  const state = createDrawingState({
    words: [{ word: '苹果', category: '食物' }],
    totalRounds: 12,
    roundDurationSeconds: 300,
    random: () => 0,
    nowMs: 1000,
  });
  const view = publicDrawGuessState(state, { nowMs: 1000, serverNowMs: 5000 });

  assert.equal(view.totalRounds, 12);
  assert.equal(view.roundDurationMs, 300000);
  assert.equal(view.remainingMs, 300000);

  const fallback = createDrawGuessState({
    words: [{ word: '苹果', category: '食物' }],
    totalRounds: 99,
    roundDurationSeconds: 1,
    random: () => 0,
    nowMs: 0,
  });
  assert.equal(fallback.totalRounds, 5);
  assert.equal(fallback.roundDurationMs, 90000);
});

test('draw guess matches both Chinese scripts without aliases and preserves revealed answers and viewer names', () => {
  for (const [word, message] of [['苹果', '答案是蘋果！'], ['電腦', '我猜电脑']]) {
    const state = createDrawingState({ words: [{ word, category: '物品' }], nowMs: 0 });
    const result = submitGuess(state, { uid: '1', userName: '觀眾', message }, 1);
    assert.equal(result.accepted, true);
    assert.equal(result.award.name, '觀眾');
    assert.equal(finishRound(result.state, 2).revealedAnswer, word);
  }
});

test('draw guess only selects words from requested categories and rejects invalid selections', () => {
  const state = createDrawGuessState({
    categoryIds: ['animals', 'food-drink'],
    random: () => 0,
    nowMs: 0,
  });

  assert.deepEqual(state.categoryIds, ['animals', 'food-drink']);
  assert.ok(state.words.length > 0);
  assert.deepEqual([...new Set(state.words.map((entry) => entry.categoryId))].sort(), ['animals', 'food-drink']);
  assert.throws(() => createDrawGuessState({ categoryIds: [] }));
  assert.throws(() => createDrawGuessState({ categoryIds: ['unknown'] }));
});

test('draw guess snapshots mutable built-in aliases separately for each game', (t) => {
  const source = DEFAULT_WORDS.find((entry) => entry.aliases?.length);
  const original = [...source.aliases];
  t.after(() => source.aliases.splice(0, source.aliases.length, ...original));
  const first = createDrawGuessState({ categoryIds: [source.categoryId] });
  source.aliases.push('  新别名  ');
  const second = createDrawGuessState();
  first.words.find((entry) => entry.word === source.word).aliases.push('首场专用');

  const choose = (state) => chooseDrawGuessWord(state, source.word).state;
  const guess = (state, message) => submitGuess(state, { uid: '1', message }).accepted;
  const a = choose(first);
  const b = choose(second);
  assert.equal(guess(a, '新别名'), false);
  assert.equal(guess(a, '首场专用'), true);
  assert.equal(guess(b, '新别名'), true);
  assert.equal(guess(b, '首场专用'), false);
});

test('draw guess awards 10, 7, 5, then 3 points and scores each uid once per round', () => {
  let state = createDrawingState({
    words: [{ word: '冰淇淋', category: '食物', aliases: ['冰激凌'] }],
    random: () => 0,
    nowMs: 0,
  });
  const expectedPoints = [10, 7, 5, 3];

  expectedPoints.forEach((points, index) => {
    const result = submitGuess(
      state,
      {
        uid: String(index + 1),
        userName: `观众${index + 1}`,
        message: index === 0 ? '答案是冰激凌！' : '冰淇淋',
      },
      index + 1,
    );
    assert.equal(result.accepted, true);
    assert.equal(result.award.points, points);
    state = result.state;
  });

  const duplicate = submitGuess(state, { uid: '1', userName: '观众1', message: '冰淇淋' }, 10);
  assert.equal(duplicate.accepted, false);
  assert.deepEqual(
    state.scores.map((item) => item.score),
    expectedPoints,
  );
});

test('editing a returned draw-guess award cannot change who won the round', () => {
  const state = createDrawingState({ words: [{ word: '苹果', category: '水果' }] });
  const first = submitGuess(state, { uid: '1', message: '苹果' });
  first.award.uid = '2';
  assert.equal(submitGuess(first.state, { uid: '1', message: '苹果' }).accepted, false);
  const second = submitGuess(first.state, { uid: '2', message: '苹果' });
  assert.deepEqual(second.state.correct.map(winner => winner.uid), ['1', '2']);
});

test('draw guess completes after the configured number of rounds and ranks total scores', () => {
  const words = [
    { word: '苹果', category: '食物' },
    { word: '月亮', category: '自然' },
  ];
  let state = createDrawingState({
    words,
    totalRounds: 2,
    random: () => 0,
    nowMs: 0,
  });
  state = submitGuess(state, { uid: '1', userName: 'Alice', message: '苹果' }, 1).state;
  state = finishRound(state, 2);
  state = startNextRound(state, { random: () => 0, nowMs: 3 });
  state = chooseDrawGuessWord(state, '月亮', 3).state;
  state = submitGuess(state, { uid: '2', userName: 'Bob', message: '月亮' }, 4).state;
  state = submitGuess(state, { uid: '1', userName: 'Alice', message: '月亮' }, 5).state;
  state = finishRound(state, 6);

  assert.equal(state.phase, 'finished');
  assert.deepEqual(
    state.scores.map((item) => [item.uid, item.score]),
    [
      ['1', 17],
      ['2', 10],
    ],
  );
});

test('incremental score ordering matches a stable full ranking across rounds and renamed viewers', () => {
  let state = createDrawingState({ words: [{ word: '苹果', category: '食物' }], totalRounds: 5 });
  let expected = [];
  const compare = (a, b) => b.score - a.score || b.firsts - a.firsts || a.lastScoreAt - b.lastScoreAt
    || a.name.localeCompare(b.name, 'zh-CN');
  for (let round = 1; round <= 5; round++) {
    if (round > 1) state = chooseDrawGuessWord(startNextRound(finishRound(state, round * 1000)), '苹果', round * 1000).state;
    for (let position = 0; position < 120; position++) {
      const uid = String((position * 37 + round * 11) % 120);
      const name = `观众${(Number(uid) + round) % 4}`;
      const previous = structuredClone(state.scores);
      state.scores.forEach(Object.freeze);
      Object.freeze(state.scores);
      const result = submitGuess(state, { uid, userName: name, message: '苹果' }, round * 1000);
      assert.equal(result.accepted, true);
      assert.deepEqual(state.scores, previous, 'awarding a new score does not mutate prior states');
      let viewer = expected.find(item => item.uid === uid);
      if (!viewer) { viewer = { uid, score: 0, firsts: 0 }; expected.push(viewer); }
      Object.assign(viewer, { name, score: viewer.score + result.award.points,
        firsts: viewer.firsts + (position === 0 ? 1 : 0), lastScoreAt: round * 1000 });
      expected.sort(compare);
      state = result.state;
      assert.deepEqual(state.scores, expected);
    }
  }
});

test('draw guess validates incremental canvas operations and supports clearing', () => {
  let state = createDrawingState({
    words: [{ word: '苹果', category: '食物' }],
    random: () => 0,
    nowMs: 0,
  });
  const drawn = applyDrawOperation(state, {
    action: 'append',
    clientId: 'page-1',
    strokeId: 'stroke-1',
    color: '#222034',
    width: 4,
    points: [
      { x: 0.1, y: 0.2 },
      { x: 0.15, y: 0.25 },
    ],
  });
  assert.equal(drawn.accepted, true);
  assert.equal(drawn.operation.points.length, 2);
  assert.equal(drawn.state.canvas.strokes.length, 1);
  assert.equal(drawn.state.canvas.revision, 1);
  state = drawn.state;

  const extended = applyDrawOperation(state, {
    action: 'append',
    clientId: 'page-1',
    strokeId: 'stroke-1',
    color: '#222034',
    width: 4,
    points: [{ x: 0.2, y: 0.3 }],
  });
  assert.equal(extended.accepted, true);
  assert.equal(state.canvas.strokes[0].points.length, 2, 'appending preserves the previous state');
  assert.equal(extended.state.canvas.totalPoints, 3);
  const nextStroke = applyDrawOperation(extended.state, {
    action: 'append',
    clientId: 'page-1',
    strokeId: 'stroke-2',
    color: '#ef476f',
    width: 8,
    points: [{ x: 0.4, y: 0.5 }],
  });
  const view = publicDrawGuessState(nextStroke.state);
  view.canvas.strokes[0].points[0].x = 1;
  view.canvas.strokes[1].points.push({ x: 1, y: 1 });
  assert.equal(extended.state.canvas.strokes.length, 1);
  assert.equal(nextStroke.state.canvas.strokes[0].points[0].x, 0.1);
  assert.equal(nextStroke.state.canvas.strokes[1].points.length, 1);

  const invalid = applyDrawOperation(state, {
    action: 'append',
    clientId: 'page-1',
    strokeId: 'stroke-2',
    color: '#not-a-color',
    width: 4,
    points: [{ x: 0.2, y: 0.3 }],
  });
  assert.equal(invalid.accepted, false);

  const cleared = applyDrawOperation(state, {
    action: 'clear',
    clientId: 'page-1',
  });
  assert.equal(cleared.accepted, true);
  assert.deepEqual(cleared.state.canvas.strokes, []);
  assert.equal(cleared.state.canvas.revision, 2);
});

test('draw guess undoes the latest stroke and rejects an empty undo', () => {
  let state = createDrawingState({
    words: [{ word: '苹果', category: '食物' }],
    random: () => 0,
    nowMs: 0,
  });
  state = applyDrawOperation(state, {
    action: 'append',
    clientId: 'page-1',
    strokeId: 'stroke-1',
    color: '#222034',
    width: 4,
    points: [{ x: 0.1, y: 0.2 }],
  }).state;
  state = applyDrawOperation(state, {
    action: 'append',
    clientId: 'page-1',
    strokeId: 'stroke-2',
    color: '#ef476f',
    width: 8,
    points: [
      { x: 0.3, y: 0.4 },
      { x: 0.35, y: 0.45 },
    ],
  }).state;

  const undone = applyDrawOperation(state, {
    action: 'undo',
    clientId: 'page-1',
  });
  assert.equal(undone.accepted, true);
  assert.deepEqual(undone.operation, {
    action: 'undo',
    clientId: 'page-1',
    strokeId: 'stroke-2',
    revision: 3,
  });
  assert.deepEqual(
    undone.state.canvas.strokes.map((stroke) => stroke.id),
    ['stroke-1'],
  );
  assert.equal(undone.state.canvas.totalPoints, 1);

  const undoneAgain = applyDrawOperation(undone.state, {
    action: 'undo',
    clientId: 'page-1',
  });
  assert.equal(undoneAgain.accepted, true);
  assert.deepEqual(undoneAgain.state.canvas.strokes, []);
  const empty = applyDrawOperation(undoneAgain.state, {
    action: 'undo',
    clientId: 'page-1',
  });
  assert.equal(empty.accepted, false);
  assert.match(empty.reason, /没有可撤销的笔画/);
});

test('game session keeps draw guess secret, scores danmaku and publishes drawing operations', () => {
  const published = [];
  const service = createGameSessionService({
    broadcast: (payload) => published.push(payload),
    drawGuessWords: [{ word: '苹果', category: '食物' }],
    random: () => 0,
    monotonicNow: () => 0,
    wallNow: () => 1000,
  });
  const started = service.start({ game: 'draw-guess', mode: 'multi' });
  chooseGameWord(service);

  assert.equal(started.game, 'draw-guess');
  assert.equal(JSON.stringify(started).includes('苹果'), false);
  assert.equal(service.getHostState().word, '苹果');
  const guess = service.handleDanmaku({
    uid: '42',
    userName: 'Alice',
    message: '苹果',
    avatarUrl: 'https://i0.hdslb.com/bfs/face/alice.jpg',
    requesterGuardLevel: 3,
    requesterMedalName: '凉呆皮',
    requesterMedalLevel: 22,
  });
  assert.equal(guess.accepted, true);
  assert.equal(service.getSession().state.scores[0].score, 10);
  assert.equal(service.getSession().danmaku[0].avatarUrl, 'https://i0.hdslb.com/bfs/face/alice.jpg');
  assert.deepEqual(
    {
      guardLevel: service.getSession().danmaku[0].guardLevel,
      medalName: service.getSession().danmaku[0].medalName,
      medalLevel: service.getSession().danmaku[0].medalLevel,
    },
    { guardLevel: 3, medalName: '凉呆皮', medalLevel: 22 },
  );

  const draw = service.draw({
    action: 'append',
    clientId: 'page-1',
    strokeId: 'stroke-1',
    color: '#222034',
    width: 4,
    points: [{ x: 0.1, y: 0.2 }],
  });
  assert.equal(draw.accepted, true);
  assert.equal(published.at(-1).type, 'game:draw');
  assert.equal(published.at(-1).operation.clientId, 'page-1');
  service.dispose();
});

test('game session publishes an undo operation for the latest draw stroke', () => {
  const published = [];
  const service = createGameSessionService({
    broadcast: (payload) => published.push(payload),
    drawGuessWords: [{ word: '苹果', category: '食物' }],
    random: () => 0,
    monotonicNow: () => 0,
  });
  service.start({ game: 'draw-guess' });
  chooseGameWord(service);
  service.draw({
    action: 'append',
    clientId: 'page-1',
    strokeId: 'stroke-1',
    color: '#222034',
    width: 4,
    points: [{ x: 0.1, y: 0.2 }],
  });

  const undo = service.draw({ action: 'undo', clientId: 'page-1' });
  assert.equal(undo.accepted, true);
  assert.equal(published.at(-1).type, 'game:draw');
  assert.deepEqual(published.at(-1).operation, {
    action: 'undo',
    clientId: 'page-1',
    strokeId: 'stroke-1',
    revision: 2,
  });
  assert.deepEqual(service.getSession().state.canvas.strokes, []);
  service.dispose();
});

test('game session bounds untrusted draw guess identity metadata', () => {
  const service = createGameSessionService({
    drawGuessWords: [{ word: '苹果', category: '食物' }],
    random: () => 0,
    monotonicNow: () => 0,
  });
  service.start({ game: 'draw-guess' });
  service.handleDanmaku({
    uid: '42',
    userName: 'Alice',
    message: '普通消息',
    requesterGuardLevel: 9,
    requesterMedalName: '灯'.repeat(50),
    requesterMedalLevel: -8,
  });

  const item = service.getSession().danmaku[0];
  assert.equal(item.guardLevel, 0);
  assert.equal(item.medalName, '灯'.repeat(40));
  assert.equal(item.medalLevel, 0);
  service.dispose();
});

test('game session hydrates missing avatars for existing draw guess messages', () => {
  const published = [];
  const service = createGameSessionService({
    broadcast: (payload) => published.push(payload),
    drawGuessWords: [{ word: '苹果', category: '食物' }],
    random: () => 0,
    monotonicNow: () => 0,
  });
  service.start({ game: 'draw-guess' });
  service.handleDanmaku({ uid: '42', userName: 'Alice', message: '还没头像' });
  const publishedBeforeHydration = published.length;

  assert.equal(
    service.updateDanmakuAvatar({
      uid: '42',
      avatarUrl: 'https://i0.hdslb.com/bfs/face/alice.jpg',
    }),
    true,
  );
  assert.equal(service.getSession().danmaku[0].avatarUrl, 'https://i0.hdslb.com/bfs/face/alice.jpg');
  assert.equal(published.length, publishedBeforeHydration + 1);
  assert.equal(
    service.updateDanmakuAvatar({
      uid: '42',
      avatarUrl: 'https://i0.hdslb.com/bfs/face/alice.jpg',
    }),
    false,
  );
  service.dispose();
});

test('game session ends draw guess rounds on one server-owned timer and disposes it', () => {
  let nowMs = 100;
  let timerCallback = null;
  let cancelledTimer = null;
  const service = createGameSessionService({
    drawGuessWords: [{ word: '苹果', category: '食物' }],
    random: () => 0,
    monotonicNow: () => nowMs,
    wallNow: () => 1000 + nowMs,
    setTimeout(callback, delay) {
      assert.equal(delay, 90000);
      timerCallback = callback;
      return 7;
    },
    clearTimeout(timer) {
      cancelledTimer = timer;
    },
  });
  service.start({ game: 'draw-guess', mode: 'multi' });
  chooseGameWord(service);
  assert.equal(typeof timerCallback, 'function');

  nowMs += 90000;
  timerCallback();
  assert.equal(service.getSession().state.phase, 'round-result');
  assert.equal(service.getSession().state.revealedAnswer, '');
  assert.equal(service.getSession().state.answerRevealed, false);
  const reveal = service.move({ value: { action: 'reveal-answer' } }, 'host');
  assert.equal(reveal.session.state.revealedAnswer, '苹果');

  service.dispose();
  assert.equal(cancelledTimer, 7);
});

test('draw guess keeps post-timeout danmaku without awarding points until answer publication', () => {
  let nowMs = 0;
  let timerCallback = null;
  const service = createGameSessionService({
    drawGuessWords: [{ word: '苹果', category: '食物' }],
    monotonicNow: () => nowMs,
    setTimeout(callback) {
      timerCallback = callback;
      return 1;
    },
    clearTimeout() {},
  });
  service.start({ game: 'draw-guess' });
  chooseGameWord(service);
  nowMs = 90000;
  timerCallback();
  service.handleDanmaku({ uid: 'late', userName: '晚到观众', message: '苹果' });
  const state = service.getSession();
  assert.equal(state.state.scores.length, 0);
  assert.equal(state.state.revealedAnswer, '');
  assert.equal(state.danmaku.length, 1);
});

test('game session schedules draw guess with the selected duration', () => {
  let scheduledDelay = null;
  const service = createGameSessionService({
    drawGuessWords: [{ word: '苹果', category: '食物' }],
    random: () => 0,
    monotonicNow: () => 100,
    setTimeout(callback, delay) {
      scheduledDelay = delay;
      return 8;
    },
    clearTimeout() {},
  });

  const session = service.start({
    game: 'draw-guess',
    mode: 'multi',
    totalRounds: 8,
    roundDurationSeconds: 120,
  });
  chooseGameWord(service);

  assert.equal(session.state.totalRounds, 8);
  assert.equal(session.state.roundDurationMs, 120000);
  assert.equal(scheduledDelay, 120000);
  service.dispose();
});
