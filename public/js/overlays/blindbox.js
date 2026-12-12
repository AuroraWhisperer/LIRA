// 编写人：AuroraWhisperer
// 盲盒盈亏 overlay — 直播间投屏展示
'use strict';

import { escapeHtml, hexToRgba } from './overlay-utils.js';
import { applyOverlayTheme } from './overlay-theme.js';
import { createOverlaySocket, snapshotReasons } from './socket-client.js';
import { createGiftSourceTracker } from './gift-source.js';
import { startOverlayPages } from './auto-pages.js';
import { isComponentPreview } from './component-preview-client.js';
import { mountSceneExtraClient } from './scene-extra-client.js';
import { SCENE_EXTRA_COMPONENTS } from '../shared/scene-extra-components.js';
import { normalizeBlindboxStyle, usesHeartBoxStats } from '../shared/blindbox-styles.js';
import { renderCastleCard } from '../shared/blindbox-castle-card.js';

let state = null;
let stateRevision = 0;
let statsRevision = 0;
let statsPending = null;
let statsDirty = false;
let statsDisposed = false;
let lastStats = null;
let lastContentKey = null;
let socketController = null;
const giftSourceChanged = createGiftSourceTracker();
let refreshTimer = null;
let stopPages = null;
let initialBlindboxViewportWidth = 0;
let initialBlindboxViewportHeight = 0;
let blindboxViewportResized = false;

// URL 参数解析 — 支持短别名：t=top, w=winners, c=compact, tt=title, s=style
const urlParams = new URLSearchParams(location.search);
const param = (longKey, shortKey) => urlParams.get(longKey) || urlParams.get(shortKey);
const requestedTop = Number.parseInt(param('top', 't') || '3', 10);
let TOP_N = Number.isFinite(requestedTop) ? Math.min(10, Math.max(-1, requestedTop)) : 3;
let SUMMARY_ONLY = TOP_N === 0;
let COMPACT = param('compact', 'c') === '1';
let WINNERS_ONLY = param('winners', 'w') === '1' || urlParams.get('show') === 'winners';
let HEART_BOX_ONLY = param('heartBox', 'hb') === '1';
const CUSTOM_TITLE = (param('title', 'tt') || '').trim();
let HIDE_LOSS = param('hideLoss', 'hl') === '1' || WINNERS_ONLY;
const requestedRefresh = Number.parseInt(param('refresh', 'r'), 10);
const REFRESH_SEC = requestedRefresh > 0 ? Math.max(10, requestedRefresh) : 0;
let NO_SCROLL = param('noScroll', 'ns') !== '0';
let STYLE = normalizeBlindboxStyle(param('style', 's'));

document.addEventListener('DOMContentLoaded', () => {
  const panel = document.querySelector('.blindbox-panel');
  if (isComponentPreview()) {
    const resize = () => {
      const width = SCENE_EXTRA_COMPONENTS.blindbox.size[0];
      const scale = window.innerWidth / width;
      panel.style.width = `${width}px`;
      panel.style.height = 'auto';
      panel.style.maxHeight = `${window.innerHeight / scale}px`;
      panel.style.margin = '0';
      panel.style.transformOrigin = 'top left';
      panel.style.transform = `scale(${scale})`;
    };
    resize();
    window.addEventListener('resize', resize);
    mountSceneExtraClient('blindbox', {
      onConfig(config) {
        state = { settings: config };
        TOP_N = config.top; SUMMARY_ONLY = TOP_N === 0; COMPACT = config.compact;
        WINNERS_ONLY = HIDE_LOSS = config.winnersOnly || config.hideLoss; NO_SCROLL = config.noScroll;
        HEART_BOX_ONLY = config.heartBoxOnly;
        STYLE = normalizeBlindboxStyle(config.blindboxStyle);
        for (const [name, active] of [['compact', COMPACT], ['winners-only', WINNERS_ONLY], ['no-scroll', NO_SCROLL], ['summary-only', SUMMARY_ONLY]]) panel.classList.toggle(name, active);
        if (panel?.dataset) panel.dataset.blindboxStyle = STYLE;
        stopPages?.(); stopPages = NO_SCROLL ? startOverlayPages(panel) : null;
        lastContentKey = null;
        render(lastStats);
      },
      onData(data) { render(data); },
      onDispose() { stopPages?.(); window.removeEventListener('resize', resize); },
    });
    return;
  }
  initialBlindboxViewportWidth = window.innerWidth;
  initialBlindboxViewportHeight = window.innerHeight;
  window.addEventListener('resize', handleBlindboxViewportResize);
  if (COMPACT) panel.classList.add('compact');
  if (WINNERS_ONLY) panel.classList.add('winners-only');
  if (NO_SCROLL) panel.classList.add('no-scroll');
  if (NO_SCROLL) stopPages = startOverlayPages(panel);
  if (SUMMARY_ONLY) panel.classList.add('summary-only');
  if (panel?.dataset) panel.dataset.blindboxStyle = STYLE;

  if (CUSTOM_TITLE) {
    document.getElementById('blindboxTitle').textContent = CUSTOM_TITLE;
  }

  loadStateThenStats();
  connectSocket();
  window.addEventListener('beforeunload', disposeSocket, { once: true });

  scheduleRefresh();
});

function scheduleRefresh() {
  const midnight = new Date();
  midnight.setHours(24, 0, 0, 0);
  const delay = Math.min(midnight.getTime() - Date.now(), REFRESH_SEC ? REFRESH_SEC * 1000 : Infinity);
  refreshTimer = setTimeout(() => {
    loadStats();
    scheduleRefresh();
  }, delay);
}

function handleBlindboxViewportResize() {
  const widthChanged = window.innerWidth !== initialBlindboxViewportWidth;
  const heightChanged = window.innerHeight !== initialBlindboxViewportHeight;
  if (blindboxViewportResized || (!widthChanged && !heightChanged)) return;

  blindboxViewportResized = true;
  document.body.classList.add('blindbox-viewport-resized');
}

async function loadStateThenStats() {
  const revision = ++stateRevision;
  let filtersChanged = false;
  try {
    const response = await fetch('/api/state');
    const payload = await response.json();
    if (payload.ok && revision === stateRevision) {
      state = payload.data;
      giftSourceChanged(state, []);
      filtersChanged = receiveAppearance();
    }
  } catch (error) {
    console.warn('[overlay-blindbox] loadState failed:', error.message || error);
  }
  if (!statsRevision || filtersChanged) await loadStats();
}

function loadStats() {
  if (statsDisposed) return Promise.resolve();
  statsRevision += 1;
  statsDirty = true;
  if (statsPending) return statsPending;
  statsPending = (async () => {
    while (statsDirty && !statsDisposed) {
      statsDirty = false;
      const revision = statsRevision;
      try {
        const query = new URLSearchParams({ top: String(TOP_N), hideLoss: HIDE_LOSS ? '1' : '0' });
        if (usesHeartBoxStats(STYLE, HEART_BOX_ONLY)) query.set('boxName', '心动盲盒');
        const response = await fetch('/api/gifts/blind-box-stats?' + query);
        const payload = await response.json();
        if (revision === statsRevision) {
          if (payload.ok) render(payload.data);
          else if (STYLE === 'castle') render(lastStats, true);
        }
      } catch (error) {
        if (revision === statsRevision && STYLE === 'castle') render(lastStats, true);
        console.warn('[overlay-blindbox] loadStats failed:', error.message || error);
      }
    }
  })().finally(() => { statsPending = null; });
  return statsPending;
}

function connectSocket() {
  if (socketController) return;
  socketController = createOverlaySocket({
    onMessage: (payload) => {
      if (payload.type !== 'snapshot') return;
      const reasons = snapshotReasons(payload);
      const reset = giftSourceChanged(payload.state, reasons) ||
        reasons.some(reason => reason === 'database:clear-gifts' || reason === 'database:clear-all');
      if (reset) lastStats = { perUser: [] };
      let filtersChanged = false;
      if (payload.state) {
        stateRevision += 1;
        state = payload.state;
        filtersChanged = receiveAppearance();
      }
      if (payload.state || reset) render(lastStats);
      // 礼物相关更新时刷新统计数据
      if (reset || filtersChanged || reasons.some(reason =>
        reason?.startsWith('bilibili:gift') || ['gift:source', 'gift:sprint:reset', 'gift:blind-box-viewers', 'connect', 'settings'].includes(reason))) {
        loadStats();
      }
    },
  });
  socketController.start();
}

function disposeSocket() {
  statsDisposed = true;
  statsDirty = false;
  stateRevision += 1;
  statsRevision += 1;
  clearTimeout(refreshTimer);
  stopPages?.();
  stopPages = null;
  window.removeEventListener('resize', handleBlindboxViewportResize);
  socketController?.dispose();
  socketController = null;
}

function receiveAppearance() {
  const previousTop = TOP_N, previousHideLoss = HIDE_LOSS, previousHeartBox = usesHeartBoxStats(STYLE, HEART_BOX_ONLY);
  const settings = state?.settings || {};
  if (param('top', 't') === null && settings.blindboxOverlayTop !== undefined) {
    TOP_N = Math.max(-1, Math.min(10, Number(settings.blindboxOverlayTop)));
    SUMMARY_ONLY = TOP_N === 0;
  }
  if (param('winners', 'w') === null && !urlParams.has('show')) WINNERS_ONLY = settings.blindboxWinnersOnly === 'true';
  if (param('heartBox', 'hb') === null) HEART_BOX_ONLY = settings.blindboxHeartBoxOnly === 'true';
  if (param('compact', 'c') === null) COMPACT = settings.blindboxCompact === 'true';
  if (param('style', 's') === null) STYLE = normalizeBlindboxStyle(settings.blindboxStyle);
  if (param('noScroll', 'ns') === null) {
    const autoPages = settings.blindboxAutoPages !== 'false';
    if (autoPages !== NO_SCROLL) {
      NO_SCROLL = autoPages;
      stopPages?.();
      stopPages = NO_SCROLL ? startOverlayPages(document.querySelector('.blindbox-panel')) : null;
    }
  }
  HIDE_LOSS = param('hideLoss', 'hl') === '1' || WINNERS_ONLY;
  const panel = document.querySelector('.blindbox-panel');
  panel?.classList.toggle('compact', COMPACT);
  panel?.classList.toggle('no-scroll', NO_SCROLL);
  panel?.classList.toggle('winners-only', WINNERS_ONLY);
  panel?.classList.toggle('summary-only', SUMMARY_ONLY);
  if (panel?.dataset) panel.dataset.blindboxStyle = STYLE;
  return previousTop !== TOP_N || previousHideLoss !== HIDE_LOSS || previousHeartBox !== usesHeartBoxStats(STYLE, HEART_BOX_ONLY);
}

function render(stats, failedRead = false) {
  const settings = (state && state.settings) || {};

  // 应用主题
  applyTheme(settings);
  if (STYLE === 'castle') {
    lastStats = stats;
    lastContentKey = null;
    renderCastleCard(document.getElementById('blindboxHeartProgress'), CUSTOM_TITLE ? { ...settings, blindboxCastleTitle: CUSTOM_TITLE } : settings,
      stats?.heartBoxProgress, failedRead || stats?.previewError);
    return;
  }
  renderHeartBoxProgress(settings, stats);

  // 自定义标题（URL 参数优先，其次 settings）
  if (!CUSTOM_TITLE) {
    const title = document.getElementById('blindboxTitle');
    const settingsTitle = String(settings.blindboxOverlayTitle || '').trim();
    title.textContent = settingsTitle || '今日盲盒盈亏';
  }

  if (isComponentPreview() && !stats?.summary) {
    lastStats = stats;
    lastContentKey = null;
    document.getElementById('blindboxSummary').innerHTML = `<div class="blindbox-empty" role="status"><span class="empty-text">${stats?.previewError ? '统计暂时不可用' : '等待统计同步'}</span></div>`;
    document.getElementById('blindboxLeaderboard').innerHTML = '';
    const panel = document.querySelector('.blindbox-panel');
    if (panel?.dataset) { panel.dataset.profitTone = 'flat'; panel.dataset.userCount = '0'; }
    return;
  }
  if (!stats) return;
  lastStats = stats;
  const { summary, perUser } = stats;

  // 过滤和排序
  let users = !SUMMARY_ONLY && Array.isArray(perUser) ? [...perUser] : [];
  if (HIDE_LOSS) {
    users = users.filter((u) => u.totalProfit > 0);
  }
  if (TOP_N > 0) {
    users = users.slice(0, TOP_N);
  }
  const summaryValues = summary || {
    boxCount: 0,
    totalCost: 0,
    totalValue: 0,
    totalProfit: 0,
  };
  const panel = document.querySelector('.blindbox-panel');
  if (panel?.dataset) {
    const boxCount = Number(summaryValues.boxCount) || 0;
    const totalProfit = Number(summaryValues.totalProfit) || 0;
    panel.dataset.blindboxStyle = STYLE;
    panel.dataset.profitTone = boxCount === 0 ? 'flat' : (totalProfit >= 0 ? 'up' : 'down');
    panel.dataset.userCount = String(users.length);
  }
  const failed = isComponentPreview() && stats.previewError;
  const contentKey = JSON.stringify([SUMMARY_ONLY, summary, users, failed]);
  if (contentKey === lastContentKey) return;
  lastContentKey = contentKey;

  // ── 汇总 ──
  const summaryEl = document.getElementById('blindboxSummary');
  if (SUMMARY_ONLY || summaryValues.boxCount > 0) {
    const profitClass = summaryValues.totalProfit >= 0 ? 'profit-up' : 'profit-down';
    const profitSign = summaryValues.totalProfit >= 0 ? '+' : '-';
    summaryEl.innerHTML = `
      <div class="blindbox-summary-meta">
        <span class="summary-boxes"><span class="stat-value">${summaryValues.boxCount}</span> 盒</span>
        <span class="summary-cost">花费 <span class="stat-value">¥${formatMoney(summaryValues.totalCost)}</span></span>
        <span class="summary-value">开出价值 <span class="stat-value">¥${formatMoney(summaryValues.totalValue)}</span></span>
      </div>
      <div class="blindbox-total ${profitClass}" role="group" aria-label="总盈亏">
        <span class="stat-value">${profitSign}¥${formatMoney(Math.abs(summaryValues.totalProfit))}</span>
      </div>
    `;
  } else {
    summaryEl.innerHTML = '';
  }
  if (failed) summaryEl.innerHTML += '<div class="blindbox-empty" role="status"><span class="empty-text">刷新失败，显示上次统计</span></div>';

  // ── 排行榜 ──
  const leaderboard = document.getElementById('blindboxLeaderboard');
  if (SUMMARY_ONLY) {
    leaderboard.innerHTML = '';
    return;
  }

  if (users.length === 0) {
    const emptyText = summaryValues.boxCount > 0
      ? (HIDE_LOSS ? '暂无盈利观众' : '暂无上榜观众')
      : '等待开盒';
    leaderboard.innerHTML = `
      <div class="blindbox-empty">
        <span class="empty-text">${emptyText}</span>
      </div>
    `;
  } else {
    const rows = users
      .map((user, index) => {
        const rank = index + 1;
        const rankClass = rank <= 3 ? `rank-${rank}` : '';
        const profitSign = user.totalProfit >= 0 ? '+' : '-';
        const profitIsUp = user.totalProfit >= 0;
        const isLoss = user.totalProfit < 0;

        return `
        <div class="leaderboard-row ${rankClass}${isLoss ? ' is-loss' : ''}">
          <div class="rank-badge">${rank}</div>
          <div class="user-info">
            <span class="user-name">${escapeHtml(user.userName)}</span>
            <div class="user-result">
              <span class="box-count">${user.boxCount} 盒</span>
              <span class="profit-value ${profitIsUp ? 'is-up' : 'is-down'}">${profitSign}¥${formatMoney(Math.abs(user.totalProfit))}</span>
            </div>
          </div>
        </div>
      `;
      })
      .join('');

    leaderboard.innerHTML = rows;
  }
}

function renderHeartBoxProgress(settings, stats) {
  const progress = document.getElementById('blindboxHeartProgress');
  const parts = [];
  const enabled = key => settings[key] === true || settings[key] === 'true';
  if (HEART_BOX_ONLY) {
    const multiplier = Number(settings.blindboxCastleMultiplier);
    if (Number.isFinite(multiplier) && multiplier > 0) {
      parts.push(`<span class="heart-multiplier">今天 <strong>${multiplier}</strong> 倍堡</span>`);
    }
    const remaining = Number(settings.blindboxCastlesRemaining);
    if (enabled('blindboxShowCastlesRemaining') && Number.isSafeInteger(remaining) && remaining >= 0) {
      parts.push(`<span>还有 <strong>${remaining}</strong> 个堡</span>`);
    }
    const opened = stats?.heartBoxProgress?.openedSinceCastle;
    if (enabled('blindboxShowOpenedSinceCastle') && Number.isSafeInteger(opened) && opened >= 0) {
      parts.push(`<span>已开 <strong>${opened}</strong> 个盲盒</span>`);
    }
  }
  const html = parts.join('');
  if (progress.innerHTML !== html) progress.innerHTML = html;
  progress.hidden = !parts.length;
  const panel = document.querySelector('.blindbox-panel');
  if (panel?.dataset) panel.dataset.hasHeart = String(!progress.hidden);
}

function applyTheme(settings) {
  if (!settings) return;
  const panel = document.querySelector('.blindbox-panel');
  const root = document.documentElement;
  applyOverlayTheme(root, panel, settings);
  if (param('style', 's') === null && settings.blindboxStyle !== undefined) {
    STYLE = normalizeBlindboxStyle(settings.blindboxStyle);
  }
  if (panel?.dataset) panel.dataset.blindboxStyle = STYLE;

  if (STYLE === 'classic') {
    panel.style.backgroundColor = hexToRgba(settings.themeBackground || '#181823', settings.themeOpacity ?? 0.76);
  } else {
    panel.style.backgroundColor = '';
  }
}

// ── 工具函数 ──

function formatMoney(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return '0.00';
  return number.toFixed(2);
}
