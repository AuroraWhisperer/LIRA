import { COMPONENT_MEDIA_SOURCE, FRAME_PALETTES } from '../shared/component-media-style.js';
import { normalizeBilibiliAvatarUrl } from '../shared/bilibili-avatar.js';

const PLACEHOLDER = '/img/gift-avatar-placeholder.svg';

function portraitSource(payload, mediaSrc) {
  const url = payload.avatarUrl;
  if (payload.preview && COMPONENT_MEDIA_SOURCE.test(url) && /\.(png|jpg|webp)$/.test(url)
    && url.slice(0, url.lastIndexOf('/')) === mediaSrc.slice(0, mediaSrc.lastIndexOf('/'))) return url;
  // Scene children have no API credential. Use the same allowlisted CDN as the scene gift feed.
  return normalizeBilibiliAvatarUrl(url) || PLACEHOLDER;
}

function renderGift(host, payload, src) {
  const portrait = document.createElement('img');
  portrait.className = 'gift-medallion-portrait';
  portrait.alt = '';
  portrait.referrerPolicy = 'no-referrer';
  portrait.src = portraitSource(payload, src);
  portrait.addEventListener('error', () => { portrait.src = PLACEHOLDER; }, { once: true });
  function label(className, value) {
    const node = document.createElement('span');
    node.className = `gift-medallion-label gift-medallion-${className}`;
    node.textContent = value;
    return node;
  }
  const amount = Number.isSafeInteger(payload.totalPriceCents)
    ? `${(payload.totalPriceCents / 100).toFixed(2)}¥` : '';
  const gift = label('gift', '');
  const name = document.createElement('span');
  name.textContent = payload.giftName || '';
  gift.append(name, ` ×${payload.num || 1}`);
  const price = label('amount', amount);
  host.replaceChildren(portrait, label('sender', payload.userName || ''), gift, price);
}

export function createMedallionCaption(root, media, host) {
  let gift;
  let verse;
  function configure(style) {
    host.style.color = style.textColor;
    host.style.fontSize = `${style.fontSize / style.width * 100}vw`;
    host.style.visibility = style.showText ? '' : 'hidden';
    if (gift && style.showText && !host.firstElementChild) renderGift(host, gift, style.src);
    if (!verse) return;
    const { palette, inscription, inscriptionColor, amountColor } = style.giftCaption;
    host.style.setProperty('--gift-amount-color', amountColor);
    media.style.filter = palette === 'original' ? '' : `hue-rotate(${FRAME_PALETTES[palette].hue}deg)`;
    verse.textContent = inscription;
    verse.style.color = inscriptionColor;
    verse.classList.toggle('is-long', [...inscription].length > 34);
    verse.hidden = !inscription.trim();
  }
  return {
    configure,
    play(style, payload, duration) {
      gift = payload;
      if (style.giftCaption) {
        // Each gift starts its own animation; edits to that gift keep the same node.
        verse = document.createElement('div');
        verse.className = 'gift-medallion-inscription';
        verse.style.animationDuration = `${duration}ms`;
        root.append(verse);
      }
      host.style.setProperty('--caption-duration', `${Math.max(1, duration - style.textDelayMs)}ms`);
      configure(style);
    },
    clear() {
      gift = null;
      host.replaceChildren();
      verse?.remove();
      verse = null;
    },
  };
}
