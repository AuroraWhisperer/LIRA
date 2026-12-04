'use strict';

const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { readResponseText } = require('../shared/response-body');

// MakcRe/KuGouMusicApi@43136d7: login_qr_key.js, login_qr_check.js, util/helper.js and config.json.
const LOGIN_ORIGIN = 'https://login-user.kugou.com';
const QR_PAGE = 'https://h5.kugou.com/apps/loginQRCode/html/index.html';
const WEB_SALT = 'NVPh5oo715z5DIWAeQlhMDsWXXQV4hwt';
const APP_ID = 1005;
const CLIENT_VERSION = 20489;
const LIFETIME_MS = 180000;
const REQUEST_TIMEOUT_MS = 8000;
const POLL_INTERVAL_MS = 2000;
const MAX_RESPONSE_BYTES = 256 * 1024;
const PNG_HEADER = Buffer.from('89504e470d0a1a0a', 'hex');

class KugouClientLoginError extends Error {
  constructor(code, message, statusCode = 502) {
    super(message);
    this.code = code;
    this.publicMessage = message;
    this.statusCode = statusCode;
  }
}

const invalidResponse = () => new KugouClientLoginError('KUGOU_LOGIN_INVALID_RESPONSE', '酷狗扫码登录响应无效。');
const cancelled = () => new KugouClientLoginError('KUGOU_LOGIN_CANCELLED', '酷狗扫码登录已取消。', 409);
const expired = () => new KugouClientLoginError('KUGOU_LOGIN_EXPIRED', '酷狗登录二维码已过期。', 410);
const md5 = value => createHash('md5').update(value).digest('hex');

function validUserid(value) {
  return ['string', 'number'].includes(typeof value) && /^[1-9]\d*$/.test(String(value)) &&
    Number.isSafeInteger(Number(value));
}

/** Main-process session only. Never forward this object to a renderer or a log. */
function validateKugouClientSession(value) {
  if (!validUserid(value?.userid) || typeof value.token !== 'string' || value.token === '0' ||
      !/^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]{1,2048}$/.test(value.token) ||
      value.appid !== APP_ID || value.clientver !== CLIENT_VERSION || value.uuid !== '-' ||
      typeof value.mid !== 'string' || !/^[1-9]\d{0,38}$/.test(value.mid) ||
      typeof value.dfid !== 'string' || !/^(?:-|[A-Za-z0-9_-]{1,128})$/.test(value.dfid) ||
      typeof value.dev !== 'string' || !/^[A-Z0-9]{10}$/.test(value.dev)) {
    throw new KugouClientLoginError('KUGOU_LOGIN_INVALID_SESSION', '酷狗客户端登录会话无效。');
  }
  const { token, appid, clientver, mid, uuid, dfid, dev } = value;
  return { userid: String(value.userid), token, appid, clientver, mid, uuid, dfid, dev };
}

function officialImage(value) {
  // The official widget consumes data.qrcode_img. No third-party QR generation.
  if (typeof value !== 'string' || value.length > MAX_RESPONSE_BYTES) throw invalidResponse();
  const png = /^data:image\/png;base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (png) {
    const bytes = Buffer.from(png[1], 'base64');
    if (bytes.toString('base64') !== png[1] || !bytes.subarray(0, 8).equals(PNG_HEADER)) throw invalidResponse();
    return value;
  }
  let url;
  try { url = new URL(value); } catch { throw invalidResponse(); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash ||
      !['kugou.com', 'kgimg.com'].some(host => url.hostname === host || url.hostname.endsWith(`.${host}`))) {
    throw invalidResponse();
  }
  return url.href;
}

/**
 * One active challenge per client. create({signal}) replaces the previous challenge;
 * its signal owns the full lifetime. check(qid, {signal}) performs one bounded poll,
 * or returns the cached nonterminal state within pollIntervalMs. authorized carries
 * a validated session exactly once; expired never carries credentials.
 */
function createKugouClientLogin({ fetchImpl = fetch } = {}) {
  let current;

  function finish(challenge, status, failure) {
    if (challenge.closed) return;
    challenge.closed = true;
    challenge.status = status;
    challenge.failure = failure;
    challenge.key = '';
    clearTimeout(challenge.timer);
    for (const dispose of challenge.listeners) dispose();
    challenge.controller.abort();
  }

  function attachSignal(challenge, signal) {
    if (!signal) return () => {};
    const abort = () => finish(challenge, challenge.status, cancelled());
    const dispose = () => {
      signal.removeEventListener('abort', abort);
      challenge.listeners.delete(dispose);
    };
    challenge.listeners.add(dispose);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    return dispose;
  }

  function assertActive(challenge) {
    if (!challenge.closed && Date.now() >= challenge.expiresAt) finish(challenge, 'expired');
    if (challenge.failure) throw challenge.failure;
    if (challenge.status === 'expired') throw expired();
    if (challenge.closed) throw new KugouClientLoginError('KUGOU_LOGIN_FINISHED', '酷狗扫码登录已完成。', 409);
  }

  async function request(challenge, path, fields) {
    assertActive(challenge);
    const { mid, dfid, uuid, clientver } = challenge.device;
    const params = { mid, dfid, uuid, clientver, clienttime: Math.floor(Date.now() / 1000), srcappid: 2919, ...fields };
    const signed = Object.entries(params).map(([key, value]) => `${key}=${value}`).sort().join('');
    const url = new URL(path, LOGIN_ORIGIN);
    url.search = new URLSearchParams({ ...params, signature: md5(WEB_SALT + signed + WEB_SALT) }).toString();
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), REQUEST_TIMEOUT_MS);
    timer.unref?.();
    let response;
    try {
      response = await fetchImpl(url, {
        method: 'GET', credentials: 'omit', redirect: 'error',
        signal: AbortSignal.any([challenge.controller.signal, timeout.signal]),
        headers: { 'User-Agent': 'LIRA', mid, dfid, clienttime: String(params.clienttime) },
      });
      assertActive(challenge);
      if (response.headers.get('ssa-code') !== null || [401, 403, 429].includes(response.status) ||
          (response.status >= 300 && response.status < 400)) {
        throw new KugouClientLoginError('KUGOU_LOGIN_REJECTED', '酷狗要求验证或拒绝本次扫码登录。', 403);
      }
      if (!response.ok || response.redirected) throw invalidResponse();
      const text = await readResponseText(response, MAX_RESPONSE_BYTES, invalidResponse);
      assertActive(challenge);
      if (timeout.signal.aborted) throw new Error();
      const reply = JSON.parse(text);
      if (reply?.status !== 1 || reply.error_code !== 0) {
        throw new KugouClientLoginError('KUGOU_LOGIN_REJECTED', '酷狗未接受本次扫码登录。', 403);
      }
      if (!reply.data || typeof reply.data !== 'object' || Array.isArray(reply.data)) throw invalidResponse();
      return reply.data;
    } catch (error) {
      // Neither remote messages, request URLs nor caller abort reasons escape here.
      if (response?.body) void response.body.cancel().catch(() => {});
      assertActive(challenge);
      if (timeout.signal.aborted) throw new KugouClientLoginError('KUGOU_LOGIN_TIMEOUT', '酷狗扫码登录请求超时。', 504);
      if (error instanceof KugouClientLoginError) throw error;
      throw new KugouClientLoginError('KUGOU_LOGIN_NETWORK', '无法读取酷狗扫码登录响应。');
    } finally {
      clearTimeout(timer);
    }
  }

  async function create({ signal } = {}) {
    if (current) finish(current, current.status, cancelled());
    const challenge = {
      qid: randomUUID(), controller: new AbortController(), listeners: new Set(),
      status: 'pending', closed: false, busy: false, key: '', nextCheckAt: 0,
      expiresAt: Date.now() + LIFETIME_MS,
      device: { appid: APP_ID, clientver: CLIENT_VERSION, mid: BigInt(`0x${md5(randomUUID())}`).toString(),
        uuid: '-', dfid: '-', dev: randomBytes(5).toString('hex').toUpperCase() },
    };
    current = challenge;
    challenge.timer = setTimeout(() => finish(challenge, 'expired'), LIFETIME_MS);
    challenge.timer.unref?.();
    attachSignal(challenge, signal);
    try {
      const data = await request(challenge, '/v2/qrcode', {
        appid: 1001, type: 1, plat: 4, qrcode_txt: `${QR_PAGE}?appid=${APP_ID}&`,
      });
      assertActive(challenge);
      if (typeof data.qrcode !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(data.qrcode)) throw invalidResponse();
      if (!data.qrcode_img) {
        throw new KugouClientLoginError('KUGOU_LOGIN_IMAGE_UNAVAILABLE', '酷狗未提供登录二维码图片。');
      }
      const imageUrl = officialImage(data.qrcode_img);
      challenge.key = data.qrcode;
      const qrUrl = `${QR_PAGE}?${new URLSearchParams({ appid: String(APP_ID), qrcode: challenge.key })}`;
      return { qid: challenge.qid, status: 'pending', imageUrl, qrUrl,
        expiresAt: challenge.expiresAt, pollIntervalMs: POLL_INTERVAL_MS };
    } catch (error) {
      finish(challenge, challenge.status, error);
      throw error;
    }
  }

  async function check(qid, { signal } = {}) {
    const challenge = current;
    if (!challenge || challenge.qid !== qid) {
      throw new KugouClientLoginError('KUGOU_LOGIN_STALE', '酷狗扫码登录请求已失效。', 409);
    }
    if (!challenge.closed && Date.now() >= challenge.expiresAt) finish(challenge, 'expired');
    if (challenge.status === 'expired') return { qid, status: 'expired' };
    assertActive(challenge);
    if (!challenge.key || challenge.busy) {
      throw new KugouClientLoginError('KUGOU_LOGIN_BUSY', '酷狗扫码登录请求正在处理。', 409);
    }
    const detach = attachSignal(challenge, signal);
    try {
      assertActive(challenge);
      if (Date.now() < challenge.nextCheckAt) return { qid, status: challenge.status };
      challenge.busy = true;
      challenge.nextCheckAt = Date.now() + POLL_INTERVAL_MS;
      const data = await request(challenge, '/v2/get_userinfo_qrcode', {
        appid: APP_ID, plat: 4, qrcode: challenge.key, dev: challenge.device.dev,
      });
      assertActive(challenge);
      if (data.qrcode !== undefined && data.qrcode !== challenge.key) throw invalidResponse();
      if (data.status === 0) {
        finish(challenge, 'expired');
      } else if (data.status === 1 || data.status === 2) {
        challenge.status = data.status === 1 ? 'pending' : 'scanned';
        if (data.status === 2 && data.userid !== undefined) {
          if (!validUserid(data.userid)) throw invalidResponse();
          challenge.scannedUserid = String(data.userid);
        }
      } else if (data.status === 4) {
        const session = validateKugouClientSession({ ...challenge.device, userid: data.userid, token: data.token });
        if (challenge.scannedUserid && challenge.scannedUserid !== session.userid) throw invalidResponse();
        finish(challenge, 'authorized');
        return { qid, status: 'authorized', session };
      } else {
        throw new KugouClientLoginError('KUGOU_LOGIN_REJECTED', '酷狗未确认本次扫码授权。', 403);
      }
      return { qid, status: challenge.status };
    } catch (error) {
      if (challenge.status === 'expired') return { qid, status: 'expired' };
      finish(challenge, challenge.status, error);
      throw error;
    } finally {
      challenge.busy = false;
      detach();
    }
  }

  function cancel(qid) {
    if (current?.qid === qid) finish(current, current.status, cancelled());
  }

  return { create, check, cancel };
}

module.exports = { createKugouClientLogin, validateKugouClientSession };
