'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { giftVariantId } = require('../../src/shared/gift-identity');
const { createOvertimeConsumer } = require('../../src/overtime');
const { createOvertimeStore } = require('../../src/storage/overtime-store');
const { clearGiftData } = require('../../src/storage/database');
const { createGiftProjectionService } = require('../../src/bilibili/gift');
const { createGiftProjectionStore } = require('../../src/storage/gift-projection-store');
const { normalizeProcessedGiftEvent } = require('../../src/shared/processed-gift-contract');
const { createFixture, fixedRule } = require('../helpers/overtime-service-fixture');
const { createGiftSource, makeProcessedGiftEvent } = require('../helpers/processed-gift-fixture');

test('progress creates pending, disable ignores it, and old epochs never reopen it', () => {
  const fixture = createFixture();
  const updates = [];
  const service = fixture.createService({ onUpdate(update) {
    updates.push(update);
    if (update.state.status === 'disabled') fixture.clock.advance(750);
  } });
  const consumer = createOvertimeConsumer({ service });

  try {
    service.act('enable');
    service.replaceRules([fixedRule('gift-a', 60)]);
    const progress = fixture.insertProgressGift({
      giftId: 'gift-a',
      overtimeEpoch: 1,
    });
    consumer.handle(progress);
    assert.equal(fixture.getSettlement(progress.giftEventId).status, 'pending');

    const disabled = service.act('disable');
    assert.equal(fixture.getSettlement(progress.giftEventId).status, 'ignored');
    assert.equal(updates.at(-1).state.pendingCount, 0);
    assert.equal(updates.at(-1).state.settlements[0].giftEventId, progress.giftEventId);
    assert.equal(disabled.serverNowMs, updates.at(-1).state.serverNowMs + 750);
    updates.at(-1).state.settlements[0].status = 'changed by listener';
    assert.equal(disabled.settlements[0].status, 'ignored');
    service.act('enable');
    fixture.finalizeGift(progress.giftEventId);
    consumer.handle({ ...progress, phase: 'final' });

    assert.equal(service.getSnapshot().effectiveRemainingMs, 0);
    assert.equal(fixture.getSettlement(progress.giftEventId).status, 'ignored');
  } finally {
    service.dispose();
    fixture.close();
  }
});

test('the disable response observes gift ledger cleanup during its broadcast', t => {
  const f = createFixture();
  t.after(() => f.close());
  const sourceId = createGiftSource(f.db.giftDb);
  let broadcastCount;
  const service = f.createService({ onUpdate({ state }) {
    if (state.status !== 'disabled') return;
    broadcastCount = state.settlements.length;
    assert.equal(clearGiftData(f.db.giftDb, { sourceId }).overtimeSettlements, 1);
  } });
  t.after(() => service.dispose());
  service.act('enable');
  const event = f.insertProgressGift({ overtimeEpoch: service.getCurrentEpoch() });
  f.db.giftDb.prepare('UPDATE gift_events SET source_id = ? WHERE id = ?').run(sourceId, event.giftEventId);
  service.observeGift(event);
  assert.equal(service.act('disable').settlements.length, 0);
  assert.equal(broadcastCount, 1);
});

test('recent settlements follow completion order with a frozen or corrected clock and after reload', (t) => {
  const fixture = createFixture();
  let service = fixture.createService();
  t.after(() => { service.dispose(); fixture.close(); });
  service.act('enable');
  service.replaceRules([fixedRule('gift-a', 300)]);
  const longCombo = fixture.insertProgressGift({ overtimeEpoch: 1 });
  service.observeGift(longCombo);
  for (let index = 0; index < 20; index++) {
    service.finalizeGift(fixture.insertFinalGift({ overtimeEpoch: 1 }));
  }
  fixture.clock.advanceWall(-3_600_000);
  fixture.finalizeGift(longCombo.giftEventId);
  service.finalizeGift(longCombo);
  assert.equal(service.getOverview().settlements[0].giftEventId, longCombo.giftEventId);
  assert.equal(service.getOverview().settlements.length, 20);
  const next = fixture.insertFinalGift({ overtimeEpoch: 1 });
  service.finalizeGift(next);
  assert.equal(service.getOverview().settlements[0].giftEventId, next.giftEventId, 'same timestamp preserves completion order');
  service.finalizeGift(longCombo);
  assert.equal(service.getOverview().settlements[0].giftEventId, next.giftEventId, 'duplicate final does not reorder history');
  service.dispose();
  service = fixture.createService();
  assert.equal(service.getOverview().settlements[1].giftEventId, longCombo.giftEventId);
});

test('running gift settlement counts the time spent writing the adjustment', (t) => {
  const fixture = createFixture();
  const store = createOvertimeStore(fixture.db.giftDb);
  const settleFinal = store.settleFinal;
  store.settleFinal = (id, state, at, resolve) => settleFinal(id, state, at, input => {
    fixture.clock.advance(40);
    return resolve(input);
  });
  let service = fixture.createService({ store });
  t.after(() => { service.dispose(); fixture.close(); });
  const gift = makeProcessedGiftEvent().gift;
  const giftIdentity = { priceRaw: 100, coinType: gift.coinType, bagGift: false };
  giftIdentity.variantId = giftVariantId({ ...giftIdentity, giftId: gift.giftId, name: gift.giftName });
  service.act('enable');
  service.setTime({ remainingSeconds: 60 });
  service.replaceRules([{ ...fixedRule(gift.giftId, 10), giftName: gift.giftName, giftIdentity }]);
  service.act('start');
  const event = fixture.insertFinalGift({ ...gift, giftVariantId: giftIdentity.variantId, overtimeEpoch: service.getCurrentEpoch() });
  assert.equal(service.finalizeGift(event), true);
  assert.equal(fixture.getSettlement(event.giftEventId).applied_delta_seconds, 10);
  const liveMs = service.getSnapshot().effectiveRemainingMs;
  service.dispose();
  service = fixture.createService();
  assert.deepEqual([liveMs, service.getSnapshot().effectiveRemainingMs], [69_960, 69_960]);
});

test('startup compensation settles an eligible final event missing its checkpoint', () => {
  const fixture = createFixture();
  let service = fixture.createService();

  try {
    service.act('enable');
    service.setTime({ remainingSeconds: 10 });
    service.replaceRules([fixedRule('gift-a', 30)]);
    const event = fixture.insertFinalGift({
      giftId: 'gift-a',
      overtimeEpoch: 1,
    });
    service.dispose();

    service = fixture.createService();
    assert.equal(service.getSnapshot().effectiveRemainingMs, 40_000);
    assert.equal(fixture.getSettlement(event.giftEventId).status, 'applied');
  } finally {
    service.dispose();
    fixture.close();
  }
});

test('startup compensation drains more than one batch of final events without checkpoints', () => {
  const fixture = createFixture();
  let service = fixture.createService();
  try {
    service.act('enable');
    service.replaceRules([fixedRule('gift-a', 1)]);
    service.dispose();
    const lateFinal = fixture.insertProgressGift({ giftId: 'gift-a', overtimeEpoch: 1 });
    const events = Array.from({ length: 250 }, () => fixture.insertFinalGift({ giftId: 'gift-a', overtimeEpoch: 1 }));
    const oldEpoch = fixture.insertFinalGift({ giftId: 'gift-a', overtimeEpoch: 0 });
    const progress = fixture.insertProgressGift({ giftId: 'gift-a', overtimeEpoch: 1 });
    service = fixture.createService();
    const settledCount = () =>
      fixture.db.giftDb.prepare('SELECT COUNT(*) AS count FROM overtime_settlements').get().count;
    assert.equal(settledCount(), 100, 'startup yields after its first bounded batch');
    fixture.finalizeGift(lateFinal.giftEventId);
    fixture.clock.advance(0);
    assert.equal(settledCount(), 251, 'the remaining batches and an earlier late final recover without a new gift or restart');
    assert.equal(service.getSnapshot().effectiveRemainingMs, 251_000);
    assert.equal(fixture.getSettlement(lateFinal.giftEventId).status, 'applied');
    assert.equal(fixture.getSettlement(oldEpoch.giftEventId), null);
    assert.equal(fixture.getSettlement(progress.giftEventId), null);
    for (const event of events) assert.equal(service.finalizeGift(event), false);
    assert.equal(service.getSnapshot().effectiveRemainingMs, 251_000);
    assert.equal(fixture.getSettlement(events.at(-1).giftEventId).status, 'applied');
  } finally {
    service.dispose();
    fixture.close();
  }
});

test('unobserved recovery backlog keeps its retry delay while checkpoint writes fail', () => {
  const fixture = createFixture();
  let service = fixture.createService();
  try {
    service.act('enable');
    service.replaceRules([fixedRule('gift-a', 1)]);
    service.dispose();
    const events = Array.from({ length: 150 }, () => fixture.insertFinalGift({ giftId: 'gift-a', overtimeEpoch: 1 }));
    const store = createOvertimeStore(fixture.db.giftDb);
    const settle = store.settleFinal;
    let attempts = 0;
    fixture.db.giftDb.exec(`CREATE TRIGGER fail_checkpoint BEFORE INSERT ON overtime_settlements
      WHEN NEW.gift_event_id = ${events[0].giftEventId} BEGIN SELECT RAISE(ABORT, 'checkpoint unavailable'); END`);
    store.settleFinal = (...args) => {
      attempts++;
      return settle(...args);
    };
    service = fixture.createService({ store });
    assert.equal(attempts, 100);
    fixture.clock.advance(999);
    assert.equal(attempts, 100);
    fixture.db.giftDb.exec('DROP TRIGGER fail_checkpoint');
    fixture.clock.advance(1);
    assert.equal(attempts, 151);
    assert.equal(fixture.getSettlement(events[0].giftEventId).status, 'applied');
    assert.equal(fixture.getSettlement(events.at(-1).giftEventId).status, 'applied');
    assert.equal(service.getSnapshot().effectiveRemainingMs, 150_000);
  } finally {
    service.dispose();
    fixture.close();
  }
});

test('an arriving gift failure keeps the queued compensation batch and its own retry delay', () => {
  const fixture = createFixture();
  let service = fixture.createService();
  try {
    service.act('enable');
    service.replaceRules([fixedRule('gift-a', 1)]);
    service.dispose();
    const events = Array.from({ length: 250 }, () => fixture.insertFinalGift({ giftId: 'gift-a', overtimeEpoch: 1 }));
    const store = createOvertimeStore(fixture.db.giftDb);
    const settle = store.settleFinal;
    let failId = 0;
    store.settleFinal = (...args) => {
      if (args[0] === failId) throw new Error('synthetic incoming settlement failure');
      return settle(...args);
    };
    service = fixture.createService({ store });
    const incoming = fixture.insertFinalGift({ giftId: 'gift-a', overtimeEpoch: 1 });
    failId = incoming.giftEventId;
    assert.throws(() => service.finalizeGift(incoming), /synthetic incoming settlement failure/);
    service.finalizeGift(events[0]);
    fixture.clock.advance(0);
    assert.equal(fixture.getSettlement(events.at(-1).giftEventId).status, 'applied');
    assert.equal(fixture.getSettlement(incoming.giftEventId).status, 'pending');
    assert.equal(service.getSnapshot().effectiveRemainingMs, 250_000);
    failId = 0;
    fixture.clock.advance(999);
    assert.equal(fixture.getSettlement(incoming.giftEventId).status, 'pending');
    fixture.clock.advance(1);
    assert.equal(fixture.getSettlement(incoming.giftEventId).status, 'applied');
    assert.equal(fixture.countSettlements(incoming.giftEventId), 1);
    assert.equal(service.getSnapshot().effectiveRemainingMs, 251_000);
  } finally {
    service.dispose();
    fixture.close();
  }
});

test('an arriving checkpoint failure suspends the sweep until its retry delay', () => {
  const fixture = createFixture();
  let service = fixture.createService();
  try {
    service.act('enable');
    service.replaceRules([fixedRule('gift-a', 1)]);
    service.dispose();
    const events = Array.from({ length: 150 }, () => fixture.insertFinalGift({ giftId: 'gift-a', overtimeEpoch: 1 }));
    const store = createOvertimeStore(fixture.db.giftDb);
    const settle = store.settleFinal;
    let blockedId = 0;
    let blockedAttempts = 0;
    store.settleFinal = (...args) => {
      if (args[0] === blockedId) blockedAttempts++;
      return settle(...args);
    };
    service = fixture.createService({ store });
    const incoming = fixture.insertFinalGift({ giftId: 'gift-a', overtimeEpoch: 1 });
    blockedId = incoming.giftEventId;
    fixture.db.giftDb.exec(`CREATE TRIGGER fail_checkpoint BEFORE INSERT ON overtime_settlements
      WHEN NEW.gift_event_id = ${blockedId} BEGIN SELECT RAISE(ABORT, 'synthetic incoming checkpoint failure'); END`);
    assert.throws(() => service.finalizeGift(incoming), /synthetic incoming checkpoint failure/);
    fixture.clock.advance(999);
    assert.equal(blockedAttempts, 1);
    fixture.db.giftDb.exec('DROP TRIGGER fail_checkpoint');
    fixture.clock.advance(1);
    assert.equal(fixture.getSettlement(events.at(-1).giftEventId).status, 'applied');
    assert.equal(fixture.getSettlement(incoming.giftEventId).status, 'applied');
    assert.equal(service.getSnapshot().effectiveRemainingMs, 151_000);
  } finally {
    service.dispose();
    fixture.close();
  }
});

test('a pending settlement keeps its fallback delay when the retry checkpoint cannot be saved', () => {
  const fixture = createFixture();
  let service = fixture.createService();
  try {
    service.act('enable');
    service.replaceRules([fixedRule('gift-a', 1)]);
    service.dispose();
    const event = fixture.insertFinalGift({ giftId: 'gift-a', overtimeEpoch: 1 });
    const store = createOvertimeStore(fixture.db.giftDb);
    const settle = store.settleFinal;
    const recordFailure = store.recordFailure;
    let attempts = 0;
    let blocked = true;
    store.settleFinal = (...args) => {
      if (args[0] === event.giftEventId) {
        attempts++;
        if (blocked) throw new Error('synthetic settlement unavailable');
      }
      return settle(...args);
    };
    store.recordFailure = (...args) => {
      if (blocked) throw new Error('synthetic retry checkpoint unavailable');
      return recordFailure(...args);
    };
    service = fixture.createService({ store });
    assert.equal(fixture.getSettlement(event.giftEventId).status, 'pending');
    assert.equal(attempts, 1);
    const incoming = fixture.insertFinalGift({ giftId: 'gift-a', overtimeEpoch: 1 });
    assert.equal(service.finalizeGift(incoming), true, 'fallback pauses recovery without blocking incoming gifts');
    assert.equal(fixture.getSettlement(incoming.giftEventId).status, 'applied');
    fixture.clock.advance(999);
    assert.equal(attempts, 1);
    blocked = false;
    fixture.clock.advance(1);
    assert.equal(attempts, 2);
    assert.equal(fixture.getSettlement(event.giftEventId).status, 'applied');
    assert.equal(fixture.countSettlements(event.giftEventId), 1);
    assert.equal(service.getSnapshot().effectiveRemainingMs, 2_000);
  } finally {
    service.dispose();
    fixture.close();
  }
});

for (const restart of ['pause', 'reload']) {
  test(`${restart} restarts compensation from earlier final rows`, () => {
    const fixture = createFixture();
    let service = fixture.createService();
    try {
      service.act('enable');
      service.replaceRules([fixedRule('gift-a', 1)]);
      service.dispose();
      const early = fixture.insertProgressGift({ giftId: 'gift-a', overtimeEpoch: 1 });
      const events = Array.from({ length: 150 }, () => fixture.insertFinalGift({ giftId: 'gift-a', overtimeEpoch: 1 }));
      service = fixture.createService();
      if (restart === 'pause') service.pauseRecovery();
      fixture.finalizeGift(early.giftEventId);
      if (restart === 'pause') service.resumeRecovery();
      else service.reloadState();
      assert.equal(fixture.getSettlement(early.giftEventId).status, 'applied');
      fixture.clock.advance(0);
      assert.equal(fixture.getSettlement(events.at(-1).giftEventId).status, 'applied');
      assert.equal(service.getSnapshot().effectiveRemainingMs, 151_000);
    } finally {
      service.dispose();
      fixture.close();
    }
  });
}

for (const pendingProgress of [false, true]) {
  test(`a failed settlement rolls back and retries with pending progress=${pendingProgress}`, () => {
    const fixture = createFixture();
    let attempts = 0;
    const service = fixture.createService({
      randomInt() {
        attempts += 1;
        if (attempts === 1) throw new Error('simulated random failure');
        return 0;
      },
    });
    const consumer = createOvertimeConsumer({ service });

    try {
      service.act('enable');
      service.setTime({ remainingSeconds: 10 });
      service.replaceRules([
        {
          giftId: 'blind',
          giftName: 'Blind',
          imagePath: '',
          mode: 'random',
          outcomes: [
            { seconds: 60, weight: 1 },
            { seconds: -30, weight: 1 },
          ],
          enabled: true,
          sortOrder: 0,
        },
      ]);
      if (pendingProgress) consumer.handle(fixture.insertProgressGift({ giftId: 'blind', overtimeEpoch: 1 }));
      const event = fixture.insertFinalGift({
        giftId: 'blind',
        overtimeEpoch: 1,
      });
      assert.throws(() => consumer.handle(event), /simulated random failure/);
      assert.equal(service.getSnapshot().effectiveRemainingMs, 10_000);
      assert.equal(fixture.getSettlement(event.giftEventId).status, 'pending');
      assert.equal(fixture.getSettlement(event.giftEventId).retry_count, 1);

      fixture.clock.advance(1_000);
      assert.equal(attempts, 2);
      assert.equal(service.getSnapshot().effectiveRemainingMs, 70_000);
      assert.equal(fixture.getSettlement(event.giftEventId).status, 'applied');
    } finally {
      service.dispose();
      fixture.close();
    }
  });
}

test('clearing gifts also clears settlements while preserving overtime configuration', () => {
  const fixture = createFixture();
  const service = fixture.createService();
  const consumer = createOvertimeConsumer({ service });

  try {
    service.act('enable');
    service.setTime({ remainingSeconds: 10 });
    service.replaceRules([fixedRule('gift-a', 30)]);
    const event = fixture.insertFinalGift({
      giftId: 'gift-a',
      overtimeEpoch: 1,
    });
    consumer.handle(event);

    const timestamp = new Date().toISOString();
    const sourceId = fixture.db.giftDb
      .prepare(
        `
        INSERT INTO gift_sources (source_key, created_at, updated_at)
        VALUES (?, ?, ?)
      `,
      )
      .run('a'.repeat(64), timestamp, timestamp).lastInsertRowid;
    fixture.db.giftDb
      .prepare('INSERT INTO gift_sync_state (source_id, updated_at) VALUES (?, ?)')
      .run(sourceId, timestamp);
    fixture.db.giftDb.prepare('UPDATE gift_events SET source_id = ? WHERE id = ?').run(sourceId, event.giftEventId);

    clearGiftData(fixture.db.giftDb, { sourceId: Number(sourceId) });

    assert.equal(fixture.db.giftDb.prepare('SELECT COUNT(*) AS count FROM gift_events').get().count, 0);
    assert.equal(fixture.db.giftDb.prepare('SELECT COUNT(*) AS count FROM overtime_settlements').get().count, 0);
    assert.equal(service.getSnapshot().enabled, true);
    assert.equal(service.getSnapshot().rules.length, 1);
  } finally {
    service.dispose();
    fixture.close();
  }
});

test('same-ID names and prices settle only their bound identity, including replay and restart', () => {
  const fixture = createFixture();
  let service = fixture.createService();
  const rules = [
    ['旧礼物', 1000, 30],
    ['新礼物', 1000, 60],
    ['新礼物', 2000, 90],
  ].map(([name, priceRaw, seconds], index) => {
    const giftIdentity = { priceRaw, coinType: 'gold', bagGift: false };
    giftIdentity.variantId = giftVariantId({
      ...giftIdentity,
      giftId: '34832',
      name,
    });
    return {
      ...fixedRule('34832', seconds, index),
      giftName: name,
      giftIdentity,
    };
  });
  try {
    service.act('enable');
    service.replaceRules(rules);
    assert.equal(service.getSnapshot().rules.length, 3);
    let expected = 0;
    for (const rule of rules) {
      const event = fixture.insertFinalGift({
        giftId: rule.giftId,
        giftName: rule.giftName,
        giftVariantId: rule.giftIdentity.variantId,
        overtimeEpoch: 1,
      });
      assert.equal(service.finalizeGift(event), true);
      expected += rule.fixedSeconds * 1000;
      assert.equal(service.getSnapshot().effectiveRemainingMs, expected);
      assert.equal(service.finalizeGift(event), false);
      assert.deepEqual(
        JSON.parse(fixture.getSettlement(event.giftEventId).rule_snapshot_json).giftIdentity,
        rule.giftIdentity,
      );
    }
    const unknown = fixture.insertFinalGift({
      giftId: '34832',
      giftName: '新礼物',
      overtimeEpoch: 1,
    });
    assert.equal(service.finalizeGift(unknown), false);
    assert.equal(fixture.getSettlement(unknown.giftEventId).status, 'ignored');
    service.dispose();
    service = fixture.createService();
    assert.equal(service.getSnapshot().rules.length, 3);
    assert.equal(service.getSnapshot().effectiveRemainingMs, expected);
    assert.throws(() => service.replaceRules([rules[0], rules[0]]), /duplicate/);
    assert.throws(() => service.replaceRules([{ ...rules[0], giftName: '伪造名字' }]), /礼物身份/);
  } finally {
    service.dispose();
    fixture.close();
  }
});

test('legacy numeric rules retain effects but need reselection, and ignored history stays ignored', () => {
  const fixture = createFixture();
  const service = fixture.createService();
  try {
    service.act('enable');
    service.replaceRules([{ ...fixedRule('34832', -45), giftName: '旧礼物' }]);
    const oldRule = service.getSnapshot().rules[0];
    assert.equal(oldRule.bindingStatus, 'needs-selection');
    assert.equal(oldRule.fixedEffect.value, 45);
    service.setTime({ remainingSeconds: 200 });
    const identity = { priceRaw: 1000, coinType: 'gold', bagGift: false };
    identity.variantId = giftVariantId({
      ...identity,
      giftId: '34832',
      name: '新礼物',
    });
    const ignored = fixture.insertFinalGift({
      giftId: '34832',
      giftName: '新礼物',
      giftVariantId: identity.variantId,
      overtimeEpoch: 1,
    });
    assert.equal(service.finalizeGift(ignored), false);
    service.replaceRules([{ ...oldRule, giftName: '新礼物', giftIdentity: identity }]);
    assert.equal(service.getSnapshot().rules[0].bindingStatus, 'bound');
    assert.equal(service.finalizeGift(ignored), false);
    const next = fixture.insertFinalGift({
      giftId: '34832',
      giftName: '新礼物',
      giftVariantId: identity.variantId,
      overtimeEpoch: 1,
    });
    assert.equal(service.finalizeGift(next), true);
    assert.equal(service.getSnapshot().effectiveRemainingMs, 155000);
  } finally {
    service.dispose();
    fixture.close();
  }
});

test('1000 distinct final gifts and their replays settle once with one countdown timer', (t) => {
  const fixture = createFixture();
  const timers = new Set();
  let peakTimers = 0;
  const service = fixture.createService({
    setTimeout(callback, delay) {
      const timer = fixture.clock.setTimeout(callback, delay);
      timers.add(timer);
      peakTimers = Math.max(peakTimers, timers.size);
      return timer;
    },
    clearTimeout(timer) {
      timers.delete(timer);
      fixture.clock.clearTimeout(timer);
    },
  });
  const projection = createGiftProjectionService(
    { store: createGiftProjectionStore(fixture.db.giftDb), settings: () => ({}) },
    {
      getOvertimeEpoch: service.getCurrentEpoch,
      onGiftFinalized: (row) => service.finalizeGift({ giftEventId: row.id }),
    },
  );
  t.after(() => {
    projection.dispose();
    service.dispose();
    fixture.close();
  });
  service.act('enable');
  service.setTime({ remainingSeconds: 10 });
  service.act('start');
  service.replaceRules([{ giftId: 'guard-3', giftName: '舰长', mode: 'fixed', fixedSeconds: 1, enabled: true }]);
  const source = createGiftSource(fixture.db.giftDb);
  for (let index = 0; index < 1000; index++) {
    const event = makeProcessedGiftEvent(
      { giftId: '10003', giftName: '舰长' },
      {
        eventId: `pressure-${index}`,
        cursor: index + 1,
      },
    );
    normalizeProcessedGiftEvent(event);
    projection.importProcessedEvent(event, source);
    projection.importProcessedEvent(event, source);
  }
  assert.equal(fixture.db.giftDb.prepare('SELECT COUNT(*) AS count FROM overtime_settlements').get().count, 1000);
  assert.equal(service.getSnapshot().effectiveRemainingMs, 1_010_000);
  assert.equal(peakTimers, 1);
  assert.equal(timers.size, 1);
  projection.dispose();
  service.dispose();
  assert.equal(timers.size, 0);
});
