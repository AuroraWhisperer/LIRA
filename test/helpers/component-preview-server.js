'use strict';

const path = require('node:path');
const { createHttpServer } = require('../../src/server/http-server');
const { servePageOrAsset } = require('../../src/server/page-assets');
const { createWebSocketHub } = require('../../src/server/ws');
const { serveFontAsset } = require('../../src/server/font-assets');
const { serveResourceAsset } = require('../../src/server/resource-assets');

async function startComponentPreviewServer({ getOwner = () => null, parentHtml, scenes, sceneEvents, danmakuEvents, getState, readDanmakuDisplay, dataDir, overtime, settings, fontLibrary, resourceLibrary, extraContext, ensureGiftImage,
  isLicenseAuthorized = () => true, inflightTracker = { run: (work) => work() },
  publicDir = path.resolve(__dirname, '../../public') } = {}) {
  const token = 'synthetic-desktop-component-preview-token';
  const hub = getState ? createWebSocketHub({ closeTimeoutMs: 20 }) : null;
  const server = createHttpServer({ host: '127.0.0.1', startPort: 0, dataDir,
    getPhase: () => 'ready', getStartedPort: () => server.address()?.port,
    getPreviewOwner: getOwner, isLicenseAuthorized,
    ensureGiftImage: imagePath => isLicenseAuthorized() ? ensureGiftImage?.(imagePath) : '',
    inflightTracker, createApiContext: () => ({ ...extraContext, sessionToken: token, scenes, sceneEvents, danmakuEvents, readDanmakuDisplay, overtime,
      system: { getState, dataDir }, settings: settings || { get: () => getState?.().settings },
      bilibili: { configure() {} }, broadcastSnapshot(reason) { hub?.broadcastSnapshot({ getState }, reason); } }),
    getSettings: () => getState?.().settings || {},
    getWebSocketHub: () => hub,
    getWebSocketContext: (base) => ({ sessionToken: token, allowedOrigins: [base], getState }),
    servePageOrAsset: async (req, res, url) => {
      if (await serveResourceAsset(resourceLibrary, req, res, url)) return;
      if (fontLibrary && await serveFontAsset(fontLibrary, req, res, url)) return;
      if (parentHtml && url.pathname === '/preview-test-host') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(parentHtml);
      } else return servePageOrAsset(publicDir, req, res, url, token, undefined, { fontLibraryEnabled: Boolean(fontLibrary) });
    } });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  async function post(body, bearer = token, headers = {}) {
    const response = await fetch(`${origin}/api/component-preview`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bearer}`, ...headers },
      body: JSON.stringify(body) });
    return { status: response.status, ...await response.json() };
  }
  return { origin, token, post, broadcast: (payload) => payload ? hub?.broadcast(payload) : hub?.broadcastSnapshot({ getState }, 'test'), close: () => new Promise((resolve) => {
    hub?.stop();
    server.closeAllConnections();
    server.close(resolve);
  }) };
}

module.exports = { startComponentPreviewServer };
