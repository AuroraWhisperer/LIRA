'use strict';

const { createPublicError } = require('../shared/public-error');
const { toSimplifiedChinese } = require('../shared/chinese-text');

const { DEFAULT_WORDS, WORD_CATEGORIES, getWordCategorySummaries } = require('./draw-guess-words');
const { createCanvasState, cloneCanvasState, applyCanvasOperation } = require('./draw-guess-canvas');

const DEFAULT_TOTAL_ROUNDS = 5;
const MIN_TOTAL_ROUNDS = 1;
const MAX_TOTAL_ROUNDS = 12;
const DEFAULT_ROUND_DURATION_SECONDS = 90;
const MIN_ROUND_DURATION_SECONDS = 15;
const MAX_ROUND_DURATION_SECONDS = 300;
const SCORE_BY_RANK = [10, 7, 5];
const LATER_CORRECT_SCORE = 3;
const emptyCorrect = Object.freeze([]);
const correctUids = new WeakMap([[emptyCorrect, new Set()]]);
const normalizedAliases = new WeakMap();

function createDrawGuessState(options = {}) {
  const { words, categoryIds } = selectWords(options.words || DEFAULT_WORDS, options.categoryIds);
  if (!words.length) throw createPublicError('你画我猜词库不能为空。');
  const totalRounds = normalizeTotalRounds(options.totalRounds);
  const roundDurationSeconds = normalizeRoundDurationSeconds(options.roundDurationSeconds);
  const roundDurationMs = roundDurationSeconds * 1000;
  return {
    phase: 'choosing',
    round: 1,
    totalRounds,
    roundDurationMs,
    words,
    categoryIds,
    usedWords: [],
    answer: '',
    answerAliases: [],
    category: '',
    wordLength: 0,
    revealedAnswer: '',
    answerRevealed: false,
    roundStartedAtMs: null,
    roundDeadlineMs: null,
    correct: emptyCorrect,
    scores: [],
    canvas: createCanvasState(),
  };
}

function submitGuess(state, danmaku = {}, nowMs = 0) {
  if (!state || state.phase !== 'drawing') return reject('当前不在答题阶段。', state);
  const uid = String(danmaku.uid || '').trim();
  if (!uid) return reject('无法识别观众身份。', state);
  const winners = correctUids.get(state.correct);
  if (winners ? winners.has(uid) : state.correct.some((item) => item.uid === uid)) return reject('本局已经答对。', state);
  const guess = normalizeGuessText(danmaku.message);
  const answers = normalizedAliases.get(state.answerAliases);
  if (!guess || !(answers ? answers.has(guess) : state.answerAliases.some((answer) => normalizeGuessText(answer) === guess))) {
    return reject('答案不匹配。', state);
  }

  const rank = state.correct.length + 1;
  const points = SCORE_BY_RANK[rank - 1] || LATER_CORRECT_SCORE;
  const name =
    String(danmaku.userName || '观众')
      .trim()
      .slice(0, 80) || '观众';
  const guessedAt = normalizeNow(nowMs);
  const award = { uid, name, rank, points, guessedAt };
  const scores = updateScores(state.scores, award);
  const correct = [...state.correct, Object.freeze({ ...award })];
  // Only index round snapshots we own. Supplied mutable arrays retain their live lookup behavior.
  if (winners) correctUids.set(Object.freeze(correct), new Set(winners).add(uid));
  return {
    accepted: true,
    award,
    state: {
      ...state,
      correct,
      scores,
    },
  };
}

function finishRound(state, nowMs = 0, options = {}) {
  if (!state || state.phase !== 'drawing') return state;
  const reveal = options.reveal !== false;
  const deferFinal = options.deferFinal === true;
  return {
    ...state,
    phase: state.round >= state.totalRounds && reveal && !deferFinal ? 'finished' : 'round-result',
    revealedAnswer: reveal ? state.answer : '',
    answerRevealed: reveal,
    roundDeadlineMs: null,
    roundFinishedAtMs: normalizeNow(nowMs),
  };
}

function revealAnswer(state) {
  if (!state || state.phase !== 'round-result' || state.answerRevealed) return state;
  return {
    ...state,
    phase: state.round >= state.totalRounds ? 'finished' : 'round-result',
    revealedAnswer: state.answer,
    answerRevealed: true,
  };
}

function startNextRound(state) {
  if (!state || state.phase !== 'round-result' || state.round >= state.totalRounds) return state;
  return {
    ...state,
    phase: 'choosing',
    round: state.round + 1,
    answer: '',
    answerAliases: [],
    category: '',
    wordLength: 0,
    revealedAnswer: '',
    answerRevealed: false,
    roundStartedAtMs: null,
    roundDeadlineMs: null,
    roundFinishedAtMs: null,
    correct: emptyCorrect,
    canvas: createCanvasState(),
  };
}

function chooseDrawGuessWord(state, word, nowMs = 0) {
  if (!state || state.phase !== 'choosing') return reject('当前不在选词阶段。', state);
  const selected = availableWords(state).find((entry) => entry.word === word);
  if (!selected) return reject('请选择本轮可用词库中的题词。', state);
  const now = normalizeNow(nowMs);
  const aliases = Object.freeze([...selected.aliases]);
  normalizedAliases.set(aliases, new Set(aliases.map(normalizeGuessText)));
  return {
    accepted: true,
    state: {
      ...state,
      phase: 'drawing',
      usedWords: [...state.usedWords, selected.word],
      answer: selected.word,
      answerAliases: aliases,
      category: selected.category,
      wordLength: Array.from(selected.word).length,
      roundStartedAtMs: now,
      roundDeadlineMs: now + state.roundDurationMs,
    },
  };
}

function applyDrawOperation(state, input = {}) {
  if (!state || state.phase !== 'drawing') return reject('当前不在作画阶段。', state);
  const result = applyCanvasOperation(state.canvas, input);
  if (!result.accepted) return reject(result.reason, state);
  return { accepted: true, operation: result.operation, state: { ...state, canvas: result.canvas } };
}

function publicDrawGuessState(state, timing = {}) {
  if (!state) return null;
  const nowMs = normalizeNow(timing.nowMs);
  const drawing = state.phase === 'drawing';
  return {
    phase: state.phase,
    round: state.round,
    totalRounds: state.totalRounds,
    roundDurationMs: state.roundDurationMs,
    category: state.category,
    wordLength: state.wordLength,
    remainingMs: drawing ? Math.max(0, state.roundDeadlineMs - nowMs) : 0,
    serverNowMs: normalizeNow(timing.serverNowMs),
    revealedAnswer: state.answerRevealed ? state.revealedAnswer : '',
    answerRevealed: Boolean(state.answerRevealed),
    ...(timing.includeScores === false ? {} : { correct: state.correct.map((item) => ({
      uid: item.uid,
      name: item.name,
      rank: item.rank,
      points: item.points,
    })),
    scores: state.scores.map((item) => ({
      uid: item.uid,
      name: item.name,
      score: item.score,
      firsts: item.firsts,
    })) }),
    ...(timing.includeCanvas === false ? {} : { canvas: cloneCanvasState(state.canvas) }),
  };
}

function getHostDrawGuessState(state) {
  if (!state) return null;
  return {
    game: 'draw-guess',
    word: state.answer,
    category: state.category,
    phase: state.phase,
    round: state.round,
    totalRounds: state.totalRounds,
    categoryIds: [...state.categoryIds],
    choices: state.phase === 'choosing'
      ? availableWords(state).map(({ word, categoryId, category }) => ({ word, categoryId, category }))
      : [],
  };
}

function getDrawGuessCategories() {
  return getWordCategorySummaries();
}

function selectWords(source, selection) {
  if (source === DEFAULT_WORDS) {
    const categoryIds = normalizeCategoryIds(selection, WORD_CATEGORIES.map(({ id }) => id));
    const words = [];
    for (const category of WORD_CATEGORIES) {
      if (!categoryIds.includes(category.id)) continue;
      for (const entry of category.words) {
        // Built-in fields are canonical. The exported alias arrays are mutable between games.
        words.push(entry.aliases ? normalizeWord(entry) : { ...entry, aliases: [entry.word] });
      }
    }
    return { words, categoryIds };
  }

  const words = source.map(normalizeWord).filter((entry) => entry.word && entry.aliases.length);
  const availableIds = [...new Set(words.map((entry) => entry.categoryId).filter(Boolean))];
  const categoryIds = normalizeCategoryIds(selection, availableIds);
  return {
    words: selection === undefined ? words : words.filter((entry) => categoryIds.includes(entry.categoryId)),
    categoryIds,
  };
}

function normalizeWord(entry) {
  const word = String(entry?.word || '').trim().slice(0, 24);
  const categoryId = String(entry?.categoryId || '').trim().toLowerCase().slice(0, 32);
  const category = String(entry?.category || '综合').trim().slice(0, 24) || '综合';
  const aliases = [word, ...(Array.isArray(entry?.aliases) ? entry.aliases : [])]
    .map((value) => String(value || '').trim().slice(0, 24))
    .filter(Boolean);
  return { word, categoryId, category, aliases: [...new Set(aliases)] };
}

function normalizeCategoryIds(value, availableIds) {
  if (value === undefined) return availableIds;
  if (!Array.isArray(value) || value.length < 1) throw createPublicError('请至少选择一个词库分类。');
  if (value.length > 16) throw createPublicError('词库分类数量过多。');
  const categoryIds = [
    ...new Set(
      value.map((item) =>
        String(item || '')
          .trim()
          .toLowerCase(),
      ),
    ),
  ];
  if (categoryIds.some((id) => !/^[a-z0-9-]{1,32}$/.test(id))) throw createPublicError('词库分类无效。');
  if (categoryIds.some((id) => !availableIds.includes(id))) throw createPublicError('词库分类无效。');
  return categoryIds;
}

function availableWords(state) {
  const available = state.words.filter((entry) => !state.usedWords.includes(entry.word));
  return available.length ? available : state.words;
}

function updateScores(scores, award) {
  const next = [...scores];
  const index = next.findIndex((item) => item.uid === award.uid);
  let updated;
  if (index >= 0) {
    const previous = next.splice(index, 1)[0];
    updated = { ...previous, name: award.name, score: previous.score + award.points,
      firsts: previous.firsts + (award.rank === 1 ? 1 : 0), lastScoreAt: award.guessedAt };
  } else {
    updated = {
      uid: award.uid,
      name: award.name,
      score: award.points,
      firsts: award.rank === 1 ? 1 : 0,
      lastScoreAt: award.guessedAt,
    };
  }
  let low = 0, high = next.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    const order = compareScores(updated, next[middle]);
    // Preserve the stable ordering of equal scores from the previous array.
    if (order < 0 || order === 0 && index >= 0 && middle >= index) high = middle;
    else low = middle + 1;
  }
  next.splice(low, 0, updated);
  return next;
}

function compareScores(a, b) {
  return b.score - a.score || b.firsts - a.firsts || a.lastScoreAt - b.lastScoreAt
    || a.name.localeCompare(b.name, 'zh-CN');
}

function normalizeGuessText(value) {
  return toSimplifiedChinese(String(value || '').normalize('NFKC'))
    .trim()
    .toLowerCase()
    .replace(/^(?:答案(?:是)?|我猜)(?:\s*[:：]\s*|\s*)/, '')
    .replace(/^猜\s*[:：]\s*/, '')
    .replace(/[\s\u3000，。！？、,.!?;；:'"“”‘’（）()【】\[\]_-]+/g, '');
}

function normalizeTotalRounds(value) {
  const rounds = Number(value === undefined ? DEFAULT_TOTAL_ROUNDS : value);
  return Number.isInteger(rounds) && rounds >= MIN_TOTAL_ROUNDS && rounds <= MAX_TOTAL_ROUNDS
    ? rounds
    : DEFAULT_TOTAL_ROUNDS;
}

function normalizeRoundDurationSeconds(value) {
  const seconds = Number(value === undefined ? DEFAULT_ROUND_DURATION_SECONDS : value);
  return Number.isInteger(seconds) && seconds >= MIN_ROUND_DURATION_SECONDS && seconds <= MAX_ROUND_DURATION_SECONDS
    ? seconds
    : DEFAULT_ROUND_DURATION_SECONDS;
}

function normalizeNow(value) {
  const now = Number(value);
  return Number.isFinite(now) && now >= 0 ? now : 0;
}

function reject(reason, state) {
  return { accepted: false, reason, state };
}

module.exports = {
  DEFAULT_TOTAL_ROUNDS,
  DEFAULT_ROUND_DURATION_SECONDS,
  MAX_ROUND_DURATION_SECONDS,
  MAX_TOTAL_ROUNDS,
  MIN_ROUND_DURATION_SECONDS,
  MIN_TOTAL_ROUNDS,
  applyDrawOperation,
  chooseDrawGuessWord,
  createDrawGuessState,
  finishRound,
  getDrawGuessCategories,
  getHostDrawGuessState,
  normalizeGuessText,
  publicDrawGuessState,
  revealAnswer,
  startNextRound,
  submitGuess,
};
