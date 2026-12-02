'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createScratchDirectory, removeScratchDirectory } = require('../helpers/scratch-directory');
const {
  buildGiftCatalog,
  collectPanelGiftIds,
  createGiftSaleCatalogService,
  expandBlindBoxSaleIds,
  parseGiftConfig,
} = require('../../src/bilibili/gift/sale-catalog');

test('collectPanelGiftIds excludes red-packet and guard purchase actions', () => {
  const ids = collectPanelGiftIds({
    data: {
      room_gift_list: {
        gold_list: [
          { gift_id: 1, upgrade_gift: [{ gift_id: 2 }] },
          { gift_id: 13000 },
          { gift_id: 34637 },
          { gift_id: 34638 },
          { gift_id: 34639 },
        ],
        silver_list: [{ id: 3 }],
      },
      tab_list: [{ list: [{ gift_id: 4, upgrade_gift: [{ gift_id: 5 }] }] }],
      discount_gift_list: { list: [{ gift_id: 6 }] },
    },
  });
  assert.deepEqual(
    [...ids].sort((left, right) => left - right),
    [1, 2, 3, 4, 5, 6],
  );
});

test('parseGiftConfig and buildGiftCatalog keep unknown sale IDs without local artwork', () => {
  const config = parseGiftConfig({
    data: {
      list: [
        {
          id: 101,
          name: '主礼物',
          price: 1000,
          coin_type: 'gold',
          webp: 'https://i0.hdslb.com/a.webp',
        },
        {
          id: 202,
          name: '别名礼物',
          price: 2000,
          coin_type: 'gold',
          webp: 'https://i0.hdslb.com/b.webp',
        },
      ],
    },
  });
  const catalog = buildGiftCatalog(new Set([202, 303, 34637]), config);
  assert.deepEqual(catalog, [
    {
      id: '202',
      name: '别名礼物',
      battery: 20,
      priceRaw: 2000,
      coinType: 'gold',
      bagGift: false,
      rmb: 2,
      imagePath: '',
    },
    {
      id: '303',
      name: '礼物 303',
      battery: 0,
      priceRaw: null,
      coinType: '',
      bagGift: null,
      rmb: 0,
      imagePath: '',
    },
  ]);
});

for (const scenario of [
  {
    name: 'adds outputs only for sale boxes and prefers non-bag duplicate gifts',
    gifts: [
      { id: 10, name: '在售盲盒', price: 5000, bag_gift: 0 },
      { id: 11, name: '重复产物', price: 2000, bag_gift: 1 },
      { id: 12, name: '重复产物', price: 2000, bag_gift: 0 },
      { id: 13, name: '唯一产物', price: 3000, bag_gift: 0 },
      { id: 20, name: '未售盲盒', price: 5000, bag_gift: 0 },
      { id: 21, name: '不应加入', price: 4000, bag_gift: 0 },
    ],
    saleIds: [10],
    boxes: [
      {
        name: '在售盲盒',
        outputs: [
          { name: '重复产物', price: 2 },
          { name: '唯一产物', price: 3 },
        ],
      },
      { name: '未售盲盒', outputs: [{ name: '不应加入', price: 4 }] },
    ],
    expected: [10, 12, 13],
  },
  {
    name: 'distinguishes same-name gifts by configured price',
    gifts: [
      { id: 31134, name: '守护之翼', price: 200000, bag_gift: 1 },
      { id: 35461, name: '羁绊宝盒', price: 33000, bag_gift: 0 },
      { id: 35465, name: '守护之翼', price: 100000, bag_gift: 0 },
    ],
    saleIds: [35461],
    boxes: [{ name: '羁绊宝盒', outputs: [{ name: '守护之翼', price: 100 }] }],
    expected: [35461, 35465],
  },
]) {
  test(`expandBlindBoxSaleIds ${scenario.name}`, () => {
    const config = parseGiftConfig({ data: { list: scenario.gifts } });
    const expanded = expandBlindBoxSaleIds(new Set(scenario.saleIds), config, scenario.boxes);
    assert.deepEqual(
      [...expanded].sort((left, right) => left - right),
      scenario.expected,
    );
  });
}

test('a room without any configured box on sale skips the output index', (t) => {
  const config = parseGiftConfig({ data: { list: [{ id: 1, name: '普通礼物' }, { id: 2, name: '盲盒' }] } });
  const scan = t.mock.method(config, 'values');
  const expanded = expandBlindBoxSaleIds(new Set([1]), config, [{ name: '盲盒', outputs: ['奖品'] }]);
  assert.deepEqual([...expanded], [1]);
  assert.equal(scan.mock.callCount(), 0);
});

test('a priced blind-box output cannot admit a cheaper namesake ahead of official variant expansion', () => {
  const { mergeRoomCatalog } = require('../../src/bilibili/gift/hybrid-catalog');
  const { giftVariantId } = require('../../src/shared/gift-identity');
  const config = parseGiftConfig({ data: { list: ['盒', 'B', 'C'].map((name, i) =>
    ({ id: 100 + i, name, price: 1000, coin_type: 'gold' })) } });
  const gifts = buildGiftCatalog(new Set(config.keys()), config).map(gift => ({ ...gift, variantId: giftVariantId(gift) }));
  const official = { schemaVersion: 3, gifts, variantBlindBoxes: [{ variantId: gifts[0].variantId, outputVariantIds: [gifts[2].variantId] }] };
  const v2Only = [{ giftId: '100', name: '盒', price: 1, outputs: [{ giftId: '101', name: 'B', price: 9 }] }];
  assert.deepEqual(mergeRoomCatalog({ gifts: [gifts[0]] }, official, v2Only).gifts.map(g => g.name), ['盒', 'C']);
  const expanded = outputs => {
    const ids = expandBlindBoxSaleIds(new Set([100]), config, [{ name: '盒', outputs }]);
    return mergeRoomCatalog({ gifts: buildGiftCatalog(ids, config) }, official).gifts.map(g => g.name);
  };
  assert.deepEqual(expanded([]), ['盒', 'C']);
  assert.deepEqual(expanded([{ name: 'B' }]), ['盒', 'B', 'C']);
  assert.deepEqual(expanded([{ name: 'B', price: 1 }]), ['盒', 'B', 'C']);
  assert.deepEqual(expanded([{ name: 'B', price: 9 }]), ['盒', 'C']);
});

test('gift sale service validates room ID, caches refreshes, persists snapshots, and needs no public assets', async (t) => {
  const fixture = createFixture(t);
  let nowMs = Date.parse('2026-08-16T06:00:00.000Z');
  let roomId = '22637261';
  let fetchCount = 0;
  let failure = false;
  const endpoints = [];
  const service = createGiftSaleCatalogService({
    dataDir: fixture.dataDir,
    getRoomId: () => roomId,
    getBlindBoxConfig: () => JSON.stringify([{ name: '测试盲盒', outputs: [{ name: '测试产物', price: 2 }] }]),
    now: () => nowMs,
    minRefreshMs: 10_000,
    async fetchJson(name) {
      fetchCount += 1;
      if (failure) throw new Error('Synthetic upstream failure');
      endpoints.push(name);
      if (name === 'gift_data')
        return {
          code: 0,
          data: { room_gift_list: { gold_list: [{ gift_id: 100 }] } },
        };
      return {
        code: 0,
        data: {
          list: [
            { id: 100, name: '测试盲盒', price: 1000, coin_type: 'gold' },
            { id: 101, name: '测试产物', price: 2000, coin_type: 'gold' },
            {
              id: 35777,
              name: '相识玉扣',
              price: 35000,
              coin_type: 'gold',
              bag_gift: 1,
            },
            {
              id: 31134,
              name: '旧背包礼物',
              price: 200000,
              coin_type: 'gold',
              bag_gift: 1,
            },
          ],
        },
      };
    },
  });

  const refreshed = await service.refresh();
  assert.equal(refreshed.roomId, '22637261');
  assert.equal(refreshed.count, 2);
  assert.equal(refreshed.panelCount, 1);
  assert.deepEqual(
    refreshed.gifts.map((gift) => gift.id),
    ['100', '101'],
  );
  assert.deepEqual(endpoints, ['gift_data', 'gift_config']);
  assert.deepEqual(
    refreshed.gifts.map((gift) => gift.imagePath),
    ['', ''],
  );
  assert.equal(fs.existsSync(path.join(fixture.dataDir, 'overtime-gift-sale.json')), true);
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(fixture.dataDir, 'overtime-gift-sale.json'), 'utf8')).schemaVersion,
    1,
  );
  const reloaded = createGiftSaleCatalogService({ dataDir: fixture.dataDir, getRoomId: () => roomId });
  assert.deepEqual(
    reloaded.getSnapshot().gifts.map((gift) => gift.id),
    ['100', '101'],
  );

  const cached = await service.refresh();
  assert.equal(cached.cached, true);
  assert.equal(fetchCount, 2);

  const forced = await service.refresh({ force: true });
  assert.equal(forced.cached, false);
  assert.equal(fetchCount, 4);

  roomId = '6';
  const changedRoom = await service.refresh();
  assert.equal(changedRoom.roomId, '6');
  assert.equal(fetchCount, 6);

  nowMs += 10_001;
  await service.refresh();
  assert.equal(fetchCount, 8);

  failure = true;
  await assert.rejects(service.refresh({ force: true }));
  assert.equal(service.getSnapshot().roomId, '6');
  assert.equal(service.getSnapshot().gifts.length, 2);
  assert.equal(JSON.parse(fs.readFileSync(path.join(fixture.dataDir, 'overtime-gift-sale.json'), 'utf8')).roomId, '6');
});

for (const revisitFirstRoom of [false, true]) {
  test(`room refreshes keep independent requests and ${revisitFirstRoom ? 'reuse a revisited room without a late rollback' : 'retain the new room request when the old one finishes'}`, async (t) => {
    const dataDir = createScratchDirectory('gift-sale-room-race-');
    const gates = new Map(['111111', '222222'].map(room => [room, Promise.withResolvers()]));
    const requests = [];
    const results = [];
    let roomId = '111111';
    const service = createGiftSaleCatalogService({ dataDir, getRoomId: () => roomId,
      async fetchJson(endpoint, _url, capturedRoom) {
        requests.push(capturedRoom);
        await gates.get(capturedRoom).promise;
        return endpoint === 'gift_data'
          ? { code: 0, data: { room_gift_list: { gold_list: [{ gift_id: Number(capturedRoom) }] } } }
          : { code: 0, data: { list: [{ id: Number(capturedRoom), name: `Gift ${capturedRoom}`, price: 1000, coin_type: 'gold' }] } };
      },
    });
    const refresh = () => {
      const result = service.refresh({ force: true }).then(value => ({ value }), error => ({ error }));
      results.push(result);
      return result;
    };
    t.after(async () => {
      for (const gate of gates.values()) gate.resolve();
      await Promise.all(results);
      removeScratchDirectory(dataDir);
    });

    const first = refresh();
    roomId = '222222';
    const second = refresh();
    refresh();
    if (revisitFirstRoom) {
      roomId = '111111';
      refresh();
    }
    assert.equal(requests.filter(room => room === '111111').length, 2);
    assert.equal(requests.filter(room => room === '222222').length, 2);

    gates.get('111111').resolve();
    const firstResult = await first;
    if (revisitFirstRoom) assert.equal(firstResult.value?.roomId, roomId);
    else {
      assert.ok(firstResult.error);
      assert.equal(fs.existsSync(path.join(dataDir, 'overtime-gift-sale.json')), false);
      refresh();
      assert.equal(requests.filter(room => room === '222222').length, 2, 'the old room completion must not release the new room request');
    }
    gates.get('222222').resolve();
    const secondResult = await second;
    if (revisitFirstRoom) assert.ok(secondResult.error);
    else assert.equal(secondResult.value?.roomId, roomId);
    assert.equal(service.getSnapshot().roomId, roomId);
    assert.equal(service.getSnapshot().gifts[0].id, roomId);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'overtime-gift-sale.json'), 'utf8')).roomId, roomId);
  });
}

test('gift sale service does not call upstream without a configured room', async (t) => {
  let called = false;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lira-gift-sale-empty-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const service = createGiftSaleCatalogService({
    dataDir,
    getRoomId: () => '',
    async fetchJson() {
      called = true;
    },
  });
  await assert.rejects(service.refresh(), /直播间号/);
  assert.equal(called, false);
});

test('gift sale service ignores legacy snapshots that may contain backpack gifts', (t) => {
  const fixture = createFixture(t);
  fs.writeFileSync(
    path.join(fixture.dataDir, 'overtime-gift-sale.json'),
    JSON.stringify({
      roomId: '22637261',
      refreshedAt: '2026-08-16T06:00:00.000Z',
      panelCount: 3,
      gifts: [
        {
          id: '100',
          name: '普通礼物',
          rmb: 1,
          imagePath: '/img/bilibili-gifts/0000-under-0100/100.webp',
        },
        { id: '34637', name: '舰长一号', rmb: 198 },
        { id: '34638', name: '提督一号', rmb: 1998 },
        { id: '34639', name: '总督一号', rmb: 19998 },
      ],
    }),
  );
  const service = createGiftSaleCatalogService({
    dataDir: fixture.dataDir,
  });

  const snapshot = service.getSnapshot();
  assert.equal(snapshot.count, 0);
  assert.deepEqual(snapshot.gifts, []);
});

function createFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lira-gift-sale-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  return { dataDir };
}
