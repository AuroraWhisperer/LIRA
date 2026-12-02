'use strict';

const { ADMIN_PAGE_PATHS } = require('../../shared/admin-page-paths');

const { hasExactOrigin } = require('../local-media-access');
const ADMIN_PATHS = new Set(ADMIN_PAGE_PATHS);

function isMainWindowIpcSource(event, { getMainWindow, getDesktopBaseUrl, allowLicense = false, allowedPaths = ADMIN_PATHS }) {
  const window = getMainWindow();
  const frame = event?.senderFrame;
  if (
    !window ||
    window.isDestroyed() ||
    event?.sender !== window.webContents ||
    frame !== window.webContents.mainFrame ||
    !hasExactOrigin(frame?.url, getDesktopBaseUrl())
  ) return false;
  const pathname = new URL(frame.url).pathname;
  return allowedPaths.has(pathname) || (allowLicense && pathname === '/license');
}

function createMainWindowIpcRegistrar(options) {
  const { ipcMain, onInvalidSource = () => ({ ok: false, error: 'IPC_SOURCE_INVALID' }) } = options;
  return (channel, handler, { argumentCount } = {}) => {
    ipcMain.handle(channel, (event, ...args) => {
      if (!isMainWindowIpcSource(event, options)) return onInvalidSource();
      if (argumentCount !== undefined && args.length !== argumentCount) return { ok: false, error: 'IPC_ARGUMENTS_INVALID' };
      return handler(event, ...args);
    });
  };
}

module.exports = { createMainWindowIpcRegistrar, isMainWindowIpcSource };
