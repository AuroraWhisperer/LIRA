'use strict';

const { LOCAL_AUDIO_EXTENSIONS } = require('../local-audio-formats');

const fs = require('node:fs');
const path = require('node:path');
const { createMainWindowIpcRegistrar } = require('./main-window-ipc');

function registerMusicIpc({
  ipcMain,
  dialog,
  getMainWindow,
  getDesktopBaseUrl,
  getDesktopRuntime,
  getAppDataPath,
  getLocalMediaAccess,
  getMusicAuthState,
  loginMusicAccount,
  logoutMusicAccount,
  clearMusicBrowserCache,
  getMusicProviderRegistry,
  acknowledgePlaybackFlush,
  writePlaybackSnapshot,
}) {
  const handle = createMainWindowIpcRegistrar({ ipcMain, getMainWindow, getDesktopBaseUrl });
  handle('music:get-auth-state', function (_event, platform) {
    return getMusicAuthState(platform);
  });
  handle('music:login', function (_event, platform) {
    return loginMusicAccount(platform);
  });
  handle('music:logout', function (_event, platform) {
    return logoutMusicAccount(platform);
  });
  handle('music:clear-cache', function () {
    return clearMusicBrowserCache();
  });
  handle('music:provider-health', async function (_event, platform) {
    return getMusicProviderRegistry().healthCheck(platform);
  });
  handle('music:select-local-files', async function () {
    const result = await dialog.showOpenDialog(getMainWindow(), {
      title: '选择本地音频文件',
      properties: ['openFile', 'multiSelections'],
      filters: [
        {
          name: '音频文件',
          extensions: LOCAL_AUDIO_EXTENSIONS.map((extension) => extension.slice(1)),
        },
      ],
    });
    if (result.canceled) return { ok: true, canceled: true, files: [] };
    const localMediaAccess = getLocalMediaAccess();
    const selectedPaths = result.filePaths || [];
    localMediaAccess.allowPaths(selectedPaths);
    const files = selectedPaths.map((filePath) => ({
      path: filePath,
      name: path.basename(filePath),
      ext: path.extname(filePath),
    }));
    return { ok: true, canceled: false, files };
  });
  handle('music:get-recent-local-files', function () {
    const localMediaAccess = getLocalMediaAccess();
    if (!localMediaAccess || typeof localMediaAccess.getAllowedPaths !== 'function') return { files: [] };
    const files = localMediaAccess
      .getAllowedPaths()
      .filter((filePath) => {
        try {
          return fs.existsSync(filePath);
        } catch (_) {
          return false;
        }
      })
      .map((filePath) => ({
        path: filePath,
        name: path.basename(filePath),
        ext: path.extname(filePath),
      }));
    return { files };
  });
  handle('music:select-wesing-cache', async function () {
    const desktopRuntime = getDesktopRuntime();
    const savedPath =
      desktopRuntime && typeof desktopRuntime.getSetting === 'function'
        ? desktopRuntime.getSetting('weSingCachePath')
        : '';
    const result = await dialog.showOpenDialog(getMainWindow(), {
      title: '选择全民 K 歌 WeSingCache 目录',
      defaultPath: savedPath || getAppDataPath(),
      properties: ['openDirectory'],
    });
    if (result.canceled) return { ok: true, canceled: true, path: '' };
    return {
      ok: true,
      canceled: false,
      path: (result.filePaths || [])[0] || '',
    };
  });
  handle('music:resolve-local-media-urls', async function (_event, paths) {
    const results = {};
    const list = Array.isArray(paths) ? paths : [];
    for (const filePath of list) {
      try {
        const resolved = path.resolve(filePath);
        const canonical = await fs.promises.realpath(resolved).catch(() => null);
        if (canonical && getLocalMediaAccess()?.isCanonicalAllowed(canonical)) {
          const encoded = Buffer.from(filePath, 'utf8').toString('base64url');
          results[filePath] = {
            ok: true,
            url: `local-media://media/${encoded}`,
          };
        } else {
          results[filePath] = {
            ok: false,
            reason: canonical ? 'not-allowed' : 'missing',
          };
        }
      } catch (_) {
        results[filePath] = { ok: false, reason: 'error' };
      }
    }
    return { results };
  });
  handle('playback:save-state', function (_event, data) {
    return writePlaybackSnapshot((data && data.payload) || {}, (data && data.clientId) || 'default');
  });
  handle('playback:flush-ack', function (_event, queryId) {
    return { ok: acknowledgePlaybackFlush(queryId) };
  });
}

module.exports = { registerMusicIpc };
