'use strict';

const fs = require('node:fs');
const { getClientWindowBackground, bindClientAppearanceWindow } = require('./client-appearance');

function createDesktopMainWindow({
  BrowserWindow, preloadPath, iconPath, getThemeId, getSession, bindRequestAuth,
  onCloseRequest, onQuerySessionEnd = () => {}, onReady, writeLog, exists = fs.existsSync,
}) {
  let mainWindow = null;
  let baseUrl = '';

  function create(url, authorized = false) {
    baseUrl = url;
    const options = {
      width: 1260,
      height: 820,
      minWidth: 1024,
      minHeight: 680,
      show: false,
      title: 'LIRA',
      backgroundColor: getClientWindowBackground(url + (authorized ? '/admin' : '/license'), url, getThemeId()),
      frame: false,
      webPreferences: {
        session: getSession?.(),
        preload: preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
      },
    };
    if (exists(iconPath)) options.icon = iconPath;
    const window = new BrowserWindow(options);
    mainWindow = window;
    bindClientAppearanceWindow(window, url, getThemeId);
    bindRequestAuth(window);
    writeLog('window', { event: 'create', window: 'main' });

    function ready() {
      writeLog('window', { event: 'ready', window: 'main' });
      window.show();
      onReady();
    }
    function close(event) {
      event.preventDefault();
      onCloseRequest();
    }
    function maximized(value) {
      if (!window.isDestroyed()) window.webContents.send('desktop:window-maximized', value);
    }
    const maximize = () => maximized(true);
    const unmaximize = () => maximized(false);
    const syncMaximized = () => maximized(window.isMaximized());
    const contents = window.webContents;
    contents.on('did-finish-load', syncMaximized);
    window.once('ready-to-show', ready);
    window.on('close', close);
    window.on('query-session-end', onQuerySessionEnd);
    window.on('maximize', maximize);
    window.on('unmaximize', unmaximize);
    window.once('closed', () => {
      contents.removeListener('did-finish-load', syncMaximized);
      window.removeListener('ready-to-show', ready);
      window.removeListener('close', close);
      window.removeListener('query-session-end', onQuerySessionEnd);
      window.removeListener('maximize', maximize);
      window.removeListener('unmaximize', unmaximize);
      writeLog('window', { event: 'closed', window: 'main' });
      if (mainWindow === window) mainWindow = null;
    });
    return window;
  }

  function focus() {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }

  return { create, focus, getWindow: () => mainWindow, getBaseUrl: () => baseUrl };
}

module.exports = { createDesktopMainWindow };
