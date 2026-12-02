'use strict';

const http = require('node:http');
const { URL } = require('node:url');
const httpUtils = require('./http-utils');
const { serveOpeningMedia, serveOpeningCharacter } = require('./opening-media-http');
const { normalizeStoredCharacterFileName } = require('./opening-media-store');
const { serveOvertimeGiftImage } = require('./gift-image-http');
const { SERVICE_ID } = require('./lifecycle');
const apiRoutes = require('./api-routes');
const { redactCredentials } = require('../shared/log-redaction');
const { createComponentPreviewSessions } = require('./component-preview-sessions');
const { TEXT_IMAGE_PREFIX, serveSceneTextImage } = require('./scene-text-images');
const { serveComponentMedia } = require('./component-media-files');
const { WOODLAND_GIFT_VIDEO, serveGiftFrameResource } = require('./gift-frame-resource');
const { serveComponentWeb } = require('./component-web-files');
const { ADMIN_PAGE_PATHS } = require('../shared/admin-page-paths');

/**
 * Build the HTTP/upgrade transport for one server runtime.
 * Domain state stays behind the explicitly supplied callbacks.
 */
function createHttpServer(options = {}) {
  const componentPreviews = createComponentPreviewSessions({ getOwner: options.getPreviewOwner });
  const {
    host,
    startPort,
    dataDir,
    getPhase,
    getStartedPort,
    isLicenseAuthorized,
    inflightTracker,
    createApiContext,
    getSettings,
    servePageOrAsset,
    getWebSocketContext,
    getWebSocketHub,
  } = options;

  const serviceUnavailable = (res) => {
    httpUtils.sendJson(res, 503, {
      ok: false,
      error: 'Service is starting or shutting down.',
    });
  };

  const rejectUpgrade = (socket, status) => {
    socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`, () => socket.destroy());
  };

  const server = http.createServer(async (req, res) => {
    let requestPath = '[invalid-url]';
    try {
      const phase = getPhase();
      const requestUrl = new URL(req.url, `http://${req.headers.host || `${host}:${startPort}`}`);
      requestPath = requestUrl.pathname;

      const baseUrl = `http://${host}:${getStartedPort() || startPort}`;
      if (!httpUtils.validateRequestHost(req, baseUrl)) {
        httpUtils.sendJson(res, 400, {
          ok: false,
          error: 'Invalid Host header.',
        });
        return;
      }

      if (requestUrl.pathname === '/api/health' && phase !== 'ready') {
        httpUtils.sendJson(res, 200, {
          ok: true,
          data: {
            serviceId: SERVICE_ID,
            phase,
          },
        });
        return;
      }

      if (phase !== 'ready') {
        serviceUnavailable(res);
        return;
      }

      if (!isLicenseAuthorized()) {
        componentPreviews.clear();
        if (ADMIN_PAGE_PATHS.includes(requestUrl.pathname)) {
          res.writeHead(302, {
            Location: '/license',
            'Cache-Control': 'no-store',
          });
          res.end();
          return;
        }
        const privateMedia = requestUrl.pathname === WOODLAND_GIFT_VIDEO ||
          [TEXT_IMAGE_PREFIX, '/component-media/', '/component-web/', '/opening-media/', '/opening-character/']
            .some(prefix => requestUrl.pathname.startsWith(prefix));
        if (privateMedia || (requestUrl.pathname.startsWith('/api/') && requestUrl.pathname !== '/api/health')) {
          if (apiRoutes.prepareLockedOpeningResponse(options.getSessionToken, req, res, requestUrl)) return;
          httpUtils.sendJson(res, 423, {
            ok: false,
            error: 'LICENSE_REQUIRED',
          });
          return;
        }
      }

      if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
        const opaqueApiRequest = req.headers.origin === 'null' && requestUrl.pathname.startsWith('/api/');
        if (!opaqueApiRequest && !httpUtils.validateOrigin(req, [baseUrl])) {
          httpUtils.sendJson(res, 403, {
            ok: false,
            error: 'Origin not allowed.',
          });
          return;
        }
      }

      if (requestUrl.pathname === '/ws') {
        httpUtils.sendJson(res, 400, {
          ok: false,
          error: 'Use a WebSocket client for /ws.',
        });
        return;
      }

      if (requestUrl.pathname.startsWith('/api/')) {
        const writes = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
        const owner = writes ? options.getRequestOwner?.() : null;
        const scope = owner?.scope;
        const epoch = owner?.epoch;
        const authorizeRequest = () => {
          if (!writes) return;
          const current = options.getRequestOwner?.();
          const statusCode = !isLicenseAuthorized() || (options.getRequestOwner && !current) ? 423
            : options.getRequestOwner && (!owner || current.scope !== scope || current.epoch !== epoch) ? 409 : 200;
          if (statusCode !== 200) throw Object.assign(new Error('账号授权已变化，请重新打开页面后重试。'), {
            code: 'REQUEST_AUTHORIZATION_CHANGED', statusCode,
          });
        };
        await inflightTracker.run(() => apiRoutes.handleApi({ ...createApiContext(), componentPreviews,
          authorizeRequest,
          getComponentPreviewStatus: () => getPhase() !== 'ready' ? 503 : isLicenseAuthorized() ? 200 : 423,
          getSceneOutputStatus: () => getPhase() !== 'ready' ? 503 : isLicenseAuthorized() ? 200 : 423,
        }, req, res, requestUrl));
        return;
      }

      if (requestUrl.pathname.startsWith(TEXT_IMAGE_PREFIX)) {
        await serveSceneTextImage(dataDir, req, res, requestUrl);
        return;
      }

      if (requestUrl.pathname.startsWith('/component-media/')) {
        await serveComponentMedia(dataDir, req, res, requestUrl);
        return;
      }

      if (requestUrl.pathname === WOODLAND_GIFT_VIDEO) {
        serveGiftFrameResource(dataDir, req, res);
        return;
      }

      if (requestUrl.pathname.startsWith('/component-web/')) {
        await serveComponentWeb(dataDir, req, res, requestUrl);
        return;
      }

      if (requestUrl.pathname.startsWith('/opening-media/')) {
        serveOpeningMedia(dataDir, req, res, requestUrl, () => {
          const settings = getSettings();
          return [settings?.openingAudioFile, settings?.openingPixelAudioFile];
        });
        return;
      }

      if (requestUrl.pathname.startsWith('/opening-character/')) {
        serveOpeningCharacter(dataDir, req, res, requestUrl, () => {
          const settings = getSettings();
          return [normalizeStoredCharacterFileName(settings?.openingCharacterFile), normalizeStoredCharacterFileName(settings?.openingPixelCharacterFile),
            normalizeStoredCharacterFileName(settings?.openingBunnyLogoFile, 'bunny'), normalizeStoredCharacterFileName(settings?.openingBunnyPetFile, 'bunny')];
        });
        return;
      }

      if (requestUrl.pathname.startsWith('/overtime-gift-images/')) {
        await serveOvertimeGiftImage(options.publicResourceDataDir || dataDir, req, res, requestUrl, options.ensureGiftImage);
        return;
      }

      await servePageOrAsset(req, res, requestUrl);
    } catch (error) {
      if (error?.code === 'SERVER_QUIESCING' || getPhase() !== 'ready') {
        if (!res.headersSent) serviceUnavailable(res);
        return;
      }
      if (error?.code === 'REQUEST_AUTHORIZATION_CHANGED') {
        if (!res.headersSent) httpUtils.sendStableError(res, error);
        return;
      }

      console.error(
        '[Server] Request error:',
        redactCredentials({
          method: req.method,
          path: requestPath,
          error: error.message,
          stack: error.stack,
        }),
      );

      if (!res.headersSent) httpUtils.sendStableError(res, error);
    }
  });

  server.on('upgrade', (req, socket, head) => {
    if (getPhase() !== 'ready') {
      rejectUpgrade(socket, '503 Service Unavailable');
      return;
    }
    const baseUrl = `http://${host}:${getStartedPort() || startPort}`;
    if (!httpUtils.validateRequestHost(req, baseUrl)) {
      rejectUpgrade(socket, '400 Bad Request');
      return;
    }
    let requestUrl;
    try {
      requestUrl = new URL(req.url, `http://${req.headers.host || `${host}:${startPort}`}`);
    } catch (_) {
      rejectUpgrade(socket, '400 Bad Request');
      return;
    }
    if (requestUrl.pathname !== '/ws') {
      socket.destroy();
      return;
    }
    if (!isLicenseAuthorized()) {
      rejectUpgrade(socket, '423 Locked');
      return;
    }
    getWebSocketHub().handleUpgrade(getWebSocketContext(baseUrl), req, socket, head);
  });

  server.on('close', () => componentPreviews.clear());
  server.visitAssetReferences = componentPreviews.visitAssetReferences;

  return server;
}

module.exports = { createHttpServer };
