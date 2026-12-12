'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createLicensePage } = require('../helpers/license-page');

const FAILED = { status: 'error', error: 'NETWORK_UNAVAILABLE', percent: 0 };

async function createPage({
  getCatalog = async () => FAILED,
  retryCatalog,
  licenseSnapshot = { state: 'authorized' },
  authorizationResult = { state: 'authorized' },
} = {}) {
  const calls = [];
  let licenseListener;
  let catalogListener;
  const page = await createLicensePage(undefined, {
    bridge: {
        getState: async () => licenseSnapshot,
        getGiftCatalogState: getCatalog,
        async activate() {
          calls.push('activate');
          return authorizationResult;
        },
        async retry() {
          calls.push('retry-authorization');
          return authorizationResult;
        },
        async retryGiftCatalog() {
          calls.push('retry-catalog');
          return retryCatalog ? retryCatalog() : FAILED;
        },
        onStateChanged(listener) {
          licenseListener = listener;
          return () => {};
        },
        onGiftCatalogStateChanged(listener) {
          catalogListener = listener;
          return () => {};
        },
    },
  });
  return {
    ...page, calls, get: page.getElementById,
    licenseChanged: (snapshot) => licenseListener(snapshot),
    catalogChanged: (snapshot) => catalogListener(snapshot),
  };
}

test('a revoked saved device waits for the user before any authorization call', async () => {
  const snapshot = { state: 'blocked', error: 'DEVICE_REVOKED' };
  const page = await createPage({ licenseSnapshot: snapshot });
  assert.equal(page.get('licenseSubmitBtn').disabled, false);
  assert.deepEqual(page.calls, []);
});

test('startup connection failures report the problem and allow retry', async () => {
  for (const [error, reason] of [['NETWORK_UNAVAILABLE', /网络|联网/], ['HTTP_503', /繁忙|稍后/]]) {
    const page = await createPage({ licenseSnapshot: { state: 'needs_connection', error } });
    assert.match(page.get('licenseStatus').textContent, reason, error);
    assert.equal(page.get('licenseRetryBtn').hidden, false, error);
  }
});

test('preparation reports the failed stage and only retries the catalog', async () => {
  const page = await createPage();
  const status = page.get('giftCatalogInitializationStatus');
  assert.match(status.textContent, /网络|联网/);
  for (const [error, reason] of [
    ['REMOTE_CATALOG_NOT_READY', /尚未|未提供/],
    ['HTTP_408', /超时/],
    ['HTTP_503', /繁忙|过载/],
    ['RESPONSE_TOO_LARGE', /大小|超出/],
    ['REMOTE_CATALOG_GIFT_INVALID', /异常|无效/],
    ['REMOTE_CATALOG_CACHE_WRITE_FAILED', /磁盘|写入|保存/],
    ['UNKNOWN', /管理员/],
  ]) {
    page.catalogChanged({ ...FAILED, error });
    assert.match(status.textContent, reason, error);
    assert.ok(!status.textContent.includes(error), error);
  }
  await page.click('giftCatalogInitializationRetryBtn');
  assert.deepEqual(page.calls, ['retry-catalog']);
});

for (const action of ['activate', 'retry']) {
  test(`a rejected ${action} restores both license actions and permits another attempt`, async () => {
    const attempt = Promise.withResolvers();
    const page = await createPage({
      licenseSnapshot: { state: 'needs_connection', error: 'NETWORK_UNAVAILABLE' },
      authorizationResult: attempt.promise,
    });
    page.get('licenseAccountName').value = 'test-account';
    page.get('licensePassword').value = 'Test-password-123';
    page.get('licenseActivationCode').value = 'TEST-CODE';
    const invoke = () => action === 'activate' ? page.submit() : page.click('licenseRetryBtn');
    const pending = invoke();
    assert.equal(page.get('licenseSubmitBtn').disabled, true);
    assert.equal(page.get('licenseRetryBtn').disabled, true);
    await invoke();
    assert.equal(page.calls.length, 1, 'pending attempts are not duplicated');
    attempt.reject(new Error('synthetic connection failure'));
    await pending;
    assert.equal(page.get('licenseSubmitBtn').disabled, false);
    assert.equal(page.get('licenseRetryBtn').disabled, false);
    await invoke();
    assert.equal(page.calls.length, 2);
  });
}

test('returning from failed preparation clears entered secrets without new calls', async () => {
  const page = await createPage();
  assert.equal(page.get('giftCatalogInitializationCard').hidden, false);
  assert.equal(page.get('giftCatalogInitializationBackBtn').hidden, false);

  page.get('licensePassword').value = 'old-password';
  page.get('licenseActivationCode').value = 'old-code';
  page.click('giftCatalogInitializationBackBtn');
  assert.equal(page.get('giftCatalogInitializationCard').hidden, true);
  assert.equal(page.get('licenseLoginCard').hidden, false);
  assert.equal(page.get('licensePassword').value, '');
  assert.equal(page.get('licenseActivationCode').value, '');
  assert.equal(page.get('licenseRetryBtn').hidden, false);
  assert.deepEqual(page.calls, []);

  page.catalogChanged(FAILED);
  page.licenseChanged({ state: 'authorized' });
  await new Promise(setImmediate);
  assert.equal(page.get('licenseLoginCard').hidden, false);
  assert.equal(page.get('giftCatalogInitializationCard').hidden, true);
});

test('continue preparation reuses authorization and allows returning after another failure', async () => {
  const retry = Promise.withResolvers();
  const page = await createPage({ retryCatalog: () => retry.promise });
  page.click('giftCatalogInitializationBackBtn');
  const continuing = page.click('licenseRetryBtn');
  assert.equal(page.get('licenseLoginCard').hidden, true);
  assert.equal(page.get('giftCatalogInitializationBackBtn').hidden, true);
  assert.equal(page.get('giftCatalogInitializationRetryBtn').hidden, true);
  await page.click('giftCatalogInitializationRetryBtn');
  assert.deepEqual(page.calls, ['retry-catalog']);

  retry.resolve(FAILED);
  await continuing;
  assert.equal(page.get('giftCatalogInitializationBackBtn').hidden, false);
  page.click('giftCatalogInitializationBackBtn');
  assert.equal(page.get('licenseLoginCard').hidden, false);
});

test('successful preparation after returning uses the existing ready flow', async () => {
  const page = await createPage({
    retryCatalog: async () => ({ status: 'ready', percent: 100 }),
  });
  page.click('giftCatalogInitializationBackBtn');
  await page.click('licenseRetryBtn');
  assert.deepEqual(page.calls, ['retry-catalog']);
  assert.equal(page.get('giftCatalogInitializationBackBtn').hidden, true);
});

test('late catalog results cannot replace login after returning or losing authorization', async () => {
  const catalog = Promise.withResolvers();
  const page = await createPage({ getCatalog: () => catalog.promise });
  page.catalogChanged(FAILED);
  page.click('giftCatalogInitializationBackBtn');
  catalog.resolve(FAILED);
  await new Promise(setImmediate);
  assert.equal(page.get('licenseLoginCard').hidden, false);

  page.licenseChanged({ state: 'blocked', error: 'DEVICE_REVOKED' });
  page.catalogChanged({ status: 'running', percent: 5 });
  assert.equal(page.get('licenseLoginCard').hidden, false);
  assert.equal(page.get('giftCatalogInitializationCard').hidden, true);
});
