'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { RemoteLicenseError } = require('../../src/electron/license/remote-license-error');
const { GiftSyncState, createRemoteGiftController } = require('../../src/electron/remote-gift-controller');
const { createFixture: createLedger } = require('../helpers/gift-query-fixture');
const { getBlindBoxAnalysis } = require('../../src/bilibili/gift/blind-box-analysis');
const { normalizeProcessedGiftPage } = require('../../src/shared/processed-gift-contract');
const {
  capabilityPage,
  createDeferred,
  createFixture,
  historyPage,
  legacyPage,
  makeEvent,
  waitFor,
} = require('../helpers/remote-gift-controller-fixture');

test('a normal cursor check reconciles renamed historical viewers once and offline reads reuse the evidence', async (t) => {
  const ledger = createLedger({
    importHistoryRecord: () => assert.fail('backfill re-imported history'),
    importLiveEvent: () => assert.fail('historical evidence replayed a gift'),
  });
  t.after(() => ledger.close());
  const source = ledger.resolveSource('a'.repeat(64));
  const other = ledger.resolveSource('b'.repeat(64));
  ledger.setActiveSource(source.id);
  const blind = { isBlindBox: true, blindBoxPrice: 1, blindBoxName: '心动盲盒' };
  ledger.insertGift(source.id, 'before', { ...blind, userName: '旧昵称' });
  ledger.insertGift(source.id, 'after', { ...blind, userName: '新昵称' });
  ledger.insertGift(source.id, 'unknown', { ...blind, userName: '新昵称' });
  ledger.insertGift(other.id, 'before', blind);
  ledger.store.commitHistoryPage({ sourceId: source.id, projectionGeneration: 1, records: [], nextPageToken: null,
    hasMore: false, recoveryCursor: 10, syncEpoch: 'epoch-1' });
  const analysis = (viewer = '') => getBlindBoxAnalysis(ledger.context, { startDate: '2026-09-01', viewer });
  assert.ok(analysis().items.some(item => item.viewer === 'name:旧昵称'));
  const batches = [];
  const f = createFixture({
    getGiftEventsPage({ blindBoxEvents = [] }) {
      batches.push(blindBoxEvents);
      return normalizeProcessedGiftPage(capabilityPage({ blindBoxViewers: blindBoxEvents.map(eventId => ({
        eventId, viewerKey: eventId === 'unknown' ? null : 'a'.repeat(64),
      })) }), blindBoxEvents);
    },
  });
  Object.assign(f.options.runtime, {
    resolveGiftSource: key => ({ id: source.id, sourceKey: key }),
    getGiftSyncState: ledger.store.getState,
    listMissingBlindBoxViewers: ledger.store.listMissingBlindBoxViewers,
    commitGiftCatchUpPage: ledger.store.commitCatchUpPage,
  });
  const controller = createRemoteGiftController(f.options);
  t.after(() => controller.dispose());
  await controller.start();
  assert.deepEqual(batches.filter(ids => ids.length).map(ids => ids.toSorted()), [['after', 'before', 'unknown']]);
  const pulls = batches.length;
  f.scheduledTimers.at(-1).callback();
  await controller.whenIdle();
  assert.equal(batches.length, pulls + 1);
  assert.deepEqual(batches.at(-1), []);
  controller.stop();
  const merged = analysis().items.find(item => item.boxCount === 2);
  assert.equal(merged.userName, '新昵称');
  assert.equal(analysis().filters.viewers.length, 2);
  assert.equal(analysis('name:旧昵称').filters.selectedViewer, merged.viewer);
  assert.deepEqual(ledger.store.listMissingBlindBoxViewers(other.id), ['before']);
});

test('unchanged retention summaries preserve the live stream and only request daily maintenance once', async (t) => {
  const f = createFixture({
    initialState: { bootstrapComplete: true, finalCursor: 10, syncEpoch: 'epoch-1' },
    discovery: capabilityPage({ giftRetentionVersion: 1 }),
  });
  let time = Date.parse('2026-09-01T02:00:00Z');
  let summaries = 0;
  let maintenance = 0;
  f.options.now = () => new Date(time).toISOString();
  f.options.runtime.getGiftRetentionProgress = () => ({ active: { revision: 1, detail_start: '2026-06-01' } });
  f.options.runtime.pruneLocalGiftRetention = () => maintenance++;
  f.options.licenseManager.getGiftSummariesInternal = async () => {
    summaries++;
    return { revision: 1, syncEpoch: 'epoch-1', detailStart: '2026-06-01', rows: [], hasMore: false };
  };
  const controller = createRemoteGiftController(f.options);
  t.after(() => controller.dispose());
  await controller.start();
  const pulls = f.pullCalls.length;
  for (const milliseconds of [10000, 600000, 86400000]) {
    time += milliseconds;
    f.scheduledTimers.at(-1).callback();
    await controller.whenIdle();
  }
  assert.equal(controller.getStatus().state, GiftSyncState.LIVE);
  assert.equal(summaries, 3);
  assert.equal(f.streamSignals.length, 1);
  assert.equal(f.streamSignals[0].aborted, false);
  assert.equal(f.pullCalls.length - pulls, 3);
  assert.equal(maintenance, 2);
});

test('retention staging invalidates a pending SSE reconnect and honors its remaining Retry-After', async (t) => {
  const f = createFixture({
    initialState: { bootstrapComplete: true, finalCursor: 10, syncEpoch: 'epoch-1' },
    discovery: capabilityPage({ giftRetentionVersion: 1 }),
  });
  const { runtime, licenseManager } = f.options;
  const current = { revision: 1, syncEpoch: 'epoch-1', detailStart: '2026-06-01', rows: [], hasMore: false };
  let time = Date.parse('2026-09-01T02:00:00Z');
  f.options.now = () => new Date(time).toISOString();
  runtime.getGiftRetentionProgress = () => ({ active: { revision: 1, detail_start: current.detailStart } });
  runtime.commitGiftSummaryPage = ({ page }) => ({ staging: {
    id: 2, member_snapshot_id: 1, covered_cursor: 10,
    phase: page.hasMore ? 'summaries' : 'catchup', summary_page_token: page.nextPageToken,
  } });
  let activations = 0;
  runtime.activateGiftRetention = () => { activations++; };
  runtime.pruneLocalGiftRetention = () => {};
  licenseManager.getGiftSummariesInternal = async () => current;
  const disconnect = createDeferred();
  const watch = licenseManager.watchGiftEventsInternal;
  licenseManager.watchGiftEventsInternal = options => {
    const connection = watch(options);
    return f.streamSignals.length === 1 ? Promise.race([connection, disconnect.promise]) : connection;
  };
  const controller = createRemoteGiftController(f.options);
  t.after(() => controller.dispose());
  await controller.start();
  const firstStream = f.stream;
  const summary = createDeferred();
  const lastPage = createDeferred();
  const tokens = [];
  licenseManager.getGiftSummariesInternal = ({ pageToken }) => {
    tokens.push(pageToken);
    return pageToken === null ? summary.promise : lastPage.promise;
  };
  time += 600_000;
  f.scheduledTimers.at(-1).callback();
  await waitFor(() => tokens.length === 1);
  disconnect.reject(Object.assign(new Error('disconnected'), { retryAfterMs: 60_000 }));
  await waitFor(() => f.scheduledTimers.at(-1).delay === 60_000);
  const pendingRetry = f.scheduledTimers.at(-1);
  summary.resolve({ ...current, revision: 2, hasMore: true, nextPageToken: 'next' });
  await waitFor(() => tokens.includes('next'));
  assert.equal(controller.getStatus().state, GiftSyncState.BOOTSTRAPPING);
  pendingRetry.callback();
  firstStream.onEvent(makeEvent('stale-final', 11));
  assert.equal(f.streamSignals.length, 1);
  assert.equal(controller.getStatus().state, GiftSyncState.BOOTSTRAPPING);
  assert.equal(controller.getCursor(), 10);

  const validatedBeforeActivation = f.runtimeState.lastValidatedAt;
  const readsBeforeActivation = f.pullCalls.length;
  time += 10_000;
  lastPage.resolve({ ...current, revision: 2 });
  await controller.whenIdle();
  assert.equal(activations, 1);
  assert.equal(f.streamSignals.length, 1);
  assert.equal(f.pullCalls.length, readsBeforeActivation);
  assert.equal(f.runtimeState.lastValidatedAt, validatedBeforeActivation);
  const remainingRetry = f.scheduledTimers.at(-1);
  assert.equal(remainingRetry.delay, 50_000);
  time += remainingRetry.delay;
  remainingRetry.callback();
  await controller.whenIdle();
  assert.equal(f.streamSignals.length, 2);
  assert.equal(controller.getStatus().state, GiftSyncState.LIVE);
  assert.equal(f.pullCalls.length, readsBeforeActivation + 1);
  assert.equal(f.runtimeState.lastValidatedAt, f.options.now());
});

test('silent open SSE recovers finals and later ticks use the advanced cursor', async () => {
  let catchUpCalls = 0;
  const fixture = createFixture({
    getGiftEventsPage(input) {
      if (!Object.hasOwn(input, 'after')) return capabilityPage({ latestCursor: 10 });
      catchUpCalls += 1;
      if (catchUpCalls === 1) return capabilityPage({ nextCursor: 10, latestCursor: 10 });
      if (catchUpCalls === 2) {
        return capabilityPage({
          events: [makeEvent('silent-final', 11)],
          nextCursor: 11,
          latestCursor: 11,
        });
      }
      return capabilityPage({ nextCursor: 11, latestCursor: 11 });
    },
  });
  const controller = createRemoteGiftController(fixture.options);

  await controller.start();
  await controller.whenIdle();

  const firstTimer = fixture.scheduledTimers.find((timer) => timer.delay === 10_000);
  assert.ok(firstTimer);
  firstTimer.callback();
  await controller.whenIdle();

  assert.deepEqual(fixture.liveImports, ['silent-final']);
  assert.equal(controller.getCursor(), 11);
  assert.equal(controller.getStatus().state, GiftSyncState.LIVE);

  const secondTimer = fixture.scheduledTimers.at(-1);
  assert.notEqual(secondTimer, firstTimer);
  assert.equal(secondTimer.delay, 10_000);
  secondTimer.callback();
  await controller.whenIdle();

  assert.equal(catchUpCalls, 3);
  assert.deepEqual(fixture.pullCalls, [null, 10, 10, 11]);
  assert.equal(controller.getCursor(), 11);
  assert.equal(controller.getStatus().state, GiftSyncState.LIVE);
  controller.dispose();
});

test('silent-stream reconciliation does not overlap a pending cursor pull', async () => {
  let catchUpCalls = 0;
  const pending = createDeferred();
  const fixture = createFixture({
    getGiftEventsPage(input) {
      if (!Object.hasOwn(input, 'after')) return capabilityPage({ latestCursor: 10 });
      catchUpCalls += 1;
      if (catchUpCalls === 1) return capabilityPage({ nextCursor: 10, latestCursor: 10 });
      return pending.promise;
    },
  });
  const controller = createRemoteGiftController(fixture.options);

  await controller.start();
  await controller.whenIdle();

  const timer = fixture.scheduledTimers.find((scheduled) => scheduled.delay === 10_000);
  assert.ok(timer);
  timer.callback();
  await waitFor(() => catchUpCalls === 2);

  timer.callback();
  await Promise.resolve();
  assert.equal(catchUpCalls, 2);
  assert.equal(controller.getStatus().state, GiftSyncState.CATCHING_UP);

  pending.resolve(capabilityPage({ nextCursor: 10, latestCursor: 10 }));
  await controller.whenIdle();
  assert.equal(controller.getStatus().state, GiftSyncState.LIVE);
  controller.dispose();
});

for (const action of ['stop', 'dispose']) {
  test(`${action} invalidates a silent-stream reconciliation callback before it pulls`, async () => {
    const fixture = createFixture();
    const controller = createRemoteGiftController(fixture.options);

    await controller.start();
    await controller.whenIdle();
    const timer = fixture.scheduledTimers.find((scheduled) => scheduled.delay === 10_000);
    assert.ok(timer);
    const pullCount = fixture.pullCalls.length;

    controller[action]();
    timer.callback();
    await controller.whenIdle();

    assert.equal(timer.cleared, true);
    assert.equal(fixture.pullCalls.length, pullCount);
    assert.deepEqual(fixture.liveImports, []);
    assert.equal(controller.getStatus().state, GiftSyncState.OFFLINE);
    controller.dispose();
  });
}

test('restart invalidates the previous silent-stream callback', async () => {
  const fixture = createFixture();
  const controller = createRemoteGiftController(fixture.options);

  await controller.start();
  await controller.whenIdle();
  const timer = fixture.scheduledTimers.find((scheduled) => scheduled.delay === 10_000);
  assert.ok(timer);

  const restarted = controller.start();
  timer.callback();
  assert.equal(timer.cleared, true);
  assert.equal(fixture.liveImports.length, 0);
  assert.equal(await restarted, true);
  await controller.whenIdle();

  assert.deepEqual(fixture.liveImports, []);
  assert.equal(controller.getStatus().state, GiftSyncState.LIVE);
  controller.dispose();
});

test('authorization epoch fence rejects a stale silent-stream callback', async () => {
  const fixture = createFixture();
  const controller = createRemoteGiftController(fixture.options);

  await controller.start();
  await controller.whenIdle();
  const timer = fixture.scheduledTimers.find((scheduled) => scheduled.delay === 10_000);
  assert.ok(timer);
  fixture.authorization.epoch += 1;
  const pullCount = fixture.pullCalls.length;

  timer.callback();
  await controller.whenIdle();

  assert.equal(fixture.pullCalls.length, pullCount + 2);
  assert.deepEqual(fixture.liveImports, []);
  assert.equal(controller.getStatus().state, GiftSyncState.LIVE);
  controller.dispose();
});

test('legacy reconciliation remains LEGACY_PARTIAL after a silent-stream pull', async () => {
  let legacyPulls = 0;
  const fixture = createFixture({
    discovery: legacyPage({ nextCursor: 5 }),
    streamEpoch: null,
    getGiftEventsPage(input) {
      if (!Object.hasOwn(input, 'after')) return legacyPage({ nextCursor: 5 });
      legacyPulls += 1;
      return legacyPage({
        events: legacyPulls === 1 ? [makeEvent('legacy-silent', 6)] : [],
        nextCursor: 6,
      });
    },
  });
  const controller = createRemoteGiftController(fixture.options);

  await controller.start();
  await controller.whenIdle();

  const timer = fixture.scheduledTimers.find((scheduled) => scheduled.delay === 10_000);
  assert.ok(timer);
  timer.callback();
  await controller.whenIdle();

  assert.deepEqual(fixture.liveImports, ['legacy-silent']);
  assert.equal(controller.getCursor(), 6);
  assert.equal(controller.getStatus().state, GiftSyncState.LEGACY_PARTIAL);
  assert.equal(fixture.activeContexts.at(-1).partial, true);
  controller.dispose();
});

test('repeated transient recovery failures back off and stop invalidates the retry', async () => {
  let attempts = 0;
  const fixture = createFixture({
    getGiftEventsPage() {
      attempts += 1;
      throw Object.assign(new Error('REQUEST_TIMEOUT'), { retryable: true });
    },
  });
  const controller = createRemoteGiftController(fixture.options);
  await controller.start();
  fixture.scheduledTimers[0].callback();
  await controller.whenIdle();
  assert.deepEqual(fixture.timerDelays, [1000, 2000]);
  controller.stop();
  fixture.scheduledTimers[1].callback();
  await controller.whenIdle();
  assert.equal(attempts, 2);
  controller.dispose();
});

test('a timed-out live pull retries the durable cursor on the same stream and recovers missing finals once', async (t) => {
  const f = createFixture();
  const controller = createRemoteGiftController(f.options);
  t.after(() => controller.dispose());
  await controller.start();
  const pulls = [];
  const missed = makeEvent('missed', 11);
  const notified = makeEvent('notified', 12);
  f.options.licenseManager.getGiftEventsInternal = async ({ after }) => {
    pulls.push(after);
    if (pulls.length === 1) throw new RemoteLicenseError('REQUEST_TIMEOUT', undefined, { retryable: true });
    return capabilityPage({ events: [missed, notified], latestCursor: 12 });
  };
  const poll = f.scheduledTimers.at(-1);
  poll.callback();
  await controller.whenIdle();
  assert.equal(controller.getStatus().state, GiftSyncState.CATCHING_UP);
  assert.equal(f.activeContexts.at(-1).partial, true);
  assert.equal(f.streamSignals[0].aborted, false);
  const retry = f.scheduledTimers.at(-1);
  assert.equal(retry.delay, 1_000);
  f.stream.onEvent(notified);
  poll.callback();
  await controller.whenIdle();
  assert.deepEqual(pulls, [10]);
  retry.callback();
  await controller.whenIdle();
  f.stream.onEvent(notified);
  assert.deepEqual(pulls, [10, 10]);
  assert.deepEqual(f.liveImports, ['missed', 'notified']);
  assert.equal(f.streamSignals.length, 1);
  assert.equal(controller.getCursor(), 12);
  assert.equal(controller.getStatus().state, GiftSyncState.LIVE);
  assert.equal(f.scheduledTimers.at(-1).delay, 10_000);
});

test('a second failed cursor read escalates to full recovery on the existing backoff', async (t) => {
  let failures = 0;
  const f = createFixture({
    getGiftEventsPage() {
      if (failures > 0) {
        failures--;
        throw new RemoteLicenseError('NETWORK_UNAVAILABLE', undefined, { retryable: true });
      }
      return capabilityPage();
    },
  });
  const controller = createRemoteGiftController(f.options);
  t.after(() => controller.dispose());
  await controller.start();
  failures = 2;
  f.scheduledTimers.at(-1).callback();
  await controller.whenIdle();
  f.scheduledTimers.at(-1).callback();
  await controller.whenIdle();
  assert.equal(controller.getStatus().state, GiftSyncState.ERROR);
  assert.equal(f.streamSignals[0].aborted, true);
  const recovery = f.scheduledTimers.at(-1);
  assert.equal(recovery.delay, 2_000);
  recovery.callback();
  await controller.whenIdle();
  assert.deepEqual(f.pullCalls, [null, 10, 10, 10, null, 10]);
  assert.equal(f.streamSignals.length, 2);
  assert.equal(controller.getStatus().state, GiftSyncState.LIVE);
});

for (const timing of ['before', 'after']) {
  test(`a pull failing ${timing} SSE reopens leaves recovery to the replacement stream`, async (t) => {
    const pull = createDeferred();
    const close = createDeferred();
    const f = createFixture({
      getGiftEventsPage() {
        return f.pullCalls.length === 3 ? pull.promise : capabilityPage();
      },
    });
    const { licenseManager } = f.options;
    const watch = licenseManager.watchGiftEventsInternal;
    licenseManager.watchGiftEventsInternal = options => {
      const stream = watch(options);
      return f.streamSignals.length === 1 ? Promise.race([stream, close.promise]) : stream;
    };
    const controller = createRemoteGiftController(f.options);
    t.after(() => controller.dispose());
    await controller.start();
    f.scheduledTimers.at(-1).callback();
    await waitFor(() => f.pullCalls.length === 3);
    close.reject(new RemoteLicenseError('HTTP_503', undefined, { retryable: true, retryAfterMs: 60_000 }));
    await waitFor(() => controller.getStatus().state === GiftSyncState.OFFLINE);
    const reconnect = f.scheduledTimers.at(-1);
    assert.equal(reconnect.delay, 60_000);
    if (timing === 'after') reconnect.callback();
    pull.reject(new RemoteLicenseError('REQUEST_TIMEOUT', undefined, { retryable: true }));
    await controller.whenIdle();
    if (timing === 'before') {
      assert.equal(reconnect.cleared, undefined);
      assert.equal(controller.getStatus().state, GiftSyncState.OFFLINE);
      reconnect.callback();
      await controller.whenIdle();
    }
    assert.deepEqual(f.pullCalls, [null, 10, 10, 10]);
    assert.equal(f.streamSignals.length, 2);
    assert.equal(controller.getStatus().state, GiftSyncState.LIVE);
  });
}

test('an in-flight HTTP failure cannot shorten the same source stream retry deadline', async (t) => {
  const pull = createDeferred();
  const disconnected = createDeferred();
  const f = createFixture();
  let time = Date.parse(f.options.now());
  f.options.now = () => new Date(time).toISOString();
  const watch = f.options.licenseManager.watchGiftEventsInternal;
  f.options.licenseManager.watchGiftEventsInternal = options => Promise.race([watch(options), disconnected.promise]);
  const controller = createRemoteGiftController(f.options);
  t.after(() => controller.dispose());
  await controller.start();
  const read = f.options.licenseManager.getGiftEventsInternal;
  f.options.licenseManager.getGiftEventsInternal = () => pull.promise;
  f.scheduledTimers.at(-1).callback();
  await waitFor(() => controller.getStatus().state === GiftSyncState.CATCHING_UP);
  disconnected.reject(new RemoteLicenseError('HTTP_503', undefined, { status: 503, retryable: true, retryAfterMs: 60_000 }));
  await waitFor(() => controller.getStatus().state === GiftSyncState.OFFLINE);
  time += 15_000;
  pull.reject(new RemoteLicenseError('HTTP_502', undefined, { status: 502, retryable: true }));
  await controller.whenIdle();
  const retry = f.scheduledTimers.at(-1);
  assert.equal(retry.delay, 45_000);
  f.options.licenseManager.watchGiftEventsInternal = watch;
  f.options.licenseManager.getGiftEventsInternal = read;
  time += retry.delay;
  retry.callback();
  await controller.whenIdle();
  assert.equal(f.streamSignals.length, 2);
  assert.equal(controller.getStatus().state, GiftSyncState.LIVE);
});

test('an expired in-flight cursor defers its single rebuild until the stream retry deadline', async t => {
  const pull = createDeferred();
  const close = createDeferred();
  const f = createFixture({ getGiftEventsPage: () => f.pullCalls.length === 3 ? pull.promise : capabilityPage() });
  const { licenseManager } = f.options;
  let time = Date.parse(f.options.now());
  f.options.now = () => new Date(time).toISOString();
  const watch = licenseManager.watchGiftEventsInternal;
  licenseManager.watchGiftEventsInternal = options => {
    const stream = watch(options);
    return f.streamSignals.length === 1 ? Promise.race([stream, close.promise]) : stream;
  };
  const controller = createRemoteGiftController(f.options);
  t.after(() => controller.dispose());
  await controller.start();
  f.scheduledTimers.at(-1).callback();
  await waitFor(() => f.pullCalls.length === 3);
  close.reject(new RemoteLicenseError('HTTP_503', undefined, { status: 503, retryable: true, retryAfterMs: 60_000 }));
  await waitFor(() => f.scheduledTimers.at(-1).delay === 60_000);
  const oldTimer = f.scheduledTimers.at(-1);
  time += 15_000;
  pull.reject(new RemoteLicenseError('CURSOR_TOO_OLD', undefined, { status: 409 }));
  await controller.whenIdle();
  oldTimer.callback();
  assert.deepEqual([f.pullCalls.length, f.historyCalls.length, f.resetCalls.length], [3, 1, 0]);
  const retry = f.scheduledTimers.at(-1);
  assert.equal(retry.delay, 45_000);
  time += retry.delay;
  retry.callback();
  await controller.whenIdle();
  assert.deepEqual([f.pullCalls.length, f.historyCalls.length, f.resetCalls.length], [5, 2, 1]);
  assert.equal(controller.getStatus().state, GiftSyncState.LIVE);
});

test('a late cursor page commits once and leaves the next GET to the throttled stream', async (t) => {
  const pull = createDeferred();
  const close = createDeferred();
  const f = createFixture({ getGiftEventsPage() {
    if (f.pullCalls.length === 3) return pull.promise;
    return capabilityPage(f.pullCalls.at(-1) === 11 ? { nextCursor: 11, latestCursor: 11 } : {});
  } });
  const watch = f.options.licenseManager.watchGiftEventsInternal;
  let attempts = 0;
  f.options.licenseManager.watchGiftEventsInternal = options => {
    attempts++;
    if (attempts === 2) {
      throw new RemoteLicenseError('HTTP_503', undefined, { status: 503, retryable: true, retryAfterMs: 60_000 });
    }
    const stream = watch(options);
    return attempts === 1 ? Promise.race([stream, close.promise]) : stream;
  };
  const controller = createRemoteGiftController(f.options);
  t.after(() => controller.dispose());
  await controller.start();
  f.scheduledTimers.at(-1).callback();
  await waitFor(() => f.pullCalls.length === 3);
  close.resolve();
  await waitFor(() => controller.getStatus().state === GiftSyncState.OFFLINE);
  f.scheduledTimers.at(-1).callback();
  await waitFor(() => f.scheduledTimers.at(-1).delay === 60_000);
  const retry = f.scheduledTimers.at(-1);
  pull.resolve(capabilityPage({ events: [makeEvent('late', 11)], nextCursor: 11, latestCursor: 11 }));
  await controller.whenIdle();
  assert.deepEqual(f.pullCalls, [null, 10, 10]);
  assert.deepEqual(f.liveImports, ['late']);
  assert.equal(controller.getCursor(), 11);
  retry.callback();
  await controller.whenIdle();
  assert.deepEqual(f.pullCalls, [null, 10, 10, 11]);
  assert.equal(controller.getStatus().state, GiftSyncState.LIVE);
});

test('catch-up keeps an invalidation that arrives during its pending pull', async () => {
  const fixture = createFixture();
  const controller = createRemoteGiftController(fixture.options);
  await controller.start();
  await controller.whenIdle();
  fixture.stream.onEvent(makeEvent('first', 11));
  assert.equal(controller.getCursor(), 11);
  const first = createDeferred();
  const afters = [];
  let pulls = 0;
  fixture.options.licenseManager.getGiftEventsInternal = async (input) => {
    afters.push(input.after);
    pulls += 1;
    if (pulls === 1) return first.promise;
    return capabilityPage({
      nextCursor: 12,
      latestCursor: 12,
      events: pulls === 2 ? [makeEvent('second', 12)] : [],
    });
  };
  fixture.scheduledTimers.at(-1).callback();
  await waitFor(() => pulls === 1);
  fixture.stream.onEvent(makeEvent('second', 12));
  assert.equal(controller.getCursor(), 11);
  assert.deepEqual(fixture.liveImports, ['first']);
  first.resolve(
    capabilityPage({
      nextCursor: 11,
      latestCursor: 11,
      events: [],
    }),
  );
  await controller.whenIdle();
  assert.equal(controller.getCursor(), 12);
  assert.equal(pulls, 2);
  assert.deepEqual(afters, [11, 11]);
  assert.deepEqual(fixture.liveImports, ['first', 'second']);
  controller.dispose();
});
