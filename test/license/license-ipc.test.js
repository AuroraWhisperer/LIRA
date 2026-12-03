'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { EventEmitter } = require('node:events');
const { createLicenseIpcFixture, DESKTOP_BASE_URL } = require('../helpers/license-ipc-fixture');
const { registerLicenseIpc } = require('../../src/electron/ipc/license-ipc');
const { createDesktopReadinessController } = require('../../src/electron/desktop-readiness-controller');

const PUBLIC_STREAMER = { accountName: 'mlbb', displayName: 'mlbb', subdomain: '' };
const PUBLIC_DEVICE = { id: 'd', name: '', status: '', licenseId: '' };

test('account IPC confines credentials to the license main frame and forwards only public workspace errors', async () => {
  const input = { accountName: 'fixture', password: 'only-for-this-call' };
  const privateFields = { path: 'D:/private-test-data', password: input.password, rememberedGrant: { token: 'secret' },
    sessionRevokeReceipt: 'private-receipt' };
  let calls = 0;
  const passwordReads = [];
  let result = { ok: false, error: 'WORKSPACE_PORT_UNAVAILABLE', ...privateFields };
  const ipc = createLicenseIpcFixture({ framePath: '/license', licenseManager: {
    login: async () => { calls++; return result; },
    listAccounts: () => ({ accounts: [
      { accountName: 'fixture', accountAvatar: 'panda', current: true, remembered: false, ...privateFields },
      { accountName: 'invalid', accountAvatar: 'https://images.invalid/private.webp' },
    ] }),
    forgetAccount: async () => ({ ok: true, step: 'relaunch', ...privateFields }),
    getSavedPassword(name) { passwordReads.push(name); return { ...privateFields, expiresAt: 2000 }; },
    isAuthorized: () => false,
  } });
  const login = ipc.handlers.get('license:login');
  const frame = ipc.trustedEvent.senderFrame;
  const licenseUrl = frame.url;
  assert.equal((await login(ipc.eventFrom(licenseUrl), input)).error, 'IPC_SOURCE_INVALID');
  frame.url = new URL('/admin', licenseUrl).href;
  assert.equal((await ipc.invoke('license:login', input)).error, 'IPC_SOURCE_INVALID');
  assert.equal((await ipc.invoke('license:list-accounts')).error, 'IPC_SOURCE_INVALID');
  assert.equal((await ipc.invoke('license:get-selected-account-password', 'fixture')).error, 'IPC_SOURCE_INVALID');
  assert.equal((await ipc.invoke('license:open-account-switcher')).error, 'LICENSE_NOT_AUTHORIZED');
  assert.equal((await ipc.invoke('license:logout')).error, 'LICENSE_NOT_AUTHORIZED');
  frame.url = licenseUrl;
  const readPassword = ipc.handlers.get('license:get-selected-account-password');
  assert.equal((await readPassword(ipc.eventFrom(licenseUrl), 'fixture')).error, 'IPC_SOURCE_INVALID');
  assert.equal((await ipc.invoke('license:get-selected-account-password', ['fixture'])).error, 'LOGIN_INPUT_INVALID');
  assert.equal((await ipc.invoke('license:get-selected-account-password', 'fixture', 'extra')).error, 'IPC_ARGUMENTS_INVALID');
  assert.deepEqual(await ipc.invoke('license:get-selected-account-password', 'fixture'), {
    ok: true, password: input.password, expiresAt: 2000,
  });
  assert.deepEqual(passwordReads, ['fixture']);
  assert.equal((await ipc.invoke('license:logout')).error, 'LICENSE_NOT_AUTHORIZED');
  assert.equal((await ipc.invoke('license:logout', { current: true })).error, 'IPC_ARGUMENTS_INVALID');
  assert.equal((await ipc.invoke('license:resume-connection', { allowTakeover: true })).error, 'IPC_ARGUMENTS_INVALID');
  assert.equal((await ipc.handlers.get('license:resume-connection')(ipc.eventFrom(licenseUrl))).error, 'IPC_SOURCE_INVALID');
  assert.equal((await ipc.invoke('license:login', input, 'extra')).error, 'IPC_ARGUMENTS_INVALID');
  assert.equal((await ipc.invoke('license:login', { ...input, streamerId: 12 })).error, 'LOGIN_INPUT_INVALID');
  assert.equal(calls, 0);
  for (const code of ['WORKSPACE_PORT_UNAVAILABLE', 'ACCOUNT_WORKSPACE_UNAVAILABLE', 'DEVICE_KEY_ACCESS_DENIED', 'DEVICE_KEY_BUSY',
    'DEVICE_TPM_HELPER_UNTRUSTED', 'DEVICE_TPM_HELPER_UNAVAILABLE', 'DEVICE_ATTESTATION_INVALID', 'DEVICE_ENROLLMENT_PAUSED',
    'DEVICE_RECOVERY_PAUSED', 'DEVICE_KEY_ALREADY_REGISTERED', 'RECEIPT_STORAGE_UNAVAILABLE', 'INTERNAL_DIRECTORY']) {
    result = { ...result, error: code, retryAfterMs: 1200 };
    assert.deepEqual(await ipc.invoke('license:login', input), {
      ok: false, error: code === 'INTERNAL_DIRECTORY' ? 'LICENSE_ERROR' : code, retryAfterMs: 1200,
    });
  }
  result = { ok: true, step: 'code_required', reason: 'unregistered_key', codeError: 'LOGIN_CODE_EXPIRED', ...privateFields };
  assert.deepEqual(await ipc.invoke('license:login', input), {
    ok: true, step: 'code_required', reason: result.reason, codeError: result.codeError,
  });
  assert.deepEqual((await ipc.invoke('license:list-accounts')).accounts, [
    { accountName: 'fixture', accountAvatar: 'panda', current: true, remembered: false },
    { accountName: 'invalid', accountAvatar: 'fox', current: false, remembered: false },
  ]);
  assert.deepEqual(await ipc.invoke('license:forget-account', { accountName: 'fixture' }), { ok: true, step: 'relaunch' });
  ipc.dispose();
});

async function switchPage(t, login = async () => ({ ok: true, step: 'authorized' })) {
  const events = new EventEmitter(), handlers = new Map(), paths = [];
  const subscribe = (key, fn) => { events.on(key, fn); return () => events.off(key, fn); };
  let state = 'authorized', ready = true;
  const setState = next => { state = next; events.emit('license', { state }); };
  const setReady = value => { ready = value; events.emit('catalog', { status: ready ? 'ready' : 'running' }); };
  const contents = { send() {} };
  const window = { webContents: contents, isDestroyed: () => false, async loadURL(url) {
    contents.mainFrame = { url };
    paths.push(url.slice(DESKTOP_BASE_URL.length));
  } };
  const manager = { getState: () => state, isAuthorized: () => state === 'authorized',
    getAuthorizationGeneration: () => 1, onStateChanged: fn => subscribe('license', fn), login,
    openAccountSwitcher: () => ({ ok: true }), cancelAccountSwitch: () => ({ ok: true }),
    canLogoutOffline: () => state === 'needs_connection',
    logout() { setState('needs_activation'); return { ok: true, step: 'relaunch' }; },
  };
  const controller = createDesktopReadinessController({ licenseManager: manager, baseUrl: DESKTOP_BASE_URL,
    getMainWindow: () => window, writeLog() {}, runtime: { isGiftCatalogInitialized: () => ready,
      initializeGiftCatalog: async () => {}, onGiftCatalogInitializationStateChanged: fn => subscribe('catalog', fn) } });
  const dispose = registerLicenseIpc({ licenseManager: manager, getMainWindow: () => window,
    getDesktopBaseUrl: () => DESKTOP_BASE_URL, onAccountSwitchAuthorized: controller.onAccountSwitchAuthorized,
    ipcMain: { handle: (k, h) => handlers.set(k, h), removeHandler: k => handlers.delete(k) } });
  t.after(() => { controller.dispose(); dispose(); });
  const invoke = (name, ...args) => handlers.get(`license:${name}`)({ sender: contents, senderFrame: contents.mainFrame }, ...args);
  controller.start();
  await invoke('open-account-switcher');
  return { paths, setState, setReady, invoke, login: () => invoke('login', { accountName: 'fixture', password: 'fixture-password' }) };
}

test('switch login opens the ready workspace once without a new authorization or catalog event', async t => {
  const page = await switchPage(t);
  page.setReady(true);
  assert.deepEqual(page.paths, ['/admin?desktop=1', '/license?view=switch']);
  assert.equal((await page.login()).step, 'authorized');
  assert.equal(page.paths.at(-1), '/admin?desktop=1');
  page.setReady(true);
  assert.equal(page.paths.length, 3);
});

for (const logout of [false, true]) {
  test(`switch login waits for catalog readiness ${logout ? 'and stays signed out after offline logout' : 'before opening admin'}`, async t => {
    const page = await switchPage(t);
    page.setReady(false);
    await page.login();
    assert.equal(page.paths.at(-1), '/license');
    if (logout) {
      page.setState('needs_connection');
      assert.equal((await page.invoke('logout')).step, 'relaunch');
    }
    page.setReady(true);
    assert.equal(page.paths.at(-1), logout ? '/license' : '/admin?desktop=1');
  });
}

test('a relaunch or a late login from a cancelled chooser cannot enter the active workspace', async t => {
  const late = Promise.withResolvers();
  let result = { ok: true, step: 'relaunch' };
  const page = await switchPage(t, () => result);
  assert.equal((await page.login()).step, 'relaunch');
  assert.equal(page.paths.at(-1), '/license?view=switch');
  result = late.promise;
  const login = page.login();
  await page.invoke('cancel-account-switch');
  assert.equal(page.paths.at(-1), '/admin?desktop=1');
  await page.invoke('open-account-switcher');
  late.resolve({ ok: true, step: 'authorized' });
  await login;
  assert.equal(page.paths.at(-1), '/license?view=switch');
});

test('song page access IPC rejects untrusted sources and non-boolean writes without exposing private fields', async () => {
  const writes = [];
  const ipc = createLicenseIpcFixture({ licenseManager: {
    getSongPageAccess: async () => ({ enabled: false, token: 'private' }),
    setSongPageAccess: async (enabled) => { writes.push(enabled); return { enabled, token: 'private' }; },
  } });
  assert.deepEqual(await ipc.invoke('license:get-song-page-access'), { ok: true, enabled: false });
  const write = ipc.handlers.get('license:set-song-page-access');
  assert.equal((await write(ipc.eventFrom('https://attacker.test'), true)).error, 'IPC_SOURCE_INVALID');
  assert.equal((await write(ipc.eventFrom(ipc.trustedEvent.senderFrame.url), true)).error, 'IPC_SOURCE_INVALID');
  const mainFrame = ipc.trustedEvent.senderFrame;
  mainFrame.url = 'http://127.0.0.1:3210/pages/gift-audit.html';
  assert.equal((await write(ipc.trustedEvent, true)).error, 'IPC_SOURCE_INVALID');
  mainFrame.url = 'http://127.0.0.1:3210/admin';
  assert.equal((await ipc.invoke('license:set-song-page-access', { enabled: true })).error, 'INVALID_SONG_PAGE_ACCESS');
  assert.equal(writes.length, 0);
  assert.deepEqual(await ipc.invoke('license:set-song-page-access', true), { ok: true, enabled: true });
  assert.deepEqual(writes, [true]);
});

test('font IPC permits only authorized main-frame retries and exposes progress without URLs or paths', async () => {
  let starts = 0; let stateListener;
  const snapshot = { status: 'downloading', total: 8, completed: 2, failed: 0, currentFont: '小赖字体', totalBytes: 100, downloadedBytes: 25,
    completedAt: '', url: 'https://private.test', directory: 'private-path' };
  const ipc = createLicenseIpcFixture({ fontLibrary: {
    getState: () => snapshot,
    initialize: async () => { starts++; return { ...snapshot, status: 'ready' }; },
    onStateChanged: listener => { stateListener = listener; return () => {}; },
  } });
  const result = await ipc.invoke('license:get-font-library-state');
  assert.deepEqual(result, { ok: true, status: 'downloading', total: 8, completed: 2, failed: 0,
    currentFont: '小赖字体', completedAt: '', totalBytes: 100, downloadedBytes: 25 });
  assert.equal((await ipc.handlers.get('license:retry-font-library')(ipc.eventFrom(ipc.trustedEvent.senderFrame.url))).error, 'IPC_SOURCE_INVALID');
  assert.equal((await ipc.invoke('license:retry-font-library', { url: 'https://evil.test' })).ok, true);
  assert.equal(starts, 1);
  ipc.licenseManager.getState = () => 'blocked';
  assert.equal((await ipc.invoke('license:retry-font-library')).error, 'LICENSE_REQUIRED');
  assert.equal(starts, 1);
  stateListener(snapshot);
  const { ok, ...progress } = result;
  assert.deepEqual(ipc.sent.at(-1), ['license:font-library-state-changed', progress]);
});

test('license bootstrap remains available to the main license page and management aliases', async () => {
  let activations = 0;
  const ipc = createLicenseIpcFixture({ framePath: '/license', licenseManager: {
    getSnapshot: () => ({ state: 'needs_activation' }),
    activate: async () => { activations++; return { ok: true, state: 'authorized' }; },
  } });
  assert.equal((await ipc.invoke('license:get-state')).state, 'needs_activation');
  assert.equal((await ipc.invoke('license:activate', {
    accountName: 'synthetic', password: 'synthetic-password', activationCode: 'synthetic-code',
  })).ok, true);
  assert.equal(activations, 1);
  for (const route of ['/', '/admin', '/settings', '/songs']) {
    ipc.trustedEvent.senderFrame.url = `http://127.0.0.1:3210${route}`;
    assert.equal((await ipc.invoke('license:get-state')).ok, true);
  }
});

test('current-library IPC passes only a confirmation generation and sanitizes the result', async () => {
  const calls = [];
  const ipc = createLicenseIpcFixture({
    licenseManager: { getCloudSongCount: async () => ({ count: 2, private: 'hidden' }) },
    cloudSyncController: {
      getLocalSongCount: () => ({ count: 3, generation: 4, internal: 'private' }),
      syncCurrentSongs: async (generation) => {
        calls.push(generation);
        return { ok: true, count: 3, revision: 12, accessToken: 'private' };
      },
    },
  });
  assert.deepEqual(await ipc.invoke('license:get-local-song-count'), { ok: true, count: 3, generation: 4 });
  assert.deepEqual(await ipc.invoke('license:get-cloud-song-count'), { ok: true, count: 2 });
  assert.deepEqual(await ipc.invoke('license:sync-current-songs', 4), { ok: true, count: 3 });
  assert.equal((await ipc.invoke('license:sync-current-songs', [])).error, 'CLOUD_SONGS_CHANGED');
  assert.equal((await ipc.handlers.get('license:sync-current-songs')(ipc.eventFrom('https://evil.test'), 4)).error, 'IPC_SOURCE_INVALID');
  assert.deepEqual(calls, [4]);
});

test('license IPC allowlists remote responses before crossing into the renderer', async () => {
  let stateListener = null;
  const ipc = createLicenseIpcFixture({
    licenseManager: {
      getSnapshot: () => ({
        state: 'authorized',
        error: 'accessToken=should-not-cross',
        streamer: {
          accountName: 'mlbb',
          songPageUrl: 'http://127.0.0.1:13000/songs',
          manageUrl: 'https://127.0.0.1/manage',
          token: 'drop',
        },
        device: { id: 'd', privateKeyPem: 'drop' },
        accessToken: 'drop',
      }),
      activate: async () => ({
        ok: true,
        state: 'authorized',
        streamer: { accountName: 'mlbb', accessToken: 'drop' },
        privateKeyPem: 'drop',
      }),
      retry: async () => {},
      getProfile: async () => ({
        state: 'authorized',
        error: 'privateKeyPem=should-not-cross',
        streamer: { accountName: 'mlbb', token: 'drop' },
        device: { id: 'd', privateKey: 'drop' },
        accessToken: 'drop',
      }),
      syncSongs: async () => ({
        ok: true,
        count: 2,
        songPageUrl: 'https://songs.example.test/?token=drop',
        accessToken: 'drop',
        nested: { safe: 'drop-unknown' },
      }),
      getCloudSongs: async () => ({
        songs: [
          {
            title: 'Song',
            artist: 'Artist',
            accessToken: 'drop',
            nested: { privateKeyPem: 'drop' },
          },
        ],
        token: 'drop',
      }),
      getSongPageBackground: async () => ({
        ok: true,
        background: {
          url: '/background.png?token=drop',
          bytes: 12,
          updatedAt: '2026-08-29T00:00:00.000Z',
          previewUrl: 'https://api.example.test/background.png?private_key_pem=drop',
        },
        accessToken: 'drop',
      }),
      uploadSongPageBackground: async () => ({
        ok: true,
        background: {
          url: '/background.png',
          bytes: 12,
          updatedAt: '2026-08-29T00:00:00.000Z',
          previewUrl: 'https://api.example.test/background.png',
        },
        privateKeyPem: 'drop',
      }),
      deleteSongPageBackground: async () => ({
        ok: true,
        background: null,
        token: 'drop',
      }),
      onStateChanged: (listener) => {
        stateListener = listener;
        return () => {};
      },
    },
  });
  const { handlers, licenseManager } = ipc;

  assert.equal(handlers.has('license:create-pairing-code'), false);
  assert.equal(handlers.has('license:list-pairing-codes'), false);
  assert.equal(handlers.has('license:revoke-pairing-code'), false);

  assert.deepEqual(await ipc.invoke('license:sync-songs', []), {
    ok: true,
    count: 2,
  });
  const adminUrl = ipc.trustedEvent.senderFrame.url;
  ipc.trustedEvent.senderFrame.url = new URL('/license', adminUrl).href;
  assert.deepEqual(
    await ipc.invoke('license:activate', {
      accountName: 'mlbb',
      password: 'password',
      activationCode: 'ACTIVATE',
    }),
    { ok: true, state: 'authorized', streamer: PUBLIC_STREAMER },
  );
  ipc.trustedEvent.senderFrame.url = adminUrl;
  assert.deepEqual(await ipc.invoke('license:retry'), {
    ok: true,
    state: 'authorized',
    error: 'LICENSE_ERROR',
    streamer: PUBLIC_STREAMER,
    device: PUBLIC_DEVICE,
  });
  assert.deepEqual(await ipc.invoke('license:get-cloud-songs'), {
    songs: [{ title: 'Song', artist: 'Artist' }],
  });
  assert.deepEqual(await ipc.invoke('license:get-song-page-background'), {
    ok: true,
    background: { bytes: 12, updatedAt: '2026-08-29T00:00:00.000Z' },
  });
  assert.deepEqual(
    await ipc.invoke('license:upload-song-page-background', {
      bytes: new Uint8Array([1]),
      fileName: 'cover.png',
    }),
    {
      ok: true,
      background: {
        url: '/background.png',
        bytes: 12,
        updatedAt: '2026-08-29T00:00:00.000Z',
        previewUrl: 'https://api.example.test/background.png',
      },
    },
  );
  assert.deepEqual(await ipc.invoke('license:delete-song-page-background'), {
    ok: true,
    background: null,
  });

  licenseManager.syncSongs = async () => ({ ok: false, count: 0, index: 2 });
  assert.deepEqual(await ipc.invoke('license:sync-songs', []), {
    ok: false,
    count: 0,
    index: 2,
  });
  licenseManager.syncSongs = async () => ({
    ok: false,
    count: 0,
    index: '2',
  });
  assert.deepEqual(await ipc.invoke('license:sync-songs', []), {
    ok: false,
    count: 0,
  });
  licenseManager.syncSongs = async () => {
    const error = new Error('INVALID_SONG');
    error.code = 'INVALID_SONG';
    error.index = 2;
    throw error;
  };
  assert.deepEqual(await ipc.invoke('license:sync-songs', []), {
    ok: false,
    state: 'authorized',
    error: 'INVALID_SONG',
    index: 2,
  });
  licenseManager.getCloudSongs = async () => [{ title: 'Array song', token: 'drop' }];
  assert.deepEqual(await ipc.invoke('license:get-cloud-songs'), {
    songs: [{ title: 'Array song' }],
  });
  licenseManager.getCloudSongs = async () => ({
    items: [{ title: 'Items song', token: 'drop' }],
  });
  assert.deepEqual(await ipc.invoke('license:get-cloud-songs'), {
    songs: [{ title: 'Items song' }],
  });

  for (const channel of ['license:get-state', 'license:get-profile']) {
    assert.deepEqual(
      await ipc.invoke(channel),
      {
        ok: true,
        state: 'authorized',
        error: 'LICENSE_ERROR',
        streamer: PUBLIC_STREAMER,
        device: PUBLIC_DEVICE,
      },
      channel,
    );
  }
  stateListener({
    state: 'authorized',
    error: 'accessToken=should-not-cross',
    streamer: { accountName: 'mlbb', accessToken: 'drop' },
  });
  assert.deepEqual(ipc.sent.at(-1), [
    'license:state-changed',
    { state: 'authorized', error: 'LICENSE_ERROR', streamer: PUBLIC_STREAMER },
  ]);
});

test('license IPC rejects backslash-based external relative URLs', async () => {
  const ipc = createLicenseIpcFixture({
    framePath: '/admin',
    licenseManager: {
      getSongPageBackground: async () => ({
        ok: true,
        background: { url: '/\\\\attacker.example/background.png' },
      }),
    },
  });

  assert.deepEqual(await ipc.invoke('license:get-song-page-background'), { ok: true, background: null });
});

test('license IPC removes Bilibili credential queries from renderer URLs', async () => {
  const ipc = createLicenseIpcFixture({ framePath: '/admin' });
  for (const key of ['SESSDATA', 'bili_jct']) {
    ipc.licenseManager.getSongPageBackground = async () => ({
      ok: true,
      background: {
        url: `/background.png?${key}=synthetic-secret`,
        previewUrl: `https://api.example.test/background.png?${key}=synthetic-secret`,
      },
    });
    const result = await ipc.invoke('license:get-song-page-background');
    assert.equal(result.background, null);
  }
});

test('license IPC does not forward arbitrary exception messages as error codes', async () => {
  const ipc = createLicenseIpcFixture({
    framePath: '/',
    licenseManager: {
      getCloudSongs: async () => {
        throw new Error('accessToken=secret-value');
      },
    },
  });

  assert.deepEqual(await ipc.invoke('license:get-cloud-songs'), {
    ok: false,
    state: 'authorized',
    error: 'LICENSE_ERROR',
  });
});

test('gift catalog initialization IPC is authorized, sanitized, and retryable', async () => {
  let licenseState = 'authorized';
  let initializationListener = null;
  let initializationCalls = 0;
  const giftCatalog = {
    getState: () => ({
      status: 'running',
      phase: 'images',
      completed: 3,
      total: 10,
      available: 2,
      failed: 1,
      percent: 35,
      currentGiftId: '123',
      currentGiftName: '测试礼物',
      sourceUrl: 'https://should-not-cross.example/image.webp',
    }),
    initialize: async () => {
      initializationCalls += 1;
      return {
        status: 'ready',
        background: true,
        phase: 'complete',
        completed: 10,
        total: 10,
        available: 9,
        failed: 1,
        percent: 100,
        completedAt: '2026-09-05T00:00:00.000Z',
        accessToken: 'should-not-cross',
      };
    },
    onStateChanged: (listener) => {
      initializationListener = listener;
      return () => {};
    },
  };
  const ipc = createLicenseIpcFixture({
    framePath: '/license',
    giftCatalog,
    licenseManager: {
      getState: () => licenseState,
      getSnapshot: () => ({ state: licenseState }),
    },
  });

  assert.deepEqual(await ipc.invoke('license:get-gift-catalog-state'), {
    ok: true,
    status: 'running',
    background: false,
    phase: 'images',
    completed: 3,
    total: 10,
    available: 2,
    failed: 1,
    percent: 35,
    currentGiftId: '123',
    currentGiftName: '测试礼物',
    completedAt: null,
    error: null,
    warning: null,
  });

  const retried = await ipc.invoke('license:retry-gift-catalog', {
    sourceUrl: 'https://attacker.example/image.webp',
  });
  assert.equal(retried.ok, true);
  assert.equal(retried.status, 'ready');
  assert.equal(retried.background, true);
  assert.equal(retried.completedAt, '2026-09-05T00:00:00.000Z');
  assert.equal(retried.accessToken, undefined);
  assert.equal(initializationCalls, 1);

  initializationListener({
    status: 'running',
    background: 'true',
    phase: 'images',
    total: 2,
    completed: 99,
    available: 99,
    failed: 99,
    percent: 999,
    currentGiftName: 'x'.repeat(200),
    completedAt: 'not-a-timestamp',
    token: 'drop',
  });
  assert.deepEqual(ipc.sent[0], [
    'license:gift-catalog-state-changed',
    {
      status: 'running',
      background: false,
      phase: 'images',
      completed: 2,
      total: 2,
      available: 2,
      failed: 2,
      percent: 100,
      currentGiftId: '',
      currentGiftName: 'x'.repeat(100),
      completedAt: null,
      error: null,
      warning: null,
    },
  ]);

  licenseState = 'needs_activation';
  const rejected = await ipc.invoke('license:retry-gift-catalog');
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error, 'LICENSE_REQUIRED');
  assert.equal(initializationCalls, 1);
});

test('disposing license IPC removes only its own handlers', () => {
  const f = createLicenseIpcFixture();
  f.handlers.set('other', () => {});
  assert.ok(f.handlers.has('license:get-profile'));
  f.dispose();
  assert.deepEqual([...f.handlers.keys()], ['other']);
});
