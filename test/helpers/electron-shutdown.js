'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const MAIN_PATH = path.resolve(__dirname, '../../src/electron/main.js');
const MAIN_SOURCE = fs.readFileSync(MAIN_PATH, 'utf8');
const settle = () => new Promise((resolve) => setImmediate(resolve));

// Unmodelled main dependencies resolve to inert stubs so one new require does not
// break every shutdown scenario; electron-shutdown.test.js reports them instead.
function createInertModule() {
  const inert = new Proxy(function inertStub() {}, {
    get: (_target, key) => (key === 'then' ? undefined : inert),
    apply: () => inert,
    construct: () => inert,
  });
  return inert;
}

function createClock() {
  let now = 0;
  let nextId = 0;
  const timers = new Map();
  const delays = [];
  return {
    delays,
    get pending() {
      return timers.size;
    },
    setTimeout(callback, delay) {
      const id = ++nextId;
      delays.push(delay);
      timers.set(id, { callback, at: now + delay });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    advance(milliseconds) {
      now += milliseconds;
      for (const [id, timer] of timers) {
        if (timer.at > now) continue;
        timers.delete(id);
        timer.callback();
      }
    },
  };
}

function createShutdownHarness(options = {}) {
  const calls = [];
  const logs = [];
  const startupErrors = [];
  const storageCalls = [];
  let windowOwner;
  let lifecycle;
  let closePromise = null;
  let publishUpdate;
  let updateState = {};
  let licenseOptions;
  let logFile;
  const clock = createClock();
  const ready = Promise.withResolvers();
  const remoteIdle = Promise.withResolvers();
  const cloudIdle = Promise.withResolvers();
  const backendStop = Promise.withResolvers();
  const handlers = new Map();
  const powerMonitor = new EventEmitter();
  const autoUpdater = new EventEmitter();
  let preShutdownHook;
  let startPromise;
  let runtimeOpen = false;
  let requestRestart;
  let runtimeOptions = null;
  const safeStorage = { synthetic: 'safe-storage' };

  const app = Object.assign(new EventEmitter(), {
    isPackaged: false,
    commandLine: { appendSwitch() {} },
    getPath: () => 'C:\\synthetic-lira-shutdown',
    setPath(name, value) {
      calls.push('app:path:' + name);
      storageCalls.push({ type: 'path', name, value });
    },
    getName: () => 'LIRA',
    setName() {},
    setAppUserModelId() {},
    getVersion: () => '0.0.0-test',
    requestSingleInstanceLock() {
      storageCalls.push({ type: 'lock' });
      return options.instanceLock !== false;
    },
    whenReady() {
      storageCalls.push({ type: 'ready' });
      return ready.promise;
    },
    releaseSingleInstanceLock: () => calls.push('app:release-lock'),
    relaunch: () => calls.push('app:relaunch'),
    exit(code) {
      assert.equal(code, options.expectedExitCode ?? (options.recoveryDataDir || options.migrationError || options.legacyMigrationError ? 1 : 0));
      windowOwner?.getWindow()?.destroy();
      calls.push('app:exit');
    },
    quit() {
      return quit();
    },
  });

  class FakeWindow extends EventEmitter {
    constructor() {
      super();
      this.destroyed = false;
      this.webContents = new EventEmitter();
      this.webContents.setWindowOpenHandler = () => {};
      this.webContents.isDestroyed = () => this.destroyed;
      this.webContents.mainFrame = { url: 'http://127.0.0.1:3000' + (options.renderedPath || '/license') };
      this.webContents.send = (channel) => calls.push('ipc:' + channel);
    }
    loadURL() {
      return Promise.resolve();
    }
    isDestroyed() {
      return this.destroyed;
    }
    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.emit('closed');
    }
    close() {
      const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      this.emit('close', event);
      if (!event.defaultPrevented) {
        this.destroy();
        app.emit('window-all-closed');
      }
    }
  }

  const runtime = {
    start() {
      calls.push('runtime:start');
      runtimeOpen = true;
      startPromise = Promise.resolve(options.runtimeStart?.promise).then(() => ({
        baseUrl: 'http://127.0.0.1:3000',
      }));
      return startPromise;
    },
    async stop(stopOptions) {
      assert.equal(stopOptions.exitProcess, false);
      calls.push('runtime:stop');
      await startPromise;
      await preShutdownHook();
      await backendStop.promise;
      runtimeOpen = false;
      calls.push('runtime:stopped');
    },
    setPreShutdownHook(hook) {
      preShutdownHook = hook;
    },
    onGiftCatalogInitializationStateChanged() {},
    receiveSceneCloud() {},
  };
  const licenseManager = {
    bootstrap: () => options.licenseBootstrap?.promise,
    getState: () => 'NEEDS_ACTIVATION',
    getSnapshot: () => ({ state: 'NEEDS_ACTIVATION' }),
    onStateChanged() {},
    dispose() {
      calls.push('license:dispose');
      if (options.licenseDisposeError) throw options.licenseDisposeError;
    },
  };
  const controller = (name, idle) => ({
    dispose() {
      assert.equal(runtimeOpen, true, 'sync disposal still needs the runtime');
      calls.push(`${name}:dispose`);
      if (options.syncDisposeError) throw options.syncDisposeError;
    },
    whenIdle() {
      calls.push(`${name}:idle`);
      return idle.promise;
    },
  });
  const modules = {
    './desktop-resource-integrity': {
      createDesktopResourceIntegrity: () => ({
        cancel() { calls.push('integrity:cancel'); return options.integrityIdle?.promise || Promise.resolve(); },
        stop() {
          calls.push('integrity:stop');
          return options.integrityIdle?.promise || Promise.resolve();
        },
        getState: () => ({ status: 'idle' }),
      }),
    },
    'node:fs': {
      mkdirSync() {},
      existsSync: (value) => Boolean((options.recoveryDataDir && value === options.recoveryDataDir)
        || (options.existingData && value === app.getPath())),
    },
    'node:path': path,
    '../shared/admin-page-paths': require('../../src/shared/admin-page-paths'),
    'node:crypto': { randomUUID: () => 'shutdown-test' },
    electron: {
      app,
      autoUpdater,
      BrowserWindow: FakeWindow,
      dialog: {
        showMessageBox: (...args) => {
          calls.push('dialog:close');
          return options.closeDialog?.(...args) || Promise.resolve({ response: 0 });
        },
        showErrorBox: (_title, message) => {
          startupErrors.push(message);
          if (options.startupReportError) throw options.startupReportError;
        },
      },
      ipcMain: {
        removeHandler: (channel) => handlers.delete(channel),
        handle: (channel, handler) =>
          handlers.set(channel, (...args) => {
            const sender = windowOwner?.getWindow()?.webContents;
            return handler({ sender, senderFrame: sender?.mainFrame }, ...args);
          }),
      },
      Menu: { setApplicationMenu() {} },
      net: { fetch: options.netFetch },
      protocol: { registerSchemesAsPrivileged() {} },
      safeStorage,
      session: { fromPartition: () => ({ protocol: {} }) },
      shell: {},
      powerMonitor,
    },
    './desktop-readiness-controller': require('../../src/electron/desktop-readiness-controller'),
    './desktop-main-window': {
      createDesktopMainWindow(options) {
        windowOwner = require('../../src/electron/desktop-main-window').createDesktopMainWindow({ ...options, exists: () => false });
        return windowOwner;
      },
    },
    './desktop-lifecycle': {
      createDesktopLifecycle(options) {
        lifecycle = require('../../src/electron/desktop-lifecycle').createDesktopLifecycle({ ...options, timers: clock });
        return {
          ...lifecycle,
          requestClose: () => (closePromise = lifecycle.requestClose()),
          beforeQuit: event => (closePromise = lifecycle.beforeQuit(event)),
        };
      },
    },
    './client-appearance': {
      ...require('../../src/electron/client-appearance'),
      createClientAppearance: () => ({ getThemeId: () => 'neutral', whenIdle: () => options.appearanceIdle?.promise }),
    },
    './ipc/client-appearance-ipc': require('../../src/electron/ipc/client-appearance-ipc'),
    './screen-color-picker': {
      registerScreenColorPicker: () => () => calls.push('screen-color-picker:dispose'),
    },
    './audio-assistant': {
      createAudioAssistant: () => ({
        dispose: () => { calls.push('audio-assistant:dispose'); return options.audioAssistantIdle?.promise; },
      }),
    },
    './ipc/audio-assistant-ipc': {
      createAudioStateSender: require('../../src/electron/ipc/audio-assistant-ipc').createAudioStateSender,
      registerAudioAssistantIpc: () => () => calls.push('audio-assistant:remove-ipc'),
    },
    './playback-output': {
      createPlaybackOutput: () => ({ dispose: () => calls.push('playback-output:dispose') }),
    },
    './ipc/playback-output-ipc': {
      registerPlaybackOutputIpc: () => () => calls.push('playback-output:remove-ipc'),
    },
    './desktop-runtime': require('../../src/electron/desktop-runtime'),
    './desktop-auth-controller': {
      createDesktopAuthController: () => ({
        dispose: () => calls.push('auth:dispose'),
        whenIdle: () => options.authIdle?.promise,
        restoreMusicCookieSnapshots: () => calls.push('music:restore-cookies'),
        restoreBilibiliCookieSnapshot: () => calls.push('bilibili:restore-cookies'),
      }),
    },
    './doubao-session': {
      createDoubaoSession: () => ({
        initialize: () => options.doubaoRestore?.promise,
        dispose: () => calls.push('doubao:dispose'),
        whenIdle: () => options.doubaoIdle?.promise,
      }),
    },
    './dynamic-lottery-auth': {
      createDynamicLotteryAuth: () => ({
        dispose: () => calls.push('lottery:dispose'),
        whenIdle: () => options.lotteryIdle?.promise,
      }),
    },
    './guard-expiry-auth': {
      createGuardExpiryAuth: () => ({
        dispose: () => calls.push('guard-expiry:dispose'),
        whenIdle: () => { calls.push('guard-expiry:idle'); return Promise.resolve(); },
      }),
    },
    './ipc/guard-expiry-ipc': {
      registerGuardExpiryIpc: () => () => calls.push('guard-expiry:remove-ipc'),
    },
    './ipc/dynamic-lottery-auth-ipc': {
      registerDynamicLotteryAuthIpc: () => () => calls.push('lottery:remove-ipc'),
    },
    './desktop-update-controller': {
      createDesktopUpdateController(options) {
        return require('../../src/electron/desktop-update-controller').createDesktopUpdateController({
          ...options,
          timers: clock,
        });
      },
    },
    './desktop-logger': {
      createDesktopLogger: ({ getLogFile }) => {
        logFile = getLogFile;
        return {
          writeLog: (scope, value) => logs.push({ scope, value }),
          startRun() {},
        };
      },
    },
    './desktop-diagnostics': {
      installDesktopDiagnostics() {
        calls.push('diagnostics:install');
        return () => calls.push('diagnostics:dispose');
      },
    },
    './log-maintenance': {
      installLogMaintenance() {
        calls.push('log-maintenance:install');
        return () => calls.push('log-maintenance:dispose');
      },
    },
    './desktop-user-data': {
      resolveDesktopUserDataPaths: () => ({
        ...require('../../src/shared/data-paths').resolveDataPaths(app.getPath()),
        recoveryDataDir: options.recoveryDataDir,
      }),
      migrateLegacyUserData(migrationOptions) {
        assert.equal(migrationOptions.app, app);
        storageCalls.push({ type: 'legacy-check' });
        if (options.legacyMigrationError) throw options.legacyMigrationError;
      },
    },
    '../storage/data-directory-migration': {
      assertRuntimeStopped() {},
      migrateBrowserData() {
        storageCalls.push({ type: 'browser-migration' });
        if (options.migrationError) throw options.migrationError;
      },
    },
    '../storage/account-workspace-migration-device': {
      prepareAccountWorkspaceDevice() {
        storageCalls.push({ type: 'cache-migration' });
      },
    },
    '../storage/account-workspace-migration': {
      isAccountWorkspaceReady: (deviceDataDir, dataDir, owner) => options.workspaceReady(deviceDataDir, dataDir, owner),
    },
    './account-workspace': {
      ...require('../../src/electron/account-workspace'),
      configureWorkspacePaths(app, devicePaths, workspace) {
        if (options.workspacePartitionError) throw options.workspacePartitionError;
        app.setPath('userData', devicePaths.browserDir);
        app.setPath('sessionData', devicePaths.browserDir);
        app.setPath('logs', workspace.logDir);
      },
    },
    './license/desktop-accounts': {
      createDesktopAccountRegistry: () => ({ readStartup: () => ({ active: options.workspaceOwner || null }), readVerifiedLegacyIdentity: () => null }),
    },
    './account-workspace-ports': { workspacePort: () => 0 },
    './cloud-sync-controller': {
      createCloudSyncController() {
        calls.push('cloud:create');
        return controller('cloud', cloudIdle);
      },
    },
    './remote-gift-controller': {
      createRemoteGiftController() {
        calls.push('remote:create');
        return {
          ...controller('remote', remoteIdle),
          start() {
            calls.push('remote:start');
            return true;
          },
        };
      },
    },
    './scene-cloud-controller': {
      getSceneOwner(manager) {
        assert.equal(manager, licenseManager);
        return null;
      },
      createSceneCloudController({ licenseManager: manager }) {
        assert.equal(manager, licenseManager);
        calls.push('scene:create');
        if (options.sceneController) return options.sceneController;
        return {
          ...controller('scene', { promise: options.sceneIdle?.promise }),
          start: () => calls.push('scene:start'),
        };
      },
    },
    './fan-profile-controller': {
      fanScopeFor: () => null,
      createFanProfileController: () => ({
        ...controller('fan', { promise: options.fanIdle?.promise }),
        start() {
          calls.push('fan:start');
        },
      }),
    },
    '../bilibili/guard-roster': { fetchGuardRoster() {} },
    '../bilibili/danmaku/api-client': { BilibiliApiClient: class {} },
    './ipc/fan-profile-ipc': {
      registerFanProfileIpc: () => () => calls.push('fan:remove-ipc'),
    },
    './daily-bot-controller': {
      createDailyBotController: () => ({ dispose: () => calls.push('daily-bot:dispose') }),
    },
    './planner-reminder-controller': {
      createPlannerReminderController: () => ({ dispose: () => calls.push('planner-reminder:dispose') }),
    },
    './ipc/planner-reminder-ipc': {
      registerPlannerReminderIpc: () => () => calls.push('planner-reminder:remove-ipc'),
    },
    './ipc/daily-bot-ipc': {
      registerDailyBotIpc:
        ({ controller }) =>
        () => {
          calls.push('daily-bot:remove-ipc');
          controller.dispose();
        },
    },
    './desktop-permissions': { registerLocalFontPermissionHandler() {} },
    './local-media-access': { createLocalMediaAccess: () => ({}) },
    './local-media-protocol': { registerLocalMediaProtocol() {} },
    './media-request-headers': {
      configureMediaRequestHeaders() {},
    },
    './audio-media-cors': { configureAudioMediaCors() {} },
    './desktop-request-auth': {
      createDesktopRequestAuth(input) {
        const auth = require('../../src/electron/desktop-request-auth').createDesktopRequestAuth(input);
        const dispose = auth.dispose;
        auth.dispose = () => {
          dispose();
          if (options.requestAuthDisposeError) throw options.requestAuthDisposeError;
        };
        return auth;
      },
    },
    './update-manager': {
      configureAutoUpdater({ onStateChange }) { publishUpdate = onStateChange; },
      suppressInstallForWorkspaceRelaunch() { calls.push('update:workspace-relaunch'); },
      getUpdateState: () => updateState,
      async checkForUpdates() {
        const state = { status: 'dev-disabled', canDownload: false, canInstall: false };
        updateState = state;
        publishUpdate(state);
        return state;
      },
      async installUpdate() {
        calls.push('update:install');
        if (options.installUpdate) return options.installUpdate({ app, autoUpdater, calls });
        app.releaseSingleInstanceLock();
        return { status: 'installing' };
      },
    },
    './playback-flush': options.realPlaybackFlush ? require('../../src/electron/playback-flush') : {
      async requestPlaybackFlush() {
        assert.equal(runtimeOpen, true, 'playback flush precedes resource close');
        calls.push('playback:flush');
        await options.playbackFlush?.promise;
        calls.push('playback:flushed');
        return { status: 'ack' };
      },
    },
    './terminal-log': { installTerminalLog() {} },
    './ipc/desktop-shell-ipc': require('../../src/electron/ipc/desktop-shell-ipc'),
    './ipc/music-ipc': { registerMusicIpc() {} },
    './ipc/bilibili-ipc': { registerBilibiliIpc() {} },
    './ipc/license-ipc': { registerLicenseIpc() {} },
    './ipc/gift-interaction-ipc': {
      registerGiftInteractionIpc: () => () => calls.push('gift-interaction:remove-ipc'),
    },
    './ipc/gift-export-ipc': { registerGiftExportIpc: () => () => {} },
    './gift-export-controller': { createGiftExportController: () => ({}) },
    './component-web-picker': { createComponentWebPicker: () => async () => null },
    './license/license-manager': {
      LicenseState: { AUTHORIZED: 'AUTHORIZED' },
      createLicenseManager(options) {
        licenseOptions = options;
        calls.push('license:create');
        return licenseManager;
      },
    },
    './license/remote-license-client': { resolveConfiguredBaseUrl: () => '' },
    './license/license-resume': require('../../src/electron/license/license-resume'),
    '../server': options.serverModule || {
      createServerRuntime(options) {
        runtimeOptions = options;
        return runtime;
      },
    },
    './external-url-policy': {},
  };

  vm.runInNewContext(
    MAIN_SOURCE + '\ncaptureRestart(() => desktopLifecycle.requestShutdown({ restart: true }));',
    {
      require(id) {
        if (Object.hasOwn(modules, id)) return modules[id];
        return createInertModule();
      },
      __dirname: path.dirname(MAIN_PATH),
      process: { env: {}, platform: 'win32', pid: 12345 },
      console: { warn() {} },
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      URL,
      captureRestart: (callback) => {
        requestRestart = callback;
      },
    },
    { filename: MAIN_PATH },
  );

  function quit() {
    const event = {
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
    };
    app.emit('before-quit', event);
    if (!event.defaultPrevented) calls.push('app:default-quit');
    return event;
  }

  return {
    calls,
    logs,
    get window() { return windowOwner?.getWindow() ?? null; },
    get licenseOptions() { return licenseOptions; },
    get shutdownPromise() { return lifecycle.isShuttingDown() ? lifecycle.requestShutdown() : null; },
    get closePromise() { return closePromise; },
    get logDirectory() { return path.dirname(logFile()); },
    publishUpdate: value => { updateState = value; publishUpdate(value); },
    clock,
    remoteIdle,
    cloudIdle,
    backendStop,
    startupErrors,
    storageCalls,
    powerMonitor,
    handlers,
    get runtimeOptions() {
      return runtimeOptions;
    },
    safeStorage,
    quit,
    quitForUpdate() {
      autoUpdater.emit('before-quit-for-update');
      return quit();
    },
    settle,
    get runtimeOpen() {
      return runtimeOpen;
    },
    async start({ expectStartupError = false } = {}) {
      ready.resolve();
      await settle();
      if (!expectStartupError) assert.deepEqual(startupErrors, []);
    },
    restart: () => handlers.get('desktop:restart')(),
    requestRestart: () => requestRestart(),
    count: (call) => calls.filter((value) => value === call).length,
  };
}

module.exports = { createShutdownHarness };
