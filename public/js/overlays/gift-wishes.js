import { applyGiftWishAppearance, renderGiftWishCards, WISH_PERIODS } from '../shared/gift-wish-card.js';
import { createGiftWishFeed } from '../shared/gift-wish-client.js';
import { readSceneAppearanceSettings } from '../shared/scene-appearance-settings-reader.js';
import { createOverlaySocket } from './socket-client.js';
import { mountSceneExtraClient } from './scene-extra-client.js';

const query = new URLSearchParams(location.search);
const urlPeriod = query.get('period');
const fixedPeriod = urlPeriod === 'all' || Object.hasOwn(WISH_PERIODS, urlPeriod) ? urlPeriod : null;
const preview = query.get('preview') === '1';
const stage = document.getElementById('giftWishStage');
const status = document.getElementById('giftWishOverlayStatus');
document.body.classList.toggle('wish-preview', preview);
let announcedRevision;
let signature = '';
let appearance;
let sourceData;
let sourceError = '';
const sourcePeriod = () => fixedPeriod || appearance?.period || 'all';
let includeSession = preview && sourcePeriod() === 'session';

function renderList(wishes, config) {
  const { period = 'all', showCompleted = true, limit, gap, displayStyle } = config;
  const items = wishes.filter(wish => (period === 'all' || wish.period === period) && (showCompleted || !wish.completed))
    .slice(0, limit)
    .map(wish => applyGiftWishAppearance(wish, config, displayStyle));
  stage.style.gap = gap === undefined ? '' : `${gap}px`;
  const next = JSON.stringify(items);
  if (signature !== next) {
    renderGiftWishCards(stage, items);
    signature = next;
  }
  return items;
}

function renderSource() {
  const period = sourcePeriod();
  const periodName = WISH_PERIODS[period] || '礼物许愿';
  document.title = `${periodName} · LIRA`;
  if (!sourceData || !appearance) return;
  const items = renderList(sourceData.items, { ...appearance, period, displayStyle: 'original' });
  const messages = [];
  if (!items.length) messages.push(sourceData.items.length ? '当前展示条件下没有许愿。' : `还没有${periodName}，请在礼物姬中添加。`);
  if (sourceData.partial) messages.push('正在同步已捕获的礼物，进度可能尚未完整。');
  const showSessionStatus = preview && (period === 'session' || items.some(wish => wish.period === 'session'));
  if (showSessionStatus && sourceData.session?.stale) messages.push('开播状态暂未确认，已暂停本场计数。');
  if (showSessionStatus && sourceData.session?.state === 'offline') messages.push('还未开播，等待本场心愿开始。');
  status.textContent = sourceError || messages.join(' ');
  status.hidden = !preview || !status.textContent;
}

const feed = createGiftWishFeed({
  includeSession,
  needsAppearance: () => !appearance,
  onData(data) {
    if (announcedRevision !== undefined && data.viewRevision !== announcedRevision) { clear(); return; }
    if (!appearance && data.settings) appearance = readSceneAppearanceSettings('gift-wishes', data.settings);
    sourceData = data;
    sourceError = '';
    renderSource();
    syncSessionRequest();
  },
  onError(error) {
    if (['GIFT_SOURCE_UNAVAILABLE', 'GIFT_VIEW_STALE'].includes(error.code)) clear();
    sourceError = error.message;
    status.textContent = sourceError;
    status.hidden = !preview;
  },
});
function clear() {
  sourceData = null;
  sourceError = '';
  stage.replaceChildren();
  status.hidden = true;
  signature = '';
}
function syncSessionRequest() {
  const next = preview && sourcePeriod() === 'session';
  if (includeSession === next) return false;
  includeSession = next;
  feed.setIncludeSession(next);
  return true;
}
const socket = createOverlaySocket({
  onMessage(message) {
    if (message.type !== 'snapshot') return;
    const settings = message.state?.settings;
    const nextRevision = message.state?.gifts?.viewRevision;
    const previousRevision = announcedRevision !== undefined ? announcedRevision : sourceData?.viewRevision;
    const sourceChanged = nextRevision !== undefined && previousRevision !== undefined && nextRevision !== previousRevision;
    if (nextRevision !== undefined) announcedRevision = nextRevision;
    if (sourceChanged) clear();
    if (settings) {
      const next = readSceneAppearanceSettings('gift-wishes', settings);
      if (JSON.stringify(appearance) !== JSON.stringify(next)) {
        appearance = next;
        renderSource();
      }
    }
    if (!syncSessionRequest() && (sourceChanged || message.reason === 'gift:wishes' || message.reasons?.includes('gift:wishes'))) feed.refresh();
  },
  onWorkspaceEnd() { feed.stop(); },
});
let componentConfig;
let componentData;
let contentObserver;
function renderComponent() {
  if (!componentConfig) return;
  renderList(componentData?.items || [], componentConfig);
  status.textContent = componentData?.preview ? componentData.message || '' : '';
  status.hidden = !status.textContent;
}
const component = mountSceneExtraClient('gift-wishes', {
  onConfig(config) { componentConfig = config; renderComponent(); },
  onData(data) { componentData = data; renderComponent(); },
  onDispose() { contentObserver?.disconnect(); },
});
if (component) {
  contentObserver = new ResizeObserver(() => {
    if (!stage.children.length) return;
    component.resize({ width: Math.round(innerWidth), height: Math.ceil(stage.getBoundingClientRect().height) });
  });
  contentObserver.observe(stage);
}
if (!component) { renderSource(); feed.start(); socket.start(); }
window.addEventListener('pagehide', () => {
  feed.stop();
  socket.dispose();
});
