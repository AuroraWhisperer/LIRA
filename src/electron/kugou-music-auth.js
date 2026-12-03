'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { workspacePartition } = require('./account-workspace');
const { writeAtomicFile } = require('./atomic-file');
const { persistCookieSnapshot, restoreCookieSnapshot, getCookieSnapshotMetadata } = require('./cookie-snapshot');
const { revokeReceipt, issueReceipt, matchingReceiptDigest } = require('./kugou-snapshot-receipt');

const LOGIN_ORIGIN = 'https://login-user.kugou.com';
const SITE_URL = 'https://www.kugou.com/';
const CALLBACK_URL = 'https://staticssl.kugou.com/common/html/login/regok.html';
const CALLBACK_NAME = 'UsLoginCallback';
const SMS_CAPTCHA_URLS = new Set([
  'https://turing.captcha.gtimg.com/1/template/drag_ele.html',
  'https://turing.captcha.qcloud.com/template/drag_ele.html',
]);
const SESSION_COOKIES = new Set(['KuGoo', 'kg_mid', 'kg_dfid']);
const COOKIE_OCTETS = /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]+$/;
const logoutBySession = new WeakMap();

// The official site's popuplogin widget shares this entry and callback for QR and SMS.
const KUGOU_LOGIN_CONFIG = {
  name: '酷狗音乐',
  get partition() { return workspacePartition('music-kugou'); },
  loginUrl: `${LOGIN_ORIGIN}/login/?appid=1014&ref=${SITE_URL}reg/web/&redirect_uri=${CALLBACK_URL}&callback=${CALLBACK_NAME}`,
  allowedHosts: ['login-user.kugou.com', 'staticssl.kugou.com'],
  keyCookies: ['KuGoo'],
};

async function getKugouCookies(loginSession) {
  const logout = logoutBySession.get(loginSession);
  if (logout?.error) throw logout.error;
  if (logout?.pending) return [];
  const cookies = await loginSession.cookies.get({ url: SITE_URL });
  // A read that started before logout cannot supply the next request or backup.
  if (logout !== logoutBySession.get(loginSession)) return [];
  return cookies.filter(cookie => SESSION_COOKIES.has(cookie.name));
}

function kugouCookieHeader(cookies) {
  const accounts = cookies.filter(cookie => cookie.name === 'KuGoo');
  if (accounts.length !== 1 || !COOKIE_OCTETS.test(accounts[0].value)) return '';

  // KgUser reads t and KugooID from one ampersand-delimited KuGoo cookie.
  // A literal '+' is part of a cookie value, not form-encoded whitespace.
  const fields = new URLSearchParams(accounts[0].value.replaceAll('+', '%2B'));
  const ids = fields.getAll('KugooID');
  const tokens = fields.getAll('t');
  if (ids.length !== 1 || !/^[1-9]\d*$/.test(ids[0])) return '';
  if (tokens.length !== 1 || tokens[0] === '0' || !COOKIE_OCTETS.test(tokens[0])) return '';

  const pairs = cookies.filter(cookie => COOKIE_OCTETS.test(cookie.value)).map(cookie => `${cookie.name}=${cookie.value}`);
  pairs.push(`userid=${ids[0]}`, `token=${tokens[0]}`);
  return pairs.join('; ');
}

function readIntent(snapshotPath) {
  try {
    const action = fs.readFileSync(`${snapshotPath}.pending`, 'utf8');
    if (action === 'logout' || action === 'replace') return action;
    throw new Error('酷狗登录恢复记录无效。');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function writeIntent(snapshotPath, action) {
  fs.mkdirSync(path.dirname(snapshotPath), { recursive: true });
  writeAtomicFile(`${snapshotPath}.pending`, action);
}

function lockedBackupError() {
  return Object.assign(new Error('酷狗账号备份无法更新。请检查磁盘空间及文件占用，恢复后重新扫码。'), {
    code: 'KUGOU_BACKUP_LOCKED',
  });
}

function markReplacement(snapshotPath) {
  if (readIntent(snapshotPath) === 'replace') return;
  try {
    writeIntent(snapshotPath, 'replace');
  } catch (error) {
    // A full disk can reject a new marker while still allowing removal of the obsolete backup.
    try {
      fs.rmSync(snapshotPath, { force: true });
    } catch {
      // Windows may deny deletion of an open file but still allow invalidating its contents.
      try {
        fs.truncateSync(snapshotPath, 0);
      } catch {
        throw lockedBackupError();
      }
    }
    throw error;
  }
}

async function watchAnonymousLogin(snapshotPath, loginSession, epoch, signal) {
  let anonymous = true;
  function observeChange(_event, cookie) {
    // Only a KuGoo cookie sent to the site root can supply the live account.
    if (cookie.name === 'KuGoo' && (!cookie.path || cookie.path === '/') &&
        (['.kugou.com', '.www.kugou.com', 'www.kugou.com'].includes(cookie.domain) ||
          (cookie.domain === 'kugou.com' && cookie.hostOnly === false))) dispose();
  }
  function dispose() {
    anonymous = false;
    loginSession.cookies.removeListener('changed', observeChange);
  }
  loginSession.cookies.on('changed', observeChange);
  let original;
  try {
    if (!(await getKugouCookies(loginSession)).some(cookie => cookie.name === 'KuGoo')) {
      original = await matchingReceiptDigest(loginSession, snapshotPath);
    }
  } catch {
    // The window can still establish an account, but cannot vouch for the original backup.
    dispose();
    return;
  }
  if (!anonymous || !original) {
    dispose();
    return;
  }
  return {
    dispose,
    async cancelAnonymous() {
      if (!anonymous || signal?.aborted) return;
      const current = await matchingReceiptDigest(loginSession, snapshotPath);
      if (anonymous && !signal?.aborted && current === original && logoutBySession.get(loginSession) === epoch &&
          readIntent(snapshotPath) === 'replace') fs.unlinkSync(`${snapshotPath}.pending`);
    },
  };
}

async function prepareKugouLogin(snapshotPath, loginSession, signal) {
  const intent = readIntent(snapshotPath);
  if (intent === 'logout') {
    throw new Error('酷狗上次退出仍待清理，请先重试退出。');
  }
  // Reserve the transition before the official page can change identity, even if a later write fails.
  const reserved = !intent && fs.existsSync(snapshotPath);
  if (reserved) {
    try {
      writeIntent(snapshotPath, 'replace');
    } catch {
      throw lockedBackupError();
    }
  }
  const gate = logoutBySession.get(loginSession);
  if (gate?.error) {
    try {
      await revokeReceipt(loginSession);
    } catch {
      if (readIntent(snapshotPath) !== 'replace') throw gate.error;
    }
    if (logoutBySession.get(loginSession) !== gate) throw lockedBackupError();
    logoutBySession.delete(loginSession);
  } else if (reserved && !gate?.pending) {
    return watchAnonymousLogin(snapshotPath, loginSession, gate, signal);
  }
}

async function replaceSnapshot(snapshotPath, cookies, safeStorage, loginSession) {
  const epoch = logoutBySession.get(loginSession);
  // Retire both halves before saving. A fault in one store must still revoke the other.
  try {
    markReplacement(snapshotPath);
  } catch (error) {
    await revokeReceipt(loginSession).catch(() => { throw lockedBackupError(); });
    throw error;
  }
  // The durable marker already blocks replay. A jar fault can be retried without locking the live account.
  await revokeReceipt(loginSession);
  if (epoch !== logoutBySession.get(loginSession) || epoch?.pending) return null;
  let snapshot = null;
  if (kugouCookieHeader(cookies)) {
    snapshot = persistCookieSnapshot(snapshotPath, cookies, safeStorage, { platform: 'kugou' });
    await issueReceipt(loginSession, snapshotPath);
  } else {
    fs.rmSync(snapshotPath, { force: true });
  }
  if (epoch !== logoutBySession.get(loginSession) || epoch?.pending) return null;
  fs.unlinkSync(`${snapshotPath}.pending`);
  return snapshot;
}

async function persistKugouSnapshot(snapshotPath, cookies, safeStorage, loginSession, cancelAnonymous) {
  if (!cookies.some(cookie => cookie.name === 'KuGoo')) {
    await cancelAnonymous?.();
    return null;
  }
  if (readIntent(snapshotPath) === 'logout') return null;
  return replaceSnapshot(snapshotPath, cookies, safeStorage, loginSession);
}

async function finishLogout(snapshotPath, loginSession) {
  const logout = { pending: true };
  logoutBySession.set(loginSession, logout);
  await loginSession.clearStorageData({ storages: ['cookies', 'localstorage', 'indexdb', 'websql'] });
  await loginSession.cookies.flushStore();
  fs.rmSync(snapshotPath, { force: true });
  fs.unlinkSync(`${snapshotPath}.pending`);
  logout.pending = false;
}

async function logoutKugouAccount(snapshotPath, loginSession) {
  if (readIntent(snapshotPath) !== 'logout') writeIntent(snapshotPath, 'logout');
  await finishLogout(snapshotPath, loginSession);
}

async function restoreKugouSnapshot(snapshotPath, loginSession, safeStorage) {
  // On restart the live jar may still belong to an interrupted logout.
  const gate = { pending: true };
  logoutBySession.set(loginSession, gate);
  try {
    const intent = readIntent(snapshotPath);
    if (intent === 'logout') {
      await finishLogout(snapshotPath, loginSession);
      return null;
    }
    gate.pending = false;
    if (!intent && !fs.existsSync(snapshotPath)) return null;
    const cookies = await getKugouCookies(loginSession);
    if (logoutBySession.get(loginSession) !== gate) return null;
    if (cookies.some(cookie => cookie.name === 'KuGoo') || intent) {
      await replaceSnapshot(snapshotPath, cookies, safeStorage, loginSession);
      return null;
    }
    if (!await matchingReceiptDigest(loginSession, snapshotPath) || logoutBySession.get(loginSession) !== gate) return null;
    return restoreCookieSnapshot(snapshotPath, () => loginSession, safeStorage);
  } catch (error) {
    // A failed read or interrupted cleanup cannot authorize replay.
    if (error.code === 'KUGOU_BACKUP_LOCKED') {
      gate.error = error;
      gate.pending = true;
    }
    return null;
  }
}

function getKugouSnapshotMetadata(snapshotPath, safeStorage) {
  if (fs.existsSync(`${snapshotPath}.pending`)) return { exists: false, savedAt: '' };
  return getCookieSnapshotMetadata(snapshotPath, safeStorage);
}

function restrictKugouLoginWindow(win, parent, onInterrupted) {
  const contents = win.webContents;
  const loginSession = contents.session;
  const destroy = () => {
    onInterrupted?.();
    if (!win.isDestroyed()) win.destroy();
  };
  const prevent = event => event.preventDefault();
  function guardNavigation(event) {
    if (event.isMainFrame && event.url === KUGOU_LOGIN_CONFIG.loginUrl) return;
    if (!event.isMainFrame && event.url === 'about:blank') return;
    // In a cross-site navigation Electron can already expose an opaque target frame.
    const source = event.initiator;
    if (source && !source.detached && source.parent === null && source.origin === LOGIN_ORIGIN) {
      if (event.isMainFrame && event.url === `${CALLBACK_URL}?callback=${CALLBACK_NAME}`) return;
      if (!event.isMainFrame && SMS_CAPTCHA_URLS.has(event.url) && event.frame?.parent === source) return;
    }
    event.preventDefault();
  }

  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-frame-navigate', guardNavigation);
  contents.on('will-redirect', guardNavigation);
  contents.once('render-process-gone', destroy);
  loginSession.setPermissionCheckHandler(() => false);
  loginSession.setDevicePermissionHandler(() => false);
  loginSession.on('will-download', prevent);
  parent?.once('closed', destroy);
  win.once('closed', () => {
    parent?.removeListener('closed', destroy);
    loginSession.removeListener('will-download', prevent);
  });
}

module.exports = {
  KUGOU_LOGIN_CONFIG, getKugouCookies, kugouCookieHeader, restrictKugouLoginWindow,
  persistKugouSnapshot, restoreKugouSnapshot, getKugouSnapshotMetadata, logoutKugouAccount, prepareKugouLogin,
};
