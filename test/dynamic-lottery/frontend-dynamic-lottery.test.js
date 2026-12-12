'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { loadModuleExports } = require('../helpers/frontend-modules');

const settle = () => new Promise((resolve) => setImmediate(resolve));
const loggedOut = async () => ({ ok: true, state: { loggedIn: false, uid: '' } });

async function fixture(t, api) {
  const elements = new Map();
  function element() {
    const listeners = new Map();
    return {
      children: [],
      textContent: '',
      disabled: false,
      hidden: true,
      setAttribute() {},
      replaceChildren() {},
      reset() {},
      addEventListener: (event, callback) => listeners.set(event, callback),
      removeEventListener: (event) => listeners.delete(event),
      click: () => listeners.get('click')?.(),
    };
  }
  const root = {
    setAttribute() {},
    querySelector(selector) {
      if (!elements.has(selector)) elements.set(selector, element());
      return elements.get(selector);
    },
  };
  root.querySelector('[data-lottery-form]').elements = {
    url: { value: '' },
    winnerCount: { value: '10' },
    requireLike: { type: 'checkbox', checked: false },
    requireRepost: { type: 'checkbox', checked: false },
    requireFollow: { type: 'checkbox', checked: true },
  };
  let licenseListener = null;
  const license = {
    onStateChanged: (listener) => {
      licenseListener = listener;
      return () => {
        licenseListener = null;
      };
    },
  };
  const { initDynamicLottery } = await loadModuleExports(
    path.resolve(__dirname, '../../public/js/admin/dynamic-lottery.js'),
    {
      AbortController,
      setTimeout,
      clearTimeout,
      fetch: async () => ({
        ok: true,
        text: async () =>
          JSON.stringify({
            ok: true,
            data: { tasks: [], task: null, result: null, job: null, error: '' },
          }),
      }),
    },
  );
  const controller = initDynamicLottery({ root, api, license });
  t.after(() => controller.dispose());
  await settle();
  return {
    get: (name) => elements.get(`[data-lottery-${name}]`),
    changeLicense: () => licenseListener?.(),
  };
}

test('browser fallback is explicit and never uses live-account login', async (t) => {
  const f = await fixture(t);
  assert.equal(f.get('login').disabled, true);
});

test('login is single-flight and updates account state; logout affects only the dedicated bridge', async (t) => {
  const pending = Promise.withResolvers();
  const login = t.mock.fn(() => pending.promise);
  const logout = t.mock.fn(loggedOut);
  const f = await fixture(t, { getState: loggedOut, login, logout });
  const first = f.get('login').click();
  f.get('login').click();
  assert.equal(login.mock.callCount(), 1);
  assert.equal(f.get('login').disabled, true);
  pending.resolve({
    ok: true,
    state: { loggedIn: true, uid: '9007199254740993123' },
  });
  await first;
  assert.match(f.get('auth-status').textContent, /9007199254740993123/);
  assert.equal(f.get('logout').disabled, false);
  f.get('account-toggle').click();
  assert.equal(f.get('account-panel').hidden, false);
  await f.get('logout').click();
  assert.equal(logout.mock.callCount(), 1);
  assert.doesNotMatch(f.get('auth-status').textContent, /9007199254740993123/);
});

test('authorization changes discard a late login result and refresh the new account', async (t) => {
  const pending = Promise.withResolvers();
  const f = await fixture(t, { getState: loggedOut, login: () => pending.promise, logout: loggedOut });
  const login = f.get('login').click();
  f.changeLicense();
  await settle();
  pending.resolve({ ok: true, state: { loggedIn: true, uid: '123' } });
  await login;
  assert.doesNotMatch(f.get('auth-status').textContent, /123/, 'a late login cannot appear after the LIRA account changes');
});

test('safe login errors provide an actionable message without raw errors', async (t) => {
  const f = await fixture(t, {
    getState: loggedOut,
    login: async () => ({
      ok: false,
      error: 'LOTTERY_AUTH_ENCRYPTION_UNAVAILABLE',
      raw: 'secret',
    }),
    logout: loggedOut,
  });
  await f.get('login').click();
  assert.ok(f.get('auth-message').textContent);
  assert.doesNotMatch(f.get('auth-message').textContent, /secret/);
});
