'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { recentGiftCards } = require('../helpers/recent-gift-cards');
const { readServerFixture } = require('../../scripts/verify-server-contract');
const heartBox = readServerFixture('test/fixtures/heart-blind-box-events.json');

test('heart-box output cards require source identity evidence for artwork and preserve signed profit', async () => {
  const gifts = [heartBox.box, ...heartBox.outputs].map(({ id, name }) => ({
    id, name, imagePath: `/overtime-gift-images/${id}.webp`,
  }));
  const { list, giftRecent: recent, artwork } = await recentGiftCards({
    fetch: async () => Response.json({ ok: true, data: { gifts } }),
  });
  await artwork.loadGiftArtworkCatalog();
  for (const name of [heartBox.box.name, '']) {
    for (const item of heartBox.outputs) {
      const row = {
        gift_id: item.id,
        gift_name: item.name,
        num: 1,
        is_blind_box: true,
        blind_box_id: heartBox.box.id,
        blind_box_name: name,
        total_price: item.rmb,
        blind_box_price: heartBox.box.rmb,
        blind_profit: item.profit,
      };
      recent.renderGiftRecentList([row]);
      assert.match(
        list.innerHTML,
        name ? /src="\/overtime-gift-images\/32251.webp"/ : /src="\/img\/gift-placeholder.png"/,
      );
      assert.ok(!list.innerHTML.includes(`/overtime-gift-images/${item.id}.webp`));
      assert.match(list.innerHTML, item.profit < 0 ? /-¥6\.00/ : /\+¥1\.00/);
    }
  }
  recent.renderGiftRecentList([
    {
      gift_id: '32126',
      gift_name: '棉花糖',
      num: 1,
      is_blind_box: true,
      blind_box_id: heartBox.box.id,
      blind_box_name: heartBox.box.name,
      total_price: 9,
      blind_box_price: null,
      blind_profit: null,
    },
  ]);
  assert.match(list.innerHTML, /盈亏待确认/);
  assert.doesNotMatch(list.innerHTML, /profit-neutral.*¥0\.00/);
});
