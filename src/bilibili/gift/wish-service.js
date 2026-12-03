'use strict';

const { randomUUID } = require('node:crypto');
const { normalizeGiftWishTextRuns } = require('../../../public/js/shared/gift-wish-text.js');
const { shanghaiDayStart, queryError } = require('./history-filters');
const { createGiftWishSession } = require('./wish-session');

const GUARD_WISH_GIFTS = [
  {
    id: 'guard-3',
    name: '舰长',
    giftCategory: 'guard',
    imagePath: '/img/admin/gifts/bilibili-guard-captain.webp',
  },
  {
    id: 'guard-2',
    name: '提督',
    giftCategory: 'guard',
    imagePath: '/img/admin/gifts/bilibili-guard-prefect.webp',
  },
  {
    id: 'guard-1',
    name: '总督',
    giftCategory: 'guard',
    imagePath: '/img/admin/gifts/bilibili-guard-governor.webp',
  },
];
const PERIODS = new Set(['long', 'day', 'session']);
const DISPLAY_STYLES = new Set(['card', 'text', 'circle', 'moonlit', 'ribbon']);
const TEXT_IMAGE_POSITIONS = new Set(['none', 'before', 'after', 'inline']);
const TEXT_IMAGE_FORMATS = new Set(['animated', 'static']);

function createGiftWishService({ store, gifts, catalog, getRoomId, now = Date.now, monotonicNow, readRoom }) {
  const sessions = createGiftWishSession({ store, getRoomId, monotonicNow, readRoom });
  const invalid = (message) => queryError('INVALID_GIFT_WISH', message);

  function scope(viewRevision) {
    const source = gifts.getActiveSource();
    if (!Number.isSafeInteger(source?.sourceId) || source.sourceId < 1 || source.syncState === 'SOURCE_SWITCHING') {
      throw queryError('GIFT_SOURCE_UNAVAILABLE', '礼物来源尚未就绪，请连接主播账号后重试。');
    }
    const revision = gifts.getViewRevision();
    if (viewRevision !== undefined && viewRevision !== revision) {
      throw queryError('GIFT_VIEW_STALE', '礼物来源已变化，请刷新许愿列表后重试。');
    }
    return { source, revision };
  }

  function catalogItems() {
    return [
      ...GUARD_WISH_GIFTS,
      ...(catalog.getGlobalSnapshot?.()?.gifts || []),
      ...(catalog.getSnapshot()?.gifts || []),
    ];
  }

  async function getSnapshot({ includeSession = true } = {}) {
    const { source, revision } = scope();
    let rows = includeSession === false ? store.list(source.sourceId) : null;
    let session = null;
    if (!rows || rows.some(wish => wish.period === 'session')) {
      session = await sessions.get(source.sourceId);
      scope(revision);
      // Wishes may have been edited while the room request was pending.
      rows = store.list(source.sourceId);
    }
    const timestamp = now();
    const asOf = new Date(timestamp).toISOString();
    const day = new Date(timestamp + 8 * 3600000).toISOString().slice(0, 10);
    const todayStart = shanghaiDayStart(day);
    const artwork = catalog.getArtworkResolver?.() || (() => {
      const paths = new Map(catalogItems().map((gift) => [gift.variantId || String(gift.id), gift.imagePath]));
      return (key) => paths.get(key);
    })();
    const requests = [];
    const wishes = rows.map((wish) => {
      let start;
      if (wish.period === 'long') {
        start = wish.created_at;
      } else if (wish.period === 'day') {
        start = todayStart;
      } else {
        start = session.state === 'offline' || session.ended_at ? null : session.started_at;
      }
      const end = wish.period === 'session' ? (session.stale ? session.checked_at : session.as_of) : asOf;
      const countIndex = requests.push({ wish, start, end }) - 1;
      const todayIndex = wish.period === 'day' ? countIndex : requests.push({ wish, start: todayStart, end: asOf }) - 1;
      return { wish, start, countIndex, todayIndex };
    });
    const counts = store.countMany ? store.countMany(source.sourceId, requests)
      : requests.map(({ wish, start, end }) => store.count(source.sourceId, wish, start, end));
    const items = wishes.map(({ wish, start, countIndex, todayIndex }) => {
      const count = counts[countIndex];
      return {
        id: wish.id,
        period: wish.period,
        giftId: wish.gift_id,
        giftName: wish.gift_name,
        giftCategory: wish.gift_category,
        imagePath: artwork(wish.variant_id || wish.gift_id) || wish.image_path,
        target: wish.target,
        label: wish.label,
        displayStyle: wish.display_style,
        textTemplate: wish.text_template,
        textRuns: JSON.parse(wish.text_runs),
        textImagePosition: wish.text_image_position,
        textImageFormat: wish.text_image_format,
        textPendingColor: wish.text_pending_color,
        textReceivedColor: wish.text_received_color,
        createdAt: wish.created_at,
        count,
        todayCount: counts[todayIndex],
        remaining: Math.max(0, wish.target - count),
        completed: count >= wish.target,
        progress: Math.min(100, Math.floor((count * 100) / wish.target)),
        startAt: start || null,
      };
    });
    return {
      viewRevision: revision,
      asOf,
      day,
      partial: source.partial !== false,
      session: session && {
        state: session.state,
        stale: session.stale,
        startedAt: session.started_at || null,
        endedAt: session.ended_at || null,
      },
      guards: GUARD_WISH_GIFTS,
      items,
    };
  }

  function save(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('许愿参数无效。');
    const { source } = scope(input.viewRevision || null);
    if (!Number.isSafeInteger(input.target) || input.target < 1 || input.target > 999999999) {
      throw invalid('目标数量必须是 1–999999999 的整数。');
    }
    if (typeof input.label !== 'string' || [...input.label].length > 40) throw invalid('许愿说明最多 40 个字。');
    const label = input.label.trim();
    if (input.displayStyle !== undefined && !DISPLAY_STYLES.has(input.displayStyle))
      throw invalid('请选择有效的展示样式。');
    if (
      input.textTemplate !== undefined &&
      (typeof input.textTemplate !== 'string' || [...input.textTemplate].length > 240)
    )
      throw invalid('展示文字最多 240 个字。');
    const textTemplate = input.textTemplate?.trim();
    let textRuns;
    if (input.textRuns !== undefined) {
      try { textRuns = normalizeGiftWishTextRuns(input.textRuns, input.textTemplate); }
      catch { throw invalid('文字格式无效，请重新编辑许愿内容。'); }
    } else if (textTemplate !== undefined) textRuns = [];
    if (input.textImagePosition !== undefined && !TEXT_IMAGE_POSITIONS.has(input.textImagePosition))
      throw invalid('请选择有效的礼物图片位置。');
    if (input.textImageFormat !== undefined && !TEXT_IMAGE_FORMATS.has(input.textImageFormat))
      throw invalid('请选择有效的礼物图片格式。');
    for (const key of ['textPendingColor', 'textReceivedColor']) {
      if (input[key] !== undefined && (typeof input[key] !== 'string' || !/^(?:#[\da-f]{6}(?:[\da-f]{2})?)?$/i.test(input[key])))
        throw invalid('文字颜色无效，请用取色器重新选择。');
    }
    const textPendingColor = input.textPendingColor?.toLowerCase();
    const textReceivedColor = input.textReceivedColor?.toLowerCase();
    if (input.id !== undefined) {
      if (
        typeof input.id !== 'string' ||
        !store.update(source.sourceId, input.id, {
          target: input.target,
          label,
          displayStyle: input.displayStyle,
          textTemplate,
          textRuns,
          textImagePosition: input.textImagePosition,
          textImageFormat: input.textImageFormat,
          textPendingColor,
          textReceivedColor,
        })
      )
        throw invalid('这条许愿已不存在，请刷新。');
      return { id: input.id };
    }
    if (!PERIODS.has(input.period)) throw invalid('请选择有效的许愿周期。');
    if (store.list(source.sourceId).length >= 30) throw invalid('最多保留 30 条许愿，请先删除不需要的许愿。');
    const matchesKey = (item) => (item.variantId || String(item.id)) === input.giftKey;
    const gift = GUARD_WISH_GIFTS.find(matchesKey)
      || catalog.getGlobalSnapshot?.()?.gifts?.find(matchesKey)
      || catalog.getSnapshot()?.gifts?.find(matchesKey);
    if (!gift) throw invalid('礼物已不在目录中，请重新选择。');
    if (gift.giftCategory !== 'guard' && !gift.variantId) throw invalid('礼物资料尚未同步，请刷新礼物库后重新选择。');
    const wish = {
      id: randomUUID(),
      period: input.period,
      giftId: String(gift.id),
      variantId: gift.variantId || null,
      giftName: gift.name,
      giftCategory: gift.giftCategory || 'directGift',
      imagePath: gift.imagePath || '',
      target: input.target,
      label,
      displayStyle: input.displayStyle || 'card',
      textTemplate: textTemplate || '',
      textRuns: textRuns || [],
      textImagePosition: input.textImagePosition || 'none',
      textImageFormat: input.textImageFormat || 'animated',
      textPendingColor: textPendingColor || '',
      textReceivedColor: textReceivedColor || '',
      createdAt: new Date(now()).toISOString(),
    };
    store.insert(source.sourceId, wish);
    return { id: wish.id };
  }

  function remove(input) {
    const { source } = scope(input?.viewRevision || null);
    if (typeof input?.id !== 'string' || !store.remove(source.sourceId, input.id))
      throw invalid('这条许愿已不存在，请刷新。');
    return { removed: true };
  }

  return { getSnapshot, save, remove };
}

module.exports = { createGiftWishService, GUARD_WISH_GIFTS };
