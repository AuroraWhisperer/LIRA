'use strict';

const { createPublicError } = require('../../shared/public-error');
const { getLikedTracksSession } = require('./liked-tracks-session');
const { accountChanged, invalidResponse, loginRequired } = require('./kugou-home-client');
const { homePlaylist, homeTrack, publicPlaylistId } = require('./kugou-home-mappers');

const CLOUD = 'cloudlist.service.kugou.com';
const DIRECTORY_PAGE_SIZE = 30;
const TRACK_PAGE_SIZE = 100;
const MAX_CATALOG_ITEMS = 5000;
const MAX_DIRECTORY_PAGES = Math.ceil(MAX_CATALOG_ITEMS / DIRECTORY_PAGE_SIZE);
const MAX_LIKED_OFFSET = 200000;

function trackLimit(value) {
  return Math.max(1, Math.min(MAX_CATALOG_ITEMS, Math.trunc(value) || 100));
}

function totalCount(value) {
  if (value == null) return null;
  if (!['string', 'number'].includes(typeof value) || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw invalidResponse();
  }
  return Number(value);
}

function requireAccount(scope) {
  if (!scope.userid) throw loginRequired();
}

function directoryType(row, userid) {
  const creator = String(row.list_create_userid || '');
  if (row.type == null) return /^[1-9]\d*$/.test(creator) ? Number(creator !== userid) : null;
  if (String(row.type) === '1') return 1;
  if (String(row.type) === '0' && (!creator || creator === '0' || creator === userid)) return 0;
  return null;
}

function rememberPage(seen, offset, rows) {
  if (!seen || !rows.length) return;
  const ids = rows.map(row => row?.fileid || row?.hash);
  if (!ids.some(Boolean)) return;
  const signature = JSON.stringify(ids);
  if (seen.has(signature) && seen.get(signature) !== offset) throw invalidResponse();
  seen.set(signature, offset);
}

function createHomeLibrary(client, readProfileDirectory) {
  async function* directory(scope) {
    requireAccount(scope);
    const { userid, token } = scope;
    const seen = new Set();
    let size = DIRECTORY_PAGE_SIZE;
    let total = null;
    let scanned = 0;
    for (let page = 1; page <= MAX_DIRECTORY_PAGES; page++) {
      const data = await client.request(scope, '/v7/get_all_list', {
        router: CLOUD, query: { plat: 1 }, body: { userid, token, total_ver: 0, type: 2, page, pagesize: size },
      });
      if (!Array.isArray(data?.info) || data.info.length > size) throw invalidResponse();
      if (data.userid != null && String(data.userid) !== userid) throw accountChanged();
      const reported = totalCount(data.total);
      if (reported !== null && total !== null && reported !== total) throw invalidResponse();
      total = reported ?? total;
      scanned += data.info.length;
      if (total !== null && scanned > total) throw invalidResponse();
      const more = total === null ? data.info.length === size : scanned < total;
      if (more && data.info.length < size) {
        if (page !== 1 || !data.info.length) throw invalidResponse();
        size = data.info.length;
      }
      const previous = seen.size;
      for (const row of data.info) {
        if (!row || !/^[1-9]\d*$/.test(row.listid)) continue;
        const key = `${row.type}:${row.listid}`;
        if (!seen.has(key)) {
          seen.add(key);
          yield row;
        }
      }
      if (data.info.length && seen.size === previous) throw invalidResponse();
      if (!more) return;
    }
    throw createPublicError('酷狗音乐歌单目录超过单次读取上限。', 502);
  }

  async function playlists(scope, type, limit) {
    const items = [];
    const max = trackLimit(limit);
    for await (const row of directory(scope)) {
      // KuGou shows the system default collection (is_def=1) under the user's created playlists.
      if (directoryType(row, scope.userid) !== type || Number(row.is_def) > (type === 0 ? 1 : 0) || (type === 1 && row.authors)) continue;
      // Collected lists point at the original publication. Private lists use the account's own cloud row.
      const original = type === 1 && publicPlaylistId(row.list_create_gid);
      const item = homePlaylist(row, original || `cloud:${scope.userid}:${type}:${row.listid}`);
      if (item) items.push(item);
      if (items.length >= max) break;
    }
    await client.assertCurrent(scope);
    return items;
  }

  async function profileDirectory(scope) {
    requireAccount(scope);
    await client.assertCurrent(scope);
    try {
      return await readProfileDirectory(scope.userid);
    } finally {
      await client.assertCurrent(scope);
    }
  }

  function webSessionRejected(error) {
    return error.kugouCode === 20017 || error.kugouCode === 20018;
  }

  async function getCreatedPlaylistPage({ limit } = {}) {
    const scope = await client.session();
    try {
      return { playlists: await playlists(scope, 0, limit) };
    } catch (error) {
      if (!webSessionRejected(error)) throw error;
    }
    const rows = await profileDirectory(scope);
    const created = rows.filter(row => row.def === 0 || row.def === 1).slice(0, trackLimit(limit));
    return {
      libraryScope: 'public-profile',
      playlists: created.map(row => homePlaylist({
        name: row.title, play_count: row.playCount, pic: row.coverUrl, list_create_userid: scope.userid,
      }, `profile:${scope.userid}:${row.id}`)),
    };
  }

  async function findLiked(scope) {
    try {
      for await (const row of directory(scope)) {
        if (directoryType(row, scope.userid) === 0 && Number(row.is_def) === 2) return { listid: String(row.listid), type: 0 };
      }
      throw createPublicError('酷狗音乐未返回此账号的系统「我喜欢」歌单。', 404);
    } catch (error) {
      if (!webSessionRejected(error)) throw error;
    }
    const likes = (await profileDirectory(scope)).filter(row => row.def === 2);
    if (likes.length > 1) throw invalidResponse();
    // KuGou omits empty and hidden hearts from its public profile. The drawer labels this scope.
    return likes.length ? { publicId: likes[0].id, profileDef: 2 } : null;
  }

  async function trackPage(scope, list, offset, size) {
    let data, rows;
    let start = offset;
    if (list.publicId) {
      const publicScope = list.profileDef == null ? scope : client.publicScope(scope);
      data = await client.request(publicScope, '/pubsongs/v2/get_other_list_file_nofilt', {
        method: 'GET', query: {
          global_collection_id: list.publicId, begin_idx: offset, pagesize: size,
          area_code: 1, plat: 1, type: 1, mode: 1, personal_switch: 1,
        },
      });
      if (list.profileDef != null) {
        const info = data?.list_info;
        if (info?.global_collection_id !== list.publicId || String(info.list_create_userid) !== scope.userid ||
            String(info.is_def) !== String(list.profileDef)) throw invalidResponse();
        if (String(info.is_pri) !== '0') throw createPublicError('此酷狗歌单未公开。', 403);
      }
      rows = data?.songs;
      if (data?.begin_idx != null && Number(data.begin_idx) !== offset) throw invalidResponse();
      if (data?.list_info?.global_collection_id && data.list_info.global_collection_id !== list.publicId) throw invalidResponse();
    } else {
      start = offset - (offset % size);
      const page = start / size + 1;
      data = await client.request(scope, '/v4/get_list_all_file_v3', {
        router: CLOUD, body: {
          listid: list.listid, type: list.type, userid: scope.userid, token: scope.token,
          page, pagesize: size, area_code: 1, allplatform: 1, show_cover: 1,
        },
      });
      rows = data?.info ?? data?.songs;
      if (data?.page != null && Number(data.page) !== page) throw invalidResponse();
      if (data?.userid != null && String(data.userid) !== scope.userid) throw accountChanged();
    }
    const total = totalCount(data?.total ?? data?.count ?? data?.list_info?.count);
    // Empty cloud collections return info: null instead of an empty array.
    if (!list.publicId && start === 0 && total === 0 && rows == null) rows = [];
    if (!Array.isArray(rows) || rows.length > size) throw invalidResponse();
    const end = start + rows.length;
    if (total !== null && rows.length && end > total) throw invalidResponse();
    // Some cloud responses cap page 1 without returning pagesize. Retain its effective size for page 2.
    const capped = !list.publicId && start === 0 && rows.length > 0 && rows.length < size &&
      (total === null || end < total);
    const pageSize = capped ? rows.length : size;
    if (capped && offset >= end) return trackPage(scope, list, offset, pageSize);
    const more = total === null ? rows.length === pageSize : end < total;
    if (more && (!rows.length || (!list.publicId && rows.length < pageSize))) throw invalidResponse();
    return { raw: rows.slice(offset - start), nextOffset: more ? end : null, pageSize };
  }

  async function getPlaylistTracks(id, { limit } = {}) {
    const scope = await client.session();
    const cloud = /^cloud:(\d+):([01]):([1-9]\d*)$/.exec(id);
    const profile = /^profile:(\d+):(collection_[a-z0-9_]{1,160})$/i.exec(id);
    let list;
    if (profile) {
      requireAccount(scope);
      if (scope.userid !== profile[1]) throw accountChanged();
      const rows = await profileDirectory(scope);
      const row = rows.find(item => item.id === profile[2] && (item.def === 0 || item.def === 1));
      if (!row) throw createPublicError('该歌单已从酷狗公开主页移除。', 403);
      list = { publicId: row.id, profileDef: row.def };
    } else if (cloud) {
      requireAccount(scope);
      if (scope.userid !== cloud[1]) throw accountChanged();
      list = { listid: cloud[3], type: Number(cloud[2]) };
    } else {
      list = { publicId: publicPlaylistId(id) };
      if (!list.publicId) throw createPublicError('酷狗音乐歌单 ID 无效。', 400);
    }
    const max = trackLimit(limit);
    let size = Math.min(TRACK_PAGE_SIZE, max);
    const tracks = [];
    const seenPages = new Map();
    let offset = 0;
    do {
      const { raw, nextOffset, pageSize } = await trackPage(scope, list, offset, list.publicId ? Math.min(size, max - offset) : size);
      rememberPage(seenPages, offset, raw);
      tracks.push(...raw.slice(0, max - offset).map(homeTrack).filter(Boolean));
      offset = nextOffset;
      size = pageSize;
    } while (offset !== null && offset < max);
    return tracks;
  }

  async function getLikedTrackPage({ limit, offset = 0, loadingSession } = {}) {
    const scope = await client.session();
    const cached = getLikedTracksSession(library, loadingSession, String(scope.revision));
    requireAccount(scope);
    const position = Math.max(0, Math.trunc(offset) || 0);
    if (position > MAX_LIKED_OFFSET) throw createPublicError('酷狗音乐收藏分页超出读取范围。', 400);
    if (cached && position > 0 && !cached.playlist) throw accountChanged();
    const lookup = cached ? (cached.playlist ||= findLiked(scope)) : findLiked(scope);
    let list;
    try { list = await lookup; } catch (error) {
      if (cached?.playlist === lookup) delete cached.playlist;
      throw error;
    }
    if (!list) return { tracks: [], nextOffset: null, libraryScope: 'public-profile' };
    const size = Math.min(cached?.pageSize ?? TRACK_PAGE_SIZE, trackLimit(limit));
    const { raw, nextOffset, pageSize } = await trackPage(scope, list, position, size);
    if (nextOffset > MAX_LIKED_OFFSET) throw createPublicError('酷狗音乐收藏列表超过读取上限。', 502);
    if (cached) {
      if (pageSize < size) cached.pageSize = pageSize;
      rememberPage(cached.pages ||= new Map(), position, raw);
    }
    return { tracks: raw.map(homeTrack).filter(Boolean), nextOffset, ...(list.profileDef === 2 && { libraryScope: 'public-profile' }) };
  }

  const library = {
    getPlaylistTracks, getLikedTrackPage,
    getLikedTracks: async options => (await getLikedTrackPage(options)).tracks,
    getCreatedPlaylistPage,
    getCreatedPlaylists: async options => (await getCreatedPlaylistPage(options)).playlists,
    getCollectedPlaylists: async ({ limit } = {}) => playlists(await client.session(), 1, limit),
  };
  return library;
}

module.exports = { createHomeLibrary };
