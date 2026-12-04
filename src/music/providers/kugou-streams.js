'use strict';

const { createHash } = require('node:crypto');
const { createPublicError } = require('../../shared/public-error');
const { readResponseText } = require('../../shared/response-body');
const { recordingHash } = require('./kugou-recording');

const TRACKER_PLAY_INFO = 'https://gateway.kugou.com/v5/url';
const ACCOUNT_PLAY_INFO = 'https://wwwapi.kugou.com/play/songinfo';
const STREAM_TTL_MS = 5 * 60 * 1000;
const MEDIA_HOST = /^(?:fsandroid|webfs|sharefs|fs)(?:\.[a-z0-9-]+)*\.kugou\.com$/;
const md5 = value => createHash('md5').update(value).digest('hex');

function invalidResponse() {
  return createPublicError('酷狗音乐返回的播放数据无效。', 502);
}

function playbackDenied() {
  return createPublicError('当前酷狗音乐账号没有该录音的播放或试听权益。', 501);
}

function validTrialOffset(offset) {
  return Number.isSafeInteger(offset?.start_ms) && offset.start_ms >= 0 &&
    Number.isSafeInteger(offset.end_ms) && offset.end_ms > offset.start_ms;
}

function signedUrl(endpoint, params, salt) {
  const fields = Object.keys(params).sort().map(key => `${key}=${params[key]}`).join('');
  const url = new URL(endpoint);
  url.search = new URLSearchParams({ ...params, signature: md5(salt + fields + salt) });
  return url;
}

function recordingParams(track, hash) {
  const params = { hash };
  if (/^[1-9]\d*$/.test(track.sourceAlbumId)) params.album_id = track.sourceAlbumId;
  if (Number.isSafeInteger(track.sourceSongId) && track.sourceSongId > 0) params.album_audio_id = track.sourceSongId;
  return params;
}

function accountCredentials(cookieHeader) {
  const cookies = new Map(cookieHeader.split(/;\s*/).map(pair => {
    const split = pair.indexOf('=');
    return [pair.slice(0, split), pair.slice(split + 1)];
  }));
  const userid = cookies.get('userid');
  const token = cookies.get('token');
  if (!/^[1-9]\d*$/.test(userid) || !token || token === '0') throw createPublicError('请重新扫码登录酷狗音乐。', 501);

  return { userid, token, mid: cookies.get('kg_mid') || '', dfid: cookies.get('kg_dfid') || '-' };
}

function accountPlayUrl(recording, { userid, token, mid, dfid }) {
  // Kugou's official player uses the same public checksum as infSign.min.js.
  return signedUrl(ACCOUNT_PLAY_INFO, {
    srcappid: 2919, clientver: 20000, clienttime: Date.now(), appid: 1014, platid: 4,
    dfid, mid, uuid: mid, userid, token, ...recording,
  }, 'NVPh5oo715z5DIWAeQlhMDsWXXQV4hwt');
}

async function fetchPlayInfo(url, fetchImpl, headers) {
  let response;
  let text;
  try {
    response = await fetchImpl(url, { headers, credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(8000) });
    text = await readResponseText(response, 1024 * 1024, () =>
      Object.assign(invalidResponse(), { code: 'MUSIC_RESPONSE_TOO_LARGE' }));
  } catch (error) {
    if (error.code === 'MUSIC_RESPONSE_TOO_LARGE') throw error;
    // Transport exceptions can contain the request URL and the account token.
    throw createPublicError('酷狗音乐播放接口连接失败，请稍后重试。', 502);
  }
  if (response.headers.get('ssa-code')) throw createPublicError('酷狗音乐要求在官方登录流程中完成验证。', 501);
  if (response.status === 401 || response.status === 403) throw playbackDenied();
  if (!response.ok) throw createPublicError(`酷狗音乐播放接口请求失败（HTTP ${response.status}）。`, 502);
  try { return JSON.parse(text); } catch { throw invalidResponse(); }
}

function accountStream(result, hash) {
  if (result?.err_code === 30020) throw createPublicError('酷狗音乐要求在官方登录流程中完成验证。', 501);
  if (result?.err_code === 30022) throw playbackDenied();
  if (result?.status !== 1 || result.err_code !== 0 || !result.data) throw invalidResponse();
  const song = result.data;
  const trial = Number(song.is_free_part) === 1;
  if (!song.play_url || Number(song.is_publish) === 0 || Number(song.privilege) === 5 ||
      (trial && song.store_type === 'album') || (!trial && song.has_privilege === false)) throw playbackDenied();
  if (recordingHash(song.hash) !== hash || ![0, 1, '0', '1'].includes(song.is_free_part)) throw invalidResponse();
  const offset = song.trans_param?.hash_offset;
  if (trial && !validTrialOffset(offset)) throw invalidResponse();
  return { url: song.play_url, trial, offset };
}

async function trackerStream(recording, { mid, dfid = '-', userid, token }, fetchImpl) {
  // KuGouMusicApi's song_url protocol. IsFreePart lets the tracker grant a clipped file.
  const hash = recording.hash.toLowerCase();
  const clienttime = Math.floor(Date.now() / 1000);
  const url = signedUrl(TRACKER_PLAY_INFO, {
    album_id: 0, album_audio_id: 0, ...recording, hash, appid: 1005, clientver: 11430, clienttime,
    mid, uuid: '-', dfid, ...(userid && { userid, token }), quality: 128, behavior: 'play', IsFreePart: 1, cmd: 26,
    version: 11430, pid: 2, pidversion: 3001, ssa_flag: 'is_fromtrack', area_code: 1,
    page_id: 151369488, ppage_id: '463467626,350369493,788954147', cdnBackup: 1, module: '',
    key: md5(`${hash}57ae12eb6890223e355ccfcb74edf70d1005${mid}${userid || 0}`),
  }, 'OIlwieks28dk2k092lksi2UIkp');
  const song = await fetchPlayInfo(url, fetchImpl, {
    'User-Agent': 'LIRA', 'x-router': 'trackercdn.kugou.com', mid, dfid, clienttime: String(clienttime),
  });
  if (song?.status === 3 || song?.status === 2) throw playbackDenied();
  if (song?.status !== 1) throw invalidResponse();
  if (!Array.isArray(song.url) || !song.url[0]) throw playbackDenied();
  if (recordingHash(song.hash) !== recording.hash) throw invalidResponse();
  const offset = song.hash_offset;
  if (offset?.file_type === 0 && validTrialOffset(offset)) {
    return { url: song.url[0], trial: true, offset };
  }
  if (song.priv_status !== 1 || song.is_full_audio !== 1 || offset?.file_type !== 1) throw invalidResponse();
  return { url: song.url[0], trial: false };
}

async function resolveKugouStream(track, { getSession, fetchImpl, guestMid }) {
  const hash = recordingHash(track?.sourceTrackId || track?.id);
  if (!hash || (track.source && track.source !== 'kugou')) throw createPublicError('缺少有效的酷狗录音哈希。', 400);
  const recording = recordingParams(track, hash);
  const { state, cookieHeader } = await getSession();
  let stream;
  if (state?.loggedIn) {
    const credentials = accountCredentials(cookieHeader);
    // Client QR tokens belong to the tracker protocol, not the legacy web player.
    const clientSession = state.authKind === 'client';
    const result = clientSession
      ? await trackerStream(recording, credentials, fetchImpl)
      : await fetchPlayInfo(accountPlayUrl(recording, credentials), fetchImpl);
    const current = await getSession();
    if (!current.state?.loggedIn || current.state.authKind !== state.authKind || current.cookieHeader !== cookieHeader) {
      throw createPublicError('酷狗音乐账号已变化，请重新播放。', 409);
    }
    stream = clientSession ? result : accountStream(result, hash);
  } else {
    stream = await trackerStream(recording, { mid: guestMid }, fetchImpl);
  }
  const media = URL.parse(stream.url);
  if (!media || !['http:', 'https:'].includes(media.protocol) || !MEDIA_HOST.test(media.hostname) ||
      media.username || media.password || media.port) throw invalidResponse();
  media.protocol = 'https:';
  const expireAt = Date.now() + STREAM_TTL_MS;
  return {
    source: 'kugou', sourceTrackId: hash, url: media.href, expireAt, playUrlExpireAt: expireAt,
    trial: stream.trial,
    trialStartMs: stream.trial ? stream.offset.start_ms : 0,
    trialEndMs: stream.trial ? stream.offset.end_ms : 0,
    requestedQuality: 'standard', quality: 'standard',
  };
}

module.exports = { resolveKugouStream };
