'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { invokeBodyRoute } = require('../helpers/route-invoke');
const { routes } = require('../../src/server/routes/data-routes');

const clearAllRoute = routes['POST /api/database/clear-all'];
const clearGiftsRoute = routes['POST /api/database/clear-gifts'];

function createRouteContext(result) {
  const calls = [];
  return {
    calls,
    context: {
      data: { clearAll() { calls.push('clear'); return result; } },
      gifts: { pauseDetection() {}, resumeDetection() {} },
      overtime: { pauseRecovery() {}, resumeRecovery() {} },
      giftSync: { rebuild() { calls.push('rebuild'); } },
      broadcastSnapshot(reason) { calls.push(reason); },
      cloudSync: { request(scope) { calls.push(scope); } },
    },
  };
}

test('clear-all route requires confirmation before invoking maintenance', async () => {
  const { context, calls } = createRouteContext();
  const { status, body } = await invokeBodyRoute(clearAllRoute, context, {});
  assert.equal(status, 400);
  assert.equal(body.ok, false);
  assert.deepEqual(calls, []);
});

for (const result of [
  { cleared: true, giftProjectionReset: { sourceId: 7, projectionGeneration: 2 } },
  { cleared: false },
  { partial: true, committed: ['giftDb'], giftProjectionReset: { sourceId: 7, projectionGeneration: 2 }, error: 'Commit failed' },
]) {
  test('clear-all route maps the result and notifies only after non-partial maintenance: ' + JSON.stringify(result), async () => {
    const { context, calls } = createRouteContext(result);
    const { status, body } = await invokeBodyRoute(clearAllRoute, context, { confirm: true });
    if (result.partial) {
      assert.equal(status, 500);
      assert.deepEqual(body, { ok: false, partial: true, error: result.error, data: result });
    } else {
      assert.equal(status, 200);
      assert.deepEqual(body, { ok: true, data: result });
    }
    assert.deepEqual(calls, ['clear', ...(result.giftProjectionReset ? ['rebuild'] : []),
      ...(result.partial ? [] : ['database:clear-all', 'songs'])]);
  });
}

async function clearGifts(failure) {
  const calls = [];
  const context = {
    data: {
      clearGifts() {
        calls.push('local:clear');
        if (failure === 'local') throw new Error('local database unavailable');
        return {
          gifts: 12,
          overtimeSettlements: 3,
          projectionReset: { sourceId: 7, projectionGeneration: 2 },
        };
      },
    },
    giftSync: {
      async clearRemote() {
        calls.push('remote:clear');
        if (failure === 'remote') throw Object.assign(new Error('HTTP_404'), { code: 'HTTP_404' });
        return {
          ok: true,
          deletedCounts: { giftEvents: 12, giftEventDeliveries: 10 },
          syncEpoch: 'epoch-2',
        };
      },
      rebuild() {
        calls.push('gift-sync:rebuild');
        return Promise.resolve(true);
      },
    },
    broadcastSnapshot(reason) {
      calls.push(`broadcast:${reason}`);
    },
  };
  const { status, body } = await invokeBodyRoute(clearGiftsRoute, context, { confirm: true });
  return { calls, status, body };
}

test('gift database clear deletes remotely before clearing and rebuilding locally', async () => {
  const { calls, status, body } = await clearGifts();
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  assert.deepEqual(body.data.remoteDeletedCounts, {
    giftEvents: 12,
    giftEventDeliveries: 10,
  });
  assert.deepEqual(calls, ['remote:clear', 'local:clear', 'gift-sync:rebuild', 'broadcast:database:clear-gifts']);
});

test('gift database clear preserves local data when server deletion fails', async () => {
  const { status, calls } = await clearGifts('remote');
  assert.equal(status, 502);
  assert.deepEqual(calls, ['remote:clear']);
});

test('gift database clear reports a partial result and rebuilds after local failure', async () => {
  const { status, body, calls } = await clearGifts('local');
  assert.equal(status, 500);
  assert.equal(body.partial, true);
  assert.deepEqual(calls, ['remote:clear', 'local:clear', 'gift-sync:rebuild']);
});
