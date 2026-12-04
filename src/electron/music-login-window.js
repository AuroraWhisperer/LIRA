// 编写人：Aurora
// 音乐平台扫码登录窗口。
'use strict';

const { BrowserWindow, shell } = require('electron');
const {
  MUSIC_LOGIN_CONFIG,
  normalizeMusicPlatform,
  persistMusicCookieSnapshot,
  prepareKugouLoginWindow,
  getMusicAuthState,
  getMusicSessionState,
  saveKugouClientSession,
} = require('./music-auth-manager');
const { openLoginWindow } = require('./login-window');
const { restrictKugouLoginWindow } = require('./kugou-music-auth');

async function loginMusicAccount(mainWindow, platform, dataDir, { signal, writeLog, clientAuth = false } = {}) {
  platform = normalizeMusicPlatform(platform);
  if (platform === 'kugou' && clientAuth) {
    const { openKugouClientLoginWindow } = require('./kugou-client-login-window');
    let snapshot = null;
    const result = await openKugouClientLoginWindow({ BrowserWindow, mainWindow, signal,
      async onAuthorized(credentials, commitSignal) {
        snapshot = await saveKugouClientSession(dataDir, credentials, commitSignal || signal);
      },
    });
    return { platform, ...result, snapshot, state: await getMusicAuthState(platform, dataDir) };
  }
  const config = MUSIC_LOGIN_CONFIG[platform];
  const reservation = platform === 'kugou' && !signal?.aborted ? await prepareKugouLoginWindow(dataDir, signal) : null;
  let kugouWindow;
  let normalClose = false;
  let sessionCheck;
  let closeSave;
  const completion = openLoginWindow({
    BrowserWindow, config, mainWindow, title: `登录${config.name}`, signal, scope: 'music',
    // The QR window must not hand even a rejected login URL to the system browser.
    shell: platform === 'kugou' ? { openExternal() {} } : shell,
    onWindowReady: platform === 'kugou' ? win => {
      kugouWindow = win;
      win.on('close', () => { normalClose = true; });
      restrictKugouLoginWindow(win, mainWindow, reservation?.dispose);
    } : undefined,
    onEvent: event => { if (event === 'load-failed') reservation?.dispose(); },
    writeLog: (scope, details) => writeLog?.(scope, scope === 'music-login-load-failure' ? { platform, ...details } : details),
    // Commit once at close, after the official page can no longer change the signed-in account.
    async persistCookies() {
      if (!kugouWindow) return persistMusicCookieSnapshot(platform, dataDir);
      if (!kugouWindow.isDestroyed() || signal?.aborted) return null;
      if (normalClose && sessionCheck) await sessionCheck;
      return closeSave ??= persistMusicCookieSnapshot(platform, dataDir, normalClose ? reservation?.cancelAnonymous : undefined);
    },
    getSessionState() {
      const read = getMusicSessionState(platform);
      if (reservation) sessionCheck = read.then(state => {
        if (state.keyCookieNames.includes('KuGoo')) reservation.dispose();
      }, reservation.dispose);
      return read;
    },
    getAuthState: () => getMusicAuthState(platform, dataDir),
  });
  try {
    return { platform, ...await completion };
  } finally {
    reservation?.dispose();
  }
}

module.exports = { loginMusicAccount };
