// 编写人：Aurora
// 设置域路由：解析请求并返回应用操作结果。
'use strict';

const { sendJson } = require('../http-utils');
const { applySettingsPatch } = require('../settings-service');

const prefixes = ['/api/settings'];
const routes = {
  'GET /api/settings/account-avatar-uploads'(context, request, res) {
    sendJson(res, 200, { ok: true, data: { uploads: context.settings.listAccountAvatarUploads() } });
  },
  async 'POST /api/settings'(context, request, res) {
    const body = await request.body();
    const result = await applySettingsPatch({
      settings: context.settings,
      weSing: context.weSing,
      bilibili: context.bilibili,
      broadcastSnapshot: context.broadcastSnapshot,
      cloudSync: context.cloudSync,
      authorize: request.authorize,
      updateEdit: request.req?.headers?.['x-lira-update-edit'],
    }, body, body?.base);
    if (result.error) {
      sendJson(res, result.statusCode || 400, { ok: false, error: result.error,
        ...(result.code ? { code: result.code, data: context.system.getState() } : {}) });
      return;
    }
    const minimal = request.query?.get('return') === 'minimal';
    sendJson(res, 200, minimal ? { ok: true } : { ok: true, data: context.system.getState() });
  },
};

module.exports = { prefixes, routes };
