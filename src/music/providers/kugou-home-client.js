'use strict';

const { createHash, randomBytes } = require('node:crypto');
const { createPublicError } = require('../../shared/public-error');
const { readResponseText } = require('../../shared/response-body');

// Standard KuGou client protocol used by MakcRe/KuGouMusicApi (util/helper.js).
const APP_ID = 1005;
const CLIENT_VERSION = 20489;
const CLIENT_SALT = 'OIlwieks28dk2k092lksi2UIkp';

const md5 = value => createHash('md5').update(value).digest('hex');
const clientKey = time => md5(`${APP_ID}${CLIENT_SALT}${CLIENT_VERSION}${time}`);
const invalidResponse = () => createPublicError('酷狗音乐返回的目录数据无效，请稍后重试。', 502);
const loginRequired = () => createPublicError('请先在酷狗音乐页签登录，再读取账号歌单。', 401);
const accountChanged = () => createPublicError('酷狗音乐账号已切换，请刷新后重试。', 409);

function readCookies(header) {
  const cookies = new Map();
  for (const field of header.split(';')) {
    const index = field.indexOf('=');
    if (index > 0) cookies.set(field.slice(0, index).trim(), field.slice(index + 1).trim());
  }
  return cookies;
}

function createHomeClient(getSession, fetchImpl) {
  const deviceSeed = randomBytes(16).toString('hex');
  const guestMid = BigInt(`0x${md5(deviceSeed + 'guest')}`).toString();
  let lastIdentity;
  let revision = 0;

  async function snapshot() {
    const { state, cookieHeader = '' } = await getSession();
    const loggedIn = state?.loggedIn === true;
    const identity = createHash('sha256').update(`${loggedIn}:${cookieHeader}`).digest('hex');
    if (identity !== lastIdentity) {
      lastIdentity = identity;
      revision++;
    }
    return { cookieHeader, loggedIn, revision };
  }

  async function session(expectedCookie) {
    const scope = await snapshot();
    const { cookieHeader, loggedIn } = scope;
    if (expectedCookie !== undefined && expectedCookie !== cookieHeader) throw accountChanged();
    const cookies = readCookies(loggedIn ? cookieHeader : '');
    const userid = loggedIn ? cookies.get('userid') : '';
    const token = loggedIn ? cookies.get('token') : '';
    if (loggedIn && (!/^[1-9]\d*$/.test(userid) || !token || token === '0')) throw loginRequired();
    const mid = cookies.get('kg_mid') || BigInt(`0x${md5(deviceSeed + (userid || 'guest'))}`).toString();
    return { ...scope, userid, token, mid, dfid: cookies.get('kg_dfid') || '-' };
  }

  async function assertCurrent(scope) {
    if ((await snapshot()).revision !== scope.revision) throw accountChanged();
  }

  async function request(scope, path, { router, query, body, method = 'POST' } = {}) {
    await assertCurrent(scope);
    const { userid, token, mid, dfid } = scope;
    const clienttime = Math.floor(Date.now() / 1000);
    const params = { appid: APP_ID, clientver: CLIENT_VERSION, clienttime, mid, dfid, uuid: '-', ...query };
    if (userid) Object.assign(params, { userid, token });
    const payload = body === undefined ? '' : JSON.stringify(body);
    const fields = Object.keys(params).sort().map(name => `${name}=${params[name]}`).join('');
    const url = new URL(path, 'https://gateway.kugou.com');
    url.search = new URLSearchParams({ ...params, signature: md5(CLIENT_SALT + fields + payload + CLIENT_SALT) });
    const headers = { 'User-Agent': 'LIRA', mid, dfid, clienttime: String(clienttime) };
    if (router) headers['x-router'] = router;
    if (payload) headers['Content-Type'] = 'application/json';

    let data;
    try {
      const response = await fetchImpl(url, {
        method, headers, body: payload || undefined, redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(8000),
      });
      const challenge = response.headers?.get?.('ssa-code') != null;
      if (!response.ok || challenge) {
        await response.body?.cancel();
        if (challenge || response.status === 403) {
          throw createPublicError('酷狗音乐要求验证或未授予本次读取权限。', 403);
        }
        if (response.status === 401) throw loginRequired();
        throw createPublicError(`酷狗音乐目录请求失败（HTTP ${response.status}）。`, 502);
      }
      const text = await readResponseText(response, 4 * 1024 * 1024, invalidResponse);
      try { data = JSON.parse(text); } catch { throw invalidResponse(); }
    } catch (error) {
      if (error.publicMessage) throw error;
      throw createPublicError('无法连接酷狗音乐目录，请稍后重试。', 502);
    }
    await assertCurrent(scope);
    if (data?.status !== 1 || data.error_code !== 0) {
      const code = data?.error_code;
      if (code === 20017 || code === 20018) {
        throw Object.assign(createPublicError(`酷狗未接受当前网页登录信息（${code}）。请重新登录后读取私人歌单。`, 401), { kugouCode: code });
      }
      if (code === 20010) {
        throw createPublicError(`酷狗音乐拒绝读取此目录，请检查扫码会话和账号权限（${code}）。`, 403);
      }
      if (!Number.isSafeInteger(code) || !code) throw invalidResponse();
      throw createPublicError(`酷狗音乐未能读取此内容（${code}）。`, 502);
    }
    return data.data;
  }

  // Public profile reads keep the active workspace guard but use the guest catalog identity.
  function publicScope(scope) {
    return { revision: scope.revision, mid: guestMid, dfid: '-' };
  }

  return { session, assertCurrent, request, publicScope };
}

module.exports = { createHomeClient, APP_ID, CLIENT_VERSION, clientKey, loginRequired, accountChanged, invalidResponse };
