// 编写人：Aurora
// 系统域路由：健康检查、全局状态、运行指标和退出。
'use strict';

const { sendJson, verifyToken } = require('../http-utils');
const { CHALLENGE_HEADER, createInstanceProof } = require('../local-instance');

const prefixes = ['/api/health', '/api/state', '/api/system/'];

const routes = {
  'GET /api/health'(context, request, res) {
    const detailAllowed = context.sessionToken && verifyToken(context, request.req, { searchParams: request.query });
    const data = detailAllowed
      ? { ...context.system.getHealth(), phase: 'ready' }
      : { serviceId: 'lira', phase: 'ready' };
    const proof = createInstanceProof(
      context.sessionToken,
      request.req.headers[CHALLENGE_HEADER],
      request.req.socket.localPort,
    );
    if (proof) data.instanceProof = proof;
    sendJson(res, 200, { ok: true, data });
  },

  'GET /api/state'(context, request, res) {
    const musicEvents = request.req.headers['x-lira-snapshot'] === 'music-events-v1';
    sendJson(res, 200, { ok: true, data: context.system.getState(undefined, { musicEvents }) });
  },

  async 'GET /api/system/metrics'(context, request, res) {
    const windowMs = Number(request.query.get('windowMs') || 5000);
    sendJson(res, 200, {
      ok: true,
      data: await context.system.getMetrics(windowMs),
    });
  },

  async 'GET /api/system/hardware'(context, request, res) {
    const includeTemperatures = request.query.get('includeTemperatures') === 'true';
    sendJson(res, 200, {
      ok: true,
      data: await context.system.getHardware(includeTemperatures),
    });
  },

  async 'POST /api/system/shutdown'(context, request, res) {
    const body = await request.body();
    if (body.confirm !== true) {
      sendJson(res, 400, { ok: false, error: '缺少退出确认。' });
      return;
    }
    sendJson(res, 200, { ok: true, data: { shuttingDown: true } });
    setTimeout(() => context.system.shutdown(), 250);
  },
};

module.exports = { prefixes, routes };
