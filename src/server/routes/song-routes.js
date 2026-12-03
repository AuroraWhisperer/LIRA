// 编写人：Aurora
// 歌库域路由：查询、分类、导入导出模板和增删改。
'use strict';

const { sendJson, sendCsv, sendBuffer } = require('../http-utils');
const { buildSongsCsv, buildSongsWorkbook, parseSongsFromXlsx } = require('../../music/song-file-codec');
const { XLSX_LIMITS } = require('../../shared/xlsx-codec');

const XLSX_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
// Budget for base64 plus the exported ZIP headers, JSON envelope and preview token.
const SONG_UPDATE_BODY_BYTES = 4 * Math.ceil(XLSX_LIMITS.totalBytes / 3) + 1024 * 1024;
const prefixes = ['/api/songs', '/api/categories'];

async function readUpdateInput(request) {
  const body = await request.body(SONG_UPDATE_BODY_BYTES);
  if (
    !body ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    (body.base64 !== undefined && (typeof body.base64 !== 'string' || body.rows !== undefined))
  ) {
    throw Object.assign(new Error('请提供歌曲行对象或一个 Excel 文件。'), {
      statusCode: 400,
      code: 'SONG_IMPORT_INPUT_INVALID',
    });
  }
  let rows = body.rows;
  if (body.base64 !== undefined) {
    try {
      rows = parseSongsFromXlsx(Buffer.from(String(body.base64), 'base64'), {
        preserveMissing: true,
      });
    } catch (error) {
      throw Object.assign(error, {
        statusCode: 400,
        code: 'SONG_IMPORT_INPUT_INVALID',
      });
    }
  }
  return {
    rows,
    allowEmptyClear: body.allowEmptyClear,
    replaceAll: body.replaceAll,
    previewToken: body.previewToken,
  };
}

function sendImportError(res, error) {
  if (error.code === 'REQUEST_BODY_TOO_LARGE' || error.code === 'REQUEST_AUTHORIZATION_CHANGED') throw error;
  sendJson(res, error.statusCode || 500, {
    ok: false,
    error: error.statusCode ? error.code : 'SONG_IMPORT_FAILED',
    message: error.statusCode ? error.message : '无法确认本次操作的结果，请刷新并核对歌库后重新预览。',
  });
}

const routes = {
  'GET /api/categories'(context, request, res) {
    sendJson(res, 200, { ok: true, data: context.songs.listCategories() });
  },

  'GET /api/songs'(context, request, res) {
    const tags = request.query.getAll('tag');
    sendJson(res, 200, {
      ok: true,
      data: context.songs.list({
        query: request.query.get('query') || '',
        categories: request.query.getAll('category'),
        language: request.query.get('language') || '',
        artist: request.query.get('artist') || '',
        tags: tags.length ? tags : request.query.get('tags') || '',
        enabledOnly: request.query.get('enabledOnly') === 'true',
      }),
    });
  },

  'GET /api/songs/template.csv'(context, request, res) {
    sendCsv(res, 'song-import-template.csv', `\uFEFF${buildSongsCsv([], { template: true })}\n`);
  },

  'GET /api/songs/template.xlsx'(context, request, res) {
    sendBuffer(res, 200, XLSX_CONTENT_TYPE, 'song-import-template.xlsx', buildSongsWorkbook([], { template: true }));
  },

  'GET /api/songs/export.csv'(context, request, res) {
    sendCsv(res, 'songs-export.csv', `\uFEFF${buildSongsCsv(context.songs.list({}))}\n`);
  },

  'GET /api/songs/export.xlsx'(context, request, res) {
    sendBuffer(res, 200, XLSX_CONTENT_TYPE, 'songs-export.xlsx', buildSongsWorkbook(context.songs.list({})));
  },

  async 'POST /api/songs/save'(context, request, res) {
    let result;
    try {
      result = context.songs.save(await request.body());
    } catch (error) {
      if (error.code !== 'SONG_IMPORT_LIMIT_EXCEEDED') throw error;
      sendImportError(res, error);
      return;
    }
    context.broadcastSnapshot('songs:save');
    context.cloudSync.request('songs');
    sendJson(res, 200, { ok: true, data: result });
  },

  async 'POST /api/songs/delete'(context, request, res) {
    const id = Number((await request.body()).id);
    context.songs.delete(id);
    context.broadcastSnapshot('songs:delete');
    context.cloudSync.request('songs');
    sendJson(res, 200, { ok: true, data: { id } });
  },

  async 'POST /api/songs/toggle'(context, request, res) {
    const id = Number((await request.body()).id);
    const result = context.songs.toggle(id);
    if (!result.ok) {
      sendJson(res, 404, { ok: false, error: 'Song not found.' });
      return;
    }
    context.broadcastSnapshot('songs:toggle');
    context.cloudSync.request('songs');
    sendJson(res, 200, { ok: true, data: { id } });
  },

  async 'POST /api/songs/import'(context, request, res) {
    const body = await request.body();
    let result;
    try {
      result = context.songs.import(Array.isArray(body.rows) ? body.rows : []);
    } catch (error) {
      if (error.code !== 'SONG_IMPORT_LIMIT_EXCEEDED') throw error;
      sendImportError(res, error);
      return;
    }
    context.broadcastSnapshot('songs:import');
    context.cloudSync.request('songs');
    sendJson(res, 200, { ok: true, data: result });
  },

  async 'POST /api/songs/import-xlsx'(context, request, res) {
    const body = await request.body();
    const buffer = Buffer.from(String(body.base64 || ''), 'base64');
    let result;
    try {
      result = context.songs.import(parseSongsFromXlsx(buffer));
    } catch (error) {
      if (error.code !== 'SONG_IMPORT_LIMIT_EXCEEDED') throw error;
      sendImportError(res, error);
      return;
    }
    context.broadcastSnapshot('songs:import-xlsx');
    context.cloudSync.request('songs');
    sendJson(res, 200, { ok: true, data: result });
  },

  async 'POST /api/songs/import-preview'(context, request, res) {
    try {
      const result = context.songs.previewImport(await readUpdateInput(request));
      sendJson(res, 200, { ok: true, data: result });
    } catch (error) {
      sendImportError(res, error);
    }
  },

  async 'POST /api/songs/import-apply'(context, request, res) {
    try {
      const result = context.songs.applyImport(await readUpdateInput(request));
      context.broadcastSnapshot('songs:import');
      context.cloudSync.request('songs');
      sendJson(res, 200, { ok: true, data: result });
    } catch (error) {
      sendImportError(res, error);
    }
  },
};

module.exports = { prefixes, routes };
