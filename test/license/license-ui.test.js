'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { loadModuleExports } = require('../helpers/frontend-modules');
const { createLicensePage } = require('../helpers/license-page');

const ROOT = path.join(__dirname, '../..');

test('a blocked client build offers the official installer and revalidation instead of submitting credentials', async () => {
  const html = fs.readFileSync(path.join(ROOT, 'public/pages/license.html'), 'utf8');
  for (const error of ['BUILD_NOT_ALLOWED', 'BUILD_ID_REQUIRED']) {
    const page = await createLicensePage(undefined, { bridge: {
      getState: () => ({ state: 'blocked', error }),
      retry: () => ({ state: 'needs_activation' }),
    } });
    const get = page.getElementById;
    assert.equal(get('licenseContext').hidden, false);
    assert.equal(get('licenseAccountModes').hidden, true);
    assert.equal(get('licenseFields').hidden, true);
    assert.equal(get('licenseSubmitBtn').hidden, true);
    assert.equal(get('licenseUpdateLink').hidden, false);
    assert.equal(get('licenseRetryBtn').hidden, false);
    get('licenseAccountName').value = 'test-account';
    get('licensePassword').value = 'synthetic-password';
    get('licenseActivationCode').value = 'test-code';
    await page.submit();
    assert.equal(page.submissions.length, 0);
    await page.click('licenseRetryBtn');
    assert.equal(get('licenseUpdateLink').hidden, true);
    assert.equal(get('licenseFields').hidden, false);
    await page.submit();
    assert.equal(page.submissions.length, 1);
  }
  assert.match(html, /<a\b[^>]*id="licenseUpdateLink"[^>]*href="https:\/\/lirahub\.cn\/download\/client"[^>]*>/);
});

test('returning from a required client update keeps the name and discards revealed credentials', async () => {
  const page = await createLicensePage({ state: 'blocked', error: 'BUILD_NOT_ALLOWED' }, { bridge: {
    getState: () => ({ state: 'needs_activation' }),
    retry: () => ({ state: 'needs_activation' }),
  } });
  const get = page.getElementById;
  get('licenseAccountName').value = 'studio';
  get('licensePassword').value = 'DemoOnly2026';
  get('licenseActivationCode').value = 'demo-code';
  await page.click('licensePasswordToggle');
  assert.equal(get('licensePassword').type, 'text');
  await page.submit();
  assert.equal(get('licenseUpdateLink').hidden, false);
  await page.click('licenseRetryBtn');
  assert.equal(get('licenseFields').hidden, false);
  assert.equal(get('licenseAccountName').value, 'studio');
  assert.equal(get('licensePassword').value, '');
  assert.equal(get('licensePassword').type, 'password');
  assert.equal(get('licenseActivationCode').value, '');
});

const original = { accountName: 'studio-a', current: true, remembered: true };
const candidate = { accountName: 'studio-b', current: false, remembered: false };
const authorized = { state: 'authorized', streamer: { accountName: original.accountName } };
const disconnected = { ...authorized, state: 'needs_connection', error: 'NETWORK_UNAVAILABLE' };

test('ordinary entry submits registration even when the account list contains a current username', async () => {
  const activation = { ok: false, state: 'needs_activation', error: 'DEVICE_KEY_ALREADY_REGISTERED' };
  const page = await createLicensePage(activation, { bridge: {
    listAccounts: () => ({ accounts: [{ ...original, remembered: false }, candidate], switching: false }),
    getState: () => ({ state: 'needs_activation' }),
    login() { assert.fail('registration must use activate'); },
  } });
  const get = page.getElementById;
  assert.equal(get('licenseRegisterMode').getAttribute('aria-pressed'), 'true');
  assert.equal(get('licenseAccountChoice').hidden, true);
  get('licenseAccountName').value = 'new-account';
  get('licensePassword').value = 'Test-password-123';
  get('licenseActivationCode').value = 'registration-code';
  await page.submit();
  assert.equal(page.submissions[0].accountName, 'new-account');
  assert.equal(page.submissions[0].activationCode, 'registration-code');
  assert.equal(get('licenseLoginMode').getAttribute('aria-pressed'), 'true');
  assert.equal(get('licenseAccountSelect').value, '');
  assert.equal(get('licenseAccountName').value, 'new-account');
});

test('automatic recovery and explicit retry use separate operations and share the retry wait', async () => {
  const calls = [];
  const pending = Promise.withResolvers();
  let endWait;
  let now = 0;
  let timerDelay;
  const nativeLimit = 2_147_483_647;
  const bridge = {
    getState: () => disconnected,
    listAccounts: () => ({ accounts: [original], switching: false }),
    resumeConnection() { calls.push('resume'); return pending.promise; },
    retry() { calls.push('manual'); return authorized; },
  };
  const page = await createLicensePage(undefined, { bridge, timers: {
    Date: { now: () => now },
    setTimeout(callback, delay) { endWait = callback; timerDelay = delay; return 1; }, clearTimeout() {},
  } });
  page.windowEvent('online');
  page.windowEvent('online');
  await page.click('licenseRetryBtn');
  assert.deepEqual(calls, ['resume']);
  pending.resolve({ ...disconnected, error: 'RATE_LIMITED', retryAfterMs: nativeLimit + 1000 });
  await new Promise(setImmediate);
  assert.equal(timerDelay, nativeLimit);
  now = nativeLimit;
  endWait();
  assert.equal(timerDelay, 1000);
  assert.equal(page.getElementById('licenseRetryBtn').disabled, true);
  page.windowEvent('online');
  assert.deepEqual(calls, ['resume']);
  now += 1000;
  endWait();
  await page.click('licenseRetryBtn');
  assert.deepEqual(calls, ['resume', 'manual']);

  const older = await createLicensePage(undefined, { bridge: { ...bridge, resumeConnection: undefined } });
  older.windowEvent('online');
  assert.deepEqual(calls, ['resume', 'manual']);
});

test('retry distinguishes a replaced session, a connection timeout and an unknown bridge failure', async () => {
  let reject = false;
  const page = await createLicensePage(undefined, { bridge: {
    getState: () => ({ state: 'blocked', error: 'SESSION_SUPERSEDED' }),
    retry() {
      if (reject) throw new Error('private test detail');
      return { ...disconnected, error: 'REQUEST_TIMEOUT' };
    },
  } });
  const get = page.getElementById;
  const status = get('licenseStatus');
  assert.match(status.textContent, /另一个.*窗口/);
  assert.equal(get('licenseUpdateLink').hidden, true);
  await page.click('licenseRetryBtn');
  assert.match(status.textContent, /超时/);
  reject = true;
  await page.click('licenseRetryBtn');
  assert.match(status.textContent, /再试/);
  assert.doesNotMatch(status.textContent, /private|网络|超时|另一个.*窗口/);
  assert.equal(get('licenseRetryBtn').disabled, false);
});

test('the recovery chooser keeps original retry notices and in-flight candidate feedback separate', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const pending = Promise.withResolvers();
  const calls = [];
  let emitState;
  const page = await createLicensePage(undefined, { timers: { Date, setTimeout, clearTimeout }, bridge: {
    getState: () => disconnected,
    listAccounts: () => ({ accounts: [original, { ...candidate, remembered: true }], switching: false }),
    onStateChanged(listener) { emitState = listener; },
    login({ accountName }) { calls.push(accountName); return pending.promise; },
    retry() { calls.push('retry'); return disconnected; },
    resumeConnection() { calls.push('resume'); return disconnected; },
  } });
  const get = page.getElementById;
  const status = get('licenseStatus');
  const originalLimit = { ...disconnected, error: 'RATE_LIMITED' };
  await page.click('licenseChooseAccount');
  page.select(candidate.accountName);
  const readyMessage = status.textContent;
  emitState({ ...originalLimit, retryAfterMs: 1000 });
  assert.equal(get('licenseSubmitBtn').disabled, false);
  assert.equal(status.textContent, readyMessage);

  const submitting = page.submit();
  assert.deepEqual(calls, [candidate.accountName]);
  const progress = status.textContent;
  emitState({ ...originalLimit, retryAfterMs: 3000 });
  assert.equal(status.textContent, progress);
  pending.resolve({ ok: false, error: 'HTTP_503', retryAfterMs: 5000 });
  await submitting;
  const candidateError = status.textContent;
  assert.match(candidateError, /繁忙/);
  assert.equal(get('licenseSubmitBtn').disabled, true);

  await page.click('licenseCancelSwitch');
  t.mock.timers.tick(1000);
  assert.match(status.textContent, /次数过多/);
  assert.equal(get('licenseRetryBtn').disabled, true);
  page.windowEvent('online');
  await page.click('licenseRetryBtn');
  assert.deepEqual(calls, [candidate.accountName]);
  t.mock.timers.tick(2000);
  assert.equal(get('licenseRetryBtn').disabled, false);
  await page.click('licenseRetryBtn');
  assert.deepEqual(calls, [candidate.accountName, 'retry']);

  await page.click('licenseChooseAccount');
  assert.equal(status.textContent, candidateError);
  page.select(candidate.accountName);
  assert.equal(status.textContent, candidateError);
  assert.equal(get('licenseSubmitBtn').disabled, true);
  await page.submit();
  assert.deepEqual(calls, [candidate.accountName, 'retry']);
  t.mock.timers.tick(2000);
  assert.equal(get('licenseSubmitBtn').disabled, false);
});

test('leaving the recovery page requires a current slot and explicit logout, retaining the username', async () => {
  let active = true;
  let confirmed = false;
  const operations = [];
  const page = await createLicensePage(undefined, { confirm: () => confirmed, bridge: {
    getState: () => active ? disconnected : { state: 'needs_activation' },
    listAccounts: () => ({ accounts: [{ ...original, current: active, remembered: active }], switching: false }),
    login() { operations.push('login'); },
    resumeConnection() { operations.push('resume'); },
    logout() { operations.push('logout'); active = false; return { ok: true }; },
  } });
  const get = page.getElementById;
  await page.click('licenseChooseAccount');
  await page.click('licenseCancelSwitch');
  assert.equal(page.document.activeElement, get('licenseChooseAccount'));
  assert.equal(get('licenseRecoveryLogout').hidden, false);
  await page.click('licenseRecoveryLogout');
  assert.deepEqual(operations, []);
  assert.equal(page.document.activeElement, get('licenseRecoveryLogout'));
  confirmed = true;
  await page.click('licenseRecoveryLogout');
  page.windowEvent('online');
  assert.deepEqual(operations, ['logout']);
  assert.equal(get('licenseRecoveryLogout').hidden, true);
  assert.equal(get('licenseAccountChoice').hidden, false);
  assert.equal(get('licenseAccountSelect').value, original.accountName);
  assert.equal(get('licensePassword').disabled, false);

  const preview = await createLicensePage(undefined, { bridge: {
    getState: () => disconnected,
    listAccounts: () => ({ accounts: [candidate, { ...original, current: false, remembered: false }], switching: false }),
    login() { assert.fail('choosing the original account must wait for submission'); },
    logout() { assert.fail('a migration preview is not an active slot'); },
  } });
  assert.equal(preview.getElementById('licenseRecoveryLogout').hidden, true);
  await preview.click('licenseRecoveryLogout');
  await preview.click('licenseChooseAccount');
  assert.equal(preview.getElementById('licenseAccountSelect').value, original.accountName);
  assert.equal(preview.document.activeElement, preview.getElementById('licensePassword'));
  assert.equal(preview.getElementById('licenseRememberField').hidden, true);
});

test('a switch verifies the candidate through the login bridge and keeps the original until acceptance', async () => {
  let response = { ok: false, error: 'INVALID_CREDENTIALS', state: 'authorized' };
  let emitState;
  let emitCatalog;
  const logins = [];
  const page = await createLicensePage(undefined, { bridge: {
    listAccounts: () => ({ accounts: [original, candidate], switching: true, canRememberLogin: true }),
    getState: () => authorized,
    onStateChanged(callback) { emitState = callback; },
    login(input) { logins.push(input); return response; },
    getGiftCatalogState: () => ({ status: 'running' }),
    onGiftCatalogStateChanged(callback) { emitCatalog = callback; },
  } });
  const get = page.getElementById;
  assert.equal(get('licenseAccountModes').hidden, true);
  assert.equal(get('licenseSubmitBtn').hidden, true);
  assert.match(get('licenseStatus').textContent, /选择其他账号/);
  assert.equal(get('licenseAccountSelect').value, original.accountName);
  page.select(candidate.accountName);
  assert.equal(get('licenseStatus').textContent, '');
  assert.equal(page.document.activeElement, get('licensePassword'));
  assert.equal(logins.length, 0);
  get('licensePassword').value = ' Test-password-123 ';
  await page.submit();
  assert.equal(Object.hasOwn(logins[0], 'activationCode'), false);
  assert.equal(page.document.activeElement, get('licensePassword'));
  const passwordError = get('licenseStatus').textContent;
  assert.match(passwordError, /密码/);
  emitState(authorized);
  assert.equal(get('licenseStatus').textContent, passwordError);
  assert.equal(get('giftCatalogInitializationCard').hidden, true);

  response = { ok: true, step: 'code_required', reason: 'legacy_server' };
  await page.submit();
  assert.equal(get('licenseActivationCode').required, true);
  assert.equal(page.document.activeElement, get('licenseActivationCode'));
  get('licenseActivationCode').value = 'expired';
  response = { ...response, codeError: 'LOGIN_CODE_EXPIRED' };
  await page.submit();
  assert.equal(get('licenseActivationCode').value, '');
  assert.equal(get('licenseActivationCode').disabled, false);
  get('licenseActivationCode').value = 'fresh-code';
  assert.equal(get('licenseRememberField').hidden, false);
  get('licenseRemember').checked = true;
  response = { ok: true, step: 'authorized' };
  await page.submit();
  assert.equal(logins.at(-1).password, ' Test-password-123 ');
  assert.equal(logins.at(-1).accountName, candidate.accountName);
  assert.equal(logins.at(-1).activationCode, 'fresh-code');
  assert.equal(Object.hasOwn(logins.at(-1), 'intent'), false);
  assert.equal(logins.at(-1).remember, true);
  assert.equal(get('licensePassword').value, '');
  assert.match(get('giftCatalogInitializationHeading').textContent, /studio-b/);
  assert.equal(page.submissions.length, 0, 'candidate login never uses registration/legacy activation');
  emitCatalog({ status: 'error', error: 'NETWORK_UNAVAILABLE' });
  await page.click('giftCatalogInitializationBackBtn');
  assert.equal(get('licenseLoginMode').getAttribute('aria-pressed'), 'true');
  assert.equal(get('licenseAccountSelect').value, candidate.accountName);
});

test('a candidate build rejection leaves the switch editable and a failed return reports the navigation result', async () => {
  let response = { ok: false, error: 'BUILD_NOT_ALLOWED' };
  let returns = 0;
  let emitState;
  const navigation = Promise.withResolvers();
  const page = await createLicensePage(undefined, { bridge: {
    listAccounts: () => ({ accounts: [original, candidate], switching: true }),
    getState: () => authorized,
    login: () => response,
    onStateChanged(callback) { emitState = callback; },
    cancelAccountSwitch: () => ++returns === 1 ? navigation.promise : { ok: true },
  } });
  const get = page.getElementById;
  page.select(candidate.accountName);
  get('licensePassword').value = 'synthetic-password';
  await page.submit();
  assert.equal(get('licenseUpdateLink').hidden, false);
  assert.equal(get('licenseFields').hidden, false);
  assert.equal(get('licenseCancelSwitch').hidden, false);
  response = { ok: false, error: 'INVALID_CREDENTIALS' };
  await page.submit();
  assert.match(get('licenseStatus').textContent, /密码/);
  assert.equal(get('licenseUpdateLink').hidden, true);
  const cancel = page.click('licenseCancelSwitch');
  emitState({ ...authorized, state: 'blocked', error: 'SESSION_SUPERSEDED' });
  navigation.resolve({ ok: false, error: 'ACCOUNT_RETURN_PAGE_UNAVAILABLE' });
  await cancel;
  assert.match(get('licenseStatus').textContent, /已取消.*打开/);
  assert.equal(get('licenseFields').hidden, true);
  assert.equal(get('licenseCancelSwitch').hidden, true);
  assert.equal(get('licenseRetryBtn').hidden, false);
  assert.equal(get('licenseRetryBtn').disabled, false);
  await page.click('licenseRetryBtn');
  assert.equal(returns, 2, 'retry opens the account page through the same desktop action');
  assert.equal(get('licenseRetryBtn').hidden, true);
});

test('a failed switch-page read remains actionable until its retry opens the chooser', async () => {
  let reads = 0;
  let emitState;
  const retry = Promise.withResolvers();
  const page = await createLicensePage(undefined, { bridge: {
    listAccounts: () => ++reads === 1 ? { ok: false, error: 'ACCOUNT_REGISTRY_UNAVAILABLE' } : retry.promise,
    getState: () => authorized,
    onStateChanged(callback) { emitState = callback; },
  } });
  const get = page.getElementById;
  const status = get('licenseStatus');
  const readError = status.textContent;
  assert.equal(status.className, 'license-status error');
  assert.ok(readError);
  emitState(authorized);
  assert.equal(status.textContent, readError);
  assert.equal(get('licenseRetryBtn').hidden, false);
  const reading = page.click('licenseRetryBtn');
  assert.equal(status.className, 'license-status loading');
  retry.resolve({ accounts: [original], switching: true });
  await reading;
  assert.equal(get('licenseCancelSwitch').hidden, false);
  assert.match(status.textContent, /选择其他账号/);
});

test('an explicit switch shares the candidate login wait across usernames', async () => {
  const logins = [];
  const page = await createLicensePage(undefined, { bridge: {
    listAccounts: () => ({ accounts: [original, candidate], switching: true }),
    getState: () => ({ ...authorized, retryAfterMs: 2000 }),
    login({ accountName }) {
      logins.push(accountName);
      return { ok: false, error: 'RATE_LIMITED', retryAfterMs: 5000 };
    },
  }, timers: { setTimeout: () => 1, clearTimeout() {} } });
  const get = page.getElementById;
  page.select(candidate.accountName);
  get('licensePassword').value = 'test password';
  await page.submit();
  assert.deepEqual(logins, [candidate.accountName]);
  const waitMessage = get('licenseStatus').textContent;
  assert.match(waitMessage, /稍后/);
  page.select('');
  get('licenseAccountName').value = 'studio-c';
  get('licensePassword').value = 'test password';
  await page.submit();
  assert.equal(get('licenseSubmitBtn').disabled, true);
  assert.equal(get('licenseStatus').textContent, waitMessage);
  assert.deepEqual(logins, [candidate.accountName]);
});

test('an already registered key returns the candidate to existing-account login after a code prompt', async () => {
  const page = await createLicensePage(undefined, { bridge: {
    listAccounts: () => ({ accounts: [original, candidate], switching: true }),
    getState: () => authorized,
    login: ({ activationCode }) => activationCode ? { ok: false, error: 'DEVICE_KEY_ALREADY_REGISTERED' }
      : { ok: true, step: 'code_required', reason: 'unregistered_key' },
  } });
  const get = page.getElementById;
  page.select(candidate.accountName);
  get('licensePassword').value = 'test password';
  await page.submit();
  assert.equal(get('licenseActivationCode').required, true);
  get('licenseActivationCode').value = 'already-issued';
  await page.submit();
  assert.equal(get('licenseAccountSelect').value, candidate.accountName);
  assert.equal(get('licenseActivationCode').required, false);
  assert.equal(get('licenseActivationCode').disabled, false);
  assert.equal(get('licenseActivationCode').value, '');
  assert.equal(page.document.activeElement, get('licensePassword'));
  assert.match(get('licenseStatus').textContent, /原电脑/);
});

test('remembered entry is explicit and an expired grant falls back to a password for the same name', async () => {
  const calls = [];
  const page = await createLicensePage(undefined, { bridge: {
    listAccounts: () => ({ accounts: [{ ...candidate, remembered: true }], switching: false }),
    login(input) {
      calls.push(input);
      return input.password ? { ok: true, step: 'relaunch' } : { ok: false, error: 'PASSWORD_REQUIRED' };
    },
  } });
  assert.equal(calls.length, 0);
  await page.submit();
  assert.deepEqual({ ...calls[0] }, { accountName: candidate.accountName });
  const get = page.getElementById;
  assert.equal(page.document.activeElement, get('licensePassword'));
  get('licensePassword').value = 'test password';
  await page.submit();
  assert.equal(calls[1].accountName, candidate.accountName);
  assert.equal(Boolean(calls[1].remember), false);
  assert.equal(get('licensePassword').value, '');
  assert.equal(get('giftCatalogInitializationCard').hidden, true);
  await page.submit();
  assert.equal(calls.length, 2);
});

test('a missing original key reveals password and the code field for the selected remembered user', async () => {
  const page = await createLicensePage(undefined, { bridge: {
    listAccounts: () => ({ accounts: [{ ...candidate, remembered: true }], switching: false }),
    login: () => ({ ok: false, error: 'DEVICE_KEY_MISSING' }),
  } });
  await page.submit();
  const get = page.getElementById;
  assert.equal(get('licensePasswordField').hidden, false);
  assert.equal(get('licenseCodes').hidden, false);
  assert.equal(get('licenseAccountSelect').value, candidate.accountName);
  assert.equal(get('licenseActivationCode').required, false);
});

test('canceling a pending switch drops its late success, including when the current account is reselected', async () => {
  const pending = Promise.withResolvers();
  let cancels = 0;
  let authorize;
  let catalogReads = 0;
  const bridge = {
    getState: () => authorized,
    listAccounts: () => ({ accounts: [original, candidate], switching: true }),
    login: () => pending.promise,
    onStateChanged(callback) { authorize = callback; },
    cancelAccountSwitch() { cancels++; return { ok: true }; },
    getGiftCatalogState() { catalogReads++; return { status: 'ready' }; },
  };
  const page = await createLicensePage(undefined, { bridge });
  page.select(candidate.accountName);
  page.getElementById('licensePassword').value = 'test password';
  const submitting = page.submit();
  await page.click('licenseCancelSwitch');
  pending.resolve({ ok: true, step: 'authorized' });
  await submitting;
  authorize(authorized);
  assert.equal(cancels, 1);
  assert.equal(catalogReads, 0);
  assert.equal(page.getElementById('licensePassword').value, '');

  const second = await createLicensePage(undefined, { bridge });
  second.select(candidate.accountName);
  await second.select(original.accountName);
  assert.equal(cancels, 2);
  assert.equal(catalogReads, 0);
});

test('forget acts once on the confirmed selected account and reloads the authoritative list', async () => {
  let rows = [original, candidate];
  let switching = true;
  let confirm = false;
  const forgotten = [];
  const page = await createLicensePage(undefined, {
    confirm: async () => confirm,
    bridge: {
      listAccounts: () => ({ accounts: rows, switching }),
      getState: () => switching ? authorized : { state: 'needs_activation' },
      forgetAccount({ accountName }) {
        forgotten.push(accountName);
        rows = rows.filter(item => item.accountName !== accountName);
        if (accountName === original.accountName) switching = false;
        return { ok: true };
      },
    },
  });
  page.select(candidate.accountName);
  await page.click('licenseForgetAccount');
  assert.deepEqual(forgotten, []);
  confirm = true;
  await page.click('licenseForgetAccount');
  assert.deepEqual(forgotten, [candidate.accountName]);
  assert.equal(page.getElementById('licenseAccountSelect').value, original.accountName);
  await page.click('licenseForgetAccount');
  assert.deepEqual(forgotten, [candidate.accountName, original.accountName]);
  assert.equal(page.document.activeElement, page.getElementById('licenseAccountName'));
  assert.equal(page.getElementById('giftCatalogInitializationCard').hidden, true);
});

test('a failed forget keeps the selection and reports only the public reason', async () => {
  let error = 'LOGIN_CONTEXT_CHANGED';
  const page = await createLicensePage(undefined, { confirm: () => true, bridge: {
    listAccounts: () => ({ accounts: [original, candidate], switching: true }),
    getState: () => authorized,
    forgetAccount: () => ({ ok: false, error, message: 'private test detail' }),
  } });
  const get = page.getElementById;
  page.select(candidate.accountName);
  await page.click('licenseForgetAccount');
  assert.match(get('licenseStatus').textContent, /状态已变化/);
  error = 'LICENSE_ERROR';
  await page.click('licenseForgetAccount');
  assert.match(get('licenseStatus').textContent, /查看账号列表/);
  assert.doesNotMatch(get('licenseStatus').textContent, /private|LICENSE_ERROR|网络|另一个.*窗口/);
  assert.equal(get('licenseAccountSelect').value, candidate.accountName);
});

test('an older preload requires a code and accepts only a server-authorized activation result', async () => {
  const page = await createLicensePage({ ok: false, state: 'authorized', error: 'ACTIVATION_CODE_INVALID' });
  const get = page.getElementById;
  get('licensePassword').value = 'test password';
  get('licenseActivationCode').value = '';
  await page.submit();
  assert.equal(page.submissions.length, 0);
  get('licenseActivationCode').value = 'unverified';
  await page.submit();
  assert.equal(page.submissions[0].activationCode, 'unverified');
  assert.equal(get('giftCatalogInitializationCard').hidden, true);
});

test('license renderer keeps credentials and navigation inside the main-process boundary', () => {
  const script = fs.readFileSync(path.join(ROOT, 'public', 'js', 'license.js'), 'utf8');
  assert.match(script, /window\.liraLicense/);
  assert.doesNotMatch(script, /window\.location/);
  assert.doesNotMatch(script, /api\.lir[a-z]+hub\.cn/);
  assert.doesNotMatch(script, /localStorage/);
});

function controlElement() {
  const attributes = new Map();
  return {
    hidden: true,
    disabled: false,
    textContent: '',
    events: {},
    addEventListener(name, callback) {
      this.events[name] = callback;
    },
    removeAttribute(name) {
      attributes.delete(name);
      if (name === 'src') delete this.src;
    },
  };
}

for (const [label, previewUrl, rendered] of [
  ['an https preview', 'https://cdn.example.test/bg.png', true],
  ['an unsafe preview URL', 'javascript:alert(1)', false],
]) {
  test(`song background controls stay disabled until the initial response renders ${label}`, async () => {
    const ids = [
      'licenseSongBackground',
      'licenseSongBgPreview',
      'licenseSongBgEmpty',
      'licenseSongBgMeta',
      'licenseSongBgFile',
      'licenseSongBgPickBtn',
      'licenseSongBgDeleteBtn',
      'licenseSongBgResult',
    ];
    const elements = new Map(ids.map((id) => [id, controlElement()]));
    let finishInitial;
    const initial = new Promise((resolve) => {
      finishInitial = resolve;
    });
    const { initCloudSongBackground } = await loadModuleExports(
      path.join(ROOT, 'public', 'js', 'admin', 'song-background.js'),
      {
        URL: class extends URL {
          static createObjectURL() { return 'blob:background-preview'; }
          static revokeObjectURL() {}
        },
        AbortController,
        fetch: async () => new Response(new Blob(['image'], { type: 'image/png' })),
        document: { getElementById: (id) => elements.get(id) || null },
        window: {
          location: { href: 'http://127.0.0.1:3001/admin' },
          addEventListener() {},
          liraLicense: { getSongPageBackground: () => initial },
        },
      },
    );
    const controls = ['licenseSongBgFile', 'licenseSongBgPickBtn', 'licenseSongBgDeleteBtn'].map((id) =>
      elements.get(id),
    );
    const initialized = initCloudSongBackground();
    assert.deepEqual(
      controls.map((control) => control.disabled),
      [true, true, true],
    );
    finishInitial({ background: { previewUrl, bytes: 2048 } });
    await initialized;
    assert.deepEqual(
      controls.map((control) => control.disabled),
      [false, false, false],
    );
    const preview = elements.get('licenseSongBgPreview');
    assert.equal(preview.src, rendered ? 'blob:background-preview' : undefined);
    assert.equal(preview.hidden, !rendered);
    assert.equal(elements.get('licenseSongBgResult').textContent === '', rendered);
  });
}

for (const [label, profile, expected] of [
  ['profile names', { streamer: { accountName: '<b>mlbb</b>' }, device: { name: 'Studio PC' } }, ['<b>mlbb</b>', 'Studio PC']],
  ['an error response', { ok: false, error: 'LICENSE_NOT_AUTHORIZED' }, null],
]) {
  test(`account settings render ${label} as text from the license bridge`, async () => {
    const elements = new Map(
      ['licenseAccountDevice', 'licenseAccountName', 'licenseDeviceName'].map((id) => [id, controlElement()]),
    );
    const { initLicenseAccountDevice } = await loadModuleExports(
      path.join(ROOT, 'public', 'js', 'admin', 'settings-license.js'),
    );
    let requests = 0;
    await initLicenseAccountDevice({
      documentRef: { getElementById: (id) => elements.get(id) || null },
      licenseBridge: {
        getProfile: async () => {
          requests++;
          return profile;
        },
      },
    });
    assert.equal(requests, 1);
    assert.equal(elements.get('licenseAccountDevice').hidden, false);
    const rendered = [elements.get('licenseAccountName').textContent, elements.get('licenseDeviceName').textContent];
    if (expected) assert.deepEqual(rendered, expected);
    else assert.ok(rendered.every((text) => text && !text.includes('LICENSE_NOT_AUTHORIZED')));
  });
}

test('account renderer and preload expose no device-management API', () => {
  const script = fs.readFileSync(path.join(ROOT, 'public', 'js', 'admin', 'settings-license.js'), 'utf8');
  const preload = fs.readFileSync(path.join(ROOT, 'src', 'electron', 'preload.js'), 'utf8');
  assert.doesNotMatch(script, /createPairingCode|listPairingCodes|revokePairingCode/);
  assert.doesNotMatch(preload, /createPairingCode|listPairingCodes|revokePairingCode/);
});

test('settings confirms every account switch and only lists edits that would be discarded', async () => {
  const elements = new Map();
  function getElementById(id) {
    if (!elements.has(id)) elements.set(id, controlElement());
    return elements.get(id);
  }
  let decision = Promise.withResolvers();
  const drafts = ['直播间号', '歌库歌曲'];
  const sources = drafts.map(() => ({ dataset: {}, value: '' }));
  const documentRef = { getElementById, querySelectorAll: () => sources };
  const prompts = [];
  const actions = [];
  const [{ initLicenseAccountDevice }, { trackUnsavedItem }, { createAutosave }] = await loadModuleExports(
    ['admin/settings-license.js', 'shared/unsaved-changes.js', 'admin/settings-autosave.js'].map(file => path.join(ROOT, 'public/js', file)), {}, {
      entrySuffix: "\nimport './settings-autosave.js';",
      moduleFixtures: new Map([
        [path.join(ROOT, 'public/js/admin/settings-account-avatar.js'), { initSettingsAccountAvatar() {} }],
        [path.join(ROOT, 'public/js/shared/confirmation-dialog.js'), {
          showConfirmationDialog(prompt) { prompts.push(prompt); return decision.promise; },
        }],
      ]),
    },
  );
  sources.forEach((source, index) => trackUnsavedItem(source, drafts[index], () => source.value !== ''));
  await initLicenseAccountDevice({
    documentRef, licenseBridge: {
      getProfile: () => authorized,
      openAccountSwitcher: () => actions.push('switch'),
      logout() { actions.push('logout'); return { ok: false }; },
    },
  });
  const switchButton = getElementById('licenseOpenSwitcher');
  const logoutButton = getElementById('licenseLogout');
  let writes = 0;
  const autosave = createAutosave({ root: Object.assign(new EventTarget(), { ownerDocument: documentRef }),
    windowRef: { setTimeout: () => 1, clearTimeout() {} }, save: () => ++writes });
  const flushDraft = () => { autosave.schedule(); return autosave.flush(); };
  const cleanSwitch = switchButton.events.click();
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].deletes.length, 0);
  assert.deepEqual(actions, [], 'the chooser waits for confirmation even with a clean workspace');
  decision.resolve(false);
  await cleanSwitch;
  assert.deepEqual(actions, []);
  decision = Promise.withResolvers();
  const confirmedSwitch = switchButton.events.click();
  decision.resolve(true);
  await confirmedSwitch;
  assert.deepEqual(actions, ['switch']);
  sources[0].value = '12345';
  sources[1].value = '草稿';
  decision = Promise.withResolvers();
  const cancel = switchButton.events.click();
  await logoutButton.events.click();
  assert.equal(prompts.length, 3);
  assert.deepEqual([...prompts.at(-1).deletes], drafts);
  const waitingToSave = flushDraft();
  assert.equal(writes, 0);
  decision.resolve(false);
  await cancel;
  await waitingToSave;
  assert.deepEqual(actions, ['switch']);
  assert.equal(writes, 1, 'continuing editing resumes the queued save');
  sources[0].value = '';
  decision = Promise.withResolvers();
  const open = switchButton.events.click();
  assert.deepEqual([...prompts.at(-1).deletes], ['歌库歌曲']);
  const discarded = flushDraft();
  decision.resolve(true);
  await open;
  await discarded;
  assert.equal(writes, 1, 'discarding must not write the pending edit');
  const logout = logoutButton.events.click();
  assert.ok(prompts.at(-1).title.includes(original.accountName));
  assert.deepEqual([...prompts.at(-1).deletes], ['歌库歌曲']);
  const retry = flushDraft();
  await logout;
  await retry;
  assert.deepEqual(actions, ['switch', 'switch', 'logout']);
  assert.equal(getElementById('licenseAccountActionStatus').hidden, false);
  assert.equal(logoutButton.disabled, false);
  assert.equal(writes, 2, 'an unsuccessful departure resumes saving in the original editor');
  autosave.dispose();
});
