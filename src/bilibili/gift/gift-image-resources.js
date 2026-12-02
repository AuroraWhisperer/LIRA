'use strict';

const { parseAllowedBilibiliImageUrl } = require('./remote-gift-image-cache');

const MAX_RESOURCES = 512;
const RETRY_DELAY_MS = 30_000;

// Source URLs already identify the settled artwork; never guess by gift name or ID.
function createGiftImageResources({ imageCache, getCatalog, getRevision, now = Date.now }) {
  const resources = new Map();
  let catalogIndex;
  let stopped = false;

  function resolveSource(source) {
    if (stopped) return '';
    const parsed = parseAllowedBilibiliImageUrl(source);
    if (!parsed) return '';
    const revision = getRevision?.();
    if (!catalogIndex || revision === undefined || catalogIndex.revision !== revision) {
      const gifts = new Map();
      for (const gift of getCatalog()?.gifts || []) {
        const url = parseAllowedBilibiliImageUrl(gift.sourceUrl)?.href;
        if (!url) continue;
        if (gifts.has(url)) gifts.get(url).unique = false;
        else gifts.set(url, { gift, unique: true });
      }
      catalogIndex = { revision, gifts };
    }
    const match = catalogIndex.gifts.get(parsed.href);
    const gift = match?.gift;
    const load = match?.unique ? () => imageCache.cacheGiftImage(gift) : () => imageCache.cacheSourceImage(parsed.href, gift);
    return register(imageCache.getSourceImagePath(parsed.href, gift), load, match?.unique === true);
  }

  function resolveGift(gift) {
    if (stopped) return '';
    return register(imageCache.getPrimaryGiftImagePath(gift), () => imageCache.cacheGiftImage(gift));
  }

  function register(imagePath, load, allowLastGood) {
    if (!imagePath) return '';
    const entry = resources.get(imagePath) || { allowLastGood: false, retryAt: 0, fallback: '' };
    entry.load = load;
    // Only a unique source may redirect a shared HTTP path to an older image.
    if (allowLastGood !== undefined) entry.allowLastGood = allowLastGood;
    if (!entry.allowLastGood && entry.fallback !== imagePath) entry.fallback = '';
    resources.delete(imagePath);
    resources.set(imagePath, entry);
    if (resources.size > MAX_RESOURCES) resources.delete(resources.keys().next().value);
    return imagePath;
  }

  async function ensureImage(imagePath) {
    const entry = resources.get(imagePath);
    if (stopped || !entry) return '';
    if (entry.pending) return entry.pending;
    if (entry.retryAt > now()) return entry.fallback;
    entry.pending = entry.load().catch(() => '').then(result => {
      // Several variants may share today's source but have different last-good images.
      if (!entry.allowLastGood && result !== imagePath) result = '';
      entry.retryAt = result === imagePath ? 0 : now() + RETRY_DELAY_MS;
      entry.fallback = result;
      return result;
    }).finally(() => { entry.pending = null; });
    return entry.pending;
  }

  return { resolveSource, resolveGift, ensureImage, dispose() { stopped = true; resources.clear(); catalogIndex = null; } };
}

module.exports = { createGiftImageResources };
