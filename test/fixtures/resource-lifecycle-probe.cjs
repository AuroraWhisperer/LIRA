'use strict';

if (!process.versions.electron) return;
const { app, BrowserWindow, webContents, session } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { once } = require('node:events');
const { createHttpServer } = require('../../src/server/http-server');
const { servePageOrAsset } = require('../../src/server/page-assets');
const { createWebSocketHub } = require('../../src/server/ws');
const { createDesktopRequestAuth } = require('../../src/electron/desktop-request-auth');
const { configureMediaRequestHeaders } = require('../../src/electron/media-request-headers');

const directory = process.argv[2];
app.setPath('userData', path.join(directory, 'profile'));
app.setPath('sessionData', path.join(directory, 'sessions'));
app.on('window-all-closed', () => {});
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(predicate, message, timeout = 4500) {
  const until = Date.now() + timeout;
  while (!(await predicate())) {
    if (Date.now() >= until) throw new Error(message);
    await pause(20);
  }
}

async function run(mediaOnly = false) {
  const windows = new Set();
  const sockets = new Set();
  const upgrades = [];
  const answeredHeartbeat = new WeakSet();
  const token = 'synthetic-resource-audit-token';
  const settings = { giftEffectDanmakuEnabled: 'true' };
  const state = { settings, gifts: { recent: [] }, lyricState: {}, lyricTimeline: { lines: [] } };
  const api = {
    sessionToken: token,
    settings: { get: () => settings },
    system: { dataDir: directory, getState: () => state },
  };
  const hub = createWebSocketHub({ heartbeatIntervalMs: 100, closeTimeoutMs: 100 });
  let origin;
  const server = createHttpServer({
    host: '127.0.0.1',
    startPort: 0,
    dataDir: directory,
    getPhase: () => 'ready',
    getStartedPort: () => server.address().port,
    isLicenseAuthorized: () => true,
    inflightTracker: { run: (fn) => fn() },
    createApiContext: () => api,
    getSettings: () => settings,
    getWebSocketContext: () => ({
      sessionToken: token,
      allowedOrigins: [origin],
      getState: () => state,
      state: { sockets },
    }),
    getWebSocketHub: () => hub,
    servePageOrAsset(req, res, url) {
      if (url.pathname === '/audit-empty') {
        res.end('<html><title>Resource audit</title></html>');
        return;
      }
      servePageOrAsset(path.resolve(__dirname, '../../public'), req, res, url, token);
    },
  });
  server.on('upgrade', (_req, socket) => {
    upgrades.push(socket);
    // The hub registers the socket before Chromium receives the handshake. These
    // read-only overlays send a masked pong as their first frame once connected.
    socket.once('data', (frame) => {
      if (frame[0] === 0x8a) answeredHeartbeat.add(socket);
    });
  });
  function waitForConnection(message, timeout = 10000) {
    return waitFor(() => {
      const [socket] = sockets;
      return sockets.size === 1 && answeredHeartbeat.has(socket);
    }, `${message} (Chromium pong)`, timeout);
  }
  async function verifyPageRelease(action, message) {
    const [socket] = sockets;
    const before = upgrades.length;
    await action();
    await waitFor(() => socket.closed && sockets.size === 0, `${message} releases socket`);
    await pause(2100);
    assert.equal(upgrades.length, before, `${message} old page must not reconnect`);
  }
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  let currentMain;
  const auth = createDesktopRequestAuth({
    desktopSession: session.defaultSession,
    getMainWindow: () => currentMain,
    getBaseUrl: () => origin,
    getToken: () => token,
  });
  configureMediaRequestHeaders(session.defaultSession, auth);
  const makeWindow = () => {
    const win = new BrowserWindow({
      show: false,
      width: 960,
      height: 540,
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, offscreen: true, backgroundThrottling: false },
    });
    windows.add(win);
    win.once('closed', () => windows.delete(win));
    return win;
  };
  const report = { electron: process.versions.electron, chrome: process.versions.chrome, scenarios: [] };
  let idleConnectionClosed;
  try {
    for (const route of mediaOnly ? [] : ['/gift-effects', '/lyrics', '/danmaku']) {
      const win = makeWindow();
      currentMain = win;
      auth.bindWindow(win, {
        openExternal() {
          assert.fail('unexpected external navigation');
        },
      });
      const response = await fetch(origin + route);
      assert.equal(response.status, 200, route);
      await win.loadURL(origin + route);
      await waitForConnection(`${route} initial connection`);
      assert.equal(
        await win.webContents.executeJavaScript("fetch('/api/state').then(response => response.status)"),
        200,
        `${route} normal scoped recovery read`,
      );
      win.webContents.debugger.attach('1.3');
      const measureDom = async () => {
        await win.webContents.debugger.sendCommand('HeapProfiler.collectGarbage');
        return win.webContents.debugger.sendCommand('Memory.getDOMCounters');
      };
      const initialDom = await measureDom();
      const connectionCounts = [];
      for (let cycle = 0; cycle < 5; cycle++) {
        for (const socket of [...sockets]) socket.destroy();
        await waitFor(() => sockets.size === 0, `${route} closes old connection`);
        // Five short-lived connections keep their backoff. The last reconnect can take 16 seconds.
        await waitForConnection(`${route} reconnects`, 20000);
        connectionCounts.push(sockets.size);
      }
      const reconnectedDom = await measureDom();
      assert.equal(
        reconnectedDom.jsEventListeners,
        initialDom.jsEventListeners,
        `${route} listeners do not accumulate across reconnects`,
      );
      win.webContents.debugger.detach();
      // Navigation destroys the old page while keeping the owning window alive.
      const emptyPage = origin + '/audit-empty';
      await verifyPageRelease(() => win.loadURL(emptyPage), `${route} navigation`);
      assert.equal(win.webContents.getURL(), emptyPage);
      if (route === '/danmaku') {
        const contents = win.webContents;
        await contents.executeJavaScript(`document.body.innerHTML = '<iframe src="/danmaku"></iframe>'`);
        await waitForConnection('/danmaku iframe connection');
        await verifyPageRelease(
          () => contents.executeJavaScript("document.querySelector('iframe').remove()"),
          '/danmaku iframe removal',
        );
        assert.equal(contents.mainFrame.frames.length, 0, '/danmaku iframe detached');
        report.danmakuIframeReleased = true;
      }
      const ownedContents = win.webContents;
      win.destroy();
      await waitFor(() => ownedContents.isDestroyed(), `${route} WebContents destruction completes`);
      report.scenarios.push({
        route,
        reconnects: connectionCounts,
        initialDom,
        reconnectedDom,
        afterNavigation: sockets.size,
        webContentsDestroyed: true,
      });
    }
    // The legacy developer page is outside the desktop's current privileged routes.
    // Preserve the current authorization boundary rather than enabling a retired page.
    const auditStatus = (await fetch(origin + '/pages/gift-audit.html')).status;
    assert.equal(auditStatus, 401);
    report.legacyGiftAudit = { anonymousHttp: auditStatus, privileged: false };
    for (let cycle = 0; cycle < (mediaOnly ? 0 : 8); cycle++) {
      const win = makeWindow();
      await win.loadURL(origin + '/gift-effects?preview=1');
      await waitForConnection('recreated browser source connection');
      win.destroy();
      await waitFor(() => sockets.size === 0, 'destroyed browser source releases connection');
    }
    report.sourceRecreations = mediaOnly ? 0 : 8;
    const mediaWindow = makeWindow();
    await mediaWindow.loadURL(origin + '/gift-effects');
    await waitForConnection('media page connection');
    report.media = await require('./gift-effect-media-probe.cjs')(mediaWindow);
    assert.equal(report.media.allVideosPaused, true);
    assert.equal(report.media.allSourcesRemoved, true);
    assert.equal(report.media.allContextsLost, true);
    assert.equal(report.media.remainingCanvas, 0);
    mediaWindow.destroy();
    await waitFor(() => sockets.size === 0, 'media window socket released');
    await waitFor(() => windows.size === 0, 'all owned windows destroyed');
    report.remainingWindows = windows.size;
    report.remainingWebContents = webContents
      .getAllWebContents()
      .filter((entry) => entry.getURL().startsWith(origin)).length;
    assert.equal(report.remainingWebContents, 0);
    report.gpuFeatureStatus = app.getGPUFeatureStatus();
    // Chromium may preconnect without sending a request before its window closes.
    const idleConnection = net.createConnection(server.address().port, '127.0.0.1');
    idleConnectionClosed = once(idleConnection, 'close');
    await once(idleConnection, 'connect');
    return report;
  } finally {
    auth.dispose();
    for (const win of windows) win.destroy();
    hub.stop();
    for (const socket of upgrades) socket.destroy();
    const serverClosed = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections();
    await serverClosed;
    await idleConnectionClosed;
  }
}

module.exports = { run };
globalThis.runResourceProbe = run;
if (!process.argv.includes('--interactive-audit')) {
  app
    .whenReady()
    .then(run)
    .then(
      (result) => {
        fs.writeFileSync(path.join(directory, 'result.json'), JSON.stringify({ ok: true, ...result }, null, 2));
        app.quit();
      },
      (error) => {
        fs.writeFileSync(
          path.join(directory, 'result.json'),
          JSON.stringify({ ok: false, error: error.stack }, null, 2),
        );
        app.exit(1);
      },
    );
}
