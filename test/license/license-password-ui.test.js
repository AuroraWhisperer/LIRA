'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { createLicensePage } = require('../helpers/license-page');

const ROOT = path.join(__dirname, '../..');

test('license password input stays masked without client-side truncation', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public/pages/license.html'), 'utf8');
  const password = html.match(/<input\b[^>]*\sid=["']licensePassword["'][^>]*>/)?.[0];
  assert.ok(password);
  assert.match(password, /\stype=["']password["']/);
  assert.doesNotMatch(password, /\s(?:maxlength|minlength|pattern)\s*=/);
});

const VALID_PASSWORD = 'Abc123!?';

test('selecting a saved account fills its editable masked password, never a previous selection or a manual draft', async t => {
  const delayed = Promise.withResolvers();
  const accounts = ['alpha', 'beta'].map(accountName => ({ accountName, passwordSaved: true }));
  const submitted = [];
  let lookups = 0;
  const page = await createLicensePage(undefined, { bridge: {
    listAccounts: () => ({ accounts, switching: false, canSavePassword: true }),
    getSelectedAccountPassword: () => ++lookups === 2 ? delayed.promise
      : { ok: true, password: `  fixture-${lookups}  `, expiresAt: Date.now() + 60000 },
    login(input) { submitted.push(input); return { ok: true, step: 'relaunch' }; },
  } });
  t.after(() => page.windowEvent('pagehide'));
  const get = page.getElementById;
  const password = get('licensePassword');
  assert.equal(password.value, '  fixture-1  ');
  assert.equal(get('licenseSavePassword').checked, true);
  await page.click('licensePasswordToggle');
  page.select('beta');
  assert.equal(password.value, '');
  assert.equal(password.type, 'password');
  page.select('alpha');
  await new Promise(setImmediate);
  delayed.resolve({ ok: true, password: 'wrong account', expiresAt: Date.now() + 60000 });
  await new Promise(setImmediate);
  assert.equal(password.value, '  fixture-3  ');
  page.select('beta');
  password.value = 'my edit';
  page.dispatchPasswordEvent('input');
  await new Promise(setImmediate);
  assert.equal(password.value, 'my edit');
  page.select('alpha');
  await new Promise(setImmediate);
  assert.equal(submitted.length, 0);
  await page.submit();
  assert.equal(submitted[0].accountName, 'alpha');
  assert.equal(submitted[0].password, '  fixture-5  ');
  assert.equal(submitted[0].savePassword, undefined);
  assert.equal(password.value, '');
});

test('an open login form clears an expired saved password and still accepts a new password for registration', async t => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const page = await createLicensePage({ ok: true, state: 'authorized' }, { timers: { Date, setTimeout, clearTimeout }, bridge: {
    listAccounts: () => ({ accounts: [{ accountName: 'alpha', passwordSaved: true }], switching: false, canSavePassword: true }),
    getSelectedAccountPassword: () => ({ ok: true, password: VALID_PASSWORD, expiresAt: now + 30 * 86400000 }),
    login() { assert.fail('an expired saved password was submitted'); },
  } });
  const get = page.getElementById;
  await page.click('licensePasswordToggle');
  t.mock.timers.tick(29 * 86400000);
  assert.equal(get('licensePassword').value, VALID_PASSWORD);
  t.mock.timers.tick(86400000);
  assert.equal(get('licensePassword').value, '');
  assert.equal(get('licensePassword').type, 'password');
  await page.submit();
  await page.click('licenseRegisterMode');
  get('licenseAccountName').value = 'new-account';
  get('licensePassword').value = VALID_PASSWORD;
  get('licenseActivationCode').value = 'TEST-CODE';
  await page.submit();
  assert.equal(page.submissions[0].savePassword, true);
});

test('switching account entry mode clears credentials without changing the username', async () => {
  const page = await createLicensePage();
  const get = page.getElementById;
  get('licensePassword').value = VALID_PASSWORD;
  await page.click('licenseLoginMode');
  assert.equal(get('licensePassword').value, '');
  assert.equal(get('licenseActivationCode').value, '');
  assert.equal(get('licenseAccountName').value, 'test-account');
});

test('password login accepts an optional login code on the first submission', async () => {
  const logins = [];
  const page = await createLicensePage(undefined, { bridge: {
    login(input) { logins.push(input); return { ok: true, step: 'relaunch' }; },
  } });
  const get = page.getElementById;
  await page.click('licenseLoginMode');
  get('licenseAccountName').value = 'test-account';
  get('licensePassword').value = VALID_PASSWORD;
  get('licenseActivationCode').value = 'issued-login-code';
  await page.submit();
  assert.equal(logins.length, 1);
  assert.equal(logins[0].activationCode, 'issued-login-code');
  assert.equal(logins[0].intent, undefined);
});

test('password visibility toggles without changing or submitting the password', async () => {
  const page = await createLicensePage();
  const password = page.getElementById('licensePassword');
  const toggle = page.getElementById('licensePasswordToggle');
  password.value = ` ${VALID_PASSWORD} `;
  for (const type of ['text', 'password']) {
    toggle.listeners.get('click')();
    assert.equal(password.type, type);
    assert.equal(password.value, ` ${VALID_PASSWORD} `);
  }
  assert.equal(page.submissions.length, 0);
});

test('successful activation clears secrets and restores password masking', async () => {
  const page = await createLicensePage({ ok: true, state: 'authorized' });
  const password = page.getElementById('licensePassword');
  const toggle = page.getElementById('licensePasswordToggle');
  password.value = VALID_PASSWORD;
  page.dispatchPasswordEvent('input');
  toggle.listeners.get('click')();
  await page.submit();
  assert.equal(password.value, '');
  assert.equal(page.getElementById('licenseActivationCode').value, '');
  assert.equal(password.type, 'password');
  assert.equal(toggle.getAttribute('aria-pressed'), 'false');
});
