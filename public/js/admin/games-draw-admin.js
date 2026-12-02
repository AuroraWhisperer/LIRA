'use strict';

import { api, readJsonResponse, showError, toast } from '../shared/utils.js';
import { createDrawWordPicker } from './games-word-picker.js';
import { observePanelVisibility } from './panel-visibility.js';

export function createDrawAdmin({ startSession, refreshSession, onSession, onHostStatus }) {
  // Only syncSession replaces this snapshot; action responses go back through the page owner.
  let sessionSnapshot = null;
  let interactionCollecting = false;
  let hostRead = null;
  let connectionGeneration = 0;
  let drawClock = null;
  let drawClockTimer = null;
  let stopVisibility;
  let disposed = false;
  let drawWordCategories = [];
  let categoryRequest = null;
  let activeDrawCategoryIds = null;

  const drawWordPicker = createDrawWordPicker({
    async onChoose(value) {
      const result = await api('/api/games/session/move', { value }, { notifyError: false });
      if (sessionSnapshot?.sessionId !== value.sessionId || sessionSnapshot?.state?.round !== value.round) return;
      if (result.data.eventRevision >= sessionSnapshot.eventRevision) onSession(result.data);
      await syncHostState().catch(() => false);
      toast('题词已选定，开始作画');
    },
  });
  byId('drawOpenWordPickerBtn').addEventListener('click', () => openWordPicker().catch(showError));
  byId('drawCardTrigger').addEventListener('click', toggleDrawDetails);
  byId('drawFinishRoundBtn').addEventListener('click', () => controlDrawRound('finish-round').catch(showError));
  byId('drawRevealAnswerBtn').addEventListener('click', () => controlDrawRound('reveal-answer').catch(showError));
  byId('drawNextRoundBtn').addEventListener('click', () => controlDrawRound('next-round').catch(showError));
  byId('drawSelectAllCategoriesBtn').addEventListener('click', () => setAllDrawCategories(true));
  byId('drawClearCategoriesBtn').addEventListener('click', () => setAllDrawCategories(false));

  function refreshHostState() {
    if (sessionSnapshot?.game !== 'draw-guess') return Promise.resolve(false);
    const read = { revision: sessionSnapshot.eventRevision, generation: connectionGeneration, pending: true, failed: false };
    hostRead = read;
    read.promise = loadHostState(read, sessionSnapshot);
    return read.promise;
  }

  async function loadHostState(read, { sessionId, state: { round, phase } }) {
    try {
      const response = await fetch('/api/games/host-state', { cache: 'no-store' });
      const payload = await readJsonResponse(response, '读取你画我猜题词失败');
      if (hostRead !== read) return false;
      if (!payload.ok) throw new Error(payload.error || '读取你画我猜题词失败');
      if (payload.data?.game !== 'draw-guess' || payload.data.round !== round
        || (payload.data.sessionId && payload.data.sessionId !== sessionId)
        || (payload.data.phase && payload.data.phase !== phase)) {
        drawWordPicker.sync(null);
        onHostStatus(true);
        return false;
      }
      renderHostState(payload.data);
      onHostStatus(false);
      return true;
    } catch (error) {
      if (hostRead === read) {
        read.failed = true;
        onHostStatus(true);
        throw error;
      }
      return false;
    } finally {
      read.pending = false;
    }
  }

  function needsHostState() {
    return sessionSnapshot?.game === 'draw-guess' && (hostRead?.generation !== connectionGeneration || hostRead.failed);
  }

  async function syncHostState() {
    const read = hostRead;
    const sameRevision = read && Number.isSafeInteger(read.revision) && read.revision === sessionSnapshot?.eventRevision;
    if (read && (read.pending || (!needsHostState() && sameRevision))) {
      read.generation = connectionGeneration;
      // A start acknowledgement and its broadcast share even an already-applied read.
      // Only a transport/API failure calls for a retry. A mismatched host response needs public reconciliation.
      try {
        return await read.promise;
      } catch {
        if (hostRead !== read) return false;
      }
    }
    return refreshHostState();
  }

  async function openWordPicker() {
    const pending = refreshHostState();
    const read = hostRead;
    let ready = await pending;
    if (read !== hostRead || disposed) return;
    if (!ready && sessionSnapshot?.game === 'draw-guess' && sessionSnapshot.state.phase === 'choosing') {
      if (!await refreshSession(() => read === hostRead && !disposed)) return;
      ready = hostRead === read ? await refreshHostState() : await syncHostState();
    }
    if (ready && sessionSnapshot?.state.phase === 'choosing') drawWordPicker.open();
  }

  function refreshDrawCategories() {
    if (drawWordCategories.length) return Promise.resolve();
    categoryRequest ??= loadDrawCategories().finally(() => { categoryRequest = null; });
    return categoryRequest;
  }

  async function loadDrawCategories() {
    const response = await fetch('/api/games/draw-guess/categories', {
      cache: 'no-store',
    });
    const payload = await readJsonResponse(response, '读取你画我猜词库失败');
    if (!payload.ok) throw new Error(payload.error || '读取你画我猜词库失败');
    renderDrawCategories(payload.data || []);
  }

  function renderDrawCategories(categories) {
    drawWordCategories = categories.filter((category) => category?.id && category?.label && Number(category.count) > 0);
    const root = byId('drawWordCategories');
    root.replaceChildren();
    const selected = activeDrawCategoryIds ? new Set(activeDrawCategoryIds) : null;
    for (const category of drawWordCategories) {
      const label = document.createElement('label');
      label.className = 'draw-word-category';
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.value = String(category.id);
      input.checked = selected ? selected.has(input.value) : true;
      input.dataset.drawCategory = '';
      input.addEventListener('change', updateDrawCategoryStatus);
      const name = document.createElement('strong');
      name.textContent = String(category.label);
      const count = document.createElement('span');
      count.textContent = `${Number(category.count)} 词`;
      label.append(input, name, count);
      root.append(label);
    }
    setDrawCategoryControlsDisabled(Boolean(sessionSnapshot));
    updateDrawCategoryStatus();
  }

  function readSelectedDrawCategoryIds() {
    return [...document.querySelectorAll('[data-draw-category]:checked')].map((input) => input.value);
  }

  function setAllDrawCategories(selected) {
    document.querySelectorAll('[data-draw-category]').forEach((input) => {
      input.checked = selected;
    });
    updateDrawCategoryStatus();
  }

  function updateDrawCategoryStatus() {
    const selectedIds = new Set(readSelectedDrawCategoryIds());
    const wordCount = drawWordCategories.reduce(
      (total, category) => (selectedIds.has(String(category.id)) ? total + Number(category.count) : total),
      0,
    );
    byId('drawWordCategoryStatus').textContent = drawWordCategories.length
      ? `已选 ${selectedIds.size} / ${drawWordCategories.length} 类 · ${wordCount} 词`
      : '暂时没有可用分类';
    syncDrawStartAvailability();
  }

  function setDrawCategoryControlsDisabled(disabled) {
    document.querySelectorAll('[data-draw-category]').forEach((input) => {
      input.disabled = disabled;
      input.closest('.draw-word-category')?.classList.toggle('is-disabled', disabled);
    });
    byId('drawSelectAllCategoriesBtn').disabled = disabled;
    byId('drawClearCategoriesBtn').disabled = disabled;
  }

  function syncDrawStartAvailability() {
    const button = document.querySelector('[data-start-game="draw-guess"]');
    if (!button) return;
    const disabled =
      Boolean(sessionSnapshot) ||
      interactionCollecting ||
      !drawWordCategories.length ||
      !readSelectedDrawCategoryIds().length;
    button.disabled = disabled;
    button.setAttribute('aria-disabled', String(disabled));
  }

  async function start() {
    const categoryIds = readSelectedDrawCategoryIds();
    if (!categoryIds.length) throw new Error('请至少选择一个词库分类。');
    const session = await startSession({
      game: 'draw-guess',
      totalRounds: Number(byId('drawTotalRounds').value),
      roundDurationSeconds: Number(byId('drawRoundDuration').value),
      categoryIds,
    });
    if (!session) return;
    const ready = await syncHostState().catch(() => false);
    if (ready && sessionSnapshot?.sessionId === session.sessionId && sessionSnapshot.state.round === session.state.round
      && sessionSnapshot.state.phase === 'choosing') toast('请选择本局题词');
  }

  async function controlDrawRound(action) {
    if (sessionSnapshot?.game !== 'draw-guess') return;
    const sessionId = sessionSnapshot.sessionId;
    const round = sessionSnapshot.state.round;
    const result = await api('/api/games/session/move', { value: { action, sessionId, round } });
    if (!sessionSnapshot || sessionSnapshot.sessionId !== sessionId || result.data?.sessionId !== sessionId
      || result.data.eventRevision < sessionSnapshot.eventRevision) return;
    onSession(result.data);
    if (!await syncHostState()) return;
    if (action !== 'reveal-answer') {
      toast(action === 'finish-round' ? '作画已结束，请公布答案' : '请选择下一题的题词');
    }
  }

  function toggleDrawDetails() {
    setDrawDetails(byId('drawCardDetails').hidden);
  }

  function setDrawDetails(expanded) {
    const card = document.querySelector('[data-draw-card]');
    const details = byId('drawCardDetails');
    details.hidden = !expanded;
    card.classList.toggle('is-collapsed', !expanded);
    byId('drawCardTrigger').setAttribute('aria-expanded', String(expanded));
  }

  function syncSession(session, collecting) {
    if (session?.game === 'draw-guess' && session.sessionId !== sessionSnapshot?.sessionId) setDrawDetails(true);
    if (session?.sessionId !== sessionSnapshot?.sessionId || session?.state?.round !== sessionSnapshot?.state?.round
      || session?.state?.phase !== sessionSnapshot?.state?.phase
      || Boolean(session?.state?.answerRevealed) !== Boolean(sessionSnapshot?.state?.answerRevealed)) {
      hostRead = null;
      onHostStatus(false);
      byId('drawHostWord').textContent = session?.game === 'draw-guess'
        ? session.state.phase === 'choosing' ? '请选择本局题词' : '正在读取题词…'
        : '开始游戏后选择题词';
    }
    const newSnapshot = session !== sessionSnapshot;
    sessionSnapshot = session || null;
    interactionCollecting = collecting;
    drawWordPicker?.sync(sessionSnapshot);
    syncDrawClockTimer();
    document.querySelectorAll('[data-draw-setting]').forEach((label) => {
      label.classList.toggle('is-disabled', Boolean(session));
      label.querySelector('input').disabled = Boolean(session);
    });
    setDrawCategoryControlsDisabled(Boolean(session));
    syncDrawStartAvailability();
    if (newSnapshot || !session) renderDrawSession(session);
  }

  function renderDrawSession(session) {
    const drawSession = session?.game === 'draw-guess' ? session : null;
    const state = drawSession?.state;
    byId('drawOpenWordPickerBtn').hidden = state?.phase !== 'choosing';
    byId('drawFinishRoundBtn').disabled = state?.phase !== 'drawing';
    byId('drawRevealAnswerBtn').disabled = state?.phase !== 'round-result' || Boolean(state.answerRevealed);
    byId('drawNextRoundBtn').disabled = state?.phase !== 'round-result' || !state.answerRevealed;
    if (!state) {
      drawClock = null;
      byId('drawCardStatus').textContent = '自定义赛制 · 1–12 局 · 15–300 秒';
      byId('drawHostRound').textContent = '等待开局';
      byId('drawHostStatus').textContent = '开始后挑选题词，确认后开始计时';
      byId('drawHostClock').textContent = '01:30';
      return;
    }
    byId('drawTotalRounds').value = String(state.totalRounds);
    byId('drawRoundDuration').value = String(Math.round(state.roundDurationMs / 1000));
    drawClock = {
      remainingMs: Number(state.remainingMs) || 0,
      receivedAt: performance.now(),
    };
    byId('drawHostRound').textContent = state.phase === 'choosing'
      ? `第 ${state.round} / ${state.totalRounds} 局 · 等待选词`
      : `第 ${state.round} / ${state.totalRounds} 局 · ${state.category} · ${state.wordLength} 个字`;
    if (state.phase === 'choosing') {
      byId('drawHostClock').textContent = '--:--';
      byId('drawCardStatus').textContent = `第 ${state.round} 局 · 等待主播挑选题词`;
      byId('drawHostStatus').textContent = '在选词窗中确认题词后，网页画板和倒计时自动开始';
    } else if (state.phase === 'drawing') {
      byId('drawCardStatus').textContent = `第 ${state.round} 局进行中 · ${state.correct.length} 人答对`;
      byId('drawHostStatus').textContent = '请在游戏网页作画，题词仅在这里显示';
    } else if (state.phase === 'round-result') {
      byId('drawHostClock').textContent = '--:--';
      byId('drawCardStatus').textContent = state.answerRevealed
        ? `第 ${state.round} 局结束 · 答案已公布：${state.revealedAnswer}`
        : `第 ${state.round} 局结束 · 等待主播公布答案`;
      byId('drawHostStatus').textContent = state.answerRevealed ? '可以开始下一题' : '时间到，弹幕仍在收集且不计分';
    } else {
      byId('drawHostClock').textContent = '--:--';
      const champion = state.scores[0];
      byId('drawCardStatus').textContent = champion
        ? `比赛结束 · ${champion.name} ${champion.score} 分`
        : '比赛结束 · 本场无人得分';
      byId('drawHostStatus').textContent = '最终排行已显示在游戏网页，可结束当前游戏';
    }
    updateDrawClock();
  }

  function renderHostState(state) {
    const visible = state?.game === 'draw-guess' && sessionSnapshot?.game === 'draw-guess';
    if (visible && Array.isArray(state.categoryIds) && state.categoryIds.length) {
      activeDrawCategoryIds = state.categoryIds.map(String);
      document.querySelectorAll('[data-draw-category]').forEach((input) => {
        input.checked = activeDrawCategoryIds.includes(input.value);
      });
      updateDrawCategoryStatus();
    }
    byId('drawHostWord').textContent = visible
      ? state.phase === 'choosing' ? '请选择本局题词' : state.word
      : '开始游戏后选择题词';
    drawWordPicker?.sync(sessionSnapshot, visible ? state : null);
  }

  function updateDrawClock() {
    if (sessionSnapshot?.game !== 'draw-guess' || sessionSnapshot.state?.phase !== 'drawing' || !drawClock) return;
    const elapsed = performance.now() - drawClock.receivedAt;
    const remaining = Math.max(0, drawClock.remainingMs - elapsed);
    const totalSeconds = Math.ceil(remaining / 1000);
    byId('drawHostClock').textContent =
      `${String(Math.floor(totalSeconds / 60)).padStart(2, '0')}:${String(totalSeconds % 60).padStart(2, '0')}`;
  }

  function syncDrawClockTimer() {
    if (disposed || sessionSnapshot?.game !== 'draw-guess' || sessionSnapshot.state?.phase !== 'drawing') {
      stopVisibility?.();
      stopVisibility = null;
      stopDrawClockTimer();
      return;
    }
    stopVisibility ||= observePanelVisibility(byId('drawHostClock'), visible => {
      if (visible) {
        updateDrawClock();
        drawClockTimer = setInterval(updateDrawClock, 250);
      } else stopDrawClockTimer();
    });
  }

  function stopDrawClockTimer() {
    if (drawClockTimer !== null) {
      clearInterval(drawClockTimer);
      drawClockTimer = null;
    }
  }

  return { syncSession, start, syncHostState, needsHostState,
    beginConnection() { connectionGeneration++; }, refreshCategories: refreshDrawCategories,
    dispose() { disposed = true; hostRead = null; syncDrawClockTimer(); } };
}

function byId(id) {
  return document.getElementById(id);
}
