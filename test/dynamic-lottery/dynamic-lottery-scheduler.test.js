'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { createRequestScheduler } = require('../../src/bilibili/dynamic-lottery/request-scheduler');
const { openLotteryDatabase } = require('../helpers/dynamic-lottery-fixture');
const { createDynamicLotteryStore } = require('../../src/storage/dynamic-lottery-store');

function createFixture(t, fetchImpl) {
  const db = openLotteryDatabase();
  const store = createDynamicLotteryStore(db);
  let now = 1_000;
  const sleeps = [];
  const scheduler = createRequestScheduler({
    fetchImpl,
    budgetStore: store.requestBudget,
    clock: {
      nowMs: () => now,
      async sleep(ms, signal) {
        if (signal?.aborted) throw signal.reason;
        sleeps.push(ms);
        now += ms;
      },
    },
  });
  t.after(async () => {
    try { await scheduler.dispose(); } finally { db.close(); }
  });
  return {
    scheduler,
    sleeps,
    store,
    requestPage: () => scheduler.request({
      scope: 'streamer-1', kind: 'comment_page', url: 'https://api.bilibili.com/example', init: { method: 'GET' },
    }),
    get now() {
      return now;
    },
  };
}

test('scheduler retries transient network failures through one persistent budget', async (t) => {
  let calls = 0;
  const fixture = createFixture(t, async () => {
    calls += 1;
    if (calls < 3) throw new TypeError('temporary network failure');
    return new Response('{}', { status: 200 });
  });
  const response = await fixture.requestPage();
  assert.equal(response.status, 200);
  assert.equal(calls, 3);
  assert.ok(fixture.sleeps.includes(30_000));
  assert.ok(fixture.sleeps.includes(60_000));
  assert.equal(fixture.store.requestBudget.get({ scope: 'streamer-1', nowMs: fixture.now }).requestCount, 3);
});

test('scheduler permits one post-429 probe then requires manual recovery', async (t) => {
  const fetch = t.mock.fn(async () => new Response('{}', { status: 429 }));
  const fixture = createFixture(t, fetch);
  await fixture.requestPage();
  await fixture.requestPage();
  await assert.rejects(fixture.requestPage(), { code: 'LOTTERY_REQUEST_PAUSED' });
  assert.equal(fetch.mock.callCount(), 2);
  assert.ok(fixture.sleeps.some((delay) => delay >= 5 * 60 * 1000));

  fixture.scheduler.resume('streamer-1');
  const probe = await fixture.requestPage();
  assert.equal(probe.status, 429);
  assert.equal(fetch.mock.callCount(), 3);
});

test('scheduler waits through the 50-request batch rest', async (t) => {
  const fetch = t.mock.fn(async () => new Response('{}'));
  const fixture = createFixture(t, fetch);
  for (let index = 0; index < 51; index += 1) await fixture.requestPage();
  assert.equal(fetch.mock.callCount(), 51);
  assert.ok(fixture.sleeps.some((delay) => delay >= 60_000));
});

test('scheduler serializes concurrent requests', async (t) => {
  const gate = Promise.withResolvers();
  let calls = 0;
  const fixture = createFixture(t, async () => {
    calls += 1;
    if (calls === 1) await gate.promise;
    return new Response('{}');
  });
  const request = (kind) => fixture.scheduler.request({ scope: 'streamer-1', kind, url: `https://api.bilibili.com/${kind}` });
  const first = request('first');
  const second = request('second');
  try {
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls, 1);
  } finally {
    gate.resolve();
  }
  await Promise.all([first, second]);
  assert.equal(calls, 2);
});
