'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const test = require('node:test');
const vm = require('node:vm');
const { createFixture: createCloudFixture } = require('../helpers/cloud-sync-controller-fixture');
const { emptyMusicSearchResult } = require('../helpers/music-search-fixture');

function controller(auth, login, music = {}, onCloudBilibiliIdentityChanged) {
  const filename = require.resolve('../../src/electron/desktop-auth-controller');
  const localRequire = createRequire(filename);
  const module = { exports: {} };
  vm.runInNewContext(
    fs.readFileSync(filename, 'utf8'),
    {
      module,
      AbortController,
      AbortSignal,
      require(request) {
        if (request === './bilibili-auth') return { getBilibiliSessionState: auth.getBilibiliAuthState, ...auth };
        if (request === './bilibili-login-window' && login) return { openBilibiliLoginWindow: login };
        if (request === './music-auth-manager') return music;
        if (request === './music-login-window') return {};
        return localRequire(request);
      },
    },
    { filename },
  );
  return module.exports.createDesktopAuthController({
    getDataDir: () => 'synthetic-data',
    getMainWindow: () => null,
    writeLog() {},
    onCloudBilibiliIdentityChanged,
  });
}

test('cloud writes reconcile live identity when snapshot persistence fails after changing the partition', async t => {
  let state = { loggedIn: true, uid: 42 };
  let fail = true;
  const observed = [];
  const failure = new Error('synthetic snapshot write failure');
  const auth = controller({
    getBilibiliSessionState: async () => state,
    async replaceBilibiliCookieHeader() {
      state = { loggedIn: true, uid: 84 };
      if (fail) throw failure;
      return state;
    },
    async logoutBilibiliAccount() {
      state = { loggedIn: false, uid: 0 };
      throw failure;
    },
  }, undefined, {}, () => observed.push(state.uid));
  t.after(() => auth.dispose());
  const scope = { isCurrent: () => true };
  await auth.getBilibiliRequestIdentity();
  await assert.rejects(auth.replaceBilibiliCookieHeader('fixture', scope), error => error === failure);
  assert.equal((await auth.getBilibiliRequestIdentity()).uid, 84);
  fail = false;
  await auth.replaceBilibiliCookieHeader('fixture', scope);
  await assert.rejects(auth.logoutBilibiliAccount(scope), error => error === failure);
  assert.deepEqual(observed, [84, 0]);
});

test('desktop and embedded music providers use the partition session while the UI reads backup state', async (t) => {
  const { buildMusicRuntime } = require('../../src/server/music-runtime');
  const reads = [];
  const auth = controller({}, undefined, {
    getMusicSessionState(platform) {
      reads.push(['session', platform]);
      return { loggedIn: true };
    },
    getMusicRequestSession(platform, directory) {
      reads.push(['request', platform, directory]);
      const state = { loggedIn: true };
      if (directory) Object.assign(state, { encryptedSnapshotExists: true, lastSavedAt: 'fixture-time' });
      return { state, cookieHeader: 'fixture-secret' };
    },
    getMusicAuthState(platform, directory) {
      reads.push(['full', platform, directory]);
      return { loggedIn: true, lastSavedAt: 'fixture-time' };
    },
  });
  const runtime = buildMusicRuntime({ dataDir: {}, settingsStore: { getSettings: () => ({}) } });
  t.after(() => { runtime.stop(); auth.dispose(); });
  runtime.setMusicRegistry(auth.musicProviderAuth);
  await auth.getMusicProviderRegistry().get('qq').requireLogin();
  await runtime.getMusicRegistry().get('netease').requireLogin();
  assert.deepEqual(reads.splice(0), [['session', 'qq'], ['session', 'netease']]);
  const search = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.headers.Cookie, 'fixture-secret');
    return Response.json(emptyMusicSearchResult(url));
  });
  for (const source of ['qq', 'netease']) {
    const provider = runtime.getMusicRegistry().get(source);
    assert.equal(await provider.getLoginCookieHeader(), 'fixture-secret');
    const result = await provider.healthCheck();
    assert.equal(result.ok, true);
    assert.equal(result.auth.encryptedSnapshotExists, true);
    assert.equal(result.auth.lastSavedAt, 'fixture-time');
    assert.doesNotMatch(JSON.stringify(result), /fixture-secret/);
    assert.deepEqual(reads.splice(0), [['request', source, undefined], ['request', source, 'synthetic-data']]);
  }
  assert.equal(search.mock.callCount(), 2);
  assert.equal((await auth.getMusicAuthState('qq')).lastSavedAt, 'fixture-time');
  assert.deepEqual(reads, [['full', 'qq', 'synthetic-data']]);
});

test('a cloud credential read started before logout cannot restore or re-upload the old Cookie', async (t) => {
  let state = { loggedIn: true, uid: 42 };
  const sampledLoginStates = [];
  let snapshot = true;
  let writes = 0;
  const logoutStarted = Promise.withResolvers();
  const finishLogout = Promise.withResolvers();
  const credentialsRequested = Promise.withResolvers();
  const credentials = Promise.withResolvers();
  const auth = controller({
    getBilibiliAuthState: async () => state,
    async getBilibiliUploadCookie() {
      sampledLoginStates.push(state.loggedIn);
      return state.loggedIn ? 'synthetic-cookie' : null;
    },
    async logoutBilibiliAccount() {
      logoutStarted.resolve();
      await finishLogout.promise;
      snapshot = false;
      return (state = { loggedIn: false });
    },
    async replaceBilibiliCookieHeader() {
      writes++;
      snapshot = true;
      return (state = { loggedIn: true, uid: 42 });
    },
  });
  const f = createCloudFixture({
    licenseManager: { getBilibiliCredentialsInternal() { credentialsRequested.resolve(); return credentials.promise; } },
    bilibiliAuth: {
      getAuthState: auth.getBilibiliAuthState,
      getUploadCookie: auth.getBilibiliUploadCookie,
      getSessionRevision: auth.getBilibiliSessionRevision,
      replaceCookieHeader: auth.replaceBilibiliCookieHeader,
      logout: auth.logoutBilibiliAccount,
    },
  });
  t.after(() => { finishLogout.resolve(); f.controller.dispose(); auth.dispose(); });
  const syncing = f.controller.start();
  await credentialsRequested.promise;
  const logout = auth.logoutBilibiliAccount().then(result => { f.controller.markDirty('bilibili'); return result; });
  await logoutStarted.promise;
  credentials.resolve({ loggedIn: true, revision: 4, cookie: 'synthetic-cookie' });
  await new Promise(setImmediate);
  finishLogout.resolve();
  assert.equal((await logout).loggedIn, false);
  await syncing;
  await f.controller.whenIdle();
  assert.equal(state.loggedIn, false);
  assert.equal(snapshot, false);
  assert.equal(writes, 0);
  assert.deepEqual(sampledLoginStates, [false]);
  assert.equal(f.calls.filter(call => call[0] === 'clear-bilibili').length, 1);
  assert.equal(f.calls.filter(call => call[0] === 'push-bilibili').length, 0);
});

test('new owner credentials restore immediately after obsolete login cleanup releases the auth queue', async (t) => {
  let cookie = '';
  let identity = { accountName: 'first', streamerId: 1 };
  const opened = Promise.withResolvers();
  const clearing = Promise.withResolvers();
  const release = Promise.withResolvers();
  const imports = [];
  const auth = controller({
    getBilibiliAuthState: async () => ({ loggedIn: Boolean(cookie) }),
    async logoutBilibiliAccount() {
      clearing.resolve();
      await release.promise;
      cookie = '';
      return { loggedIn: false };
    },
    async replaceBilibiliCookieHeader(_directory, next) {
      imports.push(next);
      cookie = next;
      return { loggedIn: true };
    },
  }, async ({ signal }) => {
    opened.resolve();
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    return { state: { loggedIn: false } };
  });
  const f = createCloudFixture({
    licenseManager: {
      getCloudSyncIdentity: () => identity,
      watchCloudStateChangesInternal: undefined,
      getBilibiliCredentialsInternal: async () => ({ loggedIn: true, revision: 4, cookie: identity.accountName }),
    },
    bilibiliAuth: {
      getAuthState: auth.getBilibiliAuthState,
      getSessionRevision: auth.getBilibiliSessionRevision,
      replaceCookieHeader: auth.replaceBilibiliCookieHeader,
      login: auth.loginBilibiliAccount,
      logout: auth.logoutBilibiliAccount,
    },
  });
  t.after(async () => {
    release.resolve(); f.controller.dispose(); auth.dispose();
    await Promise.all([f.controller.whenIdle(), auth.whenIdle()]);
  });
  await f.controller.start();
  const loggingIn = f.controller.loginBilibili();
  await opened.promise;
  identity = { accountName: 'second', streamerId: 2 };
  f.emitState('authorized');
  await clearing.promise;
  await f.controller.whenIdle();
  assert.deepEqual(imports, ['first']);
  release.resolve();
  assert.equal((await loggingIn).state.loggedIn, false);
  await f.controller.whenIdle();
  assert.equal(cookie, 'second', 'the current owner must recover without waiting for the fallback timer');
  assert.deepEqual(imports, ['first', 'second']);
  assert.equal(f.calls.filter(([action]) => action === 'push-bilibili' || action === 'clear-bilibili').length, 0);
});

test('queued cloud writes recheck caller ownership and cannot interrupt a local login', async (t) => {
  let writes = 0;
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const auth = controller({ replaceBilibiliCookieHeader: async () => { writes++; return { loggedIn: true }; } },
    async ({ signal }) => { entered.resolve(signal); await finish.promise; return { cancelled: true, state: { loggedIn: false } }; });
  t.after(() => { finish.resolve(); auth.dispose(); });
  let current = true;
  const queued = auth.replaceBilibiliCookieHeader('old-account', { isCurrent: () => current });
  current = false;
  assert.equal(await queued, null);
  const login = auth.loginBilibiliAccount();
  const signal = await entered.promise;
  assert.equal(await auth.replaceBilibiliCookieHeader('cloud', { isCurrent: () => true }), null);
  assert.equal(signal.aborted, false);
  finish.resolve();
  await login;
  assert.equal(writes, 0);
  assert.equal((await auth.replaceBilibiliCookieHeader('fresh', { isCurrent: () => true })).loggedIn, true);
});

test('Bilibili session revision changes as soon as logout or same-account login starts', async () => {
  const logout = Promise.withResolvers();
  const state = { loggedIn: true, uid: 42 };
  const auth = controller(
    {
      replaceBilibiliCookieHeader: async () => state,
      logoutBilibiliAccount: () => logout.promise,
    },
    async () => ({ state }),
  );
  assert.equal(auth.getBilibiliSessionRevision(), 0);
  await auth.replaceBilibiliCookieHeader('synthetic-cookie');
  const original = auth.getBilibiliSessionRevision();
  const pendingLogout = auth.logoutBilibiliAccount();
  assert.equal(auth.getBilibiliSessionRevision(), original + 1);
  logout.resolve({ loggedIn: false });
  await pendingLogout;
  const pendingLogin = auth.loginBilibiliAccount();
  assert.equal(auth.getBilibiliSessionRevision(), original + 2);
  assert.equal((await pendingLogin).state.uid, 42);
  auth.dispose();
});

test('desktop credential restore/import/logout diagnostics preserve operation results and omit secrets', async (t) => {
  const lines = [];
  t.mock.method(console, 'info', (line) => lines.push(line));
  const snapshot = { savedAt: '2026-09-17T00:00:00Z', cookieCount: 3 };
  const state = {
    loggedIn: true,
    uid: 912345678,
    hasSessdata: true,
    keyCookieNames: ['SESSDATA', 'bili_jct'],
    cookieHeader: 'synthetic-secret',
  };
  const loggedOut = { loggedIn: false };
  const auth = controller({
    restoreBilibiliCookieSnapshot: async () => snapshot,
    getBilibiliAuthState: async () => state,
    replaceBilibiliCookieHeader: async () => state,
    logoutBilibiliAccount: async () => loggedOut,
  });
  assert.equal(await auth.restoreBilibiliCookieSnapshot(), snapshot);
  assert.equal(await auth.replaceBilibiliCookieHeader('synthetic-secret'), state);
  assert.equal(await auth.logoutBilibiliAccount(), loggedOut);
  assert.ok(lines.length > 0);
  assert.doesNotMatch(lines.join('\n'), /synthetic-secret|912345678/);
});

test('failed credential operations still reject and produce safe failure events', async (t) => {
  const lines = [];
  t.mock.method(console, 'info', (line) => lines.push(line));
  const failure = new Error('SESSDATA=synthetic-secret');
  const auth = controller({
    replaceBilibiliCookieHeader: async () => {
      throw failure;
    },
    logoutBilibiliAccount: async () => {
      throw failure;
    },
  });
  await assert.rejects(auth.replaceBilibiliCookieHeader('synthetic-secret'), (error) => error === failure);
  await assert.rejects(auth.logoutBilibiliAccount(), (error) => error === failure);
  assert.ok(lines.length > 0);
  assert.doesNotMatch(lines.join('\n'), /synthetic-secret/);
});

test('random request identity only changes for a different account or a completed logout', async (t) => {
  let state = { loggedIn: true, uid: 42 };
  const auth = controller({
    getBilibiliAuthState: async () => state,
    replaceBilibiliCookieHeader: async (_directory, uid) => (state = { loggedIn: true, uid }),
    logoutBilibiliAccount: async () => (state = { loggedIn: false, uid: 0 }),
  }, async (options) => ({ state: await options.auth.getBilibiliAuthState() }));
  t.after(() => auth.dispose());
  assert.equal((await auth.getBilibiliRequestIdentity()).uid, 42);
  assert.equal(auth.getBilibiliIdentityRevision(), 0);
  await auth.loginBilibiliAccount();
  await auth.replaceBilibiliCookieHeader(42);
  assert.equal(auth.getBilibiliIdentityRevision(), 0, 'same-account login and Cookie replacement preserve requests');
  await auth.replaceBilibiliCookieHeader(84);
  await auth.replaceBilibiliCookieHeader(42);
  assert.equal(auth.getBilibiliIdentityRevision(), 2, 'switching away and back is still a real change');
  await auth.logoutBilibiliAccount();
  state = { loggedIn: true, uid: 42 };
  await auth.loginBilibiliAccount();
  assert.equal(auth.getBilibiliIdentityRevision(), 4, 'logout ends the old identity even when the same user logs in');
});

test('request identity uses current session state without reading backup metadata', async (t) => {
  const auth = controller({
    getBilibiliSessionState: async () => ({ loggedIn: true, uid: 42 }),
    getBilibiliAuthState: async () => { throw new Error('full backup metadata is not needed'); },
  });
  t.after(() => auth.dispose());
  assert.equal((await auth.getBilibiliRequestIdentity()).uid, 42);
});

test('random identity waits for Cookie replacement without changing normal auth-state reads', async (t) => {
  let state = { loggedIn: true, uid: 42 };
  const replacing = Promise.withResolvers();
  const release = Promise.withResolvers();
  const auth = controller({
    getBilibiliAuthState: async () => state,
    async replaceBilibiliCookieHeader() {
      state = { loggedIn: false, uid: 0 };
      replacing.resolve();
      await release.promise;
      return (state = { loggedIn: true, uid: 42 });
    },
  });
  t.after(() => { release.resolve(); auth.dispose(); });
  await auth.getBilibiliRequestIdentity();
  const replacement = auth.replaceBilibiliCookieHeader('same-account');
  await replacing.promise;
  let settled = false;
  const identity = auth.getBilibiliRequestIdentity().then((value) => { settled = true; return value; });
  assert.equal((await auth.getBilibiliAuthState()).loggedIn, false);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  release.resolve();
  await replacement;
  assert.equal((await identity).uid, 42);
  assert.equal(auth.getBilibiliIdentityRevision(), 0);
});

test('a delayed identity read cannot erase an account switch away and back', async (t) => {
  let state = { loggedIn: true, uid: 42 };
  let delayed = false;
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const auth = controller({
    async getBilibiliAuthState() {
      const snapshot = state;
      if (delayed) { delayed = false; entered.resolve(); await release.promise; }
      return snapshot;
    },
    replaceBilibiliCookieHeader: async (_directory, uid) => (state = { loggedIn: true, uid }),
  });
  t.after(() => { release.resolve(); auth.dispose(); });
  await auth.getBilibiliRequestIdentity();
  delayed = true;
  const identity = auth.getBilibiliRequestIdentity();
  await entered.promise;
  await auth.replaceBilibiliCookieHeader(84);
  await auth.replaceBilibiliCookieHeader(42);
  release.resolve();
  assert.equal((await identity).uid, 42);
  assert.equal(auth.getBilibiliIdentityRevision(), 2);
});

test('an aborted login auth read cannot overwrite the replacement account identity', async (t) => {
  let state = { loggedIn: true, uid: 42 };
  const read = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const loginOpened = Promise.withResolvers();
  const loginDone = Promise.withResolvers();
  let delayRead = false;
  const auth = controller({
    async getBilibiliAuthState() {
      const snapshot = state;
      if (delayRead) { delayRead = false; entered.resolve(); await read.promise; }
      return snapshot;
    },
    replaceBilibiliCookieHeader: async (_directory, uid) => (state = { loggedIn: true, uid }),
  }, (options) => {
    loginOpened.resolve(options);
    options.signal.addEventListener('abort', () => loginDone.resolve({ state }), { once: true });
    return loginDone.promise;
  });
  t.after(() => { read.resolve(); loginDone.resolve({ state }); auth.dispose(); });
  await auth.getBilibiliRequestIdentity();
  const login = auth.loginBilibiliAccount();
  const options = await loginOpened.promise;
  delayRead = true;
  const pending = options.auth.getBilibiliAuthState();
  await entered.promise;
  await auth.replaceBilibiliCookieHeader(84);
  await login;
  read.resolve();
  await pending;
  assert.equal(auth.getBilibiliIdentityRevision(), 1);
  assert.equal((await auth.getBilibiliRequestIdentity()).uid, 84);
  assert.equal(auth.getBilibiliIdentityRevision(), 1);
});
