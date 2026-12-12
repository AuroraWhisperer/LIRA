'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const path = require('node:path');
const fs = require('node:fs');
const { createScratchDirectory } = require('../helpers/scratch-directory');
const { build, ...packagedMetadata } = require('../../package.json');

function loadUpdateManager(t, suppliedUpdater) {
  const Module = require('node:module');
  const originalLoad = Module._load;
  const modulePath = require.resolve('../../src/electron/update-manager');
  const cachedModule = require.cache[modulePath];
  const updater = suppliedUpdater || Object.assign(new EventEmitter(), { app: {}, setFeedURL(options) { this.feed = options; }, quitAndInstall() {} });
  const app = {
    getVersion: () => '5.2.7',
    getPath: () => path.resolve('tmp/updater-test/LIRA.exe'),
    isPackaged: true,
    releaseSingleInstanceLock() {},
    quit() {},
  };
  const nativeUpdater = new EventEmitter();
  const shell = { openPath: async () => 'fixture installer missing' };
  t.mock.method(Module, '_load', function (request, parent, isMain) {
    if (request === 'electron') return { app, autoUpdater: nativeUpdater, shell };
    if (request === 'electron-updater') return { autoUpdater: updater };
    if (request === '../../package.json' && parent.filename === modulePath) return packagedMetadata;
    return originalLoad.call(this, request, parent, isMain);
  });
  delete require.cache[modulePath];
  t.after(() => {
    delete require.cache[modulePath];
    if (cachedModule) require.cache[modulePath] = cachedModule;
  });
  const manager = require(modulePath);
  const states = [];
  const logs = [];
  manager.configureAutoUpdater({ updater: suppliedUpdater, onStateChange: (state) => states.push(state), writeLog: (...args) => logs.push(args) });
  return { manager, updater, states, logs, app, nativeUpdater };
}

test('packaged startup leaves the update feed to app-update.yml and enables automatic differential downloads', t => {
  const { updater } = loadUpdateManager(t);
  assert.equal(updater.feed, undefined);
  assert.equal(updater.autoDownload, true);
  assert.equal(updater.autoInstallOnAppQuit, true);
  assert.equal(updater.allowPrerelease, false);
  assert.equal(updater.disableDifferentialDownload, false);
});

test('Windows startup retires only verified obsolete pending downloads before the first update check',
  { skip: process.platform !== 'win32' }, async t => {
    const { NsisUpdater } = require('electron-updater');
    const { createHash } = require('node:crypto');
    for (const scenario of ['obsolete', 'current', 'newer', 'mismatch', 'linked', 'busy', 'interrupted']) {
      await t.test(scenario, async st => {
        const root = createScratchDirectory('updater-retention-', st);
        const updates = path.join(root, 'updates');
        const cache = path.join(updates, 'lira-updater');
        const pending = path.join(cache, 'pending');
        fs.mkdirSync(cache, { recursive: true });
        if (scenario === 'linked') {
          const outside = path.join(root, 'outside');
          fs.mkdirSync(outside);
          fs.symlinkSync(outside, pending, 'junction');
        } else fs.mkdirSync(pending);
        const version = scenario === 'newer' ? '6.11.0' : scenario === 'current' ? '6.10.0' : '6.9.9';
        const fileName = `lira-setup-${version}.exe`;
        const file = path.join(pending, fileName);
        const info = path.join(pending, 'update-info.json');
        const blockmap = path.join(pending, 'current.blockmap');
        const sha512 = createHash('sha512').update('package').digest('base64');
        fs.writeFileSync(file, scenario === 'mismatch' ? 'unrelated' : 'package');
        fs.writeFileSync(info, JSON.stringify({ fileName, sha512, isAdminRightsRequired: false }));
        fs.writeFileSync(blockmap, 'pending map');
        fs.writeFileSync(path.join(cache, 'installer.exe'), 'base');
        fs.writeFileSync(path.join(cache, 'current.blockmap'), 'base map');
        if (scenario === 'interrupted') fs.writeFileSync(path.join(pending, 'temp-lira-setup-6.11.0.exe'), 'partial');
        if (scenario === 'busy') {
          const unlink = fs.unlinkSync;
          st.mock.method(fs, 'unlinkSync', target => {
            if (target === file) throw Object.assign(new Error('locked'), { code: 'EBUSY' });
            return unlink(target);
          });
        }
        const updater = new NsisUpdater(null, { version: '6.10.0', name: 'LIRA', isPackaged: true,
          baseCachePath: updates, whenReady: async () => {}, onQuit() {} });
        const { manager } = loadUpdateManager(st, updater);
        let filesAtCheck;
        updater.checkForUpdates = async () => { filesAtCheck = fs.readdirSync(pending); };
        const state = await manager.checkForUpdates();
        assert.notEqual(state.status, 'error');
        for (const name of [fileName, 'update-info.json', 'current.blockmap']) {
          assert.equal(filesAtCheck.includes(name), scenario !== 'obsolete', name);
        }
        if (scenario === 'interrupted') assert.ok(filesAtCheck.includes('temp-lira-setup-6.11.0.exe'));
        assert.equal(fs.readFileSync(path.join(cache, 'installer.exe'), 'utf8'), 'base');
        assert.equal(fs.readFileSync(path.join(cache, 'current.blockmap'), 'utf8'), 'base map');
      });
    }
  });

test('workspace relaunch suppresses installation for both an existing package and a download finishing during drain', async t => {
  const { manager, updater } = loadUpdateManager(t);
  updater.emit('update-downloaded', { version: '6.5.0' });
  manager.suppressInstallForWorkspaceRelaunch();
  assert.equal(updater.autoInstallOnAppQuit, false);
  updater.emit('update-downloaded', { version: '6.5.0' });
  assert.equal(updater.autoInstallOnAppQuit, false);
  assert.equal(manager.getUpdateState().canInstall, true);
  assert.equal((await manager.installUpdate()).status, 'downloaded');
});

test('the delayed startup check preserves a package downloaded by an earlier manual check', async t => {
  const { createDesktopUpdateController } = require('../../src/electron/desktop-update-controller');
  const { manager, updater, app } = loadUpdateManager(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let checks = 0;
  updater.checkForUpdates = async () => {
    updater.emit('checking-for-update');
    if (++checks > 1) throw new Error('offline');
    updater.emit('update-downloaded', { version: '6.0.1' });
  };
  const controller = createDesktopUpdateController({ app, updateManager: manager, getAutoUpdateSetting: () => 'true' });
  t.after(() => controller.dispose());
  controller.scheduleStartupCheck();
  await controller.checkForUpdates();
  t.mock.timers.tick(1000);
  await new Promise(setImmediate);
  assert.equal(checks, 1);
  assert.equal(controller.getState().status, 'downloaded');
  assert.equal(controller.getState().canInstall, true);
});

for (const operation of ['checkForUpdates', 'downloadUpdate']) {
  test(`${operation} reports a missing CDN manifest as an error when the updater emits and rejects`, async (t) => {
    const { manager, updater, states, logs } = loadUpdateManager(t);
    const error = new Error('404 https://assets.lirahub.cn/downloads/latest.yml');
    updater[operation] = async () => {
      updater.emit('error', error);
      throw error;
    };
    const state = await manager[operation]();
    assert.equal(state.status, 'error');
    assert.equal(states.at(-1).status, 'error');
    assert.equal(states.filter(state => state.status === 'error').length, 1);
    assert.match(state.message, /清单.*HTTP 404/);
    assert.equal(state.canDownload, false);
    assert.equal(state.canInstall, false);
    assert.equal(logs.length, 1);
    assert.equal(logs[0][1], error);
  });

  test(`${operation} logs rejection-only failures on every retry`, async (t) => {
    const { manager, updater, logs, states } = loadUpdateManager(t);
    const error = new Error('Cannot download "https://assets.lirahub.cn/downloads/lira-setup-5.7.7.exe", status 404');
    updater[operation] = async () => { throw error; };
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const state = await manager[operation]();
      assert.equal(state.status, 'error');
      assert.match(state.message, /更新包.*HTTP 404/);
      assert.equal(logs.length, attempt);
      assert.equal(states.filter(state => state.status === 'error').length, attempt);
      assert.equal(logs.at(-1)[1], error);
    }
  });
}

test('download failure and retry discard the previous progress before accepting new progress', async (t) => {
  const { manager, updater, states } = loadUpdateManager(t);
  updater.emit('download-progress', { percent: 80, transferred: 8, total: 10 });
  updater.emit('error', new Error('network timeout'));
  assert.equal(manager.getUpdateState().status, 'error');
  assert.equal(manager.getUpdateState().progress, null);

  updater.emit('update-downloaded', { version: '5.2.8' });
  updater.downloadUpdate = async () => { throw new Error('network timeout'); };
  const state = await manager.downloadUpdate();
  assert.equal(states.at(-2).status, 'downloading');
  assert.equal(states.at(-2).progress, null);
  assert.equal(state.status, 'error');
  assert.equal(state.progress, null);
});

test('a fresh automatic download measures speed only between its own progress events', async t => {
  const { manager, updater } = loadUpdateManager(t);
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  updater.checkForUpdates = async () => { updater.emit('update-available', { version: '5.2.8' }); };
  const mib = 1024 * 1024;
  function progress(transferred) {
    updater.emit('download-progress', { transferred, total: 10 * mib });
    return manager.getUpdateState().progress.speed;
  }
  await manager.checkForUpdates();
  progress(mib);
  updater.emit('error', new Error('interrupted'));
  t.mock.timers.tick(60_000);
  await manager.checkForUpdates();
  assert.equal(progress(4 * mib), 0);
  t.mock.timers.tick(2_000);
  assert.equal(progress(5 * mib), mib / 2);
});

test('checking or downloading again during an automatic transfer preserves progress and shares its completion', async t => {
  const { manager, updater, states } = loadUpdateManager(t);
  const transfer = Promise.withResolvers();
  updater.checkForUpdates = t.mock.fn(async () => {
    updater.emit('checking-for-update');
    updater.emit('update-available', { version: '5.2.8' });
    return { downloadPromise: transfer.promise };
  });
  updater.downloadUpdate = t.mock.fn(() => transfer.promise);
  await manager.checkForUpdates();
  updater.emit('download-progress', { percent: 60, transferred: 600, total: 1000 });
  const repeat = manager.downloadUpdate();
  const checked = await manager.checkForUpdates();
  assert.equal(checked.progress?.transferred, 600);
  updater.emit('update-downloaded', { version: '5.2.8' });
  transfer.resolve();
  assert.equal((await repeat).canInstall, true);
  assert.equal(updater.checkForUpdates.mock.callCount(), 1);
  assert.equal(updater.downloadUpdate.mock.callCount(), 0);
  assert.equal(states.filter(s => s.status === 'downloading').length, 1);
});

test('automatic download rejection is handled after the update check has returned', async t => {
  const { manager, updater, logs, states } = loadUpdateManager(t);
  const download = Promise.withResolvers();
  const error = new Error('automatic download network timeout');
  updater.checkForUpdates = async () => {
    updater.emit('update-available', { version: '5.2.8' });
    return { downloadPromise: download.promise };
  };
  assert.equal((await manager.checkForUpdates()).status, 'available');
  updater.emit('error', error);
  download.reject(error);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(manager.getUpdateState().status, 'error');
  const failures = logs.filter(([scope]) => scope === 'update-error');
  assert.equal(states.filter(state => state.status === 'error').length, 1);
  assert.equal(failures.length, 1);
  assert.equal(failures[0][1], error);
});

test('installation clears downloaded progress and quits only after the OS accepts the handoff', async t => {
  const { manager, updater, app, nativeUpdater } = loadUpdateManager(t);
  const install = t.mock.method(updater, 'quitAndInstall');
  const quit = t.mock.method(app, 'quit');
  const release = t.mock.method(app, 'releaseSingleInstanceLock');
  const accepted = Promise.withResolvers();
  const notified = t.mock.fn();
  nativeUpdater.on('before-quit-for-update', notified);
  const file = path.join(createScratchDirectory('install-update-', t), 'fixture.exe');
  fs.writeFileSync(file, 'fixture');
  updater.installerPath = file;
  updater.downloadedUpdateHelper = { downloadedFileInfo: {} };
  updater.spawnLog = t.mock.fn(() => accepted.promise);
  updater.emit('update-downloaded', { version: '5.2.8', downloadedFile: file });
  const installing = manager.installUpdate();
  const duplicate = manager.installUpdate();
  if (process.platform === 'win32') {
    assert.equal(quit.mock.callCount(), 0);
    assert.equal(release.mock.callCount(), 0);
    assert.deepEqual(updater.spawnLog.mock.calls.map(c => c.arguments), [[file, ['--updated', '/S', '--force-run']]]);
  }
  accepted.resolve(true);
  const [state] = await Promise.all([installing, duplicate]);
  assert.equal(state.status, 'installing');
  assert.equal(state.progress, null);
  assert.equal(state.updateVersion, '5.2.8');
  assert.equal(release.mock.callCount(), 1);
  if (process.platform === 'win32') {
    assert.equal(quit.mock.callCount(), 1);
    assert.equal(notified.mock.callCount(), 1);
    assert.equal(updater.autoInstallOnAppQuit, false);
  } else assert.deepEqual(install.mock.calls[0].arguments, [true, true]);
});

test('a vanished NSIS package keeps the desktop running and can be downloaded again', { skip: process.platform !== 'win32' }, async t => {
  const { NsisUpdater } = require('electron-updater');
  const updater = Object.create(NsisUpdater.prototype);
  const file = path.join(createScratchDirectory('vanished-update-', t), 'fixture.exe');
  updater.downloadedUpdateHelper = { file, downloadedFileInfo: {} };
  updater.app = { quit: t.mock.fn() };
  updater._logger = { info() {}, warn() {} };
  const { manager, app, nativeUpdater } = loadUpdateManager(t, updater);
  const release = t.mock.method(app, 'releaseSingleInstanceLock');
  const quit = t.mock.method(app, 'quit');
  const beforeQuit = t.mock.fn();
  nativeUpdater.on('before-quit-for-update', beforeQuit);
  const spawn = t.mock.method(updater, 'spawnLog', async () => {
    throw Object.assign(new Error('file disappeared'), { code: 'ENOENT' });
  });
  fs.writeFileSync(file, 'fixture');
  updater.emit('update-downloaded', { version: '5.2.8', downloadedFile: file });
  fs.unlinkSync(file);
  const result = await manager.installUpdate();
  await new Promise(resolve => setImmediate(resolve));
  const observed = [result.status, result.canDownload, result.canInstall, spawn.mock.callCount(),
    release.mock.callCount(), beforeQuit.mock.callCount(), updater.app.quit.mock.callCount() + quit.mock.callCount()];
  assert.deepEqual(observed, ['error', true, false, 0, 0, 0, 0], 'state, retry download, install, spawn, unlock, quit event, quit');
  updater.downloadUpdate = async () => {
    fs.writeFileSync(file, 'fresh fixture');
    updater.emit('update-downloaded', { version: '5.2.8', downloadedFile: file });
  };
  assert.equal((await manager.downloadUpdate()).canInstall, true);
  assert.equal(updater.autoInstallOnAppQuit, true);
});

test('changes after preflight and failed elevation keep the lock and expose the appropriate retry', { skip: process.platform !== 'win32' }, async t => {
  const { manager, updater, app } = loadUpdateManager(t);
  const saved = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
  process.resourcesPath = createScratchDirectory('update-handoff-', t);
  t.after(() => {
    if (saved) Object.defineProperty(process, 'resourcesPath', saved);
    else delete process.resourcesPath;
  });
  const file = path.join(process.resourcesPath, 'fixture.exe');
  fs.writeFileSync(file, 'fixture');
  updater.installerPath = file;
  updater.downloadedUpdateHelper = { downloadedFileInfo: {} };
  const quit = t.mock.method(app, 'quit');
  const release = t.mock.method(app, 'releaseSingleInstanceLock');
  updater.emit('update-downloaded', { version: '5.2.8', downloadedFile: file });
  updater.spawnLog = t.mock.fn(async name => {
    throw Object.assign(new Error('synthetic launch failure'), { code: name === file ? 'EACCES' : 'EPERM' });
  });
  const denied = await manager.installUpdate();
  assert.equal(denied.status, 'error');
  assert.equal(denied.canInstall, true);
  assert.deepEqual(updater.spawnLog.mock.calls.map(c => c.arguments[0]), [file, path.join(process.resourcesPath, 'elevate.exe')]);
  updater.spawnLog = async () => {
    fs.unlinkSync(file);
    throw Object.assign(new Error('disappeared between stat and spawn'), { code: 'ENOENT' });
  };
  const missing = await manager.installUpdate();
  assert.equal(missing.status, 'error');
  assert.equal(missing.canDownload, true);
  assert.equal(missing.canInstall, false);
  assert.equal(quit.mock.callCount(), 0);
  assert.equal(release.mock.callCount(), 0);
});

test('NSIS downloads reuse local blocks and retain full-download and integrity fallbacks', async t => {
  const http = require('node:http');
  const { once } = require('node:events');
  const { createHash } = require('node:crypto');
  const { gzipSync } = require('node:zlib');
  const { NsisUpdater } = require('electron-updater');
  const { ElectronHttpExecutor } = require('electron-updater/out/electronHttpExecutor');
  const { CURRENT_APP_INSTALLER_FILE_NAME } = require('builder-util-runtime');
  const blockSize = 64 * 1024;
  const blocks = [1, 2, 3, 4, 5, 6].map(value => Buffer.alloc(blockSize, value));
  const oldBlocks = blocks.slice(0, 4);
  const newBlocks = [blocks[0], blocks[4], blocks[1], blocks[5]];
  const installer = Buffer.concat(newBlocks);
  const digest = bytes => createHash('sha512').update(bytes).digest('base64');
  const blockmap = entries => gzipSync(JSON.stringify({ version: '2', files: [{ name: 'file', offset: 0,
    checksums: entries.map(digest), sizes: entries.map(entry => entry.length) }] }));

  for (const scenario of ['differential', 'cold-cache', 'missing-blockmap', 'range-rejected', 'bad-checksum', 'offline']) {
    await t.test(scenario, { timeout: 15000 }, async st => {
      const directory = createScratchDirectory('update-download-', st);
      const requests = [];
      const payload = Buffer.from(installer);
      if (scenario === 'bad-checksum') payload[blockSize] ^= 1;
      const server = http.createServer((request, response) => {
        const pathname = new URL(request.url, 'http://localhost').pathname;
        const range = request.headers.range;
        let bytes;
        let status = 200;
        if (pathname === '/latest.yml') {
          bytes = Buffer.from(JSON.stringify({ version: '1.0.1', files: [{ url: 'lira-setup-1.0.1.exe',
            sha512: digest(installer), size: installer.length }] }));
        } else if (pathname.endsWith('.blockmap')) {
          status = scenario === 'missing-blockmap' ? 404 : 200;
          bytes = status === 404 ? Buffer.alloc(0) : blockmap(pathname.includes('1.0.0') ? oldBlocks : newBlocks);
        } else if (pathname === '/lira-setup-1.0.1.exe') {
          if (range) {
            const match = /^bytes=(\d+)-(\d+)$/.exec(range);
            if (scenario === 'range-rejected' || !match) {
              status = 416;
              bytes = Buffer.alloc(0);
            } else {
              const [, start, end] = match.map(Number);
              status = 206;
              bytes = payload.subarray(start, end + 1);
              response.setHeader('Content-Range', `bytes ${start}-${end}/${payload.length}`);
            }
          } else bytes = payload;
        } else {
          status = 404;
          bytes = Buffer.alloc(0);
        }
        requests.push({ pathname, range, status, bytes: bytes.length });
        response.writeHead(status, { 'Content-Length': bytes.length });
        response.end(bytes);
      });
      const closeServer = async () => {
        if (!server.listening) return;
        server.closeAllConnections();
        await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      };
      st.after(closeServer);
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const configFile = path.join(directory, 'app-update.yml');
      fs.writeFileSync(configFile, JSON.stringify({ ...build.publish[0],
        url: `http://127.0.0.1:${server.address().port}/`, updaterCacheDirName: 'lira-updater' }));
      const updater = new NsisUpdater(null, { version: '1.0.0', name: 'LIRA', isPackaged: true,
        baseCachePath: directory, userDataPath: directory, appUpdateConfigPath: configFile,
        whenReady: async () => {}, onQuit() {} });
      // Keep the real updater's download/hash pipeline; only adapt HTTP to Node.
      updater.httpExecutor = new ElectronHttpExecutor();
      updater.httpExecutor.createRequest = (options, callback) => http.request({ ...options, agent: false }, callback);
      updater.logger = null;
      const { manager } = loadUpdateManager(st, updater);
      updater.autoDownload = false;
      const helper = await updater.getOrCreateDownloadHelper();
      if (scenario !== 'cold-cache') {
        fs.mkdirSync(helper.cacheDir, { recursive: true });
        fs.writeFileSync(path.join(helper.cacheDir, CURRENT_APP_INSTALLER_FILE_NAME), Buffer.concat(oldBlocks));
      }
      await manager.checkForUpdates();
      if (scenario === 'offline') await closeServer();
      const state = await manager.downloadUpdate();
      if (['bad-checksum', 'offline'].includes(scenario)) {
        assert.equal(state.status, 'error');
        assert.equal(state.canInstall, false);
        assert.equal(updater.installerPath, null);
        return;
      }
      assert.equal(state.status, 'downloaded', state.message);
      assert.equal(digest(fs.readFileSync(updater.installerPath)), digest(installer));
      const downloads = requests.filter(request => request.pathname.endsWith('.exe'));
      if (scenario === 'differential') {
        assert.equal(downloads.filter(request => !request.range).length, 0);
        assert.equal(downloads.reduce((total, request) => total + request.bytes, 0), 2 * blockSize);
        st.diagnostic(`Installer bytes: ${2 * blockSize} downloaded / ${installer.length} full`);
        const before = requests.length;
        await closeServer();
        assert.equal((await manager.downloadUpdate()).status, 'downloaded');
        assert.equal(requests.length, before, 'a validated pending installer must be reusable offline');
      } else {
        assert.equal(downloads.filter(request => !request.range && request.status === 200).length, 1);
      }
    });
  }
});

test(
  'Windows updater reads packaged configuration without build metadata and keeps its HTTP executor and installation-drive cache',
  {
    skip: process.platform !== 'win32',
  },
  async (t) => {
    const Module = require('node:module');
    const originalLoad = Module._load;
    const modulePath = require.resolve('../../src/electron/update-manager');
    const updaterPath = require.resolve('electron-updater');
    const cachedModule = require.cache[modulePath];
    const cachedUpdater = require.cache[updaterPath];
    const directory = createScratchDirectory('packaged-updater-', t);
    const configFile = path.join(directory, 'app-update.yml');
    fs.writeFileSync(configFile, JSON.stringify({ ...build.publish[0], updaterCacheDirName: 'lira-updater' }));
    const app = Object.assign(new EventEmitter(), {
      getVersion: () => '4.1.0',
      getName: () => 'LIRA',
      getPath: name => path.join(directory, name === 'exe' ? 'LIRA.exe' : 'data/browser'),
      isPackaged: true,
      whenReady: async () => {},
    });
    try {
      Module._load = function (request, parent, isMain) {
        if (request === 'electron') return { app };
        if (request === '../../package.json' && parent.filename === modulePath) return packagedMetadata;
        return originalLoad.call(this, request, parent, isMain);
      };
      delete require.cache[updaterPath];
      delete require.cache[modulePath];
      require(modulePath).configureAutoUpdater({});
      const updater = require('electron-updater').autoUpdater;
      assert.equal(updater.httpExecutor.constructor.name, 'ElectronHttpExecutor');
      updater.updateConfigPath = configFile;
      updater.stagingUserIdPromise = { value: Promise.resolve('fixture-staging-id') };
      const requested = [];
      const sha512 = Buffer.alloc(64, 7).toString('base64');
      updater.httpExecutor.request = async options => {
        requested.push(new URL(options.path, `${options.protocol}//${options.hostname}`));
        return `version: 4.1.1\nfiles:\n  - url: lira-setup-4.1.1.exe\n    sha512: ${sha512}\n    size: 123\npath: lira-setup-4.1.1.exe\n`;
      };
      const { info, provider } = await updater.getUpdateInfoAndProvider();
      assert.equal(requested.length, 1);
      assert.equal(requested[0].origin, 'https://assets.lirahub.cn');
      assert.equal(requested[0].pathname, '/downloads/latest.yml');
      const files = provider.resolveFiles(info);
      assert.equal(files[0].url.href, 'https://assets.lirahub.cn/downloads/lira-setup-4.1.1.exe');
      assert.equal(files[0].info.sha512, sha512);
      // Resolve the actual download helper using the same packaged configuration.
      updater.logger = null;
      const helper = await updater.getOrCreateDownloadHelper();
      assert.equal(helper.cacheDir, path.join(directory, 'updates', 'lira-updater'));
    } finally {
      delete require.cache[modulePath];
      delete require.cache[updaterPath];
      if (cachedModule) require.cache[modulePath] = cachedModule;
      if (cachedUpdater) require.cache[updaterPath] = cachedUpdater;
      Module._load = originalLoad;
    }
  },
);
