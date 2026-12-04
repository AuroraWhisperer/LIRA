'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { loadModuleExports } = require('../helpers/frontend-modules');
const { createPlaybackApp, flushAsyncWork, track } = require('../helpers/playback-app');

const ROOT_DIR = path.resolve(__dirname, '../..');

test('KuGou login opens the selected account library and uses in-page search', async () => {
  const actions = [];
  let account;
  const app = await createPlaybackApp({ selectedSource: 'kugou', mode: 'sequence', volume: 0.75 }, {
    homeAction: 'created-playlists',
    login(platform) { actions.push(['login', platform]); account = platform; },
    authState: platform => ({ platform, loggedIn: account === platform }),
    loadHome({ platform, action }) { actions.push([action, platform]); return { playlists: [] }; },
    searchTracks({ platform, keyword }) { actions.push([keyword, platform]); return []; },
  });
  await app.init();
  await flushAsyncWork();
  await app.emit('playbackLoginBtn', 'click');
  await app.emitHomeAction();
  app.element('playbackSearchKeyword').value = '海阔天空';
  await app.emit('playbackSearchKeyword', 'keydown', { key: 'Enter' });
  await flushAsyncWork();
  assert.deepEqual(actions, [['login', 'kugou'], ['created-playlists', 'kugou'], ['海阔天空', 'kugou']]);
  assert.equal(app.element('playbackSourceStatus').hidden, false);
});

test('a KuGou web account can authorize its cloud library without logging out first', async () => {
  let authKind = 'web';
  let logins = 0;
  const app = await createPlaybackApp({ selectedSource: 'kugou', mode: 'sequence', volume: 0.75 }, {
    authState: () => ({ platform: 'kugou', loggedIn: true, authKind }),
    login() { logins++; authKind = 'client'; return { cancelled: false }; },
  });
  await app.init();
  await flushAsyncWork();
  assert.equal(app.element('playbackLoginBtn').disabled, false);
  assert.equal(app.element('playbackLogoutBtn').disabled, false);
  await app.emit('playbackLoginBtn', 'click');
  await flushAsyncWork();
  assert.equal(logins, 1);
  assert.equal(app.element('playbackLoginBtn').style.display, 'none');
  assert.equal(app.element('playbackLogoutBtn').disabled, false);
});

test('search submitted during music login or logout uses the settled account', async t => {
  for (const operation of ['login', 'logout']) await t.test(operation, async () => {
    const ipc = Promise.withResolvers();
    const oldResponse = Promise.withResolvers();
    let account = operation === 'login' ? 'guest' : 'member';
    const initialAccount = account;
    const sent = [];
    const app = await createPlaybackApp({ selectedSource: 'netease', mode: 'sequence', volume: 0.75 }, {
      authState: platform => ({ platform, loggedIn: account === 'member' }),
      [operation]() {
        account = operation === 'login' ? 'member' : 'guest';
        return ipc.promise;
      },
      async searchTracks() {
        const owner = account;
        sent.push(owner);
        if (owner === initialAccount) await oldResponse.promise;
        return [track(owner, `result-${owner}`)];
      },
    });
    await app.init();
    await flushAsyncWork();
    app.element('playbackSearchKeyword').value = 'same';
    await app.emit('playbackSearchKeyword', 'keydown', { key: 'Enter' });
    const change = app.emit(operation === 'login' ? 'playbackLoginBtn' : 'playbackLogoutBtn', 'click');
    await flushAsyncWork();
    const latest = app.emit('playbackSearchBtn', 'click');
    oldResponse.resolve();
    await flushAsyncWork();
    const whileChanging = app.element('playbackSearchResults').innerHTML;
    ipc.resolve();
    await Promise.all([change, latest]);
    await flushAsyncWork();
    assert.ok(!whileChanging.includes(`result-${initialAccount}`));
    assert.deepEqual(sent, [initialAccount, account]);
    assert.ok(app.element('playbackSearchResults').innerHTML.includes(`result-${account}`));
  });
});

test('WeSing health reads capture state without changing source preference or querying online providers', async () => {
  const selected = [];
  const { createProviderOperations } = await loadModuleExports(
    path.join(ROOT_DIR, 'public', 'js', 'playback', 'operations', 'provider-operations.js'),
    { document: { getElementById: () => null }, window: {} },
  );
  const playbackState = { selectedSource: 'wesing' };
  const operations = createProviderOperations({
    playbackState,
    providerManager: {
      refreshAuthState: async () => assert.fail('WeSing must not query online-provider login'),
      checkProviderHealth: async () => assert.fail('WeSing must not query online-provider health'),
      getProviderHealth: () => assert.fail('WeSing must not read online-provider health'),
    },
    weSingService: {
      setSelected: async (value) => selected.push(value),
      getAuthState: () => ({ loggedIn: true }),
      getProviderHealth: () => ({ source: 'wesing', ok: true }),
    },
    savePlaybackState: () => {},
    renderPlayback: () => {},
    getPlaybackAudio: () => null,
    toast: () => {},
    showError: () => {},
    U: { showStackedToast: () => {} },
  });

  await operations.refreshSelectedMusicProviderState();
  assert.deepEqual(selected, []);
  assert.deepEqual({ ...operations.getAuthState() }, { loggedIn: true });
  assert.equal(operations.getProviderHealth().source, 'wesing');
});

test('music login action and result remain bound to the prompted platform after source changes', async () => {
  for (const auth of [true, 'error']) {
    const notifications = [];
    const requested = [];
    const state = { selectedSource: 'qq' };
    const { createProviderOperations } = await loadModuleExports(
      path.resolve('public/js/playback/operations/provider-operations.js'),
      {
        document: { getElementById: () => null },
        window: { musicAPI: { login: async (platform) => requested.push(platform) } },
      },
    );
    const operations = createProviderOperations({
      playbackState: state,
      invalidatePlaybackRequests() {},
      stateActions: { forgetProviderStreams() {} },
      providerManager: {
        refreshAuthState: async ({ platform }) => {
          requested.push(platform);
          if (auth === 'error') throw new Error('offline');
          return { loggedIn: auth };
        },
      },
      renderPlayback() {},
      showError(error) {
        throw error;
      },
      toast() {},
      U: { showStackedToast: (notice) => notifications.push(notice) },
    });
    operations.showPlaybackLoginPrompt();
    state.selectedSource = 'netease';
    await notifications[0].onClick();
    assert.deepEqual(requested, ['qq', 'qq']);
    assert.equal(notifications[1].type, auth === true ? 'success' : 'warning');
    assert.equal(operations.getAuthState(), null, 'old prompt does not overwrite the newly selected platform');
  }
});

test('health results including thrown errors replace earlier results under one key', async () => {
  const notifications = [];
  let current;
  const { createProviderOperations } = await loadModuleExports(
    path.resolve('public/js/playback/operations/provider-operations.js'),
  );
  const operations = createProviderOperations({
    playbackState: { selectedSource: 'qq' },
    providerManager: {
      checkProviderHealth: async () => {
        if (current instanceof Error) throw current;
        return current;
      },
    },
    renderPlayback() {},
    toast() {},
    showError(error) {
      throw error;
    },
    U: { showStackedToast: (notice) => notifications.push(notice) },
  });
  for (current of [{ ok: true }, { ok: false }, { ok: true }, new Error('offline')])
    await operations.checkSelectedMusicProviderHealth();
  assert.deepEqual(
    notifications.map((notice) => notice.type),
    ['success', 'warning', 'success', 'warning'],
  );
  assert.equal(new Set(notifications.map((notice) => notice.key)).size, 1);
  assert.ok(notifications.every((notice) => notice.update));
  assert.equal(operations.getProviderHealth().message, 'offline');
});
