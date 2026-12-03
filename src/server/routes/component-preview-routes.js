'use strict';

const { readJsonBody, sendJson, validateOrigin, verifyToken } = require('../http-utils');
const { MAX_PREVIEW_REQUEST_BYTES } = require('../component-preview-sessions');
const { projectOverlayResponse } = require('../overlay-projection');

function readPreviewData(read) {
  try {
    return read();
  } catch (error) {
    if (error.statusCode || error.code === 'REQUEST_AUTHORIZATION_CHANGED') throw error;
    throw Object.assign(new Error('预览数据暂时无法读取，请稍后重试。'), { statusCode: 503 });
  }
}

async function handleComponentPreview(context, req, res, url) {
  const sessions = context.componentPreviews;
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '预览接口仅支持 POST。' });
  if (req.headers.origin === 'null') return sendJson(res, 403, { ok: false, error: 'Origin not allowed.' });
  try {
    const body = await readJsonBody(req, MAX_PREVIEW_REQUEST_BYTES);
    context.authorizeRequest?.();
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return sendJson(res, 400, { ok: false, error: '预览请求无效。' });
    }
    const pending = new AbortController();
    const cancel = () => pending.abort();
    res.once('close', cancel);
    const complete = (data) => {
      res.off('close', cancel);
      const status = context.getComponentPreviewStatus?.() ?? 200;
      if (status !== 200) {
        sessions.clear();
        if (!res.destroyed) sendJson(res, status, { ok: false, error: status === 423 ? 'LICENSE_REQUIRED' : '服务正在关闭。' });
        return;
      }
      if (!res.destroyed) sendJson(res, 200, { ok: true, data });
    };
    const failed = (error) => {
      res.off('close', cancel);
      if (!res.destroyed) sendJson(res, error.statusCode || 400,
        { ok: false, error: error.statusCode ? error.message : '预览请求无效。' });
    };
    let data;
    if (['open', 'exchange', 'exchange-batch', 'revoke', 'link', 'focus'].includes(body.action)) {
      if (!verifyToken(context, req, url)) { res.off('close', cancel); return sendJson(res, 401, { ok: false, error: '请从客户端打开预览。' }); }
      data = body.action === 'revoke' ? { closed: sessions.revoke(body.id) }
        : sessions[body.action === 'exchange-batch' ? 'exchangeBatch' : body.action](body, { signal: pending.signal });
    } else if (body.action === 'read-batch') {
      data = sessions.readBatch(body, { signal: pending.signal });
    } else if (body.action === 'resolve') {
      data = sessions.resolveLink(/^Bearer ([A-Za-z0-9_-]{22}|[A-Za-z0-9_-]{43})$/.exec(req.headers.authorization || '')?.[1]);
    } else {
      const token = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization || '')?.[1];
      if (body.action === 'songlist') {
        if (!validateOrigin(req, [url.origin])) return failed(Object.assign(new Error('Origin not allowed.'), { statusCode: 403 }));
        sessions.authorizeCanvasMedia(body, token);
        data = projectOverlayResponse('songlist', '/api/songs', readPreviewData(() => context.songs.list({ enabledOnly: true })));
      } else if (body.action === 'blindbox-stats') {
        if (!validateOrigin(req, [url.origin])) return failed(Object.assign(new Error('Origin not allowed.'), { statusCode: 403 }));
        sessions.authorizeBlindboxStats(body, token);
        if (typeof body.heartOnly !== 'boolean') return failed(Object.assign(new Error('盲盒筛选无效。'), { statusCode: 400 }));
        data = projectOverlayResponse('blindbox', '/api/gifts/blind-box-stats',
          readPreviewData(() => context.gifts.getBlindBoxStats({ boxName: body.heartOnly ? '心动盲盒' : '', includeRecords: false })));
      } else {
        data = sessions.browser(body, token, { signal: pending.signal });
      }
    }
    // Only passive waits outlive the handler, so server quiescing never waits for a polling deadline.
    if (data?.then) void data.then(complete, failed);
    else complete(data);
  } catch (error) {
    if (error.code === 'REQUEST_AUTHORIZATION_CHANGED') throw error;
    sendJson(res, error.statusCode || 400, { ok: false, error: error.statusCode ? error.message : '预览请求无效。' });
  }
}

module.exports = { prefixes: ['/api/component-preview'], routes: {},
  publicRoutes: { 'POST /api/component-preview': handleComponentPreview }, handleComponentPreview };
