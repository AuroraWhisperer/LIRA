// 编写人：Aurora
// 音乐平台 Cookie / 登录状态管理。
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { safeStorage, session } = require('electron');
const { workspacePartition } = require('./account-workspace');
const { matchesCookieDomains } = require('./cookie-details');
const { persistCookieSnapshot, restoreCookieSnapshot, getCookieSnapshotMetadata } = require('./cookie-snapshot');
const {
  KUGOU_LOGIN_CONFIG, getKugouCookies, kugouCookieHeader, persistKugouSnapshot,
  restoreKugouSnapshot, getKugouSnapshotMetadata, logoutKugouAccount, prepareKugouLogin,
  acceptKugouClientSession, kugouSessionKind,
} = require('./kugou-music-auth');

const MUSIC_LOGIN_CONFIG = {
  qq: {
    name: 'QQ音乐',
    get partition() { return workspacePartition('music-qq'); },
    loginUrl: 'https://y.qq.com/',
    allowedHosts: [
      'y.qq.com',
      'i.y.qq.com',
      'graph.qq.com',
      'ssl.ptlogin2.qq.com',
      'xui.ptlogin2.qq.com',
      'ui.ptlogin2.qq.com',
      'ptlogin2.qq.com',
      'qq.com',
    ],
    cookieDomains: ['.qq.com', '.y.qq.com', 'y.qq.com'],
    keyCookies: [
      'uin',
      'qqmusic_uin',
      'qqmusic_key',
      'qm_keyst',
      'p_skey',
      'skey',
      'wxuin',
      'p_uin',
      'pt2gguin',
      'superuin',
    ],
    authCookies: ['qqmusic_key', 'qm_keyst'],
  },
  netease: {
    name: '网易云音乐',
    get partition() { return workspacePartition('music-netease'); },
    loginUrl: 'https://music.163.com/',
    allowedHosts: [
      'music.163.com',
      'interface.music.163.com',
      'interface3.music.163.com',
      'passport.163.com',
      'reg.163.com',
      '163.com',
    ],
    cookieDomains: ['.163.com', '.music.163.com', 'music.163.com'],
    keyCookies: ['MUSIC_U', '__csrf'],
    authCookies: ['MUSIC_U'],
  },
  kugou: KUGOU_LOGIN_CONFIG,
};

function normalizeMusicPlatform(value) {
  const platform = String(value || '')
    .trim()
    .toLowerCase();
  if (!Object.hasOwn(MUSIC_LOGIN_CONFIG, platform)) {
    throw new Error('音乐平台只能是 qq、netease 或 kugou。');
  }
  return platform;
}

function getMusicAuthDir(dataDir) {
  return path.join(dataDir || '', 'music-auth');
}

function getMusicCookieSnapshotPath(dataDir, platform) {
  return path.join(getMusicAuthDir(dataDir), `${platform}.cookies.enc`);
}

function prepareKugouLoginWindow(dataDir, signal) {
  return prepareKugouLogin(getMusicCookieSnapshotPath(dataDir, 'kugou'), session.fromPartition(KUGOU_LOGIN_CONFIG.partition), signal);
}

function saveKugouClientSession(dataDir, credentials, signal) {
  return acceptKugouClientSession(getMusicCookieSnapshotPath(dataDir, 'kugou'),
    session.fromPartition(KUGOU_LOGIN_CONFIG.partition), safeStorage, credentials, signal);
}

async function getAllowedMusicCookies(platform) {
  platform = normalizeMusicPlatform(platform);
  const loginSession = session.fromPartition(MUSIC_LOGIN_CONFIG[platform].partition);
  if (platform === 'kugou') return getKugouCookies(loginSession);
  const cookies = await loginSession.cookies.get({});
  return cookies.filter((cookie) => matchesCookieDomains(cookie, MUSIC_LOGIN_CONFIG[platform].cookieDomains));
}

async function persistMusicCookieSnapshot(platform, dataDir, cancelAnonymous) {
  platform = normalizeMusicPlatform(platform);
  const snapshotPath = getMusicCookieSnapshotPath(dataDir, platform);
  if (platform === 'kugou') {
    const loginSession = session.fromPartition(KUGOU_LOGIN_CONFIG.partition);
    return persistKugouSnapshot(snapshotPath, await getKugouCookies(loginSession), safeStorage, loginSession, cancelAnonymous);
  }
  return persistCookieSnapshot(snapshotPath, await getAllowedMusicCookies(platform), safeStorage, { platform });
}

async function restoreMusicCookieSnapshot(platform, dataDir) {
  platform = normalizeMusicPlatform(platform);
  const snapshotPath = getMusicCookieSnapshotPath(dataDir, platform);
  if (platform === 'kugou') {
    return restoreKugouSnapshot(snapshotPath, session.fromPartition(KUGOU_LOGIN_CONFIG.partition), safeStorage);
  }
  return restoreCookieSnapshot(snapshotPath, () => session.fromPartition(MUSIC_LOGIN_CONFIG[platform].partition), safeStorage);
}

function musicSessionState(platform, cookies, cookieHeader) {
  const config = MUSIC_LOGIN_CONFIG[platform];
  const cookieNames = new Set(cookies.map((c) => c.name));
  const presentKeyCookies = config.keyCookies.filter((name) => cookieNames.has(name));
  const authCookieNames = Array.isArray(config.authCookies) ? config.authCookies : config.keyCookies;
  const loggedIn = platform === 'kugou'
    ? Boolean(cookieHeader ?? kugouCookieHeader(cookies))
    : authCookieNames.some((name) =>
      cookies.some((cookie) => cookie.name === name && typeof cookie.value === 'string' && cookie.value.length > 0),
    );

  return { platform, name: config.name, loggedIn, cookieCount: cookies.length, keyCookieNames: presentKeyCookies,
    ...(platform === 'kugou' && { authKind: kugouSessionKind(cookies) }) };
}

async function getMusicSessionState(platform) {
  platform = normalizeMusicPlatform(platform);
  return musicSessionState(platform, await getAllowedMusicCookies(platform));
}

async function getMusicRequestSession(platform, backupDirectory) {
  platform = normalizeMusicPlatform(platform);
  const cookies = await getAllowedMusicCookies(platform);
  const cookieHeader = musicCookieHeader(platform, cookies);
  const state = musicSessionState(platform, cookies, cookieHeader);
  return {
    state: backupDirectory === undefined ? state : withBackupState(state, backupDirectory),
    cookieHeader,
  };
}

async function getMusicAuthState(platform, dataDir) {
  return withBackupState(await getMusicSessionState(platform), dataDir);
}

function withBackupState(state, dataDir) {
  const snapshotPath = getMusicCookieSnapshotPath(dataDir, state.platform);
  const snapshotMeta = state.platform === 'kugou'
    ? getKugouSnapshotMetadata(snapshotPath, safeStorage) : getCookieSnapshotMetadata(snapshotPath, safeStorage);

  return {
    ...state,
    encryptedSnapshotExists: snapshotMeta.exists,
    lastSavedAt: snapshotMeta.savedAt,
    encryptionAvailable: safeStorage.isEncryptionAvailable(),
  };
}

function musicCookieHeader(platform, cookies) {
  if (platform === 'kugou') return kugouCookieHeader(cookies);
  return cookies
    .filter((c) => c.name && c.value)
    .map((c) => `${c.name}=${c.value}`)
    .join('; ');
}

async function getMusicCookieHeader(platform) {
  platform = normalizeMusicPlatform(platform);
  return musicCookieHeader(platform, await getAllowedMusicCookies(platform));
}

async function logoutMusicAccount(platform, dataDir) {
  platform = normalizeMusicPlatform(platform);
  const loginSession = session.fromPartition(MUSIC_LOGIN_CONFIG[platform].partition);
  const snapshotPath = getMusicCookieSnapshotPath(dataDir, platform);
  if (platform === 'kugou') {
    await logoutKugouAccount(snapshotPath, loginSession);
  } else {
    await loginSession.clearStorageData({
      storages: ['cookies', 'localstorage', 'indexdb', 'websql'],
    });
    if (fs.existsSync(snapshotPath)) fs.unlinkSync(snapshotPath);
  }
  return getMusicAuthState(platform, dataDir);
}

async function clearMusicBrowserCache(platforms = Object.keys(MUSIC_LOGIN_CONFIG)) {
  const cleared = [];
  for (const value of platforms) {
    const platform = normalizeMusicPlatform(value);
    const loginSession = session.fromPartition(MUSIC_LOGIN_CONFIG[platform].partition);
    await loginSession.clearCache();
    await loginSession.clearStorageData({
      storages: ['cachestorage'],
    });
    cleared.push(platform);
  }
  return { cleared };
}

module.exports = {
  MUSIC_LOGIN_CONFIG,
  normalizeMusicPlatform,
  getMusicAuthState,
  getMusicSessionState,
  getMusicRequestSession,
  getMusicCookieHeader,
  persistMusicCookieSnapshot,
  restoreMusicCookieSnapshot,
  getAllowedMusicCookies,
  logoutMusicAccount,
  clearMusicBrowserCache,
  prepareKugouLoginWindow,
  saveKugouClientSession,
};
