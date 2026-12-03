// 编写人：Aurora
// HTTP API 前缀分发。业务状态留在 server.js，通过 context 注入，本模块保持无状态。
'use strict';

const { readJsonBody, sendJson } = require('./http-utils');
const { resolveRequestPrincipal, isOverlayRequestAllowed, isOverlayRoute } = require('./access-policy');
const { handleOverlayApi } = require('./overlay-http');
const { handleSceneOutput, publicRoutes: scenePublicRoutes } = require('./routes/scene-routes');
const { handleComponentPreview } = require('./routes/component-preview-routes');
const textMediaRoutes = require('./routes/scene-text-media-routes');
const componentStyleRoutes = require('./routes/component-style-routes');
const openingPreviewRoutes = require('./routes/opening-preview-routes');
const sceneAppearanceRoutes = require('./routes/scene-appearance-routes');

// 按前缀顺序匹配；每个模块只关心自己领域的路由表
const ROUTE_MODULES = [
  sceneAppearanceRoutes,
  openingPreviewRoutes,
  componentStyleRoutes,
  textMediaRoutes,
  require('./routes/component-preview-routes'),
  require('./routes/scene-routes'),
  require('./routes/danmaku-display-routes'),
  require('./routes/system-routes'),
  require('./routes/settings-routes'),
  require('./routes/clock-routes'),
  require('./routes/world-clock-routes'),
  require('./routes/opening-routes'),
  require('./routes/now-playing-routes'),
  require('./routes/wesing-routes'),
  require('./routes/music-routes'),
  require('./routes/playback-routes'),
  require('./routes/theme-routes'),
  require('./routes/song-routes'),
  require('./routes/queue-routes'),
  require('./routes/superchat-routes'),
  require('./routes/gift-routes'),
  require('./routes/overtime-routes'),
  require('./routes/data-routes'),
  require('./routes/ai-routes'),
  require('./routes/game-routes'),
  require('./routes/interaction-routes'),
  require('./routes/dynamic-lottery-routes'),
  require('./routes/bilibili-routes'),
];

function findRoute(pathName, method) {
  let pathExists = false;
  for (const routeModule of ROUTE_MODULES) {
    if (!routeModule.prefixes.some((prefix) => pathName.startsWith(prefix))) continue;
    const handler = routeModule.routes[`${method} ${pathName}`];
    if (handler) return { handler };
    // 路径存在但方法不匹配时要回 405，而不是 404
    pathExists = pathExists || Object.keys(routeModule.routes).some((key) => key.endsWith(` ${pathName}`));
  }
  return { pathExists };
}

// body 只在路由真正需要时读取一次，避免 GET 请求也等待请求体
function createBodyReader(req, maxBodyBytes, authorize) {
  let pending = null;
  return (routeLimit = 16 * 1024 * 1024) => {
    if (!pending) pending = readJsonBody(req, Math.min(maxBodyBytes ?? routeLimit, routeLimit)).then((body) => {
      authorize();
      return body || {};
    });
    return pending;
  };
}

function applyOverlayCors(req, res, requestedMethod) {
  res.setHeader('Access-Control-Allow-Origin', 'null');
  res.setHeader('Vary', 'Origin');
  if (req.method !== 'OPTIONS') return false;
  const headers = String(req.headers['access-control-request-headers'] || '')
    .toLowerCase().split(',').map(value => value.trim()).filter(Boolean);
  if (headers.some(value => !['authorization', 'content-type'].includes(value))) {
    sendJson(res, 403, { ok: false, error: 'Request headers not allowed.' });
  } else {
    res.writeHead(204, {
      'Access-Control-Allow-Methods': requestedMethod,
      'Access-Control-Allow-Headers': 'Authorization, Content-Type',
      'Access-Control-Max-Age': '600',
    });
    res.end();
  }
  return true;
}

// A sandboxed opening source can read the lock status even if it missed the socket shutdown.
function prepareLockedOpeningResponse(getSessionToken, req, res, requestUrl) {
  if (req.headers.origin !== 'null' || requestUrl.pathname !== '/api/opening/config') return false;
  const principal = resolveRequestPrincipal({ sessionToken: getSessionToken?.() }, req, requestUrl);
  if (principal && principal.scope !== 'opening') return false;
  if (req.method === 'OPTIONS' && req.headers['access-control-request-method'] === 'GET') {
    return applyOverlayCors(req, res, 'GET');
  }
  if (req.method === 'GET' && principal?.scope === 'opening') applyOverlayCors(req, res, 'GET');
  return false;
}

async function handleApi(context, req, res, requestUrl) {
  const method = req.method || 'GET';
  const pathName = requestUrl.pathname;
  if (pathName === '/api/component-preview') return handleComponentPreview(context, req, res, requestUrl);
  if (pathName === '/api/component-preview/appearance') return sceneAppearanceRoutes.handleCanvasAppearance(context, req, res, requestUrl);
  if (pathName.startsWith('/api/component-preview/opening/')) return openingPreviewRoutes.handleCanvasOpening(context, req, res, requestUrl);
  if (pathName.startsWith('/api/component-preview/styles/')) return componentStyleRoutes.handleStyles(context, req, res, requestUrl, true);
  if (['/api/component-preview/text-image', '/api/component-preview/text-gifts'].includes(pathName)) {
    return textMediaRoutes.handleCanvasTextMedia(context, req, res, requestUrl);
  }
  const sceneOutputRoute = scenePublicRoutes[`${method} ${pathName}`];
  if (sceneOutputRoute) return sceneOutputRoute(context, req, res, requestUrl);
  if (['/api/scene/output', '/api/scene/events'].includes(pathName)) return handleSceneOutput(context, req, res, requestUrl);
  const principal = resolveRequestPrincipal(context, req, requestUrl);
  const origin = req.headers?.origin;
  if (origin === 'null') {
    // Opaque origin is not an identity. Preflight exposes no data; every actual
    // operation below still requires a verified, matching page capability.
    const requestedMethod = method === 'OPTIONS' ? req.headers['access-control-request-method'] : method;
    if (!isOverlayRoute(requestedMethod, pathName) || principal?.type === 'admin') {
      return sendJson(res, 403, { ok: false, error: 'Origin not allowed.' });
    }
    if (applyOverlayCors(req, res, requestedMethod)) return;
  }
  if (!(method === 'GET' && pathName === '/api/health') && !principal) {
    sendJson(res, 401, {
      ok: false,
      error: '未授权访问。请重新打开页面。',
    });
    return;
  }

  const authorize = context.authorizeRequest || (() => {});
  authorize();
  const request = {
    method,
    pathName,
    query: requestUrl.searchParams,
    req,
    authorize,
    body: createBodyReader(req, pathName.startsWith('/api/interactions/') ? 16 * 1024 : context.maxBodyBytes, authorize),
  };
  if (principal?.type === 'overlay' && pathName !== '/api/health') {
    if (!isOverlayRequestAllowed(principal.scope, method, pathName)) {
      return sendJson(res, 403, { ok: false, error: '该页面无权访问此接口。' });
    }
    return handleOverlayApi(context, principal, request, res);
  }

  const { handler, pathExists } = findRoute(pathName, method);

  if (!handler) {
    if (pathExists) {
      sendJson(res, 405, {
        ok: false,
        error: '请求方法不支持',
        details: `该接口不支持 ${method} 请求`,
      });
    } else {
      sendJson(res, 404, {
        ok: false,
        error: 'API 接口不存在',
        details: `未找到接口：${pathName}`,
      });
    }
    return;
  }

  await handler(context, request, res);
}

module.exports = { handleApi, prepareLockedOpeningResponse };
