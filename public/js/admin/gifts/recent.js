// 编写人：Aurora
// 最近礼物列表及卡片动画资源。
import { escapeHtml } from '../../shared/html-escape.js';
import { formatTime, formatMoney } from '../../shared/display-format.js';
import { GIFT_PLACEHOLDER, setGiftArtworkFallbacks } from '../../shared/gift-image.js';
import { findGiftArtwork, getGuardBadge, getBlindBoxIcon, loadGiftArtworkCatalog } from './artwork-catalog.js';

('use strict');

export const giftRecent = (() => {
  const MAX_RECENT_GIFT_ROWS = 6;
  const HIGH_VALUE_GIFT_MIN_RMB = 1000;
  const GIFT_CARD_MIN_WIDTH = 270;
  const GIFT_CARD_GAP = 8;
  const GIFT_NARROW_BREAKPOINT = 980;
  let recentGiftResizeObserver = null;
  let giftSheenObserver = null;
  let giftSheenMotionQuery = null;
  let giftSheenTimer = null;
  const visibleSheenCards = new Set();
  let sheenList = null;
  let latestRecentGiftItems = [];
  let renderedCount = 0;
  let cachedLayoutColumns = 0;
  let cachedLayoutPredicted = 0;
  let cachedLayoutNarrow = null;
  let visible = true;
  let pending = false;

  function resetLayoutCache() {
    cachedLayoutColumns = 0;
    cachedLayoutPredicted = 0;
    cachedLayoutNarrow = null;
  }

  function predictRecentGiftColumns(width) {
    if (!Number.isFinite(width) || width <= 0) return 0;
    return Math.max(1, Math.floor((width + GIFT_CARD_GAP) / (GIFT_CARD_MIN_WIDTH + GIFT_CARD_GAP)));
  }

  function isSafeInteriorWidth(width, predicted) {
    const stride = GIFT_CARD_MIN_WIDTH + GIFT_CARD_GAP;
    const offset = width + GIFT_CARD_GAP - predicted * stride;
    return (predicted === 1 || offset >= 2) && offset <= stride - 2;
  }

  function visibleGiftCount(list, observedWidth) {
    const narrow = typeof window.innerWidth === 'number' ? window.innerWidth <= GIFT_NARROW_BREAKPOINT : null;
    const predicted = predictRecentGiftColumns(observedWidth);
    if (
      renderedCount > 0 &&
      predicted > 0 &&
      narrow !== null &&
      narrow === cachedLayoutNarrow &&
      cachedLayoutColumns > 0 &&
      cachedLayoutColumns === cachedLayoutPredicted &&
      predicted === cachedLayoutPredicted &&
      isSafeInteriorWidth(observedWidth, predicted)
    ) {
      return Math.min(latestRecentGiftItems.length, cachedLayoutColumns * MAX_RECENT_GIFT_ROWS);
    }
    const columns = window.getComputedStyle(list).gridTemplateColumns.split(/\s+/).filter(Boolean).length || 1;
    if (predicted > 0 && narrow !== null) {
      cachedLayoutColumns = columns;
      cachedLayoutPredicted = predicted;
      cachedLayoutNarrow = narrow;
    } else {
      resetLayoutCache();
    }
    return Math.min(latestRecentGiftItems.length, columns * MAX_RECENT_GIFT_ROWS);
  }

  function syncRecentGiftLayout(list, observedWidth) {
    if (!list || !visible || !latestRecentGiftItems.length) return;
    const count = visibleGiftCount(list, observedWidth);
    if (count === renderedCount) return;
    if (count < renderedCount) {
      while (list.children.length > count) list.lastElementChild.remove();
    } else {
      list.insertAdjacentHTML('beforeend', recentCardsHtml(renderedCount, count));
      for (let i = renderedCount; i < count; i++) setGiftArtworkFallbacks(list.children[i]);
    }
    renderedCount = count;
    observeGiftSheen(list);
  }

  function observeRecentGiftGrid(list) {
    if (recentGiftResizeObserver || !window.ResizeObserver) return;
    recentGiftResizeObserver = new window.ResizeObserver((entries) => {
      const width = entries?.[entries.length - 1]?.contentRect?.width;
      syncRecentGiftLayout(list, width);
    });
    recentGiftResizeObserver.observe(list);
  }

  function syncGiftSheenTimer() {
    if (!visible || document.hidden || giftSheenMotionQuery.matches || visibleSheenCards.size === 0) {
      window.clearTimeout(giftSheenTimer);
      giftSheenTimer = null;
      visibleSheenCards.forEach((card) => card.classList.remove('is-gold-sheening'));
      return;
    }
    if (giftSheenTimer !== null) return;

    giftSheenTimer = window.setTimeout(() => {
      giftSheenTimer = null;
      visibleSheenCards.forEach((card) => card.classList.add('is-gold-sheening'));
      syncGiftSheenTimer();
    }, 3000 + Math.random() * 2000);
  }

  function observeGiftSheen(list) {
    if (!window.IntersectionObserver || !window.matchMedia) return;
    if (!giftSheenObserver) {
      giftSheenMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
      giftSheenObserver = new window.IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (entry.target.isConnected && entry.isIntersecting && entry.intersectionRatio >= 0.01) {
              visibleSheenCards.add(entry.target);
            } else {
              visibleSheenCards.delete(entry.target);
              entry.target.classList.remove('is-gold-sheening');
            }
          }
          syncGiftSheenTimer();
        },
        { threshold: 0.01 },
      );
      document.addEventListener('visibilitychange', syncGiftSheenTimer);
      giftSheenMotionQuery.addEventListener('change', syncGiftSheenTimer);
      sheenList = list;
      list.addEventListener('animationend', onSheenAnimationEnd);
    }

    giftSheenObserver.disconnect();
    visibleSheenCards.clear();
    const cards = list.querySelectorAll('.high-value-gift-card');
    cards.forEach((card) => giftSheenObserver.observe(card));
    if (cards.length === 0) syncGiftSheenTimer();
  }

  // ── 最近礼物列表 ──

  function isSameComboBatch(left, right) {
    if (!left?.is_blind_box || !right?.is_blind_box) return false;
    if (!Number.isFinite(Number(left.id)) || !Number.isFinite(Number(right.id))) return false;
    if (!left.created_at || left.created_at !== right.created_at) return false;
    if (left.uid || right.uid) {
      if (left.uid !== right.uid) return false;
    } else if (!left.user_name || left.user_name !== right.user_name) return false;
    if (left.blind_box_id || right.blind_box_id) return left.blind_box_id === right.blind_box_id;
    return Boolean(left.blind_box_name) && left.blind_box_name === right.blind_box_name;
  }

  function orderRecentComboItems(items) {
    if (!Array.isArray(items) || items.length < 2) return items;
    const ordered = [];
    for (let start = 0; start < items.length; ) {
      let end = start + 1;
      while (end < items.length && isSameComboBatch(items[start], items[end])) end += 1;
      if (end - start > 1) {
        const group = items.slice(start, end).sort((a, b) => Number(a.id) - Number(b.id));
        ordered.push(...group);
      } else {
        ordered.push(items[start]);
      }
      start = end;
    }
    return ordered;
  }

  /**
   * 渲染最近礼物列表
   * @param {Array} items - 礼物列表
   */
  function renderGiftRecentList(items) {
    const list = document.getElementById('giftRecentList');
    if (!list) return;
    pending = !visible;
    latestRecentGiftItems = pending ? items : orderRecentComboItems(items);
    if (pending) return;
    resetLayoutCache();
    if (items.length > 0) void loadGiftArtworkCatalog();
    const isEmpty = items.length === 0;
    list.classList.toggle('is-empty', isEmpty);
    if (isEmpty) {
      renderedCount = 0;
      list.innerHTML = `
        <div class="empty gift-recent-empty">
          <span class="gift-recent-empty-icon" aria-hidden="true">
            <img src="/img/admin/gifts/gift-section-icon.webp?v=20260801-01" alt="">
          </span>
          <strong>暂无礼物记录</strong>
          <span>收到的礼物会显示在这里</span>
        </div>
      `;
      setGiftArtworkFallbacks(list);
      observeGiftSheen(list);
      return;
    }

    renderedCount = visibleGiftCount(list);
    list.innerHTML = recentCardsHtml(0, renderedCount);
    setGiftArtworkFallbacks(list);
    observeGiftSheen(list);
    observeRecentGiftGrid(list);
  }

  function recentCardsHtml(start, end) {
    return latestRecentGiftItems.slice(start, end)
      .map((item) => {
        const sprintPrice = item.sprint_count_price ?? item.total_price;
        const blindProfit = item.blind_profit;
        const giftName = escapeHtml(item.gift_name || '未知礼物');
        const userName = escapeHtml(item.user_name || '观众');
        const guardBadge = getGuardBadge(item);
        const blindBoxIcon = getBlindBoxIcon(item);
        const isHighValueTotal = Number(item.total_price) >= HIGH_VALUE_GIFT_MIN_RMB;
        const highValueGiftArtwork = getHighValueGiftArtwork(item);
        const typeIcon = guardBadge
          ? `<img class="gift-type-icon gift-guard-icon" src="${guardBadge.src}" alt="${guardBadge.name}图标" title="${guardBadge.name}">`
          : blindBoxIcon
            ? `<img class="gift-type-icon gift-blind-box-icon" src="${blindBoxIcon.src}" alt="${escapeHtml(blindBoxIcon.name)}图标" title="${escapeHtml(blindBoxIcon.name)}">`
            : highValueGiftArtwork
              ? `<img class="gift-type-icon gift-high-value-icon" src="${highValueGiftArtwork.src}" alt="${giftName}照片" title="${giftName}">`
              : '';
        let cardClass = 'gift-card';
        let blindLine = '';

        if (typeIcon) cardClass += ' has-type-icon';
        if (guardBadge) cardClass += ` guard-card guard-${guardBadge.level}`;
        if (blindBoxIcon) cardClass += ` blind-box-card ${blindBoxIcon.className}`;
        if (isHighValueTotal && !guardBadge && !blindBoxIcon) cardClass += ' high-value-gift-card';

        if (item.is_blind_box && Number.isFinite(blindProfit)) {
          const profitSign = blindProfit > 0 ? '+' : blindProfit < 0 ? '-' : '';
          const profitClass = blindProfit > 0 ? 'profit-up' : blindProfit < 0 ? 'profit-down' : 'profit-neutral';
          blindLine = `<span class="gift-result">盈亏 <span class="${profitClass}">${profitSign}${formatMoney(Math.abs(Number(blindProfit) || 0))}</span></span>`;
        } else if (item.is_blind_box) {
          blindLine = '<span class="gift-result">盈亏待确认</span>';
        }

        return `<div class="${cardClass}"${blindBoxIcon ? ` data-blind-box-theme="${blindBoxIcon.theme}"` : ''}>
          <div class="gift-card-content">
            <div class="gift-name" title="${giftName}">${giftName} x${Number(item.num || 1)}</div>
            <div class="gift-meta">
              <span class="gift-user" title="${userName}">${userName}</span>
              <span class="gift-time">${formatTime(item.created_at)}</span>
              <span class="gift-amount">计入 ${formatMoney(sprintPrice)}</span>
              ${blindLine}
            </div>
          </div>
          ${typeIcon}
        </div>`;
      })
      .join('');
  }

  function getHighValueGiftArtwork(item) {
    const unitPrice = Number(item?.unit_price);
    if (!Number.isFinite(unitPrice) || unitPrice < HIGH_VALUE_GIFT_MIN_RMB) return null;
    const giftId = String(item?.gift_id ?? '').trim();
    const artworkPath = findGiftArtwork(giftId, item?.gift_name, item?.gift_variant_id);
    return { src: artworkPath || GIFT_PLACEHOLDER };
  }

  function onSheenAnimationEnd(event) {
    if (event.animationName === 'gift-gold-sheen') event.target.classList.remove('is-gold-sheening');
  }

  function refreshArtwork() {
    if (latestRecentGiftItems.length > 0) renderGiftRecentList(latestRecentGiftItems);
  }

  function dispose() {
    recentGiftResizeObserver?.disconnect();
    recentGiftResizeObserver = null;
    giftSheenObserver?.disconnect();
    giftSheenObserver = null;
    if (giftSheenMotionQuery) {
      document.removeEventListener('visibilitychange', syncGiftSheenTimer);
      giftSheenMotionQuery.removeEventListener('change', syncGiftSheenTimer);
      giftSheenMotionQuery = null;
    }
    sheenList?.removeEventListener('animationend', onSheenAnimationEnd);
    sheenList = null;
    window.clearTimeout(giftSheenTimer);
    giftSheenTimer = null;
    visibleSheenCards.clear();
    latestRecentGiftItems = [];
    renderedCount = 0;
    resetLayoutCache();
    pending = false;
    visible = true;
  }

  const module = {
    renderGiftRecentList,
    refreshArtwork,
    setVisible(value) {
      visible = value;
      if (visible) resetLayoutCache();
      if (visible && pending) renderGiftRecentList(latestRecentGiftItems);
      else if (visible && latestRecentGiftItems.length) syncRecentGiftLayout(document.getElementById('giftRecentList'));
      if (giftSheenMotionQuery) syncGiftSheenTimer();
    },
    dispose,
    getHighValueGiftArtwork,
  };

  return module;
})();
