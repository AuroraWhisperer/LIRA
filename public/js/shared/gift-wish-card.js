import { setGiftArtwork } from './gift-image.js';
import { mountMoonlitGiftWish, updateMoonlitGiftWish } from './gift-wish-moonlit.js';
import { mountRibbonGiftWish, updateRibbonGiftWish } from './gift-wish-ribbon.js';
import { GIFT_WISH_RIBBON_FIELDS } from './gift-wish-ribbon-appearance.js';
import { applyTextStyle } from './text-style.js';
import { WISH_TEXT_DEFAULTS } from './gift-wish-text.js';

export const WISH_PERIODS = {
  long: '长效许愿',
  day: '本日许愿',
  session: '本场直播许愿',
};
export const DEFAULT_WISH_TEXT = '许愿{礼物}（{已收}/{目标}）';
export const DEFAULT_WISH_TEXT_COLORS = { pending: '#3b6ea8', received: '#21815c' };

export function applyGiftWishAppearance(wish, config, style = 'original') {
  const displayStyle = style === 'original' ? wish.displayStyle : style;
  if (displayStyle !== 'ribbon') return displayStyle === wish.displayStyle ? wish : { ...wish, displayStyle };
  const result = { ...wish, displayStyle };
  for (const key of Object.keys(GIFT_WISH_RIBBON_FIELDS)) {
    if (config[key] !== undefined) result[key] = config[key];
  }
  return result;
}

export function getGiftWishTextTemplate(wish) {
  const template = wish.textTemplate?.trim() || DEFAULT_WISH_TEXT;
  if (template.includes('{图片}')) return template;
  // Keep saved image positions readable until the editor saves explicit image tokens.
  if (wish.textImagePosition === 'after') return `${template}{图片}`;
  if (wish.textImagePosition === 'inline' && template.includes('{礼物}'))
    return template.replace('{礼物}', '{图片}{礼物}');
  if (wish.textImagePosition === 'before' || wish.textImagePosition === 'inline') return `{图片}${template}`;
  return template;
}

export function getGiftWishTextRuns(wish) {
  const template = getGiftWishTextTemplate(wish);
  if (!wish.textRuns?.length) return [{ text: template }];
  const content = wish.textRuns.map(run => run.text).join('');
  if (content === template) return wish.textRuns;
  if (template === `{图片}${content}`) return [{ text: '{图片}' }, ...wish.textRuns];
  if (template === `${content}{图片}`) return [...wish.textRuns, { text: '{图片}' }];
  if (template === content.replace('{礼物}', '{图片}{礼物}')) {
    let inserted = false;
    return wish.textRuns.map(run => {
      if (inserted || !run.text.includes('{礼物}')) return run;
      inserted = true;
      return { ...run, text: run.text.replace('{礼物}', '{图片}{礼物}') };
    });
  }
  return [{ text: template }];
}

export function formatGiftWishText(wish, template = wish.textTemplate?.trim() || DEFAULT_WISH_TEXT) {
  const values = { 礼物: wish.giftName, 已收: wish.count, 目标: wish.target };
  return template.replace(/\{(礼物|已收|目标)\}/g, (_match, key) =>
    String(values[key]),
  );
}

export function createGiftWishCard(wish, documentRef = document) {
  const element = (tag, className, text) => {
    const node = documentRef.createElement(tag);
    node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const card = element('article', `wish-card${wish.completed ? ' is-complete' : ''}`);
  card.dataset.wishId = wish.id;
  card.setAttribute('aria-label', [WISH_PERIODS[wish.period], wish.giftName].filter(Boolean).join(' · '));
  if (wish.displayStyle === 'moonlit') return mountMoonlitGiftWish(card, wish, documentRef);
  if (wish.displayStyle === 'ribbon') return mountRibbonGiftWish(card, wish, documentRef);
  if (wish.displayStyle === 'text') {
    card.classList.add('wish-card--text');
    card.classList.toggle('is-received-today', wish.todayCount > 0);
    card.style.setProperty('--wish-ink', wish.todayCount > 0
      ? wish.textReceivedColor || DEFAULT_WISH_TEXT_COLORS.received
      : wish.textPendingColor || DEFAULT_WISH_TEXT_COLORS.pending);
    const text = element('p', 'wish-card-text');
    const runs = getGiftWishTextRuns(wish);
    for (const run of runs) {
      const span = Object.keys(run).length > 1 ? element('span', 'wish-card-text-run') : text;
      if (span !== text) applyTextStyle(span, run, WISH_TEXT_DEFAULTS);
      const parts = run.text.split('{图片}');
      parts.forEach((part, index) => {
        if (index > 0) {
          const image = element('img', 'wish-card-text-image');
          image.alt = '';
          setGiftArtwork(image, wish.imagePath, { format: wish.textImageFormat });
          span.append(image);
        }
        if (part) span.append(documentRef.createTextNode(formatGiftWishText(wish, part)));
      });
      if (span !== text) text.append(span);
    }
    card.append(text);
    return card;
  }
  const image = element('img', 'wish-card-image');
  image.alt = wish.giftName;
  setGiftArtwork(image, wish.imagePath);
  const progress = element('div', 'wish-card-progress');
  const total = element('div', 'wish-card-total');
  total.append(
    element('strong', 'wish-card-count', String(wish.count)),
    element('span', 'wish-card-target', wish.displayStyle === 'circle' ? `/${wish.target}` : ` / ${wish.target}`),
  );
  const track = wish.displayStyle === 'circle' ? total : element('div', 'wish-card-track');
  track.setAttribute('role', 'progressbar');
  track.setAttribute('aria-label', `${wish.giftName}收集进度`);
  track.setAttribute('aria-valuemin', '0');
  track.setAttribute('aria-valuemax', String(wish.target));
  track.setAttribute('aria-valuenow', String(Math.min(wish.count, wish.target)));
  track.setAttribute('aria-valuetext', `已收集 ${wish.count} 个，目标 ${wish.target} 个`);
  if (wish.displayStyle === 'circle') {
    card.classList.add('wish-card--circle');
    const frame = element('div', 'wish-card-circle');
    frame.append(image);
    card.append(frame, total);
    return card;
  }
  card.classList.add('wish-card--bar');
  const fill = element('div', 'wish-card-fill');
  fill.style.transform = `scaleX(${wish.progress / 100})`;
  track.append(fill);
  progress.append(total, track);
  card.append(image, progress);
  return card;
}

export function renderGiftWishCards(root, wishes) {
  const previous = new Map([...root.children].map(card => [card.dataset.wishId, card]));
  const retained = new Set();
  wishes.forEach((wish, index) => {
    let card = previous.get(wish.id);
    if (wish.displayStyle === 'moonlit' && card?.classList.contains('wish-card--moonlit')) {
      updateMoonlitGiftWish(card, wish);
    } else if (wish.displayStyle === 'ribbon' && card?.classList.contains('wish-card--ribbon')) {
      updateRibbonGiftWish(card, wish);
    } else card = createGiftWishCard(wish, root.ownerDocument);
    retained.add(card);
    // Keep animated cards attached so progress transitions and decorations continue.
    if (root.children[index] !== card) root.insertBefore(card, root.children[index] || null);
  });
  for (const card of [...root.children]) if (!retained.has(card)) card.remove();
}
