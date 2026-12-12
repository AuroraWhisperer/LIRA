'use strict';

const path = require('node:path');
const { loadModuleExports } = require('./frontend-modules');

async function recentGiftCards({ fetch, ...globals } = {}) {
  const list = { innerHTML: '', classList: { toggle() {} }, querySelectorAll: () => [] };
  const [{ giftRecent }, artwork, { eventBus }] = await loadModuleExports([
    path.join(__dirname, '../../public/js/admin/gifts/recent.js'),
    path.join(__dirname, '../../public/js/admin/gifts/artwork-catalog.js'),
    path.join(__dirname, '../../public/js/shared/event-bus.js'),
  ], {
    ...globals,
    AbortController,
    window: { fetch, getComputedStyle: () => ({ gridTemplateColumns: '1fr' }) },
    document: { getElementById: () => list },
  });
  return { list, giftRecent, artwork, eventBus };
}

module.exports = { recentGiftCards };
