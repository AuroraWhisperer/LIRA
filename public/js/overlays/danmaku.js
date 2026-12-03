import { GUARD_LABELS } from '../shared/bilibili-guard-labels.js';
import { normalizeBilibiliAvatarUrl, bilibiliAvatarSource as proxyBilibiliAvatar } from '../shared/bilibili-avatar.js';
import { createDanmakuFeed } from './danmaku-feed.js';
import { isHarborGiftVisible } from './danmaku-harbor.js';
import { initDanmakuPreview } from './danmaku-preview.js';
import { createDanmakuPreviewItems, DANMAKU_PREVIEW_AVATARS, DANMAKU_PREVIEW_WELCOME, DANMAKU_PREVIEW_GIFT_IMAGES } from './danmaku-preview-samples.js';
import { createComponentStyleEffects } from './component-style-effects.js';
import { styleParametersFor } from '../shared/component-style-parameters.js';
import { isSceneComponent, isComponentPreview } from './component-preview-client.js';
import { createSceneDanmakuDisplay } from './scene-danmaku-display.js';
import { createTwitterRoomProfile } from './danmaku-twitter-profile.js';
import { applySpookyColorFallback } from './danmaku-spooky.js';
import { initDanmakuComponentSource } from './danmaku-component-source.js';
import { createOverlaySocket } from './socket-client.js';
import { DANMAKU_STYLE_OPTIONS, isRandomDanmakuStyle, isFloatingDanmakuStyle, supportsDanmakuSuperchat, parseStyleOptions, styleOptionsFor } from '../shared/danmaku-style-options.js';
import { applyStyleOptions } from './danmaku-style-application.js';
import { syncCelestialBackdrop } from './danmaku-celestial-horizontal.js';
import { resolveGiftImageSource } from '../shared/gift-image.js';

('use strict');

const MAX_ITEMS = 50;
const PREVIEW_MESSAGE_MIN_DELAY_MS = Math.round(1600 / 1.3);
const PREVIEW_MESSAGE_MAX_DELAY_MS = Math.round(4400 / 1.3);
const DEFAULT_FULLSCREEN_DURATION_SECONDS = 6;
const OVERLAY_STYLES = new Set(Object.keys(DANMAKU_STYLE_OPTIONS));
const FIXED_STAGE_PADDING = 12;
const RANKED_CONTENT_WIDTH = 600;
const GIFT_CARD_WIDTH = 460;
const MAX_GIFT_SCALE = 1.5;
const params = new URLSearchParams(location.search);
const previewMode = params.get('preview') === '1';
const legacySource = !previewMode && params.get('source') !== 'component';
let previewHistory = null;
if (previewMode) {
  try { previewHistory = window.history.state || {}; } catch { previewHistory = {}; }
}
const previewOptions = previewMode
  ? params.has('styleOptions')
    ? parseStyleOptions(params.get('styleOptions'))
    : previewHistory.danmakuStyleOptions || {}
  : {};

let itemsByKey = new Map();
let socketController = null;
let feed = null;
let feedNeedsRender = true;
let localSocketConnected = false;
let lastLiveStatus = null;
let pendingItems = [];
let renderFrame = null;
let currentOverlayStyle = 'signal';
let currentFullscreenDurationSeconds = DEFAULT_FULLSCREEN_DURATION_SECONDS;
let currentGiftImage = 'theme';
let currentMinGiftAmount = 0;
let currentSpeedPixelsPerSecond = 120;
let currentFloatingDispersion = 50;
let currentSinkingOptions = {};
let currentStargazerOptions = {};
let currentGlowyLayout = 'vertical';
let currentRandomPlacement = {};
let currentRandomExpiration = {};
let effectConfig = {};
let effects;
let legacyConfiguration = null;
const twitterProfile = createTwitterRoomProfile({
  document,
  resolveAvatarUrl: bilibiliAvatarSource,
  loadProfile: loadTwitterRoomProfile,
});
function configureEffects(config) {
  effectConfig = config;
  effects?.update('danmaku', config);
}

function configureLiveFeed(config) {
  const retained = currentOverlayStyle === 'stargazer' && config.style === 'stargazer'
    ? [...feed.getRenderedItems(), ...pendingItems] : [];
  applyConfiguration(config.style, config.fullscreenDurationSeconds, config.styleOptions);
  if (feedNeedsRender) applyItems(retained);
  configureEffects(config);
}

document.addEventListener('DOMContentLoaded', () => {
  effects = isComponentPreview() ? null : createComponentStyleEffects(document);
  syncRankedOverlayScale();
  window.addEventListener('resize', syncRankedOverlayScale);
  if (!previewMode && params.get('source') === 'component') {
    createOverlayFeed(currentOverlayStyle, currentFullscreenDurationSeconds);
    initDanmakuComponentSource({
      configure: configureLiveFeed,
      showWelcomeMessages: () => styleParametersFor(effectConfig).showEntryMessages !== false,
      clear: () => applyItems([]), append: appendItem, remove: removeSuperChats, status: setConnectionState, getStyle: () => currentOverlayStyle,
      room: syncTwitterProfile,
      dispose() {
        window.removeEventListener('resize', syncRankedOverlayScale);
        if (renderFrame !== null) cancelAnimationFrame(renderFrame);
        feed?.destroy();
        effects?.dispose();
        twitterProfile.dispose();
      },
    });
    return;
  }
  if (previewMode) {
    document.body.classList.add('is-preview');
    let previewTimer = null;
    let previewSequence = 0;
    let sampleContentKey = '';
    let playNext;
    const sceneDisplay = createSceneDanmakuDisplay({ clear: () => applyItems([]), append: appendItem, remove: removeSuperChats,
      status: setConnectionState, getStyle: () => currentOverlayStyle, room: syncTwitterProfile, showWelcomeMessages: () => styleParametersFor(effectConfig).showEntryMessages !== false });
    initDanmakuPreview({
      initialStyle: params.get('style'),
      styleOptions: previewOptions,
      duration: params.get('fullscreenDurationSeconds') || previewHistory.danmakuDuration,
      renderConfiguration: configureLiveFeed,
      renderData: sceneDisplay.update,
      renderSamples(style, options, duration, layout, config = { style }, restart = false) {
        effectConfig = config;
        const appearance = styleOptionsFor(style, options, duration);
        const nextContentKey = JSON.stringify([style, appearance.giftImage, appearance.minGiftAmount,
          appearance.scrollDirection,
          styleParametersFor(config).showEntryMessages !== false]);
        if (!restart && playNext && sampleContentKey === nextContentKey) {
          applyConfiguration(style, duration, options);
          configureEffects(config);
          return;
        }
        sampleContentKey = nextContentKey;
        const samples = createDanmakuPreviewItems(style).filter((item) =>
          item.kind !== 'superchat' || supportsDanmakuSuperchat(style));
        if (styleParametersFor(config).showEntryMessages !== false) samples.push({ ...DANMAKU_PREVIEW_WELCOME });
        clearTimeout(previewTimer);
        applyConfiguration(style, duration, options, true);
        configureEffects(config);
        applyItems([]);
        let remainingSamples = [];
        // Introduce each theme's distinctive message forms before the shuffled loop.
        const openingSamples = ['mist', 'dark-moon'].includes(style)
          ? [samples.find((item) => item.id === 'preview-chat-everyday-1'),
            samples.find((item) => item.roomGuardLevel === 3),
            samples.find((item) => item.kind === 'gift' && !item.giftGuardLevel),
            samples.find((item) => item.giftGuardLevel === 3),
            samples.find((item) => item.kind === 'superchat')]
          : style === 'twitter'
          ? [samples.find((item) => !item.kind && !item.emotes),
            samples.find((item) => item.kind === 'gift' && !item.giftGuardLevel),
            samples.find((item) => item.giftGuardLevel === 3),
            samples.find((item) => item.kind === 'superchat')]
          : style === 'prismatic'
          ? [samples.find((item) => Number(item.roomGuardLevel) === 3),
            samples.find((item) => item.id === 'preview-emote'), samples.find((item) => item.kind === 'gift')]
          : style === 'moonlit'
          ? [samples.find((item) => item.kind === 'gift' && !item.giftGuardLevel),
            samples.find((item) => item.giftGuardLevel === 3)] : [];
        playNext = () => {
          if (document.hidden) return;
          // Draw without replacement so every SC tier appears before the next round.
          if (!remainingSamples.length) remainingSamples = [...samples];
          const opening = openingSamples.shift();
          const index = opening ? remainingSamples.indexOf(opening) : Math.floor(Math.random() * remainingSamples.length);
          const [sample] = remainingSamples.splice(index, 1);
          previewSequence += 1;
          appendItem({ ...sample, id: `${sample.id}-${previewSequence}`, timestamp: Date.now() });
          const delay = PREVIEW_MESSAGE_MIN_DELAY_MS
            + Math.floor(Math.random() * (PREVIEW_MESSAGE_MAX_DELAY_MS - PREVIEW_MESSAGE_MIN_DELAY_MS + 1));
          previewTimer = setTimeout(playNext, delay);
        };
        playNext();
      },
    });
    const onVisibilityChange = () => {
      clearTimeout(previewTimer);
      if (!document.hidden) playNext?.();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    const disposePreview = () => {
      clearTimeout(previewTimer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      if (renderFrame !== null) cancelAnimationFrame(renderFrame);
      feed?.destroy();
      feed = null;
      effects?.dispose();
      twitterProfile.dispose();
      window.removeEventListener('pagehide', disposePreview);
      window.removeEventListener('lira:preview-dispose', disposePreview);
    };
    window.addEventListener('pagehide', disposePreview, { once: true });
    window.addEventListener('lira:preview-dispose', disposePreview, { once: true });
    setConnectionState(isSceneComponent() ? '正在连接直播数据' : '模拟直播 · 随机消息', !isSceneComponent());
    return;
  }
  createOverlayFeed(currentOverlayStyle, currentFullscreenDurationSeconds);
  connectSocket();
});

function connectSocket() {
  if (socketController) return;
  socketController = createOverlaySocket({
    topic: 'danmaku',
    snapshot: 'danmaku-events-v1',
    onOpen: () => {
      localSocketConnected = true;
      lastLiveStatus = null;
      applyLiveStatus();
    },
    onClose: () => {
      localSocketConnected = false;
      applyLiveStatus();
    },
    onMessage: (payload) => {
      if (payload.type === 'snapshot' && payload.state) {
        const style = payload.state.settings ? payload.state.settings.danmakuOverlayStyle : '';
        const duration = payload.state.settings ? payload.state.settings.danmakuFullscreenDurationSeconds : '';
        applyConfiguration(style, duration);
        if (Array.isArray(payload.state.danmakuFeed)) applyItems(payload.state.danmakuFeed);
        applyLiveStatus(payload.state.liveStatus);
        return;
      }
      if (payload.type === 'danmaku:message' && payload.item) appendItem(payload.item);
      if (payload.type === 'danmaku:superchat-delete') removeSuperChats(payload.messageIds);
    },
  });
  window.addEventListener('pagehide', disposeSocket, { once: true });
  socketController.start();
}

function disposeSocket() {
  socketController?.dispose();
  socketController = null;
  twitterProfile.dispose();
}

function syncTwitterProfile(expectedRoomId, projectedProfile) {
  if (previewMode && !isSceneComponent()) {
    twitterProfile.showPreview();
    return;
  }
  twitterProfile.update(currentOverlayStyle, expectedRoomId ?? lastLiveStatus?.roomId,
    isSceneComponent() ? projectedProfile ?? null : undefined);
}

async function loadTwitterRoomProfile({ signal }) {
  const token = String(window.__API_TOKEN__ || '');
  const response = await fetch('/api/bilibili/room/profile', {
    headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    credentials: 'omit', cache: 'no-store', signal,
  });
  const payload = await response.json();
  if (!response.ok || !payload?.ok || !payload.data) throw new Error('ROOM_PROFILE_UNAVAILABLE');
  return payload.data;
}

function applyItems(nextItems) {
  let nextByKey = new Map();
  for (const item of Array.isArray(nextItems) ? nextItems : []) {
    const key = itemKey(item);
    if (!nextByKey.has(key)) nextByKey.set(key, item);
  }
  if (nextByKey.size > MAX_ITEMS) nextByKey = new Map([...nextByKey].slice(-MAX_ITEMS));
  const normalizedItems = [...nextByKey.values()];
  if (!feedNeedsRender) {
    // The retained window includes queued increments; keep their frame for a matching snapshot.
    const items = [...itemsByKey.values()];
    if (JSON.stringify(normalizedItems) === JSON.stringify(items)) return;
    if (legacySource && normalizedItems.length > items.length
      && items.every((item, index) => JSON.stringify(item) === JSON.stringify(normalizedItems[index]))) {
      normalizedItems.slice(items.length).forEach(appendItem);
      return;
    }
  }
  if (renderFrame !== null) cancelAnimationFrame(renderFrame);
  pendingItems = [];
  renderFrame = null;
  itemsByKey = nextByKey;
  feed.render(normalizedItems);
  feedNeedsRender = false;
  renderMessageCount();
}

function appendItem(item) {
  const key = itemKey(item);
  if (itemsByKey.has(key)) return;
  if (itemsByKey.size === MAX_ITEMS) itemsByKey.delete(itemsByKey.keys().next().value);
  itemsByKey.set(key, item);
  if (pendingItems.length === MAX_ITEMS) pendingItems.shift();
  pendingItems.push(item);
  if (renderFrame === null) renderFrame = requestAnimationFrame(flushPendingItems);
}

function removeSuperChats(messageIds) {
  if (!Array.isArray(messageIds)) return;
  const deleted = new Set(messageIds);
  const matches = (item) => item.kind === 'superchat' && deleted.has(item.messageId);
  const visibleIds = feed?.getRenderedItems?.().filter(matches).map(item => item.id);
  for (const [key, item] of itemsByKey) {
    if (matches(item)) itemsByKey.delete(key);
  }
  pendingItems = pendingItems.filter((item) => !matches(item));
  if (visibleIds?.length) feed.remove(visibleIds);
  renderMessageCount();
}

function flushPendingItems() {
  const nextItems = pendingItems;
  pendingItems = [];
  renderFrame = null;
  if (feed.appendBatch) feed.appendBatch(nextItems);
  else nextItems.forEach((item) => feed.append(item));
  renderMessageCount();
}

function renderMessageCount() {
  document.getElementById('danmakuMessageCount').textContent = String(itemsByKey.size).padStart(2, '0');
}

function createOverlayFeed(style, durationSeconds) {
  feed?.destroy();
  feedNeedsRender = true;
  const options = {
    style,
    maxItems: MAX_ITEMS,
    get minGiftAmount() { return currentMinGiftAmount; },
    sinkingOptions: currentSinkingOptions,
    offscreenViewports: 0,
    autoScroll: false,
    resolveAvatarUrl: bilibiliAvatarSource,
    resolveEmoteUrl: bilibiliImageSource,
    resolveGiftImageUrl: (value) => {
      if (currentGiftImage !== 'gift') return '';
      if (previewMode && DANMAKU_PREVIEW_GIFT_IMAGES.includes(value)) return value;
      return resolveGiftImageSource(value);
    },
    getGuardLabel: guardLabel,
    showAvatar: !['outline', 'whiteframe', 'starveil', 'glow', 'starlight', 'sketch', 'stardust'].includes(style) && !isFloatingDanmakuStyle(style),
    showGiftTotal: ['mist', 'comic', 'harbor', 'transparent', 'identity', 'whiteframe', 'cream', 'moonlit', 'starlight', 'sketch', 'prismatic', 'snowfox', 'ripploid', 'twitter', 'spooky', 'aurora'].includes(style),
  };
  if (style === 'stargazer') Object.assign(options, {
    flowAxis: currentStargazerOptions.stargazerLayout === 'horizontal' ? 'horizontal' : 'vertical',
    maxItems: currentStargazerOptions.stargazerMaxMessages,
    expireFixedItems: true,
    itemLifetimeMs: currentStargazerOptions.stargazerHideSeconds * 1000,
  });
  if (style === 'glowy') options.flowAxis = currentGlowyLayout;
  if (isFloatingDanmakuStyle(style)) {
    // Floating cards keep independent travel; horizontal bars use the shared ordered feed.
    options.layout = 'floating';
    options.speedPixelsPerSecond = currentSpeedPixelsPerSecond;
    options.floatingDispersion = currentFloatingDispersion;
  }
  if (DANMAKU_STYLE_OPTIONS[style]?.layout === 'horizontal') Object.assign(options, {
    layout: 'horizontal', flowAxis: 'horizontal', maxItems: 15, fitWidth: false,
  });
  if (isRandomDanmakuStyle(style)) {
    options.layout = 'fullscreen-random';
    Object.assign(options, currentRandomPlacement, currentRandomExpiration);
    options.itemLifetimeMs = durationSeconds * 1000;
  }
  feed = createDanmakuFeed(document.getElementById('danmakuFeed'), options);
}

function normalizeFullscreenDuration(value) {
  let duration;
  if (typeof value === 'number') duration = value;
  else if (typeof value === 'string' && /^\d+$/.test(value.trim())) duration = Number(value.trim());
  else return DEFAULT_FULLSCREEN_DURATION_SECONDS;
  return Number.isSafeInteger(duration) && duration >= 2 && duration <= 30
    ? duration
    : DEFAULT_FULLSCREEN_DURATION_SECONDS;
}

function applyConfiguration(styleValue, durationValue, styleOptions = {}, refreshPreview = false) {
  const style = OVERLAY_STYLES.has(styleValue) ? styleValue : 'signal';
  const legacyDuration = normalizeFullscreenDuration(durationValue);
  if (legacySource && !refreshPreview) {
    const configuration = JSON.stringify([style, styleOptionsFor(style, styleOptions, legacyDuration)]);
    if (configuration === legacyConfiguration) return;
    legacyConfiguration = configuration;
  }
  const appearance = applyStyleOptions(document, style, styleOptions, legacyDuration);
  const duration = appearance.durationSeconds ?? legacyDuration;
  const minGiftAmount = appearance.minGiftAmount || 0;
  const changed =
    style !== currentOverlayStyle ||
    (style === 'glowy' && appearance.glowyLayout !== currentGlowyLayout) ||
    (style === 'stargazer' && ['stargazerLayout', 'stargazerMaxMessages', 'stargazerHideSeconds']
      .some(key => appearance[key] !== currentStargazerOptions[key])) ||
    appearance.giftImage !== currentGiftImage;
  if (style === 'harbor' && !changed && !refreshPreview && minGiftAmount !== currentMinGiftAmount) {
    // Recent history includes evicted cards. Refilter only what's on screen or waiting for its frame.
    const visible = item => isHarborGiftVisible(item, minGiftAmount);
    pendingItems = pendingItems.filter(visible);
    feed.remove(feed.getRenderedItems().filter(item => !visible(item)).map(item => item.id));
  }
  currentOverlayStyle = style;
  currentFullscreenDurationSeconds = duration;
  currentGiftImage = appearance.giftImage;
  currentMinGiftAmount = minGiftAmount;
  currentRandomPlacement = { centerBias: appearance.centerBias, dispersion: appearance.dispersion,
    clearCenter: style === 'stardust' && appearance.stardustKeepCenter === 'on' };
  feed?.setRandomPlacement?.(currentRandomPlacement);
  currentRandomExpiration = { itemLifetimeMs: duration * 1000,
    exitAnimation: appearance.exitAnimation, exitDurationMs: appearance.exitDurationMs };
  feed?.setExpirationOptions?.(currentRandomExpiration);
  currentSpeedPixelsPerSecond = appearance.speedPixelsPerSecond || 120;
  currentFloatingDispersion = appearance.floatingDispersion ?? 50;
  currentSinkingOptions = appearance;
  currentStargazerOptions = appearance;
  currentGlowyLayout = appearance.glowyLayout || 'vertical';
  if (style === 'stargazer') feed?.setExpirationOptions?.({ itemLifetimeMs: appearance.stargazerHideSeconds * 1000 });
  if (style === 'sinking') feed?.setSinkingOptions?.(currentSinkingOptions);
  if (isFloatingDanmakuStyle(style)) feed?.setFloatingDispersion?.(currentFloatingDispersion);
  if (isFloatingDanmakuStyle(style)) feed?.setSpeedPixelsPerSecond?.(currentSpeedPixelsPerSecond);
  document.body.dataset.style = style;
  syncCelestialBackdrop(document, style === 'celestial-horizontal');
  if (style === 'spooky') applySpookyColorFallback(document);
  if (!feed || changed || refreshPreview) createOverlayFeed(style, duration);
  else feed.invalidateFit?.();
  if (!isSceneComponent() && params.get('source') !== 'component') syncTwitterProfile();
  syncRankedOverlayScale();
}

function itemKey(item = {}) {
  return String(item.id || `${item.uid || ''}:${item.timestamp || ''}:${item.message || ''}`);
}

function syncRankedOverlayScale() {
  const viewport = previewMode ? document.getElementById('danmakuRegion') : null;
  const width = viewport?.clientWidth || window.innerWidth;
  const scale = calculateRankedOverlayScale(width);
  const giftScale = Math.min(MAX_GIFT_SCALE, Math.max(1, width - FIXED_STAGE_PADDING * 2) / GIFT_CARD_WIDTH);
  document.documentElement.style.setProperty('--ranked-scale', String(scale));
  document.documentElement.style.setProperty('--danmaku-gift-scale', String(giftScale));
  document.documentElement.style.setProperty('--danmaku-superchat-scale', String(giftScale));
}

export function calculateRankedOverlayScale(viewportWidth) {
  const width = Math.max(0, Number(viewportWidth) || 0);
  if (!width) return 1;
  return Math.min(1, Math.max(1, width - FIXED_STAGE_PADDING * 2) / RANKED_CONTENT_WIDTH);
}

function bilibiliAvatarSource(value) {
  if (previewMode && DANMAKU_PREVIEW_AVATARS.includes(value)) return value;
  return normalizeBilibiliAvatarUrl(value);
}

function bilibiliImageSource(value) {
  if (previewMode && value === '/img/overlays/danmaku-previews/dacall.png') return value;
  const source = bilibiliAvatarSource(value);
  if (!source) return '';
  if (isSceneComponent()) return source;
  return proxyBilibiliAvatar(source, window.__API_TOKEN__);
}

function guardLabel(level) {
  return GUARD_LABELS[Number(level)] || '';
}

function setConnectionState(text, connected) {
  const element = document.getElementById('danmakuConnectionState');
  element.textContent = text;
  document.body.classList.toggle('is-connected', connected);
}

function applyLiveStatus(nextStatus) {
  if (nextStatus !== undefined) lastLiveStatus = nextStatus;
  const state = describeDanmakuConnection(lastLiveStatus, localSocketConnected);
  setConnectionState(state.text, state.connected);
  if (!isSceneComponent() && params.get('source') !== 'component') syncTwitterProfile();
}

export function describeDanmakuConnection(liveStatus, localConnected) {
  if (!localConnected) return { text: '连接中断 · 重试中', connected: false };
  if (!liveStatus || typeof liveStatus !== 'object') {
    return { text: '本地服务已连接 · 等待直播状态', connected: false };
  }

  const message = String(liveStatus.message || '').trim();
  if (!liveStatus.enabled) {
    return { text: message || '弹幕监听未启用', connected: false };
  }
  if (!String(liveStatus.roomId || '').trim()) {
    return { text: message || '等待设置直播间', connected: false };
  }
  const connected = Boolean(liveStatus.connected);
  return {
    text: message || (connected ? '弹幕接收中' : '弹幕连接中'),
    connected,
  };
}
