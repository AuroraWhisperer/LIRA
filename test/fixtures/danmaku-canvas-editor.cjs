'use strict';

// Isolated Electron host: real editor markup, preload, request auth and overlay IPC.
if (process.versions.electron) run().catch((error) => {
  console.error(error);
  require('electron').app.exit(1);
});

function createWishFixture(databases) {
  const { createGiftSyncStore } = require('../../src/storage/gift-sync-store');
  const { createGiftWishStore } = require('../../src/storage/gift-wish-store');
  const { createGiftWishService } = require('../../src/bilibili/gift/wish-service');
  const sourceId = createGiftSyncStore({ giftDb: databases.giftDb }).resolveSource('e'.repeat(64)).id;
  const gifts = { getActiveSource: () => ({ sourceId, partial: false }), getViewRevision: () => 'canvas-wishes' };
  const store = createGiftWishStore(databases.giftDb);
  const giftWishes = createGiftWishService({
    // Received quantities stand in for Bilibili history. Wish definitions use the normal SQLite store.
    store: { ...store, countMany: (_source, requests) => requests.map(() => 3) },
    gifts, getRoomId: () => '',
    catalog: { getSnapshot: () => ({ gifts: [{ id: '42', variantId: 'fixture-flower', name: '合成小花', giftCategory: 'directGift',
      imagePath: '/img/overlays/gift-feed/flower.webp' }] }) },
  });
  if (!store.list(sourceId).length) giftWishes.save({ viewRevision: gifts.getViewRevision(),
    period: 'long', giftKey: 'fixture-flower', target: 12, label: '' });
  return { gifts, giftWishes };
}

async function run() {
  const path = require('node:path');
  const fs = require('node:fs');
  const { app, BrowserWindow, session, ipcMain, dialog } = require('electron');
  app.disableHardwareAcceleration();
  const { createComponentWebPicker } = require('../../src/electron/component-web-picker');
  const { createHttpServer } = require('../../src/server/http-server');
  const { createWebSocketHub } = require('../../src/server/ws');
  const { servePageOrAsset } = require('../../src/server/page-assets');
  const { createDesktopRequestAuth } = require('../../src/electron/desktop-request-auth');
  const { configureMediaRequestHeaders } = require('../../src/electron/media-request-headers');
  const { registerLicenseIpc } = require('../../src/electron/ipc/license-ipc');
  const { DatabaseSync } = require('node:sqlite');
  const { createDatabases, closeDatabases } = require('../../src/storage/database');
  const { createOvertimeStore } = require('../../src/storage/overtime-store');
  const { createOvertimeService } = require('../../src/overtime');
  const { DEFAULT_SETTINGS } = require('../../src/storage/settings-defaults');
  const { migrateTestSongDb } = require('../helpers/song-database');
  const { createSongStore } = require('../../src/storage/song-store');
  const { listSongs } = require('../../src/music/song-service');
  const { createSceneStore } = require('../../src/storage/scene-store');
  const { createSceneService } = require('../../src/scenes/scene-service');
  const { createSceneOutputEvents } = require('../../src/server/scene-output-events');
  const { createCloudDisplayBuffer } = require('../../src/scenes/cloud-display-buffer');
  const { readSceneSharedAppearances } = require('../../src/server/scene-shared-appearance');
  const { readNowPlayingConfig } = require('../../src/server/now-playing-settings');
  const { createSceneComponentPorts } = require('../../src/server/scene-components');
  const { createSceneExtraDisplay } = require('../../src/server/scene-extra-display');
  const { createHeartBoxCollectionService } = require('../../src/bilibili/gift/heart-box-collection');
  const { createDanmakuAppearance } = require('../../src/server/danmaku-appearance');
  const { createDanmakuAppearanceStore } = require('../../src/storage/danmaku-appearance-store');
  const { getComponentPreviewOwner } = require('../../src/electron/scene-cloud-controller');
  const { HEARTBEAT_INTERVAL_MS } = require('../../src/electron/license/license-runtime-policy');
  const { createHarness } = require('../helpers/license-manager-harness');
  const { readAdminFragmentHtml } = require('../helpers/admin-html');
  const { createDesktopEditorPage } = require('../helpers/desktop-editor-page');
  const directory = process.argv[2];
  if (!directory || !path.isAbsolute(directory)) throw new Error('An isolated absolute test directory is required.');
  fs.mkdirSync(directory, { recursive: true });
  app.setPath('userData', directory);
  app.setPath('sessionData', directory);
  app.setPath('crashDumps', path.join(directory, 'crashes'));
  await app.whenReady();
  const licenseTasks = new Set();
  const { manager, remote } = createHarness({
    identity: { deviceId: 'd', licenseId: 'l', streamerId: 1, publicKeyPem: 'public' },
    timers: {
      setTimeout(callback, delay) { const task = { callback, delay }; licenseTasks.add(task); return task; },
      clearTimeout(task) { licenseTasks.delete(task); },
    },
  });
  const streamer = { accountName: 'canvas-test', songPageUrl: 'https://canvas.example.test/' };
  const verify = remote.verify;
  remote.verify = async (...args) => ({ ...await verify(...args), streamer });
  await manager.bootstrap();
  const token = 'synthetic-canvas-parent-secret';
  const root = path.resolve(__dirname, '../..');
  const wishDatabases = process.argv.includes('--gift-wishes') ? createDatabases({ dataDir: path.join(directory, 'wishes') }) : null;
  const wishPorts = wishDatabases ? createWishFixture(wishDatabases) : null;
  const gifts = wishPorts?.gifts || { getActiveSource: () => ({ sourceId: 1, partial: false }), getViewRevision: () => 'canvas-heart-box' };
  const heartBoxCollection = createHeartBoxCollectionService({
    gifts, store: { countMany: () => [53] }, adjustments: { getAdjustment: () => 0 },
    catalog: { getArtworkResolver: () => () => '' }, now: () => Date.parse('2026-12-02T12:00:00+08:00'),
  });
  const liveComponents = wishPorts ? readAdminFragmentHtml('pages/admin/live-components/page.html')
    : `<section id="liveComponentsPage" class="live-components-page">${readAdminFragmentHtml('pages/admin/live-components/danmaku.html')}</section>`;
  const serveEditorPage = createDesktopEditorPage(directory, `${liveComponents}
    <button type="button" data-tab="overlayPage">浏览器源</button>
    ${readAdminFragmentHtml('pages/admin/song/overlay-addresses.html')}`, [
    'admin/live-components', 'admin/component-preview', 'admin/component-styles',
    'admin/gift-guard-thanks', 'shared/gift-wish-card', 'admin/gift-wishes', 'admin/heart-box-collection',
    'admin/text-box', 'admin/toolbox/clock', 'admin/overtime', 'admin/desktop-lyric-preview',
  ]);
  const settingsStore = wishDatabases ? require('../../src/storage/settings-store').createSettingsStore(wishDatabases.songDb) : null;
  const openingSettings = {};
  const getSettings = settingsStore?.getSettings || (() => openingSettings);
  let overtime;
  const getState = () => {
    const settings = getSettings();
    return { settings: { ...DEFAULT_SETTINGS, ...settings }, nowPlayingConfig: readNowPlayingConfig(settings),
      nowPlaying: global.canvasTest?.nowPlaying,
      gifts: { viewRevision: gifts.getViewRevision() },
      ...(overtime ? { overtime: overtime.getSnapshot() } : {}) };
  };
  const hub = createWebSocketHub({ closeTimeoutMs: 20 });
  const overtimeDatabases = process.argv.includes('--overtime') ? createDatabases({ dataDir: path.join(directory, 'overtime') }) : null;
  if (overtimeDatabases) overtime = createOvertimeService({ store: createOvertimeStore(overtimeDatabases.giftDb),
    onUpdate: payload => hub.broadcast({ type: 'overtime:update', ...payload }) });
  let saved = { style: 'signal', fullscreenDurationSeconds: 6, styleOptions: {}, layout: null,
    overlayUrl: 'https://canvas.example.test/overlay/syntheticKey_123' };
  const db = new DatabaseSync(path.join(directory, 'canvas-test.db'));
  migrateTestSongDb(db);
  const songStore = createSongStore(db);
  const songs = { list: options => listSongs(songStore, options), getChangeToken: songStore.getChangeToken };
  const appearance = createDanmakuAppearance({ store: createDanmakuAppearanceStore(db),
    getOwner: () => getComponentPreviewOwner(manager), loadLegacy: async () => saved });
  const danmakuAppearance = { read: appearance.read, save(input) {
    global.canvasTest.attempts += 1;
    if (global.canvasTest.failNext) { global.canvasTest.failNext = false; throw new Error('Synthetic local write failure'); }
    const result = appearance.save(input);
    global.canvasTest.writes.push(input.config);
    return result;
  } };
  const getOwner = () => ({ scope: 'canvas-test', epoch: 1 });
  const display = createCloudDisplayBuffer({ getOwner });
  const extraDisplay = createSceneExtraDisplay({ displayPorts: { ...wishPorts, gifts, heartBoxCollection, songs }, getOwner });
  const sceneEvents = createSceneOutputEvents({ getAccess: input => scenes.getOutputAccess(input) });
  const scenes = createSceneService({ store: createSceneStore(db), getOwner,
    onOutputChanged: sceneEvents.notify,
    getSharedAppearances: items => readSceneSharedAppearances({ settings: { get: getSettings },
      system: { dataDir: directory, getState }, readDanmakuDisplay: () => ({ config: appearance.getSettings() }) }, items),
    secretCodec: { isAvailable: () => true, encrypt: value => Buffer.from(value).toString('base64'),
      decrypt: value => Buffer.from(value, 'base64').toString() },
    ...createSceneComponentPorts({ getState, cloud: display, getDanmakuConfig: appearance.getSettings,
      getExtraDisplay: (type, readState, request) => type === 'songlist' || type === 'now-playing' || type === 'heart-box-collection' || (wishPorts && type === 'gift-wishes')
        ? extraDisplay(type, readState, request) : null }) });
  global.canvasTest = { writes: [], attempts: 0, requests: [], externalUrls: [], failNext: false,
    display,
    openingSettings,
    overtime,
    output: () => scenes.getOutput({ ...scenes.getSource(scenes.list()[0].document.id), version: 0 }),
    saved: () => appearance.getSettings(), scene: () => scenes.list()[0], componentSize: () => scenes.getComponentSize('danmaku'),
    authorization: () => ({ epoch: manager.getAuthorizationEpoch(), generation: manager.getAuthorizationGeneration() }),
    async renewAuthorization() {
      const task = [...licenseTasks].find(({ delay }) => delay !== HEARTBEAT_INTERVAL_MS);
      if (!task) throw new Error('Expected a scheduled authorization renewal.');
      licenseTasks.delete(task);
      task.callback();
      await manager.ensureAuthorized();
    },
  };
  const pickComponentWebFile = createComponentWebPicker({ dialog, getWindow: () => window });
  const server = createHttpServer({
    host: '127.0.0.1', startPort: 0, dataDir: directory, getPhase: () => 'ready',
    getStartedPort: () => server.address().port, isLicenseAuthorized: () => manager.isAuthorized(),
    getPreviewOwner: () => getComponentPreviewOwner(manager),
    inflightTracker: { run: (fn) => fn() }, getSettings,
    getWebSocketHub: () => hub,
    getWebSocketContext: base => ({ sessionToken: token, allowedOrigins: [base], getState }),
    createApiContext: () => ({ sessionToken: token, scenes, sceneEvents, songs, danmakuAppearance, ...wishPorts, heartBoxCollection,
      ...(overtime ? { overtime: { ...overtime, getGiftCatalog: () => ({ gifts: [] }), getGlobalGiftCatalog: () => ({ gifts: [] }) } } : {}),
      settings: { get: getSettings, defaults: DEFAULT_SETTINGS,
        set: settingsStore?.setSetting || ((key, value) => { openingSettings[key] = value; }),
        setMany: settingsStore?.setSettings || (patch => { Object.assign(openingSettings, patch); return Object.keys(patch); }) },
      bilibili: { configure() {} }, broadcastSnapshot(reason) { hub.broadcastSnapshot({ getState }, reason); },
      system: { dataDir: directory, pickComponentWebFile, getState } }),
    servePageOrAsset(req, res, url) {
      if (url.pathname === '/admin') return serveEditorPage(req, res, url, token);
      if (url.pathname === '/js/admin/index.js') {
        res.setHeader('Content-Type', 'application/javascript');
        res.end(`import { initDanmakuOverlaySettings } from './danmaku-overlay-settings.js';
          import { setComponentPreviewPreparation, getComponentPreviews } from './component-preview-registry.js';
          import { prepareComponentPreviewCanvas } from './component-preview-canvas-controller.js';
          import { waitForAuthorizedAccountInitialization } from './authorized-account.js';
          import { initCanvasOverlaySource } from './canvas-overlay-source.js';
          const panel = document.getElementById('liveDanmakuFeature');
          const sources = document.getElementById('overlayPage');
          sources.classList.add('active');
          panel.hidden = sources.hidden = false; panel.style.display = sources.style.display = "block";
          const ids = { overlayUrl:'danmakuOverlayUrl', styleChip:'danmakuStyleChip', styleSaveState:'danmakuStyleSaveState',
            fullscreenDurationField:'danmakuFullscreenDurationField', fullscreenDuration:'danmakuFullscreenDurationSeconds',
            openOverlayButton:'danmakuOpenOverlayBtn', previewOverlayButton:'danmakuPreviewOverlayBtn' };
          const elements = Object.fromEntries(Object.entries(ids).map(([key,id]) => [key,document.getElementById(id)]));
          elements.styleButtons = Array.from(document.querySelectorAll('[data-danmaku-style]'));
          initDanmakuOverlaySettings(elements, () => {});
          setComponentPreviewPreparation(async () => {
            await waitForAuthorizedAccountInitialization();
            return prepareComponentPreviewCanvas(getComponentPreviews());
          });
          initCanvasOverlaySource();`);
        return;
      }
      servePageOrAsset(path.join(root, 'public'), req, res, url, token);
    },
  });
  server.prependListener('request', (req) => {
    global.canvasTest.requests.push({ url: req.url, authorization: req.headers.authorization || '' });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  if ((await fetch(`${origin}/danmaku?preview=1&componentPreview=1`)).status !== 200) throw new Error('Preview route unavailable.');
  if ((await fetch(`${origin}/admin`)).status !== 401) throw new Error('Admin route must require desktop auth.');
  const window = new BrowserWindow({ width: 1440, height: 960, show: false,
    webPreferences: { preload: path.join(root, 'src/electron/preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false, offscreen: true, backgroundThrottling: false } });
  const auth = createDesktopRequestAuth({ desktopSession: session.defaultSession, getMainWindow: () => window,
    getBaseUrl: () => origin, getToken: () => token });
  configureMediaRequestHeaders(session.defaultSession, auth);
  auth.bindWindow(window, { openExternal(url) { global.canvasTest.externalUrls.push(url); } });
  registerLicenseIpc({ ipcMain, getMainWindow: () => window, getDesktopBaseUrl: () => origin,
    hasExactOrigin: (url, expected) => new URL(url).origin === expected,
    licenseManager: {
      ...manager,
      getProfile: async () => ({ state: 'authorized', streamer }),
      getOverlaySettings: async () => saved,
      updateOverlaySettings: async () => { throw new Error('Appearance must be saved locally.'); },
    },
  });
  app.once('before-quit', () => {
    manager.dispose(); auth.dispose(); overtime?.dispose(); sceneEvents.dispose(); hub.stop(); server.closeAllConnections(); server.close(); db.close();
    if (overtimeDatabases) closeDatabases(overtimeDatabases);
    if (wishDatabases) closeDatabases(wishDatabases);
  });
  app.on('window-all-closed', () => app.quit());
  await window.loadURL(`${origin}/admin`);
}
