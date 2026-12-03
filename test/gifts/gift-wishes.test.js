'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createFixture } = require('../helpers/gift-query-fixture');
const { createGiftWishStore } = require('../../src/storage/gift-wish-store');
const { migrateGiftWishes, migrateGiftWishDisplay, migrateGiftWishTextImages, migrateGiftWishTextColors, migrateGiftWishTextRuns } = require('../../src/storage/gift-wish-migration');
const { runAllMigrations } = require('../../src/storage/database-migrations');
const { createGiftWishService } = require('../../src/bilibili/gift/wish-service');
const { createGiftWishSession } = require('../../src/bilibili/gift/wish-session');
const { giftVariantId } = require('../../src/shared/gift-identity');
const { mergeVariantRoomCatalog } = require('../../src/bilibili/gift/variant-room-catalog');

function setup(t) {
  const fixture = createFixture();
  t.after(() => fixture.close());
  const source = fixture.resolveSource('a'.repeat(64)).id;
  const other = fixture.resolveSource('b'.repeat(64)).id;
  fixture.setActiveSource(source, { partial: false });
  let time = Date.parse('2026-09-20T04:00:00Z');
  let room = {
    live_status: 1,
    live_time: Date.parse('2026-09-20T02:00:00Z') / 1000,
  };
  let readCount = 0;
  const store = createGiftWishStore(fixture.giftDb);
  const options = {
    monotonicNow: () => time,
    store,
    gifts: {
      getActiveSource: fixture.context.getActiveGiftSource,
      getViewRevision: () => `source-${fixture.context.getActiveGiftSource()?.sourceId}`,
    },
    catalog: {
      getSnapshot: () => ({
        gifts: [
          {
            id: '1',
            name: '小花花',
            variantId: 'flower-v1',
            giftCategory: 'directGift',
            imagePath: '/overtime-gift-images/flower.webp',
          },
          {
            id: '2',
            name: '心动盲盒',
            variantId: 'box-v1',
            giftCategory: 'blindBox',
          },
          {
            id: '3',
            name: '花束',
            variantId: 'output-v1',
            giftCategory: 'blindBoxOutput',
          },
        ],
      }),
    },
    getRoomId: () => '123',
    now: () => time,
    readRoom: async () => {
      readCount++;
      if (room instanceof Error) throw room;
      return { ...room, checkedAtMs: time };
    },
  };
  const service = createGiftWishService(options);
  function add(period, giftKey = 'flower-v1', overrides = {}) {
    return service.save({
      viewRevision: `source-${source}`,
      period,
      giftKey,
      target: 10,
      label: '',
      ...overrides,
    }).id;
  }
  function event(id, date, quantity, overrides = {}) {
    const { variant = 'flower-v1', boxVariant = null, boxId = null, ...rest } = overrides;
    const result = fixture.insertGift(source, id, {
      giftId: '1',
      giftName: '小花花',
      createdAt: new Date(date).toISOString(),
      num: quantity,
      ...rest,
    });
    fixture.giftDb
      .prepare('UPDATE gift_events SET gift_variant_id = ?, blind_box_variant_id = ?, blind_box_id = ? WHERE id = ?')
      .run(variant, boxVariant, boxId, result.lastInsertRowid);
  }
  return {
    fixture,
    source,
    other,
    store,
    service,
    options,
    add,
    event,
    reads: () => readCount,
    time: (value) => {
      time = Date.parse(value);
    },
    room: (value) => {
      room = value;
    },
  };
}

test('wish session cache expires on elapsed time despite backward, forward or frozen wall clocks', async (t) => {
  let wall = Date.parse('2026-11-26T12:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now: wall });
  const platformTime = wall;
  let elapsed = 0;
  let reads = 0;
  const session = createGiftWishSession({
    store: { readSession: () => null, saveSession() {} }, getRoomId: () => '123',
    monotonicNow: () => elapsed,
    readRoom: async () => {
      reads++;
      return reads === 1 ? { live_status: 0 } :
        { live_status: 1, live_time: (platformTime - 10_000) / 1000, checkedAtMs: platformTime };
    },
  });
  assert.equal((await session.get(1)).state, 'offline');
  wall -= 3_600_000;
  t.mock.timers.setTime(wall);
  elapsed = 29_999;
  assert.equal((await session.get(1)).state, 'offline');
  elapsed = 30_000;
  assert.equal((await session.get(1)).state, 'live');
  assert.equal(reads, 2);
  wall += 86_400_000;
  t.mock.timers.setTime(wall);
  await session.get(1);
  assert.equal(reads, 2, 'a warm cache survives a wall-clock correction');
  elapsed += 30_000;
  await Promise.all([session.get(1), session.get(1)]);
  assert.equal(reads, 3, 'elapsed time expires a frozen wall clock and concurrent reads still coalesce');
});

for (const skew of [-3_600_000, 3_600_000]) {
  test(`session dates follow the Bilibili response with independent desktop skew ${skew}`, async (t) => {
    const f = setup(t);
    f.add('session');
    const sourceTime = Date.parse('2026-11-26T12:00:00Z');
    const start = Date.parse('2026-11-26T11:30:00Z');
    let elapsed = 0;
    let reads = 0;
    let liveTime = start;
    let responseDate = true;
    t.mock.method(globalThis, 'fetch', async () => {
      reads++;
      return Response.json({ code: 0, data: { room_id: 123, live_status: 1, live_time: liveTime / 1000 } },
        { headers: responseDate ? { Date: new Date(sourceTime + elapsed).toUTCString() } : {} });
    });
    f.time(new Date(sourceTime + skew).toISOString());
    const service = createGiftWishService({ ...f.options, readRoom: undefined, monotonicNow: () => elapsed });
    f.event('before-start', '2026-11-26T11:29:59Z', 2);
    f.event('in-window', '2026-11-26T11:45:00Z', 3);
    f.event('later', '2026-11-26T12:00:10Z', 5);
    f.event('future', '2026-11-26T12:30:00Z', 7);
    const first = await service.getSnapshot();
    assert.equal(first.session.state, 'live');
    assert.equal(first.session.startedAt, new Date(start).toISOString());
    assert.equal(first.items[0].count, 3, 'both bounds use the platform date, not the desktop date');
    elapsed = 15_000;
    f.time('2026-11-25T12:00:00Z');
    assert.equal((await service.getSnapshot()).items[0].count, 8, 'cached live time advances on elapsed time');
    assert.equal(reads, 1);
    elapsed = 30_000;
    liveTime = sourceTime + 3_600_000; // Contradicts the Date on the same source response.
    const unknown = await service.getSnapshot();
    assert.equal(unknown.session.stale, true);
    assert.equal(unknown.session.startedAt, first.session.startedAt);
    assert.equal(unknown.items[0].count, 3, 'an invalid source cannot extend the last confirmed window');
    assert.equal(f.store.readSession(f.source, '123').started_at, first.session.startedAt);
    liveTime = start;
    elapsed = 60_000;
    assert.equal((await service.getSnapshot()).items[0].count, 8);
    assert.equal(reads, 3);
    const confirmed = f.store.readSession(f.source, '123');
    responseDate = false;
    elapsed = 90_000;
    f.time('2027-11-26T12:00:00Z');
    const unproven = await service.getSnapshot();
    assert.equal(unproven.session.stale, true, 'without a source clock the skew cannot be resolved');
    assert.equal(unproven.items[0].count, 8);
    assert.deepEqual(f.store.readSession(f.source, '123'), confirmed, 'unproven dates cannot overwrite the valid source window');
  });
}

test('wishes with the same time window share ledger aggregation and one retention snapshot', async (t) => {
  const f = setup(t);
  for (let index = 0; index < 30; index++) f.add('day');
  f.event('today', '2026-09-20T03:00:00Z', 3);
  const prepare = f.fixture.giftDb.prepare;
  let retentionReads = 0, aggregations = 0;
  t.mock.method(f.fixture.giftDb, 'prepare', function (sql) {
    if (sql.includes('FROM gift_retention_state r')) retentionReads++;
    if (sql.includes('SUM(') && sql.includes('FROM gift_events g')) aggregations++;
    return prepare.call(this, sql);
  });
  const snapshot = await f.service.getSnapshot();
  assert.equal(snapshot.items.length, 30);
  assert.ok(snapshot.items.every((item) => item.count === 3 && item.todayCount === 3));
  assert.equal(retentionReads, 1);
  assert.equal(aggregations, 1);
});

test('long wishes share one ledger scan while keeping distinct creation times', async (t) => {
  const f = setup(t);
  for (let index = 0; index < 30; index++) {
    const date = new Date(Date.parse('2026-09-20T03:00:00Z') + index * 60000).toISOString();
    f.time(date);
    f.add('long');
    f.event(`gift-${index}`, date, 1);
  }
  f.time('2026-09-20T04:00:00Z');
  const prepare = f.fixture.giftDb.prepare;
  let aggregations = 0;
  t.mock.method(f.fixture.giftDb, 'prepare', function (sql) {
    if (sql.includes('SUM(') && sql.includes('FROM gift_events g WHERE')) aggregations++;
    return prepare.call(this, sql);
  });
  const snapshot = await f.service.getSnapshot();
  assert.deepEqual(snapshot.items.map(item => item.count), Array.from({ length: 30 }, (_, index) => 30 - index));
  assert.ok(snapshot.items.every(item => item.todayCount === 30));
  assert.equal(aggregations, 1);
});

test('three periods count final integer quantities in their own windows and survive restart', async (t) => {
  const f = setup(t);
  migrateGiftWishes(f.fixture.giftDb);
  migrateGiftWishes(f.fixture.giftDb);
  f.add('long');
  f.add('day');
  f.add('session');
  f.event('yesterday', '2026-09-19T15:59:59Z', 50);
  f.event('midnight', '2026-09-19T16:00:00Z', 2, { giftStatsEligible: 0 });
  f.event('stream', '2026-09-20T02:10:00Z', 3);
  f.event('after', '2026-09-20T04:01:00Z', 4);
  f.event('pending', '2026-09-20T04:01:00Z', 50, {
    detectionStatus: 'progress',
  });
  f.event('fraction', '2026-09-20T04:01:00Z', 1.5);
  f.event('different-variant', '2026-09-20T04:01:00Z', 99, {
    variant: 'flower-v2',
  });
  f.fixture.insertGift(f.other, 'private-other', {
    giftId: '1',
    createdAt: '2026-09-20T04:01:00Z',
    num: 99,
  });
  f.time('2026-09-20T04:02:00Z');
  const snapshot = await f.service.getSnapshot();
  assert.deepEqual(Object.fromEntries(snapshot.items.map((item) => [item.period, item.count])), {
    long: 4,
    day: 9,
    session: 7,
  });
  assert.ok(snapshot.items.every((item) => item.todayCount === 9));
  const restarted = await createGiftWishService(f.options).getSnapshot();
  assert.deepEqual(restarted.items, snapshot.items);
  assert.deepEqual((await f.service.getSnapshot()).items, snapshot.items, 'reads do not accumulate twice');
  const row = snapshot.items.find((item) => item.period === 'long');
  f.service.save({
    viewRevision: snapshot.viewRevision,
    id: row.id,
    target: 3,
    label: '小目标',
  });
  const edited = (await f.service.getSnapshot()).items.find((item) => item.id === row.id);
  assert.equal(edited.startAt, row.startAt);
  assert.equal(edited.count, 4);
  assert.equal(edited.progress, 100);
  assert.equal(edited.completed, true);
});

test('wish progress preserves exact percentage points and floors partial ones', async (t) => {
  const f = setup(t);
  f.add('session', 'flower-v1', { target: 100 });
  f.add('session', 'flower-v1', { target: 101 });
  f.event('stream', '2026-09-20T03:00:00Z', 29);
  const { items } = await f.service.getSnapshot();
  assert.equal(items.find(wish => wish.target === 100).progress, 29);
  assert.equal(items.find(wish => wish.target === 101).progress, 28);
});

test('blind box body and output use separate confirmed identities, guards use bundled art', async (t) => {
  const f = setup(t);
  f.add('day', 'box-v1');
  f.add('day', 'output-v1');
  f.add('day', 'guard-3');
  f.event('box', '2026-09-20T03:00:00Z', 6, {
    giftId: '3',
    variant: 'output-v1',
    isBlindBox: true,
    boxVariant: 'box-v1',
    boxId: '2',
  });
  f.event('unknown-box', '2026-09-20T03:00:00Z', 1, {
    giftId: '3',
    variant: 'output-v1',
    isBlindBox: true,
  });
  f.event('direct-output', '2026-09-20T03:00:00Z', 8, {
    giftId: '3',
    variant: 'output-v1',
  });
  f.event('guard', '2026-09-20T03:00:00Z', 2, {
    giftId: '10003',
    variant: null,
  });
  const items = (await f.service.getSnapshot()).items;
  assert.equal(items.find((item) => item.giftId === '2').count, 6);
  assert.equal(items.find((item) => item.giftId === '3').count, 7);
  const guard = items.find((item) => item.giftId === 'guard-3');
  assert.equal(guard.count, 2);
  assert.deepEqual(items.map((item) => item.todayCount), items.map((item) => item.count));
  assert.match(guard.imagePath, /bilibili-guard-captain.webp$/);
});

test('Beijing midnight and a new broadcast reset only their matching periods', async (t) => {
  const f = setup(t);
  f.add('long');
  f.add('day');
  f.add('session');
  f.event('after', '2026-09-20T04:01:00Z', 4);
  f.time('2026-09-20T15:59:59Z');
  await f.service.getSnapshot();
  f.time('2026-09-20T16:00:00Z');
  const midnight = await f.service.getSnapshot();
  assert.equal(midnight.items.find((item) => item.period === 'day').count, 0);
  assert.equal(midnight.items.find((item) => item.period === 'session').count, 4);
  assert.ok(midnight.items.every((item) => item.todayCount === 0));
  f.time('2026-09-20T17:00:00Z');
  f.room({ live_status: 0 });
  f.event('offline-before-reopen', '2026-09-20T16:30:00Z', 2);
  const offline = await f.service.getSnapshot({ includeSession: false });
  assert.equal(offline.session.state, 'offline');
  assert.equal(offline.items.find((item) => item.period === 'session').count, 0);
  assert.equal(offline.session.endedAt, '2026-09-20T15:59:59.000Z');
  f.event('offline-gift', '2026-09-20T17:01:00Z', 3);
  f.time('2026-09-20T17:02:00Z');
  assert.equal((await f.service.getSnapshot()).items.find((item) => item.period === 'session').count, 0);
  f.room(new Error('network unavailable after offline'));
  f.time('2026-09-20T17:03:00Z');
  assert.equal(
    (await createGiftWishService(f.options).getSnapshot({ includeSession: false })).items.find((item) => item.period === 'session').count,
    0,
  );
  f.room({
    live_status: 1,
    live_time: Date.parse('2026-09-20T18:00:00Z') / 1000,
  });
  f.time('2026-09-20T18:01:00Z');
  assert.equal((await f.service.getSnapshot()).items.find((item) => item.period === 'session').count, 0);
  assert.equal((await f.service.getSnapshot()).items.find((item) => item.period === 'long').count, 9);
});

test('card reads skip the room for empty, daily and long lists; status readers share one check', async t => {
  const f = setup(t);
  const cards = { includeSession: false };
  assert.equal((await f.service.getSnapshot(cards)).session, null);
  f.add('day');
  f.add('long');
  f.time('2026-09-20T04:01:00Z');
  assert.equal((await f.service.getSnapshot(cards)).items.length, 2);
  assert.equal(f.reads(), 0);
  const [first, second] = await Promise.all([f.service.getSnapshot(), f.service.getSnapshot()]);
  assert.equal(first.session.state, 'live');
  assert.equal(second.session.startedAt, first.session.startedAt);
  assert.equal(f.reads(), 1);
});

test('a pending card read picks up wish edits and rejects a switch of authorized source', async t => {
  const f = setup(t);
  let resolve;
  const service = createGiftWishService({ ...f.options, readRoom: () => new Promise(done => { resolve = done; }) });
  const id = f.add('session');
  const cards = { includeSession: false };
  const first = service.getSnapshot(cards);
  f.service.save({ id, target: 14, label: '', viewRevision: `source-${f.source}` });
  resolve({ live_status: 0 });
  assert.equal((await first).items[0].target, 14);
  f.time('2026-09-20T04:01:00Z');
  const pending = service.getSnapshot(cards);
  f.fixture.setActiveSource(f.other, { partial: false });
  resolve({ live_status: 0 });
  await assert.rejects(pending, { code: 'GIFT_VIEW_STALE' });
  assert.equal((await service.getSnapshot(cards)).items.length, 0);
});

test('a late room response cannot overwrite the current wish session or its fallback count', async t => {
  const f = setup(t);
  f.add('session');
  f.event('three', '2026-09-20T03:00:00Z', 3);
  const older = Promise.withResolvers();
  let roomId = '111';
  let offline = false;
  const live = time => ({ live_status: 1, live_time: Date.parse(time) / 1000, checkedAtMs: f.options.now() });
  const service = createGiftWishService({ ...f.options, getRoomId: () => roomId,
    readRoom: async id => {
      if (id === '111') return older.promise;
      if (offline) throw new Error('offline');
      return live('2026-09-20T02:00:00Z');
    },
  });
  const oldRead = service.getSnapshot().catch(error => error);
  roomId = '222';
  const before = await service.getSnapshot();
  assert.equal(before.items[0].count, 3);
  older.resolve(live('2026-09-20T01:00:00Z'));
  const outdated = await oldRead;
  f.time('2026-09-20T04:00:31Z');
  offline = true;
  const after = await service.getSnapshot();
  assert.deepEqual([after.items[0].count, after.session.startedAt, after.session.stale, f.store.readSession(f.source, '222')?.started_at],
    [3, before.session.startedAt, true, before.session.startedAt]);
  assert.match(outdated.message, /直播间/);
});

test('session failures preserve known boundaries and concurrent reads share one request', async (t) => {
  const f = setup(t);
  f.add('session');
  f.event('confirmed-live', '2026-09-20T03:59:00Z', 2);
  const cards = { includeSession: false };
  const [first, second] = await Promise.all([f.service.getSnapshot(cards), f.service.getSnapshot()]);
  assert.equal(f.reads(), 1);
  assert.deepEqual(first.session, second.session);
  f.room(new Error('offline network'));
  f.event('after-last-confirmed-live', '2026-09-20T04:00:30Z', 3);
  f.time('2026-09-20T04:01:00Z');
  const failed = await f.service.getSnapshot(cards);
  assert.equal(failed.session.stale, true);
  assert.equal(failed.session.startedAt, first.session.startedAt);
  assert.equal(failed.session.endedAt, null);
  assert.equal(failed.items[0].count, 2);
  assert.equal((await createGiftWishService(f.options).getSnapshot(cards)).items[0].count, 2);
  f.room({
    live_status: 1,
    live_time: Date.parse(first.session.startedAt) / 1000,
  });
  f.time('2026-09-20T04:02:00Z');
  assert.equal((await f.service.getSnapshot()).items[0].count, 5);
});

test('reject fractional targets, stale edits and cross-source access without changing saved wishes', async (t) => {
  const f = setup(t);
  const id = f.add('long');
  for (const target of [0, -1, 1.5, '2', NaN, Infinity, 1000000000]) {
    assert.throws(() => f.add('day', 'flower-v1', { target }), {
      code: 'INVALID_GIFT_WISH',
    });
  }
  assert.throws(() => f.add('day', 'unknown'), { code: 'INVALID_GIFT_WISH' });
  f.fixture.setActiveSource(f.other);
  assert.equal((await f.service.getSnapshot()).items.length, 0);
  assert.throws(() => f.service.remove({ id, viewRevision: `source-${f.source}` }), { code: 'GIFT_VIEW_STALE' });
  assert.throws(() => f.service.remove({ id, viewRevision: `source-${f.other}` }), { code: 'INVALID_GIFT_WISH' });
  assert.equal(f.store.list(f.source).length, 1);
  f.fixture.setActiveSource(f.source, { syncState: 'SOURCE_SWITCHING' });
  await assert.rejects(f.service.getSnapshot(), {
    code: 'GIFT_SOURCE_UNAVAILABLE',
  });
});

test('unresolved room gifts cannot create wishes that count another variant sharing their ID', async (t) => {
  const f = setup(t);
  const archived = {
    id: '1',
    name: '小花花',
    priceRaw: 1000,
    coinType: 'gold',
    bagGift: false,
    giftCategory: 'directGift',
  };
  archived.variantId = giftVariantId(archived);
  const catalog = { schemaVersion: 3, gifts: [archived] };
  const room = mergeVariantRoomCatalog({ gifts: [{ ...archived, priceRaw: 2000 }] }, catalog, []);
  f.options.catalog.getGlobalSnapshot = () => catalog;
  f.options.catalog.getSnapshot = () => room;
  f.event('old-price', '2026-09-20T03:00:00Z', 9, { variant: archived.variantId });

  assert.throws(() => f.add('day', '1'), { code: 'INVALID_GIFT_WISH' });
  assert.equal(f.store.list(f.source).length, 0);
  f.add('day', archived.variantId);
  assert.equal((await f.service.getSnapshot()).items[0].count, 9);
});

test('v13 wishes upgrade to card display without losing identity, progress or creation time', async (t) => {
  const f = setup(t);
  const id = f.add('long');
  f.event('received', '2026-09-20T04:01:00Z', 4);
  f.time('2026-09-20T04:02:00Z');
  const before = (await f.service.getSnapshot()).items[0];
  f.fixture.giftDb.exec(`
    ALTER TABLE gift_wishes DROP COLUMN display_style;
    ALTER TABLE gift_wishes DROP COLUMN text_template;
    UPDATE schema_version SET version = 13 WHERE key = 'gift_db';
  `);
  runAllMigrations(f.fixture.databases);
  migrateGiftWishDisplay(f.fixture.giftDb);
  runAllMigrations(f.fixture.databases);
  const service = createGiftWishService({ ...f.options, store: createGiftWishStore(f.fixture.giftDb) });
  const wish = (await service.getSnapshot()).items[0];
  assert.deepEqual(wish, { ...before, id, displayStyle: 'card', textTemplate: '' });
  assert.equal(wish.count, 4);
});

test('display choices persist across restart and edits preserve counts and omitted display fields', async (t) => {
  const f = setup(t);
  const textTemplate = '今天想要{礼物}：{已收}/{目标}';
  const id = f.add('long', 'flower-v1', {
    displayStyle: 'text', textTemplate, textImagePosition: 'after', textImageFormat: 'static',
    textPendingColor: '#664499', textReceivedColor: '#22AA6680',
  });
  f.event('received', '2026-09-20T04:01:00Z', 4);
  f.time('2026-09-20T04:02:00Z');
  const service = createGiftWishService({ ...f.options, store: createGiftWishStore(f.fixture.giftDb) });
  const first = (await service.getSnapshot()).items[0];
  assert.equal(first.displayStyle, 'text');
  assert.equal(first.textTemplate, textTemplate);
  assert.equal(first.textImagePosition, 'after');
  assert.equal(first.textImageFormat, 'static');
  assert.equal(first.textPendingColor, '#664499');
  assert.equal(first.textReceivedColor, '#22aa6680');
  service.save({ id, viewRevision: `source-${f.source}`, target: 20, label: '仅备注' });
  const updated = (await service.getSnapshot()).items[0];
  assert.equal(updated.displayStyle, 'text');
  assert.equal(updated.textTemplate, textTemplate);
  assert.equal(updated.textImagePosition, 'after');
  assert.equal(updated.textImageFormat, 'static');
  assert.equal(updated.textPendingColor, '#664499');
  assert.equal(updated.textReceivedColor, '#22aa6680');
  assert.equal(updated.createdAt, first.createdAt);
  assert.equal(updated.count, 4);
  service.save({ id, viewRevision: `source-${f.source}`, target: 20, label: '', displayStyle: 'card' });
  assert.equal((await service.getSnapshot()).items[0].textTemplate, textTemplate);
  f.fixture.setActiveSource(f.other);
  assert.throws(
    () => service.save({ id, viewRevision: `source-${f.other}`, target: 20, label: '', displayStyle: 'text', textPendingColor: '#000000' }),
    {
      code: 'INVALID_GIFT_WISH',
    },
  );
  assert.equal(f.store.list(f.source)[0].display_style, 'card');
  assert.equal(f.store.list(f.source)[0].text_pending_color, '#664499');
});

test('circle wishes persist and switching display styles preserves the gift and collected progress', async (t) => {
  const f = setup(t);
  const id = f.add('long', 'flower-v1', { displayStyle: 'circle', target: 20 });
  f.event('received', '2026-09-20T04:01:00Z', 3);
  f.time('2026-09-20T04:02:00Z');
  const service = createGiftWishService({ ...f.options, store: createGiftWishStore(f.fixture.giftDb) });
  const first = (await service.getSnapshot()).items[0];
  assert.equal(first.displayStyle, 'circle');
  assert.equal(first.imagePath, '/overtime-gift-images/flower.webp');
  assert.equal(first.count, 3);
  for (const displayStyle of ['card', 'text', 'circle', 'moonlit', 'ribbon']) {
    service.save({ id, viewRevision: `source-${f.source}`, target: 20, label: '', displayStyle });
    assert.deepEqual((await service.getSnapshot()).items[0], { ...first, displayStyle });
  }
});

test('display validation rejects unsupported styles and invalid text without changing existing wishes', async (t) => {
  const f = setup(t);
  const id = f.add('day');
  for (const values of [
    { displayStyle: 'unknown' },
    { displayStyle: null },
    { displayStyle: 1 },
    { textTemplate: null },
    { textTemplate: {} },
    { textTemplate: '字'.repeat(241) },
    { textImagePosition: 'middle' },
    { textImagePosition: null },
    { textImageFormat: 'png' },
    { textImageFormat: false },
    ...['textPendingColor', 'textReceivedColor'].flatMap((key) =>
      [null, true, 123, [], ['#112233'], '#fff', '#12345g', '#1234567', 'red', 'var(--color)', '#112233; color: red'].map((value) => ({ [key]: value }))),
  ]) {
    assert.throws(() => f.add('long', 'flower-v1', values), { code: 'INVALID_GIFT_WISH' });
    assert.throws(() => f.service.save({ id, viewRevision: `source-${f.source}`, target: 10, label: '', ...values }), {
      code: 'INVALID_GIFT_WISH',
    });
  }
  assert.equal(f.store.list(f.source).length, 1);
  const wish = (await f.service.getSnapshot()).items[0];
  assert.equal(wish.displayStyle, 'card');
  assert.equal(wish.textTemplate, '');
  assert.equal(wish.textImagePosition, 'none');
  assert.equal(wish.textImageFormat, 'animated');
  assert.equal(wish.textPendingColor, '');
  assert.equal(wish.textReceivedColor, '');
  f.service.save({
    id,
    viewRevision: `source-${f.source}`,
    target: 10,
    label: '',
    displayStyle: 'text',
    textTemplate: '  ',
  });
  assert.equal((await f.service.getSnapshot()).items[0].textTemplate, '');
});

test('image tokens save without truncating legacy maximum-length templates', async (t) => {
  const f = setup(t);
  const id = f.add('long', 'flower-v1', { displayStyle: 'text', textTemplate: '字'.repeat(200), textImagePosition: 'before' });
  for (const textTemplate of [`{图片}${'字'.repeat(200)}`, `{图片}${'🌸'.repeat(236)}`]) {
    f.service.save({ id, viewRevision: `source-${f.source}`, target: 10, label: '', textTemplate, textImagePosition: 'none' });
    const wish = (await f.service.getSnapshot()).items[0];
    assert.equal(wish.textTemplate, textTemplate);
    assert.equal(wish.textImagePosition, 'none');
  }
});

test('v14 text wishes upgrade without changing saved text, identity or progress', async (t) => {
  const f = setup(t);
  f.add('day', 'flower-v1', { displayStyle: 'text', textTemplate: '想要{礼物}' });
  f.event('received', '2026-09-20T03:59:00Z', 1);
  const before = (await f.service.getSnapshot()).items;
  f.fixture.giftDb.exec(`
    ALTER TABLE gift_wishes DROP COLUMN text_image_position;
    ALTER TABLE gift_wishes DROP COLUMN text_image_format;
    UPDATE schema_version SET version = 14 WHERE key = 'gift_db';
  `);
  runAllMigrations(f.fixture.databases);
  migrateGiftWishTextImages(f.fixture.giftDb);
  runAllMigrations(f.fixture.databases);
  const restarted = createGiftWishService({ ...f.options, store: createGiftWishStore(f.fixture.giftDb) });
  assert.deepEqual((await restarted.getSnapshot()).items, before);
  const id = before[0].id;
  for (const textImagePosition of ['before', 'after', 'inline', 'none']) {
    restarted.save({ id, viewRevision: `source-${f.source}`, target: 10, label: '', textImagePosition });
    assert.equal((await restarted.getSnapshot()).items[0].textImagePosition, textImagePosition);
  }
});

test('today receipts include gifts before a wish was created and follow ledger removals', async (t) => {
  const f = setup(t);
  f.add('long', 'flower-v1', { displayStyle: 'text' });
  f.event('before-creation', '2026-09-20T03:00:00Z', 1);
  const first = (await f.service.getSnapshot()).items[0];
  assert.equal(first.count, 0);
  assert.equal(first.todayCount, 1);
  assert.equal(first.completed, false);
  f.fixture.giftDb.prepare("UPDATE gift_events SET status = 'deleted' WHERE source_id = ?").run(f.source);
  assert.equal((await f.service.getSnapshot()).items[0].todayCount, 0);
});

test('v15 wishes gain default colors without losing text, images, progress or identity', async (t) => {
  const f = setup(t);
  f.add('day', 'flower-v1', { displayStyle: 'text', textTemplate: '{图片}{礼物}', textImageFormat: 'static' });
  f.event('received', '2026-09-20T03:59:00Z', 1);
  const before = (await f.service.getSnapshot()).items;
  f.fixture.giftDb.exec(`
    ALTER TABLE gift_wishes DROP COLUMN text_pending_color;
    ALTER TABLE gift_wishes DROP COLUMN text_received_color;
    UPDATE schema_version SET version = 15 WHERE key = 'gift_db';
  `);
  runAllMigrations(f.fixture.databases);
  migrateGiftWishTextColors(f.fixture.giftDb);
  runAllMigrations(f.fixture.databases);
  const restarted = createGiftWishService({ ...f.options, store: createGiftWishStore(f.fixture.giftDb) });
  assert.deepEqual((await restarted.getSnapshot()).items, before);
});

test('each text color can be changed or reset while omitted colors remain saved', async (t) => {
  const f = setup(t);
  const id = f.add('long', 'flower-v1', { textPendingColor: '#123456', textReceivedColor: '#654321' });
  const update = { id, viewRevision: `source-${f.source}`, target: 10, label: '' };
  f.service.save({ ...update, textPendingColor: '#ABCDEF' });
  let wish = (await f.service.getSnapshot()).items[0];
  assert.equal(wish.textPendingColor, '#abcdef');
  assert.equal(wish.textReceivedColor, '#654321');
  f.service.save({ ...update, textPendingColor: '', textReceivedColor: '' });
  wish = (await f.service.getSnapshot()).items[0];
  assert.equal(wish.textPendingColor, '');
  assert.equal(wish.textReceivedColor, '');
});

test('structured wish text survives restart and partial edits; old template writers clear stale formatting', async t => {
  const f = setup(t);
  const textRuns = [{ text: '  想要', fontFamily: '"Lira Xiaolai"', fontSize: 40, bold: false, color: '#FF000080' },
    { text: '{礼物}{图片}（{已收}/{目标}）  ', underline: true, shadow: true }];
  const textTemplate = textRuns.map(run => run.text).join('');
  const id = f.add('long', 'flower-v1', { displayStyle: 'text', textTemplate, textRuns });
  const expected = [{ ...textRuns[0], text: '想要', color: '#ff000080' }, { ...textRuns[1], text: textRuns[1].text.trim() }];
  const service = createGiftWishService({ ...f.options, store: createGiftWishStore(f.fixture.giftDb) });
  assert.deepEqual((await service.getSnapshot()).items[0].textRuns, expected);
  service.save({ id, viewRevision: 'source-' + f.source, target: 20, label: '只改备注' });
  assert.deepEqual((await service.getSnapshot()).items[0].textRuns, expected);
  service.save({ id, viewRevision: 'source-' + f.source, target: 20, label: '', textTemplate: '旧客户端新文字' });
  assert.deepEqual((await service.getSnapshot()).items[0].textRuns, []);
});

test('wish formats reject mismatched templates, split tokens, unsafe styles and excess fragments', t => {
  const f = setup(t);
  for (const textRuns of [null, {}, [{ text: '别的内容' }], [{ text: '{礼' }, { text: '物}' }],
    [{ text: '{礼物}', html: '<b>花</b>' }], [{ text: '{礼物}', fontFamily: 'serif; color: red' }],
    [{ text: '{礼物}', fontSize: 241 }], [{ text: '{礼物}', underline: 1 }],
    [{ text: '{礼物}', color: 'red' }], Array.from({ length: 241 }, () => ({ text: '字' }))]) {
    assert.throws(() => f.add('long', 'flower-v1', { textTemplate: '{礼物}', textRuns }), { code: 'INVALID_GIFT_WISH' });
  }
  assert.throws(() => f.add('long', 'flower-v1', { textRuns: [{ text: '字' }] }), { code: 'INVALID_GIFT_WISH' });
  assert.equal(f.store.list(f.source).length, 0);
});

test('v18 wish migration is repeatable and retains old templates, identity and progress', async t => {
  const f = setup(t);
  f.add('long', 'flower-v1', { displayStyle: 'text', textTemplate: '感谢{礼物}', textImagePosition: 'before' });
  f.event('received', '2026-09-20T04:01:00Z', 4);
  f.time('2026-09-20T04:02:00Z');
  const before = (await f.service.getSnapshot()).items[0];
  f.fixture.giftDb.exec("ALTER TABLE gift_wishes DROP COLUMN text_runs; UPDATE schema_version SET version = 18 WHERE key = 'gift_db';");
  runAllMigrations(f.fixture.databases);
  migrateGiftWishTextRuns(f.fixture.giftDb);
  runAllMigrations(f.fixture.databases);
  const service = createGiftWishService({ ...f.options, store: createGiftWishStore(f.fixture.giftDb) });
  assert.deepEqual((await service.getSnapshot()).items[0], before);
});

test('v19 wish contribution migration is repeatable and preserves existing wishes', async t => {
  const f = setup(t);
  f.add('long');
  f.event('received', '2026-09-20T04:01:00Z', 4);
  f.time('2026-09-20T04:02:00Z');
  const before = (await f.service.getSnapshot()).items;
  f.fixture.giftDb.exec("DROP TABLE gift_wish_contributions; UPDATE schema_version SET version=19 WHERE key='gift_db';");
  runAllMigrations(f.fixture.databases);
  runAllMigrations(f.fixture.databases);
  assert.deepEqual((await f.service.getSnapshot()).items, before);
  assert.equal(f.fixture.giftDb.prepare('SELECT COUNT(*) n FROM gift_wish_contributions').get().n, 0);
});
