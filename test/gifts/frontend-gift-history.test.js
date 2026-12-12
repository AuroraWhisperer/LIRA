'use strict';

const assert = require('node:assert/strict');

const path = require('node:path');
const test = require('node:test');
const { loadModuleExports } = require('../helpers/frontend-modules');
const { createGiftHistoryFixture } = require('../helpers/gift-history-fixture');

const ROOT_DIR = path.join(__dirname, '../..');

test('gift history encodes opaque cursors and amount filters without accepting source selectors', async () => {
  const modulePath = path.join(ROOT_DIR, 'public', 'js', 'admin', 'gifts', 'history.js');
  const ledger = await loadModuleExports(modulePath, {
    document: {},
    location: {},
    URLSearchParams,
  });

  const params = options => new URL(ledger.buildGiftHistoryUrl(options), 'http://localhost').searchParams;
  const page = params({ cursor: 'opaque/+ token', limit: 50, sourceId: 'private-source', source_id: 'private-source',
    filters: { amountAbove: '10.01' } });
  assert.equal(page.get('cursor'), 'opaque/+ token');
  assert.equal(page.get('limit'), '50');
  assert.equal(page.get('amountAbove'), '10.01');
  assert.equal(page.has('sourceId') || page.has('source_id'), false);
  assert.equal(params({ filters: { amountAbove: 0 } }).get('amountAbove'), '0');
  assert.equal(params({ filters: { amountAbove: '' } }).has('amountAbove'), false);
});

test('gift history distinguishes incomplete live sync from current, offline and failed states', async () => {
  const { describeGiftSyncStatus } = await loadModuleExports(path.join(ROOT_DIR, 'public/js/admin/gifts/history-view.js'));
  assert.equal(describeGiftSyncStatus('LIVE', false).state, 'live');
  assert.equal(describeGiftSyncStatus('LIVE', true).state, 'partial');
  assert.equal(describeGiftSyncStatus('LEGACY_PARTIAL', true).state, 'partial');
  assert.equal(describeGiftSyncStatus('OFFLINE', true).state, 'offline');
  assert.equal(describeGiftSyncStatus('ERROR', true).state, 'error');
});

test('gift history headers sort from page one with click and keyboard input', async () => {
  const headers = ['created_at', 'gift_name', 'price'].map(sort => ({
    dataset: { sort }, handlers: {},
    addEventListener(type, handler) { this.handlers[type] = handler; },
  }));
  const ui = await createGiftHistoryFixture({ headers });
  const params = () => new URL(ui.requests.at(-1).url, 'http://localhost').searchParams;
  const data = { items: [], total: 2, totalPages: 2, syncState: 'LIVE', partial: false };
  ui.open();
  await ui.reply({ ok: true, data: { ...data, hasMore: true, nextCursor: 'second' } });
  ui.click('giftHistoryNext');
  assert.equal(params().get('cursor'), 'second');
  await ui.reply({ ok: true, data });
  for (const [header, directions] of [[headers[1], ['asc', 'desc', null]], [headers[0], ['asc', null]]]) {
    for (const direction of directions) {
      header.handlers.click();
      assert.equal(params().has('cursor'), false);
      assert.equal(params().get('sortField'), direction ? header.dataset.sort : null);
      assert.equal(params().get('sortDirection'), direction);
      await ui.reply({ ok: true, data });
    }
  }
  headers[2].handlers.keydown({ key: 'Enter', preventDefault() {} });
  assert.equal(params().get('sortField'), 'price');
  assert.equal(params().get('sortDirection'), 'asc');
  await ui.reply({ ok: true, data });
});

test('loadGiftHistory requests one history page and renders canonical escaped rows', async () => {
  const requests = [];
  const { ledger, elements } = await createGiftHistoryFixture({
    fetch: async (url) => {
      requests.push(url);
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            ok: true,
            data: {
              items: [
                {
                  eventId: 'event-escaped',
                  sourceId: 'private-source',
                  gift: {
                    source_id: 'private-source',
                    createdAt: '2025-01-02T03:04:05.000Z',
                    giftName: '<script>alert("gift")</script>',
                    num: 2,
                    totalPrice: 12.56,
                    userName: 'Alice & <img src=x>',
                    isBlindBox: true,
                    blindProfit: -3.56,
                    blindBoxName: 'Box <one>',
                  },
                },
                {
                  eventId: 'event-unknown-cost',
                  gift: {
                    createdAt: '2025-01-03T03:04:05.000Z',
                    giftName: '心动盲盒',
                    num: 1,
                    totalPrice: 0,
                    userName: 'Bob',
                    isBlindBox: true,
                    blindProfit: null,
                  },
                },
              ],
              nextCursor: 'next-page-token',
              hasMore: true,
              total: 52,
              totalPages: 2,
              syncState: 'LIVE',
              partial: false,
              syncedAt: '2025-01-03T04:05:06.000Z',
            },
          }),
      };
    },
  });

  await ledger.loadGiftHistory();

  assert.deepEqual(requests, ['/api/gifts/history?range=all&limit=100']);
  const body = elements.get('giftHistoryBody').innerHTML;
  assert.doesNotMatch(body, /private-source/);
  assert.match(body, /&lt;script&gt;alert\(&quot;gift&quot;\)&lt;\/script&gt;/);
  assert.match(body, /Alice &amp; &lt;img src=x&gt;/);
  assert.doesNotMatch(body, /<script>alert\("gift"\)<\/script>/);
  assert.match(body, /盲盒 -¥3\.56/);
  assert.match(body, /Box &lt;one&gt;/);
  assert.match(body, /盲盒 成本未知/);
  assert.equal(elements.get('giftHistoryNext').disabled, false);
});

test('gift history keeps cursor navigation, ignores responses after close, and reloads on reopen', async () => {
  const ui = await createGiftHistoryFixture();
  const { elements, requests, click } = ui;
  const finishRequest = (data) => ui.reply({ ok: true, data });
  const firstPage = {
    items: [{ eventId: 'first', gift: { giftName: '测试礼物' } }],
    hasMore: true,
    nextCursor: 'page-2',
    total: 2,
    totalPages: 2,
    syncState: 'LIVE',
    partial: false,
  };

  click('giftHistoryOpenBtn');
  await finishRequest(firstPage);
  assert.match(elements.get('giftHistoryBody').innerHTML, /测试礼物/);
  click('giftHistoryNext');
  await finishRequest({
    items: [{ eventId: 'second', gift: { giftName: '另一礼物' } }],
    total: 2,
    totalPages: 2,
    syncState: 'OFFLINE',
    partial: true,
  });
  assert.equal(requests.at(-1).url, '/api/gifts/history?range=all&limit=100&cursor=page-2');
  click('giftHistoryPrev');
  await finishRequest(firstPage);
  assert.equal(requests.at(-1).url, '/api/gifts/history?range=all&limit=100');

  click('giftHistoryNext');
  const countBeforeClose = requests.length;
  click('giftHistoryClose');
  const bodyBeforeResponse = elements.get('giftHistoryBody').innerHTML;
  await finishRequest(firstPage);
  assert.equal(requests.length, countBeforeClose);
  assert.equal(elements.get('giftHistoryBody').innerHTML, bodyBeforeResponse);
  assert.doesNotMatch(elements.get('giftHistoryBody').innerHTML, /测试礼物/);

  click('giftHistoryOpenBtn');
  await finishRequest(firstPage);
  assert.equal(requests.at(-1).url, '/api/gifts/history?range=all&limit=100');
  assert.match(elements.get('giftHistoryBody').innerHTML, /测试礼物/);
});
