'use strict';

const { sendJson } = require('./http-utils');
const { getOverlayStateFields, projectOverlayResponse } = require('./overlay-projection');
const { getClockConfig } = require('./clock-contract');
const { getOpeningConfig } = require('./opening-service');
const { NOW_PLAYING_SETTING, readNowPlayingConfig } = require('./now-playing-settings');
const { GIFT_DISPLAY_SETTING, readGiftDisplaySettings } = require('../bilibili/gift/display-settings');
const { SHARED_SCENE_SETTING_FIELDS } = require('../../public/js/shared/scene-appearance-settings-reader.js');
const { routes: bilibiliRoutes } = require('./routes/bilibili-routes');
const { routes: danmakuDisplayRoutes } = require('./routes/danmaku-display-routes');
const { readComponentSize } = require('./routes/scene-routes');

// Called only after exact scope/method/path authorization. Domain services still
// validate moves, drawing, cursors and input sizes; this boundary limits purpose.
async function handleOverlayApi(context, principal, request, res) {
  const { method, pathName, query } = request;
  const reply = (data) =>
    sendJson(res, 200, {
      ok: true,
      data: projectOverlayResponse(principal.scope, pathName, data),
    });
  if (method === 'GET') {
    switch (pathName) {
      case '/api/component/size':
        return readComponentSize(context, principal.scope, res);
      case '/api/danmaku/display':
      case '/api/danmaku/events':
        return danmakuDisplayRoutes[`GET ${pathName}`](context, request, res);
      case '/api/interactions/session':
        return reply(context.interactions.getState());
      case '/api/state':
        return reply(context.system.getState(getOverlayStateFields(principal.scope), { includeRecentGifts: false }));
      case '/api/songs':
        return reply(context.songs.list({ enabledOnly: true, categories: query.getAll('category') }));
      case '/api/gifts/blind-box-stats':
        try {
          return reply(context.gifts.getBlindBoxStats({ boxName: query.get('boxName') || '',
            top: query.get('top') ?? -1, hideLoss: query.get('hideLoss') ?? false, includeRecords: false }));
        } catch (error) {
          if (error.code !== 'INVALID_GIFT_STATS_OPTIONS') throw error;
          return sendJson(res, 400, { ok: false, code: error.code, error: error.message });
        }
      case '/api/gifts/display-settings':
        return reply(readGiftDisplaySettings(context.settings.get([GIFT_DISPLAY_SETTING])));
      case '/api/gifts/wishes':
      case '/api/gifts/heart-box-collection':
        if (query.has('sourceId') || query.has('source_id')) {
          return sendJson(res, 400, { ok: false, error: '礼物来源不能由页面指定。' });
        }
        try {
          if (pathName === '/api/gifts/wishes') {
            const data = await context.giftWishes.getSnapshot({ includeSession: query.get('includeSession') !== '0' });
            return reply(query.get('includeAppearance') === '1'
              ? { ...data, settings: context.settings.get(Object.values(SHARED_SCENE_SETTING_FIELDS['gift-wishes'])) } : data);
          }
          return reply(await context.heartBoxCollection.getSnapshot());
        } catch (error) {
          if (['GIFT_VIEW_STALE', 'GIFT_SOURCE_UNAVAILABLE'].includes(error.code)) {
            return sendJson(res, 409, { ok: false, error: error.message, code: error.code });
          }
          throw error;
        }
      case '/api/gifts/card-profiles':
        try {
          return reply(await context.giftCards.getProfiles(query.get('viewRevision'), query.get('contentRevision')));
        } catch (error) {
          if (['GIFT_VIEW_STALE', 'GIFT_SOURCE_UNAVAILABLE'].includes(error.code)) {
            return sendJson(res, 409, { ok: false, error: error.message, code: error.code });
          }
          throw error;
        }
      case '/api/gifts/history': {
        const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date());
        try {
          return reply(
            context.gifts.getHistory({
              range: 'today',
              startDate: today,
              endDate: today,
              limit: 100,
              sortField: 'created_at',
              sortDirection: 'asc',
              cursor: query.get('cursor') || null,
              ...(query.has('viewRevision') ? { viewRevision: query.get('viewRevision') } : {}),
              ...(query.get('conditional') === '1' ? { conditional: true } : {}),
              ...(query.get('delta') === '1' ? { delta: true } : {}),
              ...(query.has('contentRevision') ? { contentRevision: query.get('contentRevision') } : {}),
            }),
          );
        } catch (error) {
          if (/^(INVALID_GIFT_|GIFT_VIEW_STALE|GIFT_SOURCE_UNAVAILABLE)/.test(error.code || '')) {
            return sendJson(res, error.code.startsWith('INVALID_') ? 400 : 409, {
              ok: false,
              error: error.message,
              code: error.code,
            });
          }
          throw error;
        }
      }
      case '/api/overtime/gifts/catalog':
        return reply(context.overtime.getGlobalGiftCatalog({
          conditional: query.get('conditional') === '1', contentRevision: query.get('contentRevision'),
        }));
      case '/api/games/session':
        return reply(context.games.getSession());
      case '/api/games/winner-profile':
        return reply(await context.games.getWinnerProfile());
      case '/api/wheel':
        return reply(context.wheel.getState());
      case '/api/clock/config':
        return reply(getClockConfig(context.settings.get()));
      case '/api/opening/config':
        return reply(getOpeningConfig(context));
      case '/api/now-playing/config':
        return reply(readNowPlayingConfig(context.settings.get([NOW_PLAYING_SETTING])));
      case '/api/bilibili/avatar':
        return bilibiliRoutes['GET /api/bilibili/avatar'](context, request, res);
      case '/api/bilibili/room/profile':
        return bilibiliRoutes['GET /api/bilibili/room/profile'](
          context, request, res, (data) => projectOverlayResponse(principal.scope, pathName, data),
        );
    }
  }
  if (method === 'POST') {
    const body = await request.body();
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return sendJson(res, 400, { ok: false, error: '请求参数无效。' });
    }
    switch (pathName) {
      case '/api/games/session':
        if (body.action === 'stop') {
          return runAction(() => context.games.stop(body.sessionId ?? null), reply, res);
        }
        if (body.action !== 'restart') return forbidden(res);
        return runAction(() => context.games.restart(body.sessionId ?? null), reply, res);
      case '/api/games/session/move': {
        // Draw-guess host controls also enter move() through value.action.
        // Overlay moves are only the existing number/coordinate inputs.
        if (!['string', 'number'].includes(typeof body.value)) return forbidden(res);
        const result = context.games.move({ value: body.value, sessionId: body.sessionId ?? null }, 'host');
        return result.accepted
          ? reply(result.session)
          : sendJson(res, 400, { ok: false, error: result.reason || '落子无效。' });
      }
      case '/api/games/session/draw': {
        if (!['append', 'undo', 'clear'].includes(body.action)) return forbidden(res);
        const result = context.games.draw({
          action: body.action,
          sessionId: body.sessionId,
          round: body.round,
          clientId: body.clientId,
          strokeId: body.strokeId,
          color: body.color,
          width: body.width,
          points: body.points,
        });
        return result.accepted
          ? reply({ revision: result.revision })
          : sendJson(res, 400, { ok: false, error: result.reason || '绘画操作无效。' });
      }
      case '/api/wheel/spin':
        return runAction(() => context.wheel.spin(), reply, res);
    }
  }
  return forbidden(res);
}

function runAction(action, reply, res) {
  try {
    return reply(action());
  } catch (error) {
    return sendJson(res, error.statusCode === 409 ? 409 : 400, { ok: false, error: '当前状态无法执行此操作。' });
  }
}

function forbidden(res) {
  return sendJson(res, 403, { ok: false, error: '该页面无权执行此操作。' });
}

module.exports = { handleOverlayApi };
