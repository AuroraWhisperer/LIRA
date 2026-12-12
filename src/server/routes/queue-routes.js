// 编写人：Aurora
// 播放队列域路由：主播手动点歌和队列操作。
'use strict';

const { sendJson } = require('../http-utils');
const { isQueueRequestRejection } = require('../../music/queue-service');

const prefixes = ['/api/queue/'];

const routes = {
  'GET /api/queue/song-statistics'(context, request, res) {
    const filters = Object.fromEntries(request.query);
    filters.method = request.query.getAll('method');
    filters.library = request.query.getAll('library');
    filters.channel = request.query.getAll('channel');
    sendJson(res, 200, { ok: true, data: context.queue.getSongStatistics(filters) });
  },

  async 'POST /api/queue/song-statistics/delete'(context, request, res) {
    const { stableIds } = await request.body(32 * 1024);
    const deleted = context.queue.deleteSongStatistics(stableIds);
    sendJson(res, 200, { ok: true, data: { deleted } });
  },

  async 'POST /api/queue/random'(context, request, res) {
    let result;
    try {
      result = await context.queue.requestRandom({ authorize: request.authorize });
    } catch (error) {
      if (!isQueueRequestRejection(error)) throw error;
      sendJson(res, 400, { ok: false, error: error.message, code: error.code });
      return;
    }
    if (!result.accepted) {
      if (result.command?.type === 'random') context.broadcastSnapshot('queue:request-result');
      sendJson(res, 400, { ok: false, error: result.reason, ...(result.code ? { code: result.code } : {}) });
      return;
    }
    context.broadcastSnapshot('queue:add');
    sendJson(res, 200, { ok: true, data: result.queueItem });
  },

  async 'POST /api/queue/add'(context, request, res) {
    const body = await request.body();
    let item;
    try {
      item = context.queue.add({
        songId: body.songId,
        songName: body.songName,
        artist: body.artist,
        categoryName: body.categoryName,
        requesterName: body.requesterName || '主播',
        requesterUid: body.requesterUid || 'admin',
        requesterGuardLevel: body.requesterGuardLevel,
        requesterMedalName: body.requesterMedalName,
        requesterMedalLevel: body.requesterMedalLevel,
        source: body.source || 'admin',
        requestMethod: 'manual',
        isSc: false,
        isHost: true,
        message: body.message || '',
      });
    } catch (error) {
      if (!isQueueRequestRejection(error)) throw error;
      context.queue.recordRequestResult({ accepted: false, requesterName: body.requesterName || '主播',
        songName: body.songName, reason: error.message });
      context.broadcastSnapshot('queue:request-result');
      sendJson(res, 400, { ok: false, error: error.message, code: error.code });
      return;
    }
    context.queue.recordRequestResult({ accepted: true, requesterName: item.requester_name, songName: item.song_name });
    context.broadcastSnapshot('queue:add');
    sendJson(res, 200, { ok: true, data: item });
  },

  async 'POST /api/queue/action'(context, request, res) {
    const body = await request.body();
    let result;
    try {
      result = context.queue.handleAction(body.action, body.id);
    } catch (error) {
      if (error.code !== 'QUEUE_LIVE_ITEM_NOT_FOUND') throw error;
      sendJson(res, 409, { ok: false, error: error.message, code: error.code });
      return;
    }
    context.broadcastSnapshot(`queue:${body.action}`);
    sendJson(res, 200, { ok: true, data: result });
  },
};

module.exports = { prefixes, routes };
