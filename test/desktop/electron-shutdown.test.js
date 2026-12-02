'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createShutdownHarness } = require('../helpers/electron-shutdown');
const { acknowledgePlaybackFlush } = require('../../src/electron/playback-flush');
const { createHarness: createLicenseHarness } = require('../helpers/license-manager-harness');
const { createSceneCloudController } = require('../../src/electron/scene-cloud-controller');

test('ordinary close never prompts and repeated close shares the ordered shutdown', async () => {
  const h = createShutdownHarness();
  await h.start();
  h.window.close();
  h.quit();
  assert.equal(h.count('dialog:close'), 0);
  assert.ok(h.shutdownPromise);
  assert.deepEqual(h.clock.delays, [5000]);
  assert.equal(h.runtimeOpen, true);
  assert.equal(h.window.isDestroyed(), false);
  h.cloudIdle.resolve(); h.remoteIdle.resolve(); h.backendStop.resolve();
  await h.shutdownPromise;
  assert.equal(h.count('runtime:stop'), 1);
  assert.equal(h.count('screen-color-picker:dispose'), 1);
  assert.ok(h.calls.indexOf('screen-color-picker:dispose') < h.calls.indexOf('runtime:stop'));
  assert.equal(h.count('playback:flush'), 1);
  assert.equal(h.count('app:exit'), 1);
});

test('updater quit drains before playback flush and exit without prompting', async () => {
  const h = createShutdownHarness();
  await h.start();
  h.quitForUpdate();
  assert.equal(h.count('dialog:close'), 0);
  assert.ok(h.shutdownPromise);
  assert.equal(h.count('playback:flush'), 0, 'pending controllers must drain first');
  assert.equal(h.count('app:exit'), 0);
  h.cloudIdle.resolve(); h.remoteIdle.resolve(); h.backendStop.resolve();
  await h.shutdownPromise;
  assert.equal(h.count('playback:flush'), 1);
  assert.equal(h.count('runtime:stop'), 1);
  assert.equal(h.count('app:exit'), 1);
  assert.ok(h.calls.indexOf('playback:flushed') < h.calls.indexOf('runtime:stopped'));
  assert.ok(h.calls.indexOf('runtime:stopped') < h.calls.indexOf('app:exit'));
});

test('a downloaded update still uses normal ordered shutdown on ordinary close', async () => {
  const h = createShutdownHarness();
  await h.start();
  h.publishUpdate({ status: 'downloaded', canInstall: true });
  h.quit();
  assert.equal(h.count('dialog:close'), 0);
  assert.ok(h.shutdownPromise);
  h.cloudIdle.resolve(); h.remoteIdle.resolve(); h.backendStop.resolve();
  await h.shutdownPromise;
  assert.equal(h.count('playback:flush'), 1);
  assert.equal(h.count('app:exit'), 1);
  assert.equal(h.count('app:relaunch'), 0);
});

test('quit drains a scene waiting for scheduled renewal and reaches the actual playback flush', async (t) => {
  const scheduled = new Set();
  const license = createLicenseHarness({
    identity: { deviceId: 'd', licenseId: 'l', streamerId: 7 },
    timers: {
      setTimeout(callback, delay) {
        const timer = { callback, delay, unref() {} };
        scheduled.add(timer);
        return timer;
      },
      clearTimeout: (timer) => scheduled.delete(timer),
    },
  });
  const renewal = Promise.withResolvers();
  let scene;
  t.after(() => {
    acknowledgePlaybackFlush();
    scene?.dispose();
    license.manager.dispose();
    renewal.resolve({});
  });
  await license.manager.bootstrap();
  let renewalCompleted = false;
  license.remote.verify = () => renewal.promise.finally(() => { renewalCompleted = true; });
  const renewalTimer = [...scheduled].find(({ delay }) => delay > 150_000);
  assert.ok(renewalTimer, 'bootstrap schedules early renewal');
  scheduled.delete(renewalTimer);
  renewalTimer.callback();
  let settingsCalls = 0;
  let sceneSignal;
  license.remote.getOverlaySettings = async () => { settingsCalls++; };
  const getSettings = license.manager.getOverlaySettings;
  license.manager.getOverlaySettings = (options) => {
    sceneSignal = options.signal;
    return getSettings(options);
  };
  scene = createSceneCloudController({
    licenseManager: license.manager,
    publish() {},
    subscribeDemand(listener) { listener(true); return () => {}; },
    fetchImpl: () => assert.fail('a cancelled scene must not open its event stream'),
  });
  const h = createShutdownHarness({ sceneController: scene, realPlaybackFlush: true, renderedPath: '/admin?desktop=1' });
  await h.start();
  assert.ok(sceneSignal);
  assert.equal(settingsCalls, 0, 'scene settings are still waiting for authorization');

  h.quit();
  h.remoteIdle.resolve();
  h.cloudIdle.resolve();
  h.backendStop.resolve();
  await h.settle();

  assert.equal(sceneSignal.aborted, true);
  assert.equal(renewalCompleted, false);
  assert.equal(h.count('runtime:stop'), 1);
  assert.equal(h.count('ipc:app:prepare-shutdown'), 1);
  assert.equal(h.count('license:dispose'), 0);
  assert.equal(h.count('app:exit'), 0);
  assert.equal(acknowledgePlaybackFlush(), true);
  await h.shutdownPromise;
  assertFinalized(h, false);
  assert.equal(settingsCalls, 0);
  assert.equal(h.logs.find((log) => log.scope === 'playback-flush').value.status, 'ack');
  assert.equal(h.logs.some((log) => log.value?.event === 'QUIT_TIMEOUT'), false);
});

for (const entry of ['ipc', 'native']) {
  test(`${entry} window close keeps the renderer alive until its actual playback flush is acknowledged`, async (t) => {
    const h = createShutdownHarness({ realPlaybackFlush: true, renderedPath: '/admin?desktop=1' });
    t.after(() => acknowledgePlaybackFlush());
    await h.start();
    const window = h.window;
    if (entry === 'ipc') h.handlers.get('desktop:close-window')();
    else window.close();
    assert.equal(window.isDestroyed(), false);
    assert.equal(h.window, window);
    window.close();
    assert.equal(h.count('cloud:dispose'), 1);
    h.cloudIdle.resolve();
    h.remoteIdle.resolve();
    h.backendStop.resolve();
    await h.settle();
    assert.equal(h.count('ipc:app:prepare-shutdown'), 1);
    assert.equal(h.count('app:exit'), 0);
    assert.equal(window.isDestroyed(), false);
    assert.equal(acknowledgePlaybackFlush(), true);
    await h.shutdownPromise;
    assert.equal(window.isDestroyed(), true);
    assert.equal(h.count('app:exit'), 1);
    assert.equal(h.logs.find((log) => log.scope === 'playback-flush').value.status, 'ack');
  });
}

test('repeated native close retains the existing shutdown deadline when the renderer never acknowledges', async (t) => {
  const h = createShutdownHarness({ realPlaybackFlush: true, renderedPath: '/admin?desktop=1' });
  t.after(() => acknowledgePlaybackFlush());
  await h.start();
  const window = h.window;
  window.close();
  h.cloudIdle.resolve();
  h.remoteIdle.resolve();
  await h.settle();
  window.close();
  assert.deepEqual(h.clock.delays, [5000]);
  h.clock.advance(5000);
  await h.shutdownPromise;
  assert.equal(window.isDestroyed(), true);
  assert.equal(h.count('app:exit'), 1);
  assert.ok(h.logs.some((log) => log.value?.event === 'QUIT_TIMEOUT'));
  acknowledgePlaybackFlush();
  h.backendStop.resolve();
  await h.settle();
  assert.equal(h.count('app:exit'), 1);
});

test('session-end queries share a checkpoint without starting shutdown, and a subsequent close needs a fresh acknowledgement', async t => {
  const h = createShutdownHarness({ realPlaybackFlush: true, renderedPath: '/admin' });
  await h.start();
  const requests = [];
  t.after(() => acknowledgePlaybackFlush(requests.at(-1)));
  h.window.webContents.send = (channel, id) => {
    if (channel === 'app:prepare-shutdown') requests.push(id);
  };
  const query = () => h.window.emit('query-session-end', { preventDefault() { assert.fail('session query was vetoed'); } });
  query();
  query();
  assert.equal(requests.length, 1);
  assert.equal(h.shutdownPromise, null);
  assert.equal(acknowledgePlaybackFlush(requests[0]), true);
  await h.settle();
  assert.equal(h.runtimeOpen, true);
  query();
  assert.notEqual(requests[1], requests[0]);
  assert.equal(acknowledgePlaybackFlush(requests[0]), false);

  h.window.close();
  h.cloudIdle.resolve(); h.remoteIdle.resolve(); h.backendStop.resolve();
  await h.settle();
  assert.equal(requests.length, 3);
  assert.equal(acknowledgePlaybackFlush(requests[1]), false);
  assert.equal(h.count('app:exit'), 0);
  assert.equal(acknowledgePlaybackFlush(), true);
  await h.shutdownPromise;
  assert.equal(h.count('app:exit'), 1);
});

test('closing a rendered login or account switch page skips the player handshake', async () => {
  for (const renderedPath of ['/license', '/license?view=switch']) {
    const h = createShutdownHarness({ realPlaybackFlush: true, renderedPath });
    await h.start();
    h.window.close();
    h.cloudIdle.resolve(); h.remoteIdle.resolve(); h.backendStop.resolve();
    await h.shutdownPromise;
    assert.equal(h.logs.find(log => log.scope === 'playback-flush').value.status, 'skipped');
    assert.equal(h.count('ipc:app:prepare-shutdown'), 0);
    assert.equal(h.count('app:exit'), 1);
  }
});

test('each loaded document receives the current maximize state of its existing window', async () => {
  const h = createShutdownHarness();
  await h.start();
  const win = h.window;
  const received = [];
  win.webContents.send = (channel, value) => { if (channel === 'desktop:window-maximized') received.push(value); };
  let maximized = true;
  win.isMaximized = () => maximized;
  win.emit('maximize');
  received.length = 0;
  win.webContents.emit('did-finish-load');
  maximized = false;
  win.emit('unmaximize');
  win.webContents.emit('did-finish-load');
  assert.deepEqual(received, [true, false, false]);
  h.quit();
  h.cloudIdle.resolve(); h.remoteIdle.resolve(); h.backendStop.resolve();
  await h.shutdownPromise;
  assert.equal(win.webContents.listenerCount('did-finish-load'), 0);
});

for (const existingData of [false, true]) test(`interrupted install with existing data ${existingData} gives the applicable recovery action`, async () => {
  const recoveryDataDir = 'D:\\Apps\\LIRA.lira-data-backup';
  const h = createShutdownHarness({ recoveryDataDir, existingData });
  await h.start({ expectStartupError: true });
  assert.equal(h.count('runtime:start'), 0);
  assert.equal(h.count('app:path:userData'), 0);
  assert.equal(h.count('app:path:sessionData'), 0);
  assert.equal(h.count('app:exit'), 1);
  assert.equal(h.startupErrors.length, 1);
  assert.ok(h.startupErrors[0].includes(recoveryDataDir));
  if (existingData) {
    assert.match(h.startupErrors[0], /请保留.*联系/);
    assert.doesNotMatch(h.startupErrors[0], /请重新运行安装包/);
  } else {
    assert.match(h.startupErrors[0], /重新运行安装包/);
  }
});

function assertFinalized(harness, restart) {
  assert.equal(harness.count('diagnostics:dispose'), harness.count('diagnostics:install'));
  assert.equal(harness.count('log-maintenance:dispose'), harness.count('log-maintenance:install'));
  assert.equal(harness.count('license:dispose'), 1);
  assert.equal(harness.count('app:release-lock'), 1);
  assert.equal(harness.count('app:relaunch'), restart ? 1 : 0);
  assert.equal(harness.count('app:exit'), 1);
  assert.equal(harness.count('app:default-quit'), 0);
  assert.equal(harness.clock.pending, 0);
}

// Each owner must be released during quit and drained before the backend and database stop.
for (const [idleOption, disposedOnce, stoppedAtLeastOnce] of [
  ['appearanceIdle', [], []],
  ['audioAssistantIdle', ['audio-assistant:dispose', 'audio-assistant:remove-ipc'], []],
  ['integrityIdle', [], ['integrity:stop']],
  ['authIdle', ['auth:dispose'], []],
  ['doubaoIdle', ['doubao:dispose'], []],
  ['lotteryIdle', ['lottery:dispose', 'lottery:remove-ipc'], []],
  ['fanIdle', ['fan:dispose', 'fan:remove-ipc'], []],
]) {
  test(`shutdown drains ${idleOption} before stopping the runtime`, async () => {
    const idle = Promise.withResolvers();
    const h = createShutdownHarness({ [idleOption]: idle });
    await h.start();
    h.quit();
    h.remoteIdle.resolve();
    h.cloudIdle.resolve();
    await h.settle();
    for (const call of disposedOnce) assert.equal(h.count(call), 1, call);
    for (const call of stoppedAtLeastOnce) assert.ok(h.count(call) > 0, call);
    assert.equal(h.count('runtime:stop'), 0);
    idle.resolve();
    await h.settle();
    assert.equal(h.count('runtime:stop'), 1);
    h.backendStop.resolve();
    await h.shutdownPromise;
    assertFinalized(h, false);
  });
}

test('every quit event waits for one sync drain, playback flush and runtime stop', async () => {
  const playbackFlush = Promise.withResolvers();
  const h = createShutdownHarness({ playbackFlush });
  await h.start();
  assert.equal(h.powerMonitor.listenerCount('resume'), 1);

  assert.equal(h.quit().defaultPrevented, true);
  const shutdown = h.shutdownPromise;
  assert.equal(h.quit().defaultPrevented, true);
  assert.ok(shutdown);
  assert.equal(h.shutdownPromise, shutdown);
  assert.equal(h.powerMonitor.listenerCount('resume'), 0);
  assert.equal(h.count('remote:dispose'), 1);
  assert.equal(h.count('cloud:dispose'), 1);
  assert.equal(h.count('gift-interaction:remove-ipc'), 1);
  assert.equal(h.count('daily-bot:remove-ipc'), 1);
  assert.equal(h.count('daily-bot:dispose'), 1);
  assert.equal(h.count('planner-reminder:remove-ipc'), 1);
  assert.equal(h.count('planner-reminder:dispose'), 1);
  assert.ok(h.calls.indexOf('gift-interaction:remove-ipc') < h.calls.indexOf('cloud:dispose'));
  assert.equal(h.count('runtime:stop'), 0);
  assert.equal(h.count('app:exit'), 0);
  assert.deepEqual(h.clock.delays, [5000]);

  h.remoteIdle.resolve();
  await h.settle();
  assert.equal(h.count('runtime:stop'), 0);
  assert.equal(h.runtimeOpen, true);
  h.cloudIdle.resolve();
  await h.settle();
  assert.equal(h.count('runtime:stop'), 1);
  assert.equal(h.count('playback:flush'), 1);
  assert.equal(h.count('playback:flushed'), 0);
  assert.equal(h.count('app:exit'), 0);

  playbackFlush.resolve();
  await h.settle();
  assert.equal(h.count('playback:flushed'), 1);
  assert.equal(h.count('runtime:stopped'), 0);
  assert.equal(h.count('app:exit'), 0);
  h.backendStop.resolve();
  await h.settle();
  await shutdown;
  assertFinalized(h, false);
  assert.equal(h.runtimeOpen, false);
  assert.equal(h.quit().defaultPrevented, true);
  assert.equal(h.count('app:exit'), 1);
});

test('registered restart IPC drains both controllers before stopping and relaunching', async () => {
  const h = createShutdownHarness();
  await h.start();
  const restart = h.restart();
  assert.equal(h.count('runtime:stop'), 0);
  assert.equal(h.count('remote:dispose'), 1);
  assert.equal(h.count('cloud:dispose'), 1);
  assert.equal(h.powerMonitor.listenerCount('resume'), 0);
  h.cloudIdle.resolve();
  await h.settle();
  assert.equal(h.count('runtime:stop'), 0);
  h.remoteIdle.resolve();
  await h.settle();
  assert.equal(h.count('runtime:stop'), 1);
  assert.equal(h.count('app:relaunch'), 0);
  assert.equal(h.count('app:exit'), 0);
  h.backendStop.resolve();
  assert.equal(await restart, undefined);
  assertFinalized(h, true);
  assert.ok(h.calls.indexOf('runtime:stopped') < h.calls.indexOf('app:relaunch'));
  assert.ok(h.calls.indexOf('app:relaunch') < h.calls.indexOf('app:exit'));
});

test('ordinary restart installs a ready update after draining, including a download completed during shutdown', async t => {
  for (const completion of ['before restart', 'during shutdown']) await t.test(completion, async () => {
    const h = createShutdownHarness();
    await h.start();
    if (completion === 'before restart') h.publishUpdate({ status: 'downloaded', canInstall: true });
    const restart = h.restart();
    if (completion === 'during shutdown') h.publishUpdate({ status: 'downloaded', canInstall: true });
    assert.equal(h.count('update:install'), 0);
    assert.equal(h.count('app:relaunch'), 0);
    h.remoteIdle.resolve(); h.cloudIdle.resolve();
    await h.settle();
    assert.equal(h.count('update:install'), 0, 'installation waits for runtime shutdown');
    h.backendStop.resolve();
    await restart;
    assert.equal(h.count('playback:flush'), 1);
    assert.equal(h.count('update:install'), 1);
    assert.equal(h.count('app:relaunch'), 0);
    assert.equal(h.count('app:release-lock'), 1);
    assert.equal(h.count('app:exit'), 1);
    assert.ok(h.calls.indexOf('runtime:stopped') < h.calls.indexOf('update:install'));
    assert.ok(h.calls.indexOf('update:install') < h.calls.indexOf('app:exit'));
    await h.restart();
    assert.equal(h.count('update:install'), 1);
  });
});

test('workspace handoff relaunches once or lets an installation already in progress finish it', async t => {
  for (const status of ['downloaded', 'installing']) await t.test(status, async () => {
    const h = createShutdownHarness();
    await h.start();
    h.publishUpdate({ status, canInstall: status === 'downloaded' });
    assert.equal(h.licenseOptions.onWorkspaceSelected({ origin: 'https://auth.example.test', streamerId: 12 }), true);
    assert.equal(h.count('update:workspace-relaunch'), 1);
    h.remoteIdle.resolve();
    h.cloudIdle.resolve();
    h.backendStop.resolve();
    await h.shutdownPromise;
    assert.equal(h.count('app:relaunch'), status === 'downloaded' ? 1 : 0);
    assert.equal(h.count('update:install'), status === 'installing' ? 1 : 0);
    assert.equal(h.count('app:exit'), 1);
  });
});

test('update restart waits for the managed NSIS elevation handoff and quit notification before final exit', { skip: process.platform !== 'win32' }, async t => {
  const { NsisUpdater } = require('electron-updater');
  const Module = require('node:module');
  const originalLoad = Module._load;
  const resourcesPath = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
  process.resourcesPath = 'C:\\synthetic-lira-shutdown\\resources';
  t.after(() => {
    if (resourcesPath) Object.defineProperty(process, 'resourcesPath', resourcesPath);
    else delete process.resourcesPath;
  });
  const path = require('node:path');
  const file = path.join(require('../helpers/scratch-directory').createScratchDirectory('restart-update-', t), 'fixture.exe');
  require('node:fs').writeFileSync(file, 'fixture');
  const managerPath = require.resolve('../../src/electron/update-manager');
  const saved = require.cache[managerPath];
  t.after(() => { delete require.cache[managerPath]; if (saved) require.cache[managerPath] = saved; });
  let electron, updater;
  t.mock.method(Module, '_load', function (request, parent, isMain) {
    if (request === 'electron') return electron;
    if (request === 'electron-updater') return { autoUpdater: updater };
    return originalLoad.call(this, request, parent, isMain);
  });

  for (const finish of ['drained', 'deadline']) await t.test(finish, async () => {
    updater = Object.create(NsisUpdater.prototype);
    updater._logger = { info() {}, warn() {} };
    updater.downloadedUpdateHelper = { file, downloadedFileInfo: {} };
    const h = createShutdownHarness({
      installUpdate({ app, autoUpdater, calls }) {
        electron = { autoUpdater, app: { ...app, quit() { calls.push('update:quit'); app.quit(); } } };
        autoUpdater.once('before-quit-for-update', () => calls.push('update:before-quit'));
        updater.app = {};
        updater.spawnLog = async (executable, args) => {
          if (executable === file) {
            calls.push('update:spawn');
            throw Object.assign(new Error('synthetic permission failure'), { code: 'EACCES' });
          }
          assert.equal(path.basename(executable), 'elevate.exe');
          assert.deepEqual(args, [file, '--updated', '/S', '--force-run']);
          calls.push('update:elevate');
          return true;
        };
        delete require.cache[managerPath];
        const manager = require(managerPath);
        manager.configureAutoUpdater({ updater });
        updater.emit('update-downloaded', { version: '5.2.8', downloadedFile: file });
        return manager.installUpdate();
      },
    });
    await h.start();
    h.publishUpdate({ status: 'downloaded', canInstall: true });
    const restart = h.restart();
    const duplicate = h.restart();
    if (finish === 'drained') {
      h.remoteIdle.resolve(); h.cloudIdle.resolve(); h.backendStop.resolve();
    } else {
      h.clock.advance(5000);
    }
    await restart;
    await duplicate;
    await h.settle();
    const exit = h.calls.indexOf('app:exit');
    for (const call of ['update:spawn', 'update:elevate', 'update:before-quit', 'update:quit']) {
      assert.equal(h.count(call), 1, call);
      assert.ok(h.calls.indexOf(call) < exit, call + ' precedes final exit');
    }
    assert.equal(h.count('update:install'), 1);
    assert.equal(h.count('app:relaunch'), 0);
    assert.equal(h.count('app:release-lock'), 1);
    assert.equal(h.count('app:exit'), 1);
    assert.equal(h.count('cloud:dispose'), 1);
    assert.equal(h.count('app:default-quit'), 0);
    assert.equal(h.count('runtime:stop'), finish === 'drained' ? 1 : 0);
    assert.deepEqual(h.clock.delays, [5000]);
    assert.equal(h.clock.pending, 0);
    h.remoteIdle.resolve(); h.cloudIdle.resolve(); h.backendStop.resolve();
    await h.settle();
    assert.equal(h.count('app:exit'), 1);
  });
});

test('a failed explicit install returns a retry without shutting down the desktop or disabling future resource checks', async () => {
  const h = createShutdownHarness({ installUpdate: () => ({ status: 'error', canDownload: true }) });
  await h.start();
  h.publishUpdate({ status: 'downloaded', canInstall: true });
  const result = await h.handlers.get('desktop:install-update')();
  assert.equal(result.canDownload, true);
  assert.equal(h.count('integrity:cancel'), 1);
  assert.equal(h.count('integrity:stop'), 0);
  assert.equal(h.count('runtime:stop'), 0);
  assert.equal(h.count('app:release-lock'), 0);
  assert.equal(h.count('app:exit'), 0);
});

test('an ordinary restart relaunches the existing client if its pending update has disappeared', async () => {
  const h = createShutdownHarness({ installUpdate: () => ({ status: 'error', canDownload: true }) });
  await h.start();
  h.publishUpdate({ status: 'downloaded', canInstall: true });
  const restart = h.restart();
  h.remoteIdle.resolve(); h.cloudIdle.resolve(); h.backendStop.resolve();
  await restart;
  assert.equal(h.count('update:install'), 1);
  assertFinalized(h, true);
});

for (const firstIntent of ['quit', 'restart']) {
  test(`${firstIntent} owns the final action across repeated restart and quit requests`, async () => {
    const h = createShutdownHarness();
    await h.start();
    const first = firstIntent === 'restart' ? h.restart() : h.quit();
    const shutdown = h.shutdownPromise;
    const restarts = [h.restart(), h.restart()];
    assert.equal(h.quit().defaultPrevented, true);
    assert.equal(h.shutdownPromise, shutdown);
    assert.equal(h.count('remote:dispose'), 1);
    assert.equal(h.count('cloud:dispose'), 1);
    assert.equal(h.count('runtime:stop'), 0);
    h.remoteIdle.resolve();
    h.cloudIdle.resolve();
    h.backendStop.resolve();
    await h.settle();
    assert.deepEqual(await Promise.all(restarts), [undefined, undefined]);
    if (firstIntent === 'restart') assert.equal(await first, undefined);
    assert.equal(h.count('runtime:stop'), 1);
    assertFinalized(h, firstIntent === 'restart');
  });
}

for (const [firstIntent, failedStage] of [['quit', 'runtime'], ['restart', 'sync']]) {
  test(`${firstIntent} logs ${failedStage} failure and finalizes once`, async () => {
    const h = createShutdownHarness();
    await h.start();
    const result = firstIntent === 'restart' ? h.restart() : h.quit();
    const error = new Error(`${failedStage} failed`);
    if (failedStage === 'sync') {
      h.remoteIdle.reject(error);
    } else {
      h.remoteIdle.resolve();
      h.cloudIdle.resolve();
      await h.settle();
      h.backendStop.reject(error);
    }
    await h.settle();
    assertFinalized(h, firstIntent === 'restart');
    assert.equal(h.logs.filter((log) => log.scope === 'shutdown-error' && log.value === error).length, 1);
    assert.equal(h.count('runtime:stop'), failedStage === 'sync' ? 0 : 1);
    if (firstIntent === 'restart') assert.equal(await result, undefined);
    h.cloudIdle.resolve();
    await h.settle();
    assertFinalized(h, firstIntent === 'restart');
  });
}

for (const [firstIntent, timedOutStage, lateResult] of [['quit', 'sync', 'reject'], ['restart', 'runtime', 'resolve']]) {
  test(`${firstIntent} has one deadline during ${timedOutStage} and ignores late ${lateResult}`, async () => {
    const h = createShutdownHarness();
    await h.start();
    const result = firstIntent === 'restart' ? h.restart() : h.quit();
    if (timedOutStage === 'runtime') {
      h.remoteIdle.resolve();
      h.cloudIdle.resolve();
      await h.settle();
      assert.equal(h.count('runtime:stop'), 1);
    }
    h.clock.advance(4000);
    const duplicate = h.restart();
    assert.equal(h.quit().defaultPrevented, true);
    assert.equal(h.count('app:exit'), 0);
    assert.deepEqual(h.clock.delays, [5000]);
    h.clock.advance(999);
    assert.equal(h.count('app:exit'), 0);
    h.clock.advance(1);
    assertFinalized(h, firstIntent === 'restart');
    assert.equal(await duplicate, undefined);
    if (firstIntent === 'restart') assert.equal(await result, undefined);

    const deferred = timedOutStage === 'sync' ? h.remoteIdle : h.backendStop;
    deferred[lateResult](lateResult === 'reject' ? new Error('late failure') : undefined);
    h.cloudIdle.resolve();
    await h.settle();
    assertFinalized(h, firstIntent === 'restart');
    assert.equal(h.count('runtime:stop'), timedOutStage === 'sync' ? 0 : 1);
    assert.deepEqual(
      h.logs
        .filter((log) => ['QUIT_DONE', 'QUIT_TIMEOUT'].includes(log.value?.event))
        .map((log) => log.value.event),
      ['QUIT_TIMEOUT'],
    );
  });
}

test('synchronous sync disposal failure still finalizes through the bounded owner', async () => {
  const h = createShutdownHarness({
    syncDisposeError: new Error('dispose failed'),
  });
  await h.start();
  const event = h.quit();
  await h.settle();
  assert.equal(event.defaultPrevented, true);
  assertFinalized(h, false);
  assert.equal(h.count('runtime:stop'), 0);
  assert.equal(h.logs.filter((log) => log.scope === 'shutdown-error').length, 1);
});

test('license disposal failure is logged without preventing restart termination', async () => {
  const h = createShutdownHarness({
    licenseDisposeError: new Error('license dispose failed'),
  });
  await h.start();
  const result = h.restart();
  h.remoteIdle.resolve();
  h.cloudIdle.resolve();
  h.backendStop.resolve();
  await h.settle();
  assertFinalized(h, true);
  assert.equal(await result, undefined);
  assert.equal(h.logs.filter((log) => log.scope === 'shutdown-error').length, 1);
});

test('request-auth disposal failure cannot defeat the forced shutdown deadline', async () => {
  const h = createShutdownHarness({ requestAuthDisposeError: new Error('request auth disposal failed') });
  await h.start();
  h.quit();
  assert.doesNotThrow(() => h.clock.advance(5000));
  assertFinalized(h, false);
  assert.equal(h.logs.filter((log) => log.scope === 'shutdown-error').length, 1);
});

test('quit before runtime initialization preserves Electron default exit', () => {
  const h = createShutdownHarness();
  assert.equal(h.quit().defaultPrevented, false);
  assert.equal(h.count('app:default-quit'), 1);
  assert.equal(h.clock.pending, 0);
});

test('restart during the last startup restore exits without creating a runtime later', async () => {
  const pendingRestore = Promise.withResolvers();
  const h = createShutdownHarness({ doubaoRestore: pendingRestore });
  await h.start();
  assert.equal(h.runtimeOptions, null);
  assert.deepEqual(await h.restart(), { ok: false, error: 'IPC_SOURCE_INVALID' });
  assert.equal(await h.requestRestart(), undefined);
  assert.equal(h.count('app:relaunch'), 1);
  assert.equal(h.count('app:exit'), 1);
  pendingRestore.resolve();
  await h.settle();
  assert.equal(h.count('runtime:start'), 0);
  assert.equal(h.count('license:create'), 0);
  assert.deepEqual(h.startupErrors, []);
});

test('quit while runtime starts waits for stop without creating license or controllers', async () => {
  const runtimeStart = Promise.withResolvers();
  const h = createShutdownHarness({ runtimeStart });
  await h.start();
  assert.equal(h.count('license:create'), 0);
  assert.equal(h.quit().defaultPrevented, true);
  await h.settle();
  assert.equal(h.count('runtime:stop'), 1);
  assert.equal(h.count('app:exit'), 0);
  runtimeStart.resolve();
  h.backendStop.resolve();
  await h.settle();
  assert.equal(h.count('license:create'), 0);
  assert.equal(h.count('cloud:create'), 0);
  assert.equal(h.count('remote:create'), 0);
  assert.equal(h.count('scene:create'), 0);
  assert.equal(h.count('app:exit'), 1);
  assert.deepEqual(h.startupErrors, []);
});

test('quit during license bootstrap cannot create sync controllers after termination', async () => {
  const licenseBootstrap = Promise.withResolvers();
  const h = createShutdownHarness({ licenseBootstrap });
  await h.start();
  assert.equal(h.count('license:create'), 1);
  assert.equal(h.count('cloud:create'), 0);
  assert.equal(h.quit().defaultPrevented, true);
  h.backendStop.resolve();
  await h.settle();
  assertFinalized(h, false);
  licenseBootstrap.resolve();
  await h.settle();
  assert.equal(h.count('cloud:create'), 0);
  assert.equal(h.count('remote:create'), 0);
  assert.equal(h.count('scene:create'), 0);
  assert.deepEqual(h.startupErrors, []);
});

test('restart drains scene cloud delivery before closing the runtime', async () => {
  const sceneIdle = Promise.withResolvers();
  const h = createShutdownHarness({ sceneIdle });
  await h.start();
  assert.equal(h.count('scene:start'), 1);

  h.restart();
  h.quit();
  h.remoteIdle.resolve();
  h.cloudIdle.resolve();
  await h.settle();
  assert.equal(h.count('scene:dispose'), 1);
  assert.equal(h.count('playback:flush'), 0);
  assert.equal(h.count('runtime:stop'), 0);
  assert.equal(h.runtimeOpen, true);

  sceneIdle.resolve();
  await h.settle();
  assert.equal(h.count('runtime:stop'), 1);
  assert.ok(h.calls.indexOf('scene:idle') < h.calls.indexOf('runtime:stop'));
  h.backendStop.resolve();
  await h.shutdownPromise;
  assertFinalized(h, true);
});
