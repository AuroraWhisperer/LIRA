// 编写人：Aurora
'use strict';

import {
  applyTheme,
  renderCherryRibbonQueue,
  renderClassicQueue,
  renderGoldenLilyQueue,
  renderIdentityQueue,
  renderNeonVinylQueue,
  renderStorybookQueue,
} from './queue-render.js';
import {
  captureScrollAnimation,
  configureClassicVerticalScroll,
  configureIdentityVerticalScroll,
  originalQueueRowsHtml,
  scheduleIdentityContentScroll,
  scheduleIdentityRuleScroll,
  scheduleIdentitySuperChatScroll,
  scheduleScrollAnimationRestore,
} from './queue-scroll.js';
import { syncQueuePanelViewport } from './queue-viewport.js';
import { watchComponentOutputSize } from './component-output-size.js';
import { normalizePersistedQueueStyle, resolveQueueStyleSettings } from '../shared/queue-style-settings.js';
import { createOverlaySocket, snapshotReasons } from './socket-client.js';
import { createComponentPreviewClient, isComponentPreview, isSceneComponent } from './component-preview-client.js';
import { createQueueRequestNotice } from './queue-request-notice.js';

const ILLUSTRATED_QUEUE_RENDERERS = {
  storybook: renderStorybookQueue,
  'neon-vinyl': renderNeonVinylQueue,
  'cherry-ribbon': renderCherryRibbonQueue,
  'golden-lily': renderGoldenLilyQueue,
};
const ILLUSTRATED_QUEUE_STYLES = new Set(Object.keys(ILLUSTRATED_QUEUE_RENDERERS));
const ILLUSTRATED_QUEUE_ROW_GAPS = {
  storybook: 7,
  'neon-vinyl': 8,
  'cherry-ribbon': 8,
  'golden-lily': 4,
};

let state = null;
let socketController = null;
let stopOutputSize = null;
let stateRefreshTimer = null;
let overlayResizeTimer = null;
let lastRenderKey = null;
let stateRevision = 0;
let liveStatusRevision = 0;
let previewClient = null;
let editingPreview = false;
let previousSize = '';
let requestNotice = null;
document.addEventListener('DOMContentLoaded', () => {
  requestNotice = createQueueRequestNotice(document.getElementById('queueRequestNotice'));
  if (isComponentPreview()) {
    editingPreview = !isSceneComponent();
    let settings = {};
    let data = { queue: { current: null, waiting: [] }, superChats: [] };
    previewClient = createComponentPreviewClient({
      onConfig(config) { settings = config; applyState({ settings, ...data }, { syncRequestNotice: false }); },
      onData(value) { data = value; applyState({ settings, ...data }); },
      onDispose: disposeSocket,
    });
  } else {
    stopOutputSize = watchComponentOutputSize('queue', handleQueueViewportResize);
    loadState();
    connectSocket();
  }
  window.addEventListener('resize', handleQueueViewportResize);
  window.addEventListener('beforeunload', disposeSocket, { once: true });
});

function handleQueueViewportResize() {
  if (state) {
    syncQueueViewport();
  }
  requestNotice?.relayout();
  clearTimeout(overlayResizeTimer);
  overlayResizeTimer = setTimeout(relayoutQueue, 100);
}

async function loadState() {
  const revision = ++stateRevision;
  const expectedLiveStatusRevision = liveStatusRevision;
  try {
    const response = await fetch('/api/state');
    const payload = await response.json();
    if (payload.ok && revision === stateRevision) {
      if (expectedLiveStatusRevision !== liveStatusRevision) payload.data.liveStatus = state.liveStatus;
      applyState(payload.data);
    }
  } catch (error) {
    console.warn('[overlay-queue] loadState failed:', error.message || error);
  }
}

function connectSocket() {
  if (socketController) return;
  socketController = createOverlaySocket({
    onReconnect: () => {
      loadState();
    },
    onMessage: (payload) => {
      const patch = payload.type === 'snapshot:patch';
      if (patch ? !state : payload.type !== 'snapshot') return;
      const reasons = snapshotReasons(payload);
      const skipDisplay = patch
        ? !['queue', 'superChats', 'settings'].some(key => Object.hasOwn(payload.state, key))
        : reasons.length === 1 && payload.reason === 'live:status';
      if (skipDisplay && state) {
        requestNotice?.update(payload.state.queue);
        if (Object.hasOwn(payload.state, 'liveStatus')) {
          liveStatusRevision += 1;
          state.liveStatus = payload.state.liveStatus;
        }
        return;
      }
      if (!patch && reasons.every(reason => reason?.startsWith('songs:'))) {
        requestNotice?.update(payload.state.queue);
        return;
      }
      stateRevision += 1;
      const nextState = patch ? { ...state, ...payload.state } : payload.state;
      const needsMetadata = queueStyleChanged(state, nextState) || reasons.some(isSongRequestSnapshotReason);
      applyState(nextState, { reasons });
      if (needsMetadata) scheduleStateRefresh();
    },
  });
  socketController.start();
}

function disposeSocket() {
  stopOutputSize?.();
  stateRevision += 1;
  clearTimeout(stateRefreshTimer);
  clearTimeout(overlayResizeTimer);
  requestNotice?.dispose();
  window.removeEventListener('resize', handleQueueViewportResize);
  document.getAnimations?.().forEach((animation) => animation.cancel());
  socketController?.dispose();
  socketController = null;
}

function applyState(nextState, { syncRequestNotice = true, reasons = [] } = {}) {
  if (syncRequestNotice) requestNotice?.update(nextState.queue);
  const newKey = computeStateKey(nextState);
  const previous = state;
  state = nextState;
  if (newKey === lastRenderKey) return;
  lastRenderKey = newKey;
  render(queueStyleChanged(previous, nextState) || liveMovedToFront(previous?.queue, nextState.queue, reasons));
}

function liveMovedToFront(previous, next, reasons) {
  const head = next?.current ?? next?.waiting?.[0];
  if (!head?.is_live || head.id == null || !previous) return false;

  const before = previous.current ? [previous.current, ...(previous.waiting || [])] : previous.waiting || [];
  const index = before.findIndex(row => row.id === head.id);
  if (index <= 0) return false;
  if (head.is_pinned) {
    if (!before[index].is_pinned) return false;
    // Re-pinning can change the order while the public pin flag stays set.
    if (reasons.includes('queue:pin') && !reasons.includes('queue:live') && !reasons.includes('settings')) return false;
  }

  // A LIVE song must pass a surviving predecessor. Removing or unpinning the songs ahead can also expose a new head.
  const waiting = new Map((next.waiting || []).map(row => [row.id, row]));
  return before.slice(0, index).some(row => {
    const after = waiting.get(row.id);
    return after && (!row.is_pinned || after.is_pinned);
  });
}

function isSongRequestSnapshotReason(reason) {
  return ['queue:add', 'bilibili:danmaku', 'bilibili:superchat'].includes(reason);
}

function scheduleStateRefresh() {
  clearTimeout(stateRefreshTimer);
  stateRefreshTimer = setTimeout(function () {
    loadState();
  }, 80);
}

function computeStateKey(nextState) {
  var queue = nextState.queue || {};
  var rawSettings = nextState.settings || {};
  var style = normalizeQueueStyle(rawSettings.overlayQueueStyle);
  var settings = resolveQueueStyleSettings(rawSettings, style);
  var current = queue.current;
  var waiting = queue.waiting || [];
  var superChats = style === 'identity' ? nextState.superChats || [] : [];
  var identity = settings.overlayQueueStyle !== 'classic';
  function itemKey(item) {
    if (!item) return null;
    return [item.id, item.song_name, item.requester_name || '', Boolean(item.is_pinned), Boolean(item.is_live),
      ...(identity ? [item.requester_guard_level, item.requester_medal_level, item.requester_medal_name] : [])];
  }
  return JSON.stringify([
    itemKey(current),
    waiting.map(itemKey),
    superChats.map(function (item) {
      return (item.price || 0) + '|' + (item.message || '');
    }),
    settings.overlayQueueStyle,
    settings.resourceStyle,
    settings.themePrimary,
    settings.themeAccent,
    settings.themeText,
    settings.themeBackground,
    settings.themeOpacity,
    settings.themeRadius,
    settings.backdropBlur,
    settings.glowIntensity,
    settings.enableGradient,
    settings.gradientEnd,
    settings.overlayFontFamily,
    settings.overlayFontWeight,
    settings.overlaySongColor,
    settings.overlayRequesterColor,
    settings.queueRequestRequesterColor,
    settings.queueRequestSongColor,
    settings.overlayIndexColor,
    settings.illustratedQueueFontFamily,
    settings.illustratedQueueFontWeight,
    settings.illustratedQueueUseCustomTextColor,
    settings.illustratedQueueTextColor,
    settings.queueSongFontSize,
    settings.queueTitleFontSize,
    settings.identityQueueFontSize,
    style === 'identity' && settings.resourceStyle?.preset !== 'moonlit-queue' && settings.identityQueueMedalStyle === 'level-name',
    settings.queueScrollMode,
    settings.queueScrollSpeed,
    settings.identityQueueScrollSpeed,
    settings.overlayShowIndex,
    settings.overlayIndexThreshold,
    settings.overlayTitle,
    settings.overlayLowPowerMode,
    settings.themeFontScale,
    settings.overlayPin1,
    settings.overlayPin2,
    settings.overlayPin3,
    settings.overlayRule1,
    settings.overlayRule2,
    settings.overlayRule3,
    settings.overlayRule4,
    settings.overlayRule5,
    settings.overlayRule6,
    settings.overlayRuleColor1,
    settings.overlayRuleColor2,
    settings.overlayRuleColor3,
    settings.overlayRuleColor4,
    settings.overlayRuleColor5,
    settings.overlayRuleColor6,
    settings.overlayRuleFontSize,
  ]);
}

function render(restartScroll) {
  if (!state) return;
  const scrollState = restartScroll ? null : captureScrollAnimation();
  const rawSettings = state.settings || {};
  const style = normalizeQueueStyle(rawSettings.overlayQueueStyle);
  const settings = resolveQueueStyleSettings(rawSettings, style);
  applyTheme(settings, style);

  const queue = state.queue || {};
  const current = queue.current;
  const waiting = queue.waiting || [];
  const content = document.getElementById('queueContent');

  const illustratedRenderer = ILLUSTRATED_QUEUE_RENDERERS[style];
  if (illustratedRenderer) {
    illustratedRenderer(settings, current, waiting, content);
  } else if (style === 'identity') {
    renderIdentityQueue(settings, current, waiting, content, state.superChats || []);
  } else {
    renderClassicQueue(settings, current, waiting, content);
  }

  syncQueueViewport();
  requestNotice?.relayout();
  scheduleScrollAnimationRestore(scrollState);
}

function syncQueueViewport() {
  const panel = document.querySelector('.overlay-panel');
  const scale = syncQueuePanelViewport(panel, { contentHeight: editingPreview });
  if (editingPreview && panel) {
    const bounds = panel.getBoundingClientRect();
    const size = { width: Math.round(window.innerWidth),
      contentWidth: Math.round(bounds.width + 2 * bounds.left),
      height: Math.ceil(bounds.height + 2 * bounds.top) };
    const key = JSON.stringify(size);
    if (key !== previousSize) {
      previousSize = key;
      previewClient.resize(size);
    }
  }
  return scale;
}

function relayoutQueue() {
  if (!state) return;
  const rawSettings = state.settings || {};
  const style = normalizeQueueStyle(rawSettings.overlayQueueStyle);
  const settings = resolveQueueStyleSettings(rawSettings, style);
  const content = document.getElementById('queueContent');
  const scrollState = captureScrollAnimation();

  if (ILLUSTRATED_QUEUE_STYLES.has(style)) {
    const viewport = content.querySelector(`.${style}-list-window`);
    const list = viewport && viewport.querySelector(`.${style}-list`);
    const rowGap = ILLUSTRATED_QUEUE_ROW_GAPS[style] ?? 8;
    if (viewport && list)
      configureIdentityVerticalScroll(viewport, list, settings, originalQueueRowsHtml(list), rowGap);
  } else if (style === 'identity') {
    const viewport = content.querySelector('.identity-list-window');
    const list = viewport && viewport.querySelector('.identity-list');
    if (viewport && list) configureIdentityVerticalScroll(viewport, list, settings, originalQueueRowsHtml(list), 4);
  } else {
    const viewport = content.querySelector('.classic-list-window');
    const list = viewport && viewport.querySelector('.classic-list');
    if (viewport && list) configureClassicVerticalScroll(viewport, list, settings, originalQueueRowsHtml(list), 5);
  }

  scheduleIdentityContentScroll(content);
  scheduleIdentitySuperChatScroll(content);
  scheduleIdentityRuleScroll(content);
  scheduleScrollAnimationRestore(scrollState);
  syncQueueViewport();
}

export function normalizeQueueStyle(style) {
  return normalizePersistedQueueStyle(style);
}

export function queueStyleChanged(currentState, nextState) {
  if (!currentState || !nextState) return false;
  return (
    normalizeQueueStyle(currentState.settings?.overlayQueueStyle) !==
    normalizeQueueStyle(nextState.settings?.overlayQueueStyle)
  );
}
