'use strict';

const { createPublicError } = require('../../shared/public-error');
const { readResponseText } = require('../../shared/response-body');
const { homePlaylist, publicPlaylistId } = require('./kugou-home-mappers');

const PROFILE_TAB = 'https://fanxing.kugou.com/UServices/UserService/UserService/getMyUserPageTabInfo/';
const SERVICE = 'https://fx.service.kugou.com';
const PAGE_SIZE = 30;
const MAX_ITEMS = 5000;
const MAX_PAGES = Math.ceil(MAX_ITEMS / PAGE_SIZE);
const invalidResponse = () => createPublicError('酷狗公开主页返回的目录数据无效。', 502);
const accessDenied = () => createPublicError('酷狗未向访客开放此主页或歌单目录。', 403);
const overLimit = () => createPublicError('酷狗公开歌单目录超过单次读取上限。', 502);

function isAccountId(value) {
  return (typeof value === 'string' || typeof value === 'number') && /^[1-9]\d*$/.test(value) &&
    Number.isSafeInteger(Number(value));
}

function unsignedInteger(value) {
  if ((typeof value !== 'string' && typeof value !== 'number') || !/^\d+$/.test(value) ||
      !Number.isSafeInteger(Number(value))) throw invalidResponse();
  return Number(value);
}

async function getJson(fetchImpl, endpoint, query) {
  const url = new URL(endpoint);
  url.search = new URLSearchParams(query).toString();
  try {
    const response = await fetchImpl(url, {
      method: 'GET', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(8000),
    });
    const challenge = response.headers?.get?.('ssa-code') != null;
    if (challenge || !response.ok) {
      await response.body?.cancel();
      if (challenge || [401, 403].includes(response.status)) throw accessDenied();
      throw createPublicError(`酷狗公开主页请求失败（HTTP ${response.status}）。`, 502);
    }
    return JSON.parse(await readResponseText(response, 4 * 1024 * 1024, invalidResponse));
  } catch (error) {
    if (error.publicMessage) throw error;
    throw createPublicError('无法读取酷狗公开主页的响应。', 502);
  }
}

function serviceData(reply) {
  if ([10002, 10006, 10007].includes(reply?.code)) throw accessDenied();
  if (reply?.code !== 0) throw invalidResponse();
  return reply.data;
}

async function requireVisitorAccess(fetchImpl, query) {
  const access = serviceData(await getJson(fetchImpl, `${SERVICE}/fxservice/userspace/checkCanAcess`, query));
  if (access === false) throw accessDenied();
  if (access !== true) throw invalidResponse();
}

async function checkProfileAccess(userid, fetchImpl) {
  const tab = await getJson(fetchImpl, PROFILE_TAB, { args: `[${userid}]` });
  // getNav supplies live-room navigation. Music-only shares use the music ID as their uid.
  let uid = userid;
  if (tab?.status === 1 && isAccountId(tab.data?.userId)) {
    uid = String(tab.data.userId);
  } else if (tab?.status !== 0 || tab.errorcode !== '参数验证 —— 0 不是合法的正整数') {
    throw invalidResponse();
  }

  if (uid !== userid) {
    // The Fanxing archive checks the music account before linking to the separate uid.
    await requireVisitorAccess(fetchImpl, { kgId: userid, userKgId: 0 });
  }
  await requireVisitorAccess(fetchImpl, { kgId: uid, userKgId: '', _: Date.now() });

  const state = serviceData(await getJson(fetchImpl, `${SERVICE}/mfx-user/cdn/user/getUserStatus`, { kugouId: userid }));
  if (state?.accountStatus === 1 || state?.roomStatus === 1) throw accessDenied();
  if (state?.accountStatus !== 0 || state?.roomStatus !== 0) throw invalidResponse();
}

function ownedPlaylist(row, userid) {
  const id = publicPlaylistId(row?.globalCollectionId);
  if (row?.visible !== false || row.listCreateGid !== id || !isAccountId(row.listCreateUserId) ||
      String(row.listCreateUserId) !== userid ||
      /^collection_3_(\d+)_\d+_\d+$/.exec(id)?.[1] !== userid) return null;
  if (typeof row.name !== 'string' || !row.name.trim()) throw invalidResponse();
  const def = unsignedInteger(row.def);
  const { coverUrl, playCount } = homePlaylist({ name: row.name, pic: row.pic, play_count: row.playNum }, id);
  return { id, def, title: row.name, coverUrl, playCount };
}

/** Return the music account's own playlists visible to an anonymous profile visitor, in display order. */
async function readKugouProfileDirectory(userid, fetchImpl = fetch) {
  if (!isAccountId(userid)) throw createPublicError('酷狗音乐账号 ID 无效。', 400);
  const kid = String(userid);
  await checkProfileAccess(kid, fetchImpl);

  const playlists = [];
  const seen = new Set();
  let size = PAGE_SIZE;
  let total;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const data = serviceData(await getJson(fetchImpl, `${SERVICE}/fx/songsheet/link/works/list`, {
      appid: 1010, page, pageSize: size, kugouId: kid,
    }));
    if (!Array.isArray(data?.list) || data.list.length > size) throw invalidResponse();
    const reported = unsignedInteger(data.total);
    if (reported > MAX_ITEMS) throw overLimit();
    if (total !== undefined && total !== reported) throw invalidResponse();
    total = reported;
    for (const row of data.list) {
      const id = row?.globalCollectionId;
      if (typeof id !== 'string' || !id || seen.has(id)) throw invalidResponse();
      seen.add(id);
      const playlist = ownedPlaylist(row, kid);
      if (playlist) playlists.push(playlist);
    }
    if (seen.size > total) throw invalidResponse();
    if (seen.size === total) return playlists;
    if (data.list.length < size) {
      if (page !== 1 || data.list.length === 0) throw invalidResponse();
      size = data.list.length;
      if (size * MAX_PAGES < total) throw overLimit();
    }
  }
  throw overLimit();
}

module.exports = { readKugouProfileDirectory };
