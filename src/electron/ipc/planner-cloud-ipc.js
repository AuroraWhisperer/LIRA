'use strict';

const { createMainWindowIpcRegistrar, isMainWindowIpcSource } = require('./main-window-ipc');
const { normalizeErrorCode } = require('../license/remote-license-error');

function registerPlannerCloudIpc({ ipcMain, controller, reminders, getMainWindow, getDesktopBaseUrl }) {
  const source = { getMainWindow, getDesktopBaseUrl, allowedPaths: new Set(['/admin']) };
  const register = createMainWindowIpcRegistrar({ ipcMain, ...source });
  const channels = ['planner-cloud:get-account', 'planner-cloud:read', 'planner-cloud:update'];
  let disposed = false;

  register(channels[0], event => {
    const account = controller.getAccount();
    if (account) reminders?.bindFrame(event.senderFrame);
    return account;
  }, { argumentCount: 0 });
  function handle(operation) {
    return async (event, owner, input) => {
      try {
        const data = await operation(owner, input);
        if (disposed || !isMainWindowIpcSource(event, source)) return { ok: false, error: 'IPC_SOURCE_INVALID' };
        if (controller.getAccount()?.owner !== owner) return { ok: false, error: 'PLANNER_OWNER_CHANGED' };
        return { ok: true, data };
      } catch (error) {
        const result = { ok: false, error: normalizeErrorCode(error?.code, 'CLOUD_SYNC_FAILED') };
        if (Number.isSafeInteger(error?.retryAfterMs) && error.retryAfterMs >= 0) result.retryAfterMs = error.retryAfterMs;
        return result;
      }
    };
  }
  register(channels[1], handle(controller.read), { argumentCount: 2 });
  register(channels[2], handle(controller.update), { argumentCount: 2 });

  const unsubscribe = controller.onChange(({ owner, revision }) => {
    // The admin document may already have gone away when the account stops.
    if (owner === null) reminders?.clear();
    const window = getMainWindow();
    if (!window || window.isDestroyed()) return;
    const sender = window.webContents;
    if (!sender.isDestroyed() && isMainWindowIpcSource({ sender, senderFrame: sender.mainFrame }, source)) {
      sender.send('planner-cloud:changed', { owner, revision });
    }
  });
  return () => {
    if (disposed) return;
    disposed = true;
    unsubscribe();
    for (const channel of channels) ipcMain.removeHandler(channel);
  };
}

module.exports = { registerPlannerCloudIpc };
