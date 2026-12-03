import { GUARD_LABELS } from '../shared/bilibili-guard-labels.js';
import { bilibiliAvatarSource } from '../shared/bilibili-avatar.js';
import { readSceneAppearanceSettings } from '../shared/scene-appearance-settings-reader.js';
import { createGameSessionStream, mergeGameSession } from './games-session.js';
import { createDanmakuFeed } from './danmaku-feed.js';
import { createDrawController } from './games-drawing.js';
import { sameDisplayValue } from './same-display-value.js';
import { createVisibleCountdown } from './visible-countdown.js';
import { createGameResult } from './games-result.js';
import { startOverlayPages } from './auto-pages.js';
import { createOverlaySocket } from './socket-client.js';
import { isComponentPreview } from './component-preview-client.js';
import { mountSceneExtraClient, sceneAvatarSource } from './scene-extra-client.js';

('use strict');

let session = null;
let socketController = null;
let snapshotRetryTimer = null;
let initialSnapshotLoaded = false;
const gameStream = createGameSessionStream({
  onSnapshot: (value) => renderGame(value),
  onDelta: applyGameDelta,
  recover: () => loadSnapshot(),
});
let drawDanmakuFeed = null;
let scheduledDrawChat = null;
let displayedScores = null;
let displayedCorrect = null;
let drawController = null;
let countdown = null;
let componentConfig = null;
let componentData = null;
let componentCanvasKey = '';
let bombBoardKey = '';
let gomokuBoardKey = '';
const gameResult = createGameResult({
  onAction: submitGameResultAction,
  resolveAvatarUrl: avatarSource,
});

const INITIAL_SNAPSHOT_RETRIES = 4;
const INITIAL_SNAPSHOT_RETRY_DELAY_MS = 350;

document.addEventListener('DOMContentLoaded', () => {
  const stopPages = [
    byId('drawScoreboard'),
    byId('drawCorrectFeed'),
    byId('drawGuessView'),
    document.querySelector('.game-result-card'),
  ].map(startOverlayPages);
  window.addEventListener(
    'beforeunload',
    () => {
      stopPages.forEach((stop) => stop());
      gameStream.dispose();
      clearTimeout(snapshotRetryTimer);
      countdown?.dispose();
      socketController?.dispose();
      gameResult.dispose();
    },
    { once: true },
  );
  drawDanmakuFeed = createDanmakuFeed(byId('drawDanmakuFeed'), {
    offscreenViewports: 5,
    resolveAvatarUrl: avatarSource,
    getGuardLabel: guardLabel,
    classNames: {
      identity: 'draw-danmaku-identity',
      guard: 'draw-danmaku-guard',
      medal: 'draw-danmaku-medal',
    },
  });
  drawController = createDrawController({
    byId,
    canDraw,
    getSession: () => session,
    loadSnapshot,
    renderDanmaku: renderDrawDanmaku,
  });
  drawController.init();
  countdown = createVisibleCountdown(drawController.updateCountdown);
  if (isComponentPreview()) {
    mountSceneExtraClient('games', {
      onConfig(config) {
        applyAppearance(config);
        renderComponent();
      },
      onData(data) {
        componentData = data ? { ...data, session: mergeGameSession(componentData?.session, data.session) } : data;
        renderComponent();
      },
      onDispose() { countdown.dispose(); stopPages.forEach((stop) => stop()); drawDanmakuFeed?.destroy(); drawController?.resetDanmakuRenderScheduler(); },
    });
    return;
  }
  connectSocket();
  gameResult.bind();
});

function applyAppearance(config) {
  const chatWasHidden = componentConfig?.showDanmaku === false;
  componentConfig = config;
  document.body.style.opacity = config.opacity ?? '';
  document.body.dataset.hideGameTitle = String(config.showTitle !== true);
  document.body.dataset.hideGameDanmaku = String(config.showDanmaku === false);
  if (session?.game === 'draw-guess' && chatWasHidden !== (config.showDanmaku === false)) syncDrawChat();
}

function renderComponent() {
  const next = componentData?.sessions?.[componentConfig?.game] || componentData?.session;
  const nextSession = next?.game === componentConfig?.game ? next : null;
  const canvas = byId('drawCanvas');
  const key = nextSession?.game === 'draw-guess' && Number.isSafeInteger(nextSession.state.canvas?.revision)
    ? JSON.stringify([nextSession.sessionId, nextSession.state.round, nextSession.state.canvas.revision, canvas.width, canvas.height]) : '';
  renderGame(nextSession, !key || key !== componentCanvasKey);
  componentCanvasKey = key;
  byId('gameEmptyView').hidden = Boolean(session) || !componentData?.preview;
}

async function loadSnapshot(attempt = 0) {
  const revision = gameStream.beginSnapshot();
  clearTimeout(snapshotRetryTimer);
  try {
    if (drawController) await drawController.waitForPendingDraws();
    if (!gameStream.isCurrent(revision)) return;
    const token = window.__API_TOKEN__;
    const response = await fetch('/api/games/session', {
      cache: 'no-store',
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    });
    const payload = await response.json();
    if (!gameStream.isCurrent(revision)) return;
    if (!payload.ok) throw new Error(payload.error || '读取游戏状态失败');
    if (payload.data || initialSnapshotLoaded || attempt >= INITIAL_SNAPSHOT_RETRIES) {
      initialSnapshotLoaded = true;
      clearTimeout(snapshotRetryTimer);
      gameStream.finishSnapshot(revision, payload.data);
      return;
    }
    scheduleSnapshotRetry(attempt + 1);
  } catch (_) {
    if (!gameStream.isCurrent(revision)) return;
    if (attempt >= INITIAL_SNAPSHOT_RETRIES) byId('gameTurn').textContent = '等待连接';
    scheduleSnapshotRetry(attempt + 1);
  }
}

function scheduleSnapshotRetry(attempt) {
  clearTimeout(snapshotRetryTimer);
  const delay = Math.min(5000, INITIAL_SNAPSHOT_RETRY_DELAY_MS * 2 ** Math.min(attempt, 4));
  snapshotRetryTimer = setTimeout(() => loadSnapshot(attempt), delay);
}

function connectSocket() {
  if (socketController) return;
  socketController = createOverlaySocket({
    onOpen: () => loadSnapshot(),
    onClose: () => {
      gameStream.beginSnapshot();
      clearTimeout(snapshotRetryTimer);
    },
    onMessage: (payload) => {
      if (payload.type === 'snapshot' && payload.state?.settings) {
        const appearance = readSceneAppearanceSettings('games', payload.state.settings);
        if (!sameDisplayValue(appearance, componentConfig)) applyAppearance(appearance);
      }
      if (
        payload.type === 'snapshot' && payload.state &&
        Object.prototype.hasOwnProperty.call(payload.state, 'games')
      ) {
        gameStream.receive({ type: 'game:update', session: payload.state.games || null });
      }
      if (payload.type.startsWith('game:')) {
        if (payload.type === 'game:update') {
          initialSnapshotLoaded = true;
          clearTimeout(snapshotRetryTimer);
        }
        gameStream.receive(payload);
      }
    },
  });
  socketController.start();
}

function applyGameDelta(payload, replaying) {
  if (!session || session.game !== 'draw-guess') return;
  session.eventRevision = payload.eventRevision;
  if (payload.type === 'game:draw') {
    drawController?.applyBroadcast(payload.operation, replaying);
    return;
  }
  if (payload.item) {
    session.danmaku.push(payload.item);
    if (session.danmaku.length > 500) session.danmaku.splice(0, session.danmaku.length - 500);
  }
  if (payload.avatar) {
    for (const item of session.danmaku) {
      if (item.uid === payload.avatar.uid && !item.avatarUrl) item.avatarUrl = payload.avatar.avatarUrl;
    }
  }
  if (payload.item || payload.avatar) syncDrawChat(true);
  if (payload.state) {
    session.state = { ...payload.state, canvas: session.state.canvas };
    session.restartBlocked = payload.restartBlocked;
    renderDrawGuess(session.state, false);
  }
}

function renderGame(nextSession, redraw = true) {
  const wasDrawingGame = session?.game === 'draw-guess';
  session = nextSession || null;
  const game = nextSession?.game || '';
  document.body.dataset.game = game;
  if (game !== 'draw-guess') {
    if (wasDrawingGame || !session) drawController?.setToolsEnabled(false);
    scheduledDrawChat = null;
    drawController?.resetDanmakuRenderScheduler();
    countdown?.sync();
  }
  byId('gameEmptyView').hidden = Boolean(session);
  byId('numberBombView').hidden = game !== 'number-bomb' || !session;
  byId('gomokuView').hidden = game !== 'gomoku' || !session;
  byId('drawGuessView').hidden = game !== 'draw-guess' || !session;
  if (!session) {
    byId('gameTurn').textContent = '等待开局';
    gameResult.hide();
    return;
  }
  const state = session.state;
  if (game === 'draw-guess') {
    syncDrawChat();
    renderDrawGuess(state, redraw);
    gameResult.hide(session.restartBlocked);
    return;
  }
  byId('gameTurn').textContent = state.winner ? winnerLabel(state.winner) : `${turnLabel(state.turn)}的回合`;
  if (game === 'number-bomb') renderBomb(state, session.sessionId);
  else renderGomoku(state, session.sessionId);
  if (state.winner) gameResult.show({
    winner: state.winner,
    identity: session.winner,
    title: winnerLabel(state.winner),
    avatarLabel: `${turnLabel(state.winner)}头像`,
    blockRestart: session.restartBlocked,
  });
  else gameResult.hide(session.restartBlocked);
}

function renderBomb(state, sessionId) {
  byId('bombHint').textContent = state.winner ? winnerLabel(state.winner) : `${turnLabel(state.turn)}先选一个数字`;
  byId('bombHistory').textContent = state.lastGuess ? `上次：${state.lastGuess}` : '尚未选数';
  const key = JSON.stringify([sessionId, state.min, state.max, state.lastGuess, Boolean(state.winner), state.turn]);
  if (key === bombBoardKey) return;
  bombBoardKey = key;
  const root = byId('bombNumbers');
  root.replaceChildren();
  for (let value = 1; value <= 100; value += 1) {
    const button = document.createElement('button');
    button.type = 'button';
    const isSafe = value >= state.min && value <= state.max;
    const isPicked = value === state.lastGuess;
    button.className = `bomb-number ${isSafe ? 'is-safe' : 'is-unsafe'}${isPicked ? ' is-picked' : ''}`;
    button.textContent = String(value);
    button.disabled = value < state.min || value > state.max || Boolean(state.winner) || state.turn !== 'host';
    if (isPicked) button.classList.add('last');
    button.addEventListener('click', () => submitMove(value, sessionId));
    root.append(button);
  }
}

function renderGomoku(state, sessionId) {
  const key = JSON.stringify([sessionId, state.size, state.board, Boolean(state.winner), state.turn]);
  if (key === gomokuBoardKey) return;
  gomokuBoardKey = key;
  renderGomokuCoordinates(state.size);
  const root = byId('gomokuBoard');
  root.replaceChildren();
  for (let row = 0; row < state.size; row += 1) {
    for (let column = 0; column < state.size; column += 1) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = `gomoku-cell${state.board[row][column] ? ` has-${state.board[row][column]}` : ''}`;
      button.setAttribute('aria-label', coordinateLabel({ row, column }));
      button.disabled = Boolean(state.board[row][column]) || Boolean(state.winner) || state.turn !== 'host';
      button.addEventListener('click', () => submitMove(coordinateLabel({ row, column }), sessionId));
      root.append(button);
    }
  }
}

function renderGomokuCoordinates(size) {
  const columns = byId('gomokuColumnLabels');
  const rows = byId('gomokuRowLabels');
  columns.replaceChildren();
  rows.replaceChildren();
  for (let index = 0; index < size; index += 1) {
    const column = document.createElement('span');
    column.textContent = String.fromCharCode(65 + index);
    columns.append(column);
    const row = document.createElement('span');
    row.textContent = String(index + 1);
    rows.append(row);
  }
}

function renderDrawGuess(state, redraw = true) {
  drawController?.setDrawingClock(
    state.phase === 'drawing'
      ? {
          remainingMs: Number(state.remainingMs) || 0,
          receivedAt: performance.now(),
        }
      : null,
  );
  byId('drawMeta').textContent = '';
  byId('drawRoundLabel').textContent = `第 ${state.round} / ${state.totalRounds} 局`;
  if (state.phase !== 'drawing') byId('drawCountdown').textContent = state.phase === 'choosing' ? '--:--' : '00:00';
  byId('drawClue').textContent =
    state.phase === 'choosing' ? '等待主播选词'
      : state.phase === 'drawing' ? `${state.wordLength} 个字` : `答案 · ${state.revealedAnswer || '等待揭晓'}`;
  byId('drawWordWaiting').hidden = state.phase !== 'choosing';
  byId('drawClueHint').textContent = state.phase === 'choosing' ? '主播选定后开始计时'
    : state.phase === 'drawing' ? '输入答案即可抢答' : '本局抢答已结束';
  byId('drawCorrectCount').textContent = `${state.correct.length} 人答对`;
  displayedScores = renderDrawList('drawScoreboard', state.scores || [], displayedScores, '还没有观众得分',
    (player, index) => [`#${index + 1}`, player.name, `${player.score} 分`]);
  displayedCorrect = renderDrawList('drawCorrectFeed', state.correct || [], displayedCorrect, '等待第一条正确弹幕',
    item => [`#${item.rank}`, item.name, `+${item.points}`]);
  if (redraw) drawController?.redrawCanvas(state.canvas);
  const result = byId('drawRoundResult');
  result.hidden = state.phase === 'drawing' || !state.answerRevealed;
  byId('drawRevealedAnswer').textContent = state.revealedAnswer || '';
  drawController?.setToolsEnabled(state.phase === 'drawing');
  if (state.phase === 'choosing') byId('gameTurn').textContent = '主播正在挑选 · 选定后开始';
  else if (state.phase === 'round-result')
    byId('gameTurn').textContent = state.answerRevealed ? '答案已公布 · 等待下一题' : '时间到 · 等待主播公布答案';
  else if (state.phase === 'finished') byId('gameTurn').textContent = `${state.totalRounds} 局结束 · 最终排行`;
  countdown?.sync();
}

function syncDrawChat(patched = false) {
  if (componentConfig?.showDanmaku === false) {
    if (scheduledDrawChat) drawController?.resetDanmakuRenderScheduler();
    scheduledDrawChat = null;
    return;
  }
  const items = session.danmaku || [];
  // The standalone game patches messages and late avatars in place.
  if (!patched && sameDisplayValue(scheduledDrawChat, items)) return;
  scheduledDrawChat = items;
  drawController?.scheduleDrawDanmakuRender(items);
}

function renderDrawDanmaku(items) {
  if (!drawDanmakuFeed) return;
  drawDanmakuFeed.render(items);
}

function guardLabel(level) {
  return GUARD_LABELS[Number(level)] || '';
}

function renderDrawList(id, entries, previous, emptyText, cellsFor) {
  if (entries === previous) return entries;
  const root = byId(id);
  if (!entries.length) {
    if (!previous || previous.length) root.replaceChildren(createEmptyDrawItem(emptyText));
    return entries;
  }
  if (!previous?.length) root.replaceChildren();
  entries.forEach((entry, index) => {
    if (sameDisplayValue(entry, previous?.[index])) return;
    const existing = root.children[index];
    const row = existing || createDrawListItem();
    cellsFor(entry, index).forEach((text, column) => {
      const cell = row.children[column];
      if (cell.textContent !== text) cell.textContent = text;
    });
    if (!existing) root.append(row);
  });
  while (root.children.length > entries.length) root.removeChild(root.lastElementChild);
  return entries;
}

function createDrawListItem() {
  const item = document.createElement('li');
  const rankEl = document.createElement('span');
  rankEl.className = 'draw-rank';
  const nameEl = document.createElement('span');
  nameEl.className = 'draw-player-name';
  const scoreEl = document.createElement('strong');
  scoreEl.className = 'draw-player-score';
  item.append(rankEl, nameEl, scoreEl);
  return item;
}

function createEmptyDrawItem(message) {
  const item = document.createElement('li');
  item.className = 'draw-list-empty';
  item.textContent = message;
  return item;
}

function canDraw() {
  if (isComponentPreview()) return false;
  if (gameStream.isRecovering()) return false;
  return session?.game === 'draw-guess' && session.state?.phase === 'drawing';
}

async function submitMove(value, sessionId) {
  if (isComponentPreview()) return;
  const revision = gameStream.beginSnapshot();
  clearTimeout(snapshotRetryTimer);
  try {
    const response = await fetch('/api/games/session/move', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value, sessionId }),
    });
    const payload = await response.json();
    if (!payload.ok) throw new Error(payload.error);
    gameStream.finishSnapshot(revision, payload.data);
  } catch (_) {
    if (!gameStream.isCurrent(revision)) return;
    byId('gameTurn').textContent = '操作失败';
    loadSnapshot();
  }
}

function coordinateLabel(move) {
  return `${String.fromCharCode(65 + Number(move.column))}${Number(move.row) + 1}`;
}
function turnLabel(turn) {
  return turn === 'viewer' ? '观众' : '主播';
}
function winnerLabel(winner) {
  return winner === 'draw' ? '和棋' : `${winner === 'viewer' ? '观众' : '主播'}获胜`;
}
function byId(id) {
  return document.getElementById(id);
}

async function submitGameResultAction(action) {
  const revision = gameStream.beginSnapshot();
  clearTimeout(snapshotRetryTimer);
  try {
    const token = window.__API_TOKEN__;
    const response = await fetch('/api/games/session', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ action, sessionId: session.sessionId }),
    });
    const payload = await response.json();
    if (!gameStream.isCurrent(revision)) return;
    if (!response.ok || !payload.ok) throw new Error(payload.error || '操作失败');
    gameStream.finishSnapshot(revision, payload.data);
  } catch (_) {
    if (!gameStream.isCurrent(revision)) return;
    gameResult.showActionError();
    loadSnapshot();
  }
}

function avatarSource(value) {
  if (isComponentPreview()) return sceneAvatarSource(value);
  return bilibiliAvatarSource(value, window.__API_TOKEN__);
}
