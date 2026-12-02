// 桌面歌词设置实时预览：完整歌词时间轴 + 当前行逐字进度。
'use strict';

import { LyricWordRenderer } from '../shared/lyric-word-renderer.js';
import { JOINED_TEXT, LyricWordAnimator } from '../shared/lyric-word-animator.js';
import { createLyricPerformanceProfile } from '../shared/lyric-performance.js';
import { getLyricDisplayCues, getLyricMotionBudget } from '../shared/lyric-line-index.js';
import {
  resolveLyricTime,
  resolveNoLyricText as resolveNoLyricTextValue,
  normalizeDesktopLyricSettings,
} from './desktop-lyric-settings.js';
import { DESKTOP_LYRIC_DEFAULTS } from './desktop-lyric-defaults.js';
import {
  calculateFollowTarget,
  findActiveLyricIndex,
  getLyricCountdown,
  getVisibleLyricRange,
  stepSpringScroll,
} from './desktop-lyric-timeline.js';
import { applyDesktopLyricStyles } from './desktop-lyric-styles.js';
import { createLyricLineTransition } from './desktop-lyric-line-transition.js';
import { createAdvancedLyricRenderer } from './advanced-lyric-renderer.js';

export { calculateFollowTarget, findActiveLyricIndex, getLyricCountdown, getVisibleLyricRange, stepSpringScroll };

export { resolveDesktopLyricSettings, resolveLyricTime, resolveNoLyricText };

function resolveDesktopLyricSettings(settings = {}) {
  return normalizeDesktopLyricSettings(settings, DESKTOP_LYRIC_DEFAULTS);
}

function resolveNoLyricText(timeline, settings) {
  return resolveNoLyricTextValue(timeline, settings, DESKTOP_LYRIC_DEFAULTS);
}

const EMPTY_TIMELINE = {
  trackTitle: '',
  artists: [],
  status: 'idle',
  lines: [],
};
const MANUAL_FOLLOW_PAUSE_MS = 6000;

let initialized = false;
let renderer = null;
let advancedRenderer = null;
let advancedStage = null;
let previewStage = null;
let playbackLabel = null;
let layoutObserver = null;
let outputLayer = 'both';
let previewLayer = 'both';
let basicVisible = true;
let advancedVisible = false;
let rawSettings = {};
let fallbackLine = null;
let fallbackLines = [];
let renderedLines = [];
let advancedLineCache = null;
let latestState = null;
let latestTimeline = EMPTY_TIMELINE;
let timelineSignature = '';
let settingsSignature = '';
let timelineElement = null;
let viewport = null;
let countdownElement = null;
let countdownSignature = '';
let countdownRow = null;
let rowElements = [];
let activeIndex = -1;
let visibleLineRange = null;
let activeWordIndex = -1;
let activeWordSignature = '';
let activeWordAnimator = null;
let latestWordSignature = '';
let wordSamplePending = false;
let fallbackStartMs = 0;
let performanceProfile = null;
let lastLyricGeneration = null;
let lastLyricSequence = 0;
let suspended = false;
let manualFollowUntil = 0;
let followResumeTimer = 0;
let followAnimationFrame = 0;
let followPosition = 0;
let followVelocity = 0;
let followTarget = 0;
let followFrameAt = 0;
let followDeadline = Infinity;
let lineTransition = null;
let immediateLineChange = false;
let currentDisplaySettings = resolveDesktopLyricSettings();

function init({ layer = 'both' } = {}) {
  if (initialized) return true;
  const stage = document.getElementById('desktopLyricPreviewStage');
  const playback = document.getElementById('desktopLyricPreviewPlayback');
  timelineElement = document.getElementById('desktopLyricPreviewTimeline');
  viewport = document.getElementById('desktopLyricPreviewViewport');
  if (!stage || !playback || !timelineElement || !viewport) return false;
  initialized = true;
  previewStage = stage;
  playbackLabel = playback;
  outputLayer = normalizeLayer(layer);
  advancedStage = document.getElementById('advancedLyricPreviewStage');
  if (advancedStage) advancedRenderer = createAdvancedLyricRenderer(advancedStage);
  lineTransition = createLyricLineTransition(viewport, timelineElement);

  renderer = new LyricWordRenderer({
    visibilityElement: stage,
    onFrameBudget: (duration) => performanceProfile?.recordFrame(duration),
    onFrame: (position) => renderPreviewFrame(position.currentMs),
    onVisibilityChange: (visible) => {
      advancedRenderer?.setVisible(visible && advancedVisible);
      performanceProfile?.setVisible(visible);
      if (visible) followActiveLyric();
      else {
        immediateLineChange = true;
        stopFollowAnimation();
        lineTransition?.clear();
        updateActiveWordProgress(resolveLyricTime(currentPreviewPosition(), currentDisplaySettings));
      }
    },
  });
  performanceProfile = createLyricPerformanceProfile({
    onChange: (profile) => {
      activeWordAnimator?.setMode(resolveWordAnimationMode(profile));
      activeWordAnimator?.setMotionEnabled(shouldBounceWords(profile));
      stage.classList.toggle('is-low-power', profile.effects === 'low');
    },
  });
  activeWordAnimator = new LyricWordAnimator({
    mode: resolveWordAnimationMode(),
    motionEnabled: shouldBounceWords(),
    wordClass: 'desktop-lyric-preview-word',
    highlightClass: 'desktop-lyric-preview-word-highlight',
  });
  stage.classList.toggle('is-low-power', performanceProfile.profile.effects === 'low');

  viewport.addEventListener('wheel', pauseAutomaticFollow, { passive: true });
  viewport.addEventListener('touchstart', pauseAutomaticFollow, {
    passive: true,
  });
  viewport.addEventListener('pointerdown', pauseAutomaticFollow, {
    passive: true,
  });
  viewport.addEventListener('keydown', onViewportKeydown);
  window.addEventListener('resize', followActiveLyric);
  document.fonts?.addEventListener?.('loadingdone', followActiveLyric);
  if (typeof ResizeObserver === 'function') {
    // Auto-sized rows and the desktop preview can settle after the first layout pass.
    layoutObserver = new ResizeObserver(followActiveLyric);
    layoutObserver.observe(viewport);
    layoutObserver.observe(timelineElement);
  }
  syncLayerVisibility();
  return true;
}

function onViewportKeydown(event) {
  if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End'].includes(event.key)) pauseAutomaticFollow();
}

function normalizeLayer(value) {
  return value === 'basic' || value === 'advanced' ? value : 'both';
}

function setPreviewLayer(layer) {
  const next = normalizeLayer(layer);
  if (previewLayer === next) return;
  previewLayer = next;
  applyPlaybackVisibility();
  renderTimelineFrame(currentPreviewPosition());
}

function syncLayerVisibility() {
  const previousBasic = basicVisible;
  const previousAdvanced = advancedVisible;
  const paused = latestState?.playing === false;
  basicVisible = outputLayer !== 'advanced' && (previewLayer === 'basic'
    || previewLayer === 'both' && (outputLayer === 'basic' || rawSettings.desktopLyricEnabled !== 'false' && rawSettings.desktopLyricEnabled !== false)
      && !(paused && currentDisplaySettings.hideOnPause));
  advancedVisible = Boolean(advancedRenderer) && outputLayer !== 'basic' && (previewLayer === 'advanced'
    || previewLayer === 'both' && (outputLayer === 'advanced' || rawSettings.advancedLyricEnabled === 'true' || rawSettings.advancedLyricEnabled === true)
      && !(paused && (rawSettings.advancedLyricHideOnPause === 'true' || rawSettings.advancedLyricHideOnPause === true)));
  if (viewport) viewport.hidden = !basicVisible;
  if (previewStage) previewStage.dataset.lyricLayers = basicVisible ? advancedVisible ? 'both' : 'basic' : advancedVisible ? 'advanced' : 'none';
  if (previousBasic !== basicVisible) renderTimeline();
  else if (advancedVisible && !previousAdvanced) renderAdvancedFrame(resolveLyricTime(currentPreviewPosition(), currentDisplaySettings));
  const hasContent = (latestTimeline.lines.length > 0 || Boolean(latestState?.lineText))
    && !['loading', 'empty'].includes(latestTimeline.status)
    && !['idle', 'loading', 'empty'].includes(latestState?.status);
  renderer?.setEnabled((basicVisible || advancedVisible) && hasContent);
  advancedRenderer?.setVisible(advancedVisible && renderer?.isVisible() !== false);
  updatePreviewStatus(hasContent);
}

function updateLyricState(state) {
  if (!state || typeof state !== 'object' || !acceptLyricVersion(state)) return false;
  suspended = false;
  applyLyricState(state);
  return true;
}

function suspend() {
  suspended = true;
  applyLyricState({ playing: false, lineText: '', words: [], currentMs: 0, status: 'idle' });
}

function applyLyricState(state) {
  const previousState = latestState;
  latestState = { ...(latestState || {}), ...state };
  const trackChanged = latestState.trackTitle !== previousState?.trackTitle;
  if (trackChanged || latestState.lineText !== previousState?.lineText) fallbackStartMs = latestState.currentMs;
  wordSamplePending = true;
  if (trackChanged || state.discontinuity === true || latestState.generation !== previousState?.generation) {
    immediateLineChange = true;
    lineTransition?.clear();
  }
  const text = latestState.lineText || previewFallback(latestState);
  if (playbackLabel && playbackLabel.textContent !== text) playbackLabel.textContent = text;
  renderer?.setState({ ...latestState, discontinuity: state.discontinuity === true });
  if (renderer?.isVisible()) renderPreviewFrame(currentPreviewPosition());
  if (!previousState || latestState.playing !== previousState.playing || latestState.status !== previousState.status
    || Boolean(latestState.lineText) !== Boolean(previousState.lineText)) {
    applyPlaybackVisibility();
  }
}

// The clock and live label accept every sample. Only a visible frame needs word timings.
function renderPreviewFrame(currentMs) {
  const newSample = wordSamplePending;
  if (newSample) {
    wordSamplePending = false;
    const words = Array.isArray(latestState.words) ? latestState.words : [];
    const signature = JSON.stringify([latestState.lineText || '', words]);
    const startMs = words[0]?.startMs ?? fallbackStartMs;
    if (signature !== latestWordSignature || (latestState.translation || '') !== (fallbackLine?.translation || '')
      || (latestState.lineText && startMs !== fallbackLine?.startMs)) {
      latestWordSignature = signature;
      fallbackLine = latestState.lineText ? {
        text: latestState.lineText, translation: latestState.translation || '', words, startMs, endMs: words.at(-1)?.endMs,
      } : null;
      fallbackLines = fallbackLine ? [fallbackLine] : [];
    }
  }
  renderTimelineFrame(currentMs);
  if (newSample) renderActiveWords();
  if (immediateLineChange) updateActiveWordProgress(resolveLyricTime(currentMs, currentDisplaySettings), true);
  immediateLineChange = false;
}

function updateLyricTimeline(timeline) {
  if (!timeline || typeof timeline !== 'object') return;
  const nextTimeline = {
    ...EMPTY_TIMELINE,
    ...timeline,
    lines: Array.isArray(timeline.lines) ? timeline.lines : [],
  };
  const signature = JSON.stringify(nextTimeline);
  if (signature === timelineSignature) return;
  timelineSignature = signature;
  latestTimeline = nextTimeline;
  clearTimeout(followResumeTimer);
  manualFollowUntil = 0;
  viewport?.classList.remove('is-manual-browsing');
  renderTimeline();
  syncLayerVisibility();
}

function displayLines(currentMs) {
  return Number.isFinite(latestTimeline.truncatedAtMs) && currentMs >= latestTimeline.truncatedAtMs
    ? fallbackLines : latestTimeline.lines;
}

function renderTimeline() {
  if (!timelineElement) return;
  renderedLines = displayLines(resolveLyricTime(currentPreviewPosition(), currentDisplaySettings));
  lineTransition?.clear();
  const fragment = document.createDocumentFragment();
  rowElements = [];
  countdownElement = null;
  countdownSignature = '';
  countdownRow = null;
  activeIndex = -1;
  visibleLineRange = null;
  stopFollowAnimation();
  followPosition = viewport?.scrollTop || 0;
  followVelocity = 0;
  resetActiveWords();

  if (!basicVisible) {
    timelineElement.replaceChildren();
    renderTimelineFrame(currentPreviewPosition());
    return;
  }

  timelineElement.style.paddingBlock = renderedLines.length
    ? 'var(--preview-follow-padding, 50cqh) calc(100cqh - var(--preview-follow-padding, 50cqh))' : '';
  if (!renderedLines.length) {
    const empty = document.createElement('div');
    empty.className = 'desktop-lyric-preview-empty';
    empty.textContent = timelineFallback(latestTimeline, currentDisplaySettings);
    fragment.appendChild(empty);
  } else {
    renderedLines.forEach((line, index) => {
      const row = document.createElement('div');
      row.className = 'desktop-lyric-preview-row';
      row.dataset.lyricIndex = String(index);
      row.setAttribute('role', 'listitem');

      const text = document.createElement('div');
      text.className = 'desktop-lyric-preview-row-text';
      text.setAttribute('dir', 'auto');
      text.textContent = line.text || '';
      row.appendChild(text);

      if (line.translation) {
        const translation = document.createElement('div');
        translation.className = 'desktop-lyric-preview-row-translation';
        translation.setAttribute('dir', 'auto');
        translation.textContent = line.translation;
        row.appendChild(translation);
      }
      if (line.roma) {
        const roma = document.createElement('div');
        roma.className = 'desktop-lyric-preview-row-roma';
        roma.setAttribute('dir', 'auto');
        roma.textContent = line.roma;
        row.appendChild(roma);
      }

      rowElements.push(row);
      fragment.appendChild(row);
    });
    countdownElement = createCountdownElement();
    fragment.appendChild(countdownElement);
  }

  timelineElement.replaceChildren(fragment);
  renderTimelineFrame(currentPreviewPosition());
  applyVisibleLineWindow();
}

function createCountdownElement() {
  const countdown = document.createElement('div');
  countdown.className = 'desktop-lyric-preview-countdown';
  countdown.setAttribute('role', 'status');
  countdown.hidden = true;
  for (let index = 0; index < 3; index += 1) {
    const dot = document.createElement('span');
    dot.className = 'desktop-lyric-preview-countdown-dot';
    dot.setAttribute('aria-hidden', 'true');
    countdown.appendChild(dot);
  }
  return countdown;
}

function renderTimelineFrame(currentMs) {
  if (!basicVisible && !advancedVisible) return;
  const lyricTime = resolveLyricTime(currentMs, currentDisplaySettings);
  const lines = displayLines(lyricTime);
  if (lines !== renderedLines) {
    renderTimeline();
    return;
  }
  const nextActiveIndex = findActiveLyricIndex(lines, lyricTime);

  if (!basicVisible || !lines.length) {
    activeIndex = nextActiveIndex;
    renderAdvancedFrame(lyricTime);
    return;
  }

  if (nextActiveIndex !== activeIndex) {
    const budget = getLyricMotionBudget(Number(lines[nextActiveIndex]?.startMs) || 0, lyricTime, latestState?.playbackRate);
    timelineElement.style.setProperty('--lyric-line-budget', `${budget}ms`);
    const canTransition = activeIndex >= 0 && nextActiveIndex === activeIndex + 1
      && budget > 0 && !immediateLineChange && latestState?.playing === true && Date.now() >= manualFollowUntil;
    const positions = canTransition ? lineTransition?.capture(rowElements,
      getVisibleLyricRange(nextActiveIndex, currentDisplaySettings.visibleLines, rowElements.length), visibleLineRange) : null;
    if (!positions) lineTransition?.clear();
    const previousIndex = activeIndex;
    activeIndex = nextActiveIndex;
    const first = Math.max(0, Math.min(previousIndex, activeIndex) - 1);
    const last = Math.min(rowElements.length - 1, Math.max(previousIndex, activeIndex) + 1);
    for (let index = first; index <= last; index += 1) {
      const row = rowElements[index];
      if ((index < previousIndex) !== (index < activeIndex)) {
        row.classList.toggle('is-past', index < activeIndex);
      }
      const wasNear = previousIndex >= 0 && Math.abs(index - previousIndex) <= 1;
      const isNear = activeIndex >= 0 && Math.abs(index - activeIndex) <= 1;
      if (wasNear !== isNear) row.classList.toggle('is-near', isNear);
      if (index === previousIndex || index === activeIndex) {
        row.classList.toggle('is-active', index === activeIndex);
      }
    }
    applyVisibleLineWindow();
    resetActiveWords();
    renderActiveWords();
    updateCountdown(lyricTime);
    followActiveLyric(budget);
    if (positions) lineTransition.play(rowElements, positions, visibleLineRange, budget);
  } else {
    updateCountdown(lyricTime);
  }

  updateActiveWordProgress(lyricTime);
  renderAdvancedFrame(lyricTime);
}

function stateMatchesLine(line) {
  if (latestState?.lineText !== line.text) return false;
  const nextLine = renderedLines[activeIndex + 1];
  return latestState.currentMs >= line.startMs && (!nextLine || latestState.currentMs < nextLine.startMs);
}

function renderAdvancedFrame(currentMs) {
  if (!advancedVisible || renderer?.isVisible() === false) return;
  const matchesTrack = !latestTimeline.trackTitle || !latestState?.trackTitle
    || latestTimeline.trackTitle === latestState.trackTitle;
  const available = matchesTrack && !['idle', 'loading', 'empty'].includes(latestState?.status)
    && !['loading', 'empty'].includes(latestTimeline.status);
  let line = available ? renderedLines[activeIndex]
    || (!renderedLines.length ? fallbackLine : null) : null;
  if (line && !line.words?.length && latestState?.words?.length && stateMatchesLine(line)) {
    if (advancedLineCache?.source !== line || advancedLineCache.words !== latestWordSignature) {
      advancedLineCache = { source: line, words: latestWordSignature, line: { ...line, words: latestState.words } };
    }
    line = advancedLineCache.line;
  }
  advancedRenderer?.renderFrame({
    currentMs, line, index: activeIndex,
    lines: available ? renderedLines : null,
    displayMs: activeIndex > 0 ? getLyricDisplayCues(renderedLines)[activeIndex].displayMs : undefined,
    nextLine: available ? renderedLines[activeIndex + 1] : null,
    playing: latestState?.playing === true, playbackRate: latestState?.playbackRate,
    discontinuity: immediateLineChange,
    trackTitle: latestState?.trackTitle || latestTimeline.trackTitle,
  });
}

function renderActiveWords() {
  if (!basicVisible || activeIndex < 0 || !rowElements[activeIndex]) return;
  if (!currentDisplaySettings.karaokeEnabled || (latestTimeline.trackTitle && latestState?.trackTitle
    && latestTimeline.trackTitle !== latestState.trackTitle)) {
    resetActiveWords();
    return;
  }
  const line = renderedLines[activeIndex] || {};
  const timelineWords = Array.isArray(line.words) && line.words.length > 0 ? line.words : null;
  const words = timelineWords || (Array.isArray(latestState?.words) ? latestState.words : []);
  const matchesCurrentLine = stateMatchesLine(line);
  // Preloaded timing lets the local clock cross a line before the next state sample.
  if (!timelineWords && !matchesCurrentLine && activeWordIndex === activeIndex) return;
  const signature = timelineWords || `${activeIndex}:${matchesCurrentLine ? latestWordSignature : ''}`;
  if (signature === activeWordSignature) return;

  resetActiveWords();
  const textElement = rowElements[activeIndex].querySelector('.desktop-lyric-preview-row-text');
  if (!textElement || (!timelineWords && !matchesCurrentLine) || !words.length || JOINED_TEXT.test(line.text || '')) {
    activeWordSignature = signature;
    return;
  }

  textElement.replaceChildren();
  activeWordAnimator?.mount(textElement, words, {
    mode: resolveWordAnimationMode(),
  });
  activeWordIndex = activeIndex;
  activeWordSignature = signature;
  updateActiveWordProgress(resolveLyricTime(currentPreviewPosition(), currentDisplaySettings));
}

function resetActiveWords() {
  const previousIndex = activeWordIndex;
  activeWordAnimator?.clear({ commit: false });
  if (previousIndex >= 0 && rowElements[previousIndex]) {
    const textElement = rowElements[previousIndex].querySelector('.desktop-lyric-preview-row-text');
    if (textElement) textElement.textContent = renderedLines[previousIndex]?.text || '';
  }
  activeWordIndex = -1;
  activeWordSignature = '';
}

function updateActiveWordProgress(currentMs, force = false) {
  if (!basicVisible) return;
  activeWordAnimator?.sync({ currentMs }, {
    playing: latestState?.playing === true && renderer?.isVisible() !== false, playbackRate: latestState?.playbackRate, force,
  });
}

function resolveWordAnimationMode(profile = performanceProfile?.profile) {
  if (currentDisplaySettings.karaokeMode === 'discrete') return 'discrete';
  return profile?.wordAnimation || 'waapi';
}

function shouldBounceWords(profile = performanceProfile?.profile) {
  return currentDisplaySettings.wordBounceEnabled && profile?.effects === 'full';
}

function acceptLyricVersion(state) {
  const hasVersion = Number.isFinite(Number(state.generation)) && Number.isFinite(Number(state.sequence));
  if (!hasVersion) return lastLyricGeneration === null;
  const generation = Number(state.generation);
  const sequence = Number(state.sequence);
  if (lastLyricGeneration === null || generation > lastLyricGeneration) {
    lastLyricGeneration = generation;
    lastLyricSequence = sequence;
    return true;
  }
  if (generation < lastLyricGeneration || sequence < lastLyricSequence) return false;
  if (sequence === lastLyricSequence) return suspended;
  lastLyricSequence = sequence;
  return true;
}

function applyVisibleLineWindow() {
  const range = getVisibleLyricRange(activeIndex, currentDisplaySettings.visibleLines, rowElements.length);
  if (!visibleLineRange) {
    rowElements.forEach((row, index) => {
      row.classList.toggle('is-line-hidden', index < range.first || index > range.last);
    });
  } else {
    setLinesHidden(visibleLineRange.first, Math.min(visibleLineRange.last, range.first - 1), true);
    setLinesHidden(Math.max(visibleLineRange.first, range.last + 1), visibleLineRange.last, true);
    setLinesHidden(range.first, Math.min(range.last, visibleLineRange.first - 1), false);
    setLinesHidden(Math.max(range.first, visibleLineRange.last + 1), range.last, false);
  }
  visibleLineRange = range;
}

function setLinesHidden(first, last, hidden) {
  for (let index = first; index <= last; index += 1) {
    rowElements[index].classList.toggle('is-line-hidden', hidden);
  }
}

function updateCountdown(currentMs) {
  if (!countdownElement || !timelineElement) return;
  const countdown = getLyricCountdown(renderedLines, activeIndex, currentMs);
  const signature = countdown ? `${countdown.nextIndex}:${countdown.seconds}:${currentDisplaySettings.visibleLines}` : '';
  if (signature === countdownSignature) return;
  countdownSignature = signature;
  const targetRow = countdown && currentDisplaySettings.visibleLines > 0 ? rowElements[activeIndex] : null;
  if (countdownRow !== targetRow) {
    countdownRow?.classList.remove('is-interlude');
    countdownRow = targetRow;
    if (countdownRow) {
      countdownRow.appendChild(countdownElement);
      countdownRow.classList.add('is-interlude');
    }
  }
  if (!countdown) {
    countdownElement.hidden = true;
    return;
  }

  const nextRow = rowElements[countdown.nextIndex];
  if (!countdownRow && nextRow && countdownElement.nextElementSibling !== nextRow) {
    timelineElement.insertBefore(countdownElement, nextRow);
  }
  countdownElement.hidden = false;
  countdownElement.setAttribute('aria-label', `距离下一句 ${countdown.seconds} 秒`);
  const activeDot = 3 - countdown.seconds;
  Array.from(countdownElement.children).forEach((dot, index) => {
    dot.classList.toggle('is-active', index === activeDot);
    dot.classList.toggle('is-elapsed', index < activeDot);
  });
  if (activeIndex < 0) followActiveLyric();
}

function followActiveLyric(budget) {
  if (!basicVisible || renderer?.isVisible() === false || Date.now() < manualFollowUntil) return;
  const activeRow = rowElements[activeIndex] || (countdownElement?.hidden === false ? countdownElement : null);
  if (!activeRow || !viewport) return;
  const height = viewport.clientHeight;
  if (height <= 0) return;
  followTarget = calculateFollowTarget(
    activeRow.offsetTop,
    activeRow.offsetHeight,
    height,
    viewport.scrollHeight,
    currentDisplaySettings.alignPosition,
    currentDisplaySettings.alignAnchor,
  );
  const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  if (Number.isFinite(budget)) followDeadline = performance.now() + budget;
  if (!currentDisplaySettings.springAnimation || reducedMotion || budget === 0 || typeof requestAnimationFrame !== 'function') {
    stopFollowAnimation();
    followPosition = followTarget;
    followVelocity = 0;
    viewport.scrollTop = followTarget;
    return;
  }
  if (followAnimationFrame) return;
  followPosition = viewport.scrollTop;
  followFrameAt = 0;
  viewport.classList.add('is-following');
  followAnimationFrame = requestAnimationFrame(animateLyricFollow);
}

function animateLyricFollow(now) {
  followAnimationFrame = 0;
  if (!viewport || Date.now() < manualFollowUntil) {
    stopFollowAnimation();
    return;
  }

  const elapsedMs = followFrameAt > 0 ? now - followFrameAt : 16;
  followFrameAt = now;
  const next = stepSpringScroll(followPosition, followVelocity, followTarget, elapsedMs);
  // Close the spring's remaining distance over the available frames, even during a short breath.
  const remainingMs = Math.max(0, followDeadline - now);
  const catchUp = remainingMs > 0 ? elapsedMs / (remainingMs + elapsedMs) : 1;
  followPosition = catchUp === 1 ? followTarget : next.position + (followTarget - next.position) * catchUp;
  followVelocity = next.velocity * (1 - catchUp);
  viewport.scrollTop = followPosition;

  if (followPosition === followTarget && followVelocity === 0) {
    stopFollowAnimation();
    return;
  }
  followAnimationFrame = requestAnimationFrame(animateLyricFollow);
}

function stopFollowAnimation() {
  if (followAnimationFrame && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(followAnimationFrame);
  }
  followAnimationFrame = 0;
  followFrameAt = 0;
  followDeadline = Infinity;
  viewport?.classList.remove('is-following');
}

function pauseAutomaticFollow() {
  if (!basicVisible || !latestTimeline.lines.length) return;
  lineTransition?.clear();
  manualFollowUntil = Date.now() + MANUAL_FOLLOW_PAUSE_MS;
  viewport?.classList.add('is-manual-browsing');
  stopFollowAnimation();
  followPosition = viewport?.scrollTop || 0;
  followVelocity = 0;
  clearTimeout(followResumeTimer);
  followResumeTimer = setTimeout(() => {
    manualFollowUntil = 0;
    viewport?.classList.remove('is-manual-browsing');
    followPosition = viewport?.scrollTop || 0;
    followVelocity = 0;
    followActiveLyric();
  }, MANUAL_FOLLOW_PAUSE_MS);
}

function updatePreviewStatus(hasContent) {
  const status = document.getElementById('desktopLyricPreviewStatus');
  if (!status) return;
  status.hidden = !hasContent;
  if (hasContent) {
    const lineCount = latestTimeline.lines.length;
    const playback = latestState?.playing ? '播放中' : '已载入';
    status.textContent = lineCount ? `${playback} · ${lineCount} 行` : playback;
  }

  const notice = document.getElementById('desktopLyricPreviewNotice');
  if (!notice) return;
  const loading = latestTimeline.status === 'loading' || latestState?.status === 'loading';
  // The basic output itself shows the configured song title or no-lyrics text.
  const hasBasicFallback = basicVisible && latestTimeline.status === 'empty' && !loading;
  notice.hidden = hasContent || hasBasicFallback;
  if (notice.hidden) return;

  if (loading) {
    notice.textContent = '正在载入歌词';
  } else if (latestTimeline.status === 'empty' || latestState?.status === 'empty') {
    notice.textContent = '这首歌暂无歌词';
  } else {
    notice.textContent = '等待播放';
  }
}

function applySettings(settings = {}) {
  const card = document.getElementById('desktopLyricLivePreview') || document.getElementById('desktopLyricSurface');
  if (!card) return;
  for (const [key, value] of Object.entries(settings)) {
    if (key.startsWith('desktopLyric') || key.startsWith('advancedLyric') && key !== 'advancedLyricSavedPresets'
      || key === 'lyricLayer') rawSettings[key] = value;
  }
  const values = resolveDesktopLyricSettings(rawSettings);
  const signature = JSON.stringify([values, rawSettings]);
  if (signature === settingsSignature) return;
  settingsSignature = signature;
  lineTransition?.clear();
  const previousSettings = currentDisplaySettings;
  currentDisplaySettings = values;
  if (previousSettings.wordBounceEnabled !== values.wordBounceEnabled) {
    activeWordAnimator?.setMotionEnabled(shouldBounceWords());
  }
  if (Object.hasOwn(settings, 'lyricLayer')) outputLayer = normalizeLayer(settings.lyricLayer);
  advancedRenderer?.applySettings(rawSettings);
  applyDesktopLyricStyles(card, values);
  applyPlaybackVisibility();
  if (
    previousSettings.karaokeEnabled !== values.karaokeEnabled ||
    previousSettings.karaokeMode !== values.karaokeMode
  ) {
    resetActiveWords();
    renderActiveWords();
  }
  if (!latestTimeline.lines.length) renderTimeline();
  else {
    applyVisibleLineWindow();
    renderTimelineFrame(currentPreviewPosition());
  }
  followActiveLyric();
}
function previewFallback(state) {
  if (state.status === 'loading') return '正在载入歌词';
  if (state.status === 'empty') return resolveNoLyricText(latestTimeline, currentDisplaySettings);
  if (state.status === 'ready') return '前奏中';
  return '等待播放';
}

function timelineFallback(timeline, settings) {
  if (timeline.status === 'loading') return '正在载入整首歌词…';
  if (timeline.status === 'empty') return resolveNoLyricText(timeline, settings);
  if (timeline.status === 'ready') return '歌词已就绪，正在同步完整内容…';
  return '等待播放 · 歌词将在载入后完整显示';
}

function applyPlaybackVisibility() {
  const card = document.getElementById('desktopLyricLivePreview') || document.getElementById('desktopLyricSurface');
  if (!card) return;
  const hidden = previewLayer !== 'basic' && currentDisplaySettings.hideOnPause && latestState?.playing === false;
  card.classList.toggle('is-paused-hidden', hidden);
  syncLayerVisibility();
}

function currentPreviewPosition() {
  if (!renderer) return 0;
  const now =
    typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
  return renderer.getPosition(now).currentMs;
}

function dispose() {
  if (!initialized) return;
  initialized = false;
  stopFollowAnimation();
  clearTimeout(followResumeTimer);
  lineTransition?.clear();
  layoutObserver?.disconnect();
  viewport?.removeEventListener?.('wheel', pauseAutomaticFollow);
  viewport?.removeEventListener?.('touchstart', pauseAutomaticFollow);
  viewport?.removeEventListener?.('pointerdown', pauseAutomaticFollow);
  viewport?.removeEventListener?.('keydown', onViewportKeydown);
  window.removeEventListener?.('resize', followActiveLyric);
  document.fonts?.removeEventListener?.('loadingdone', followActiveLyric);
  advancedRenderer?.dispose();
  activeWordAnimator?.dispose();
  performanceProfile?.dispose();
  renderer?.dispose();
  renderer = advancedRenderer = advancedStage = previewStage = playbackLabel = layoutObserver = null;
  timelineElement = viewport = lineTransition = activeWordAnimator = performanceProfile = null;
  latestState = fallbackLine = advancedLineCache = null;
  fallbackLines = renderedLines = [];
  latestTimeline = EMPTY_TIMELINE;
  rowElements = [];
  countdownElement = countdownRow = null;
  activeIndex = activeWordIndex = -1;
  visibleLineRange = null;
  countdownSignature = timelineSignature = settingsSignature = activeWordSignature = latestWordSignature = '';
  wordSamplePending = immediateLineChange = false;
  fallbackStartMs = 0;
  lastLyricGeneration = null;
  suspended = false;
  lastLyricSequence = manualFollowUntil = followResumeTimer = 0;
  outputLayer = previewLayer = 'both';
  basicVisible = true;
  advancedVisible = false;
  rawSettings = {};
  currentDisplaySettings = resolveDesktopLyricSettings();
}

export const desktopLyricRenderer = Object.freeze({
  init,
  applySettings,
  updateLyricState,
  suspend,
  updateLyricTimeline,
  setPreviewLayer,
  dispose,
});
