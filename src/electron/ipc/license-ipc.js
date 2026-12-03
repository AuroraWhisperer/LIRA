'use strict';

const { ACCOUNT_SWITCH_PAGE } = require('../../shared/admin-page-paths');
const { registerLicenseOverlayIpc } = require('./license-overlay-ipc');
const { registerLicenseSongsIpc } = require('./license-songs-ipc');
const { registerFontLibraryIpc } = require('./font-library-ipc');
const { registerLicenseFixedReplyIpc } = require('./license-fixed-reply-ipc');
const { registerLicenseViewerNameIpc } = require('./license-viewer-name-ipc');
const { createMainWindowIpcRegistrar } = require('./main-window-ipc');
const { safeState, safeErrorCode, safeErrorIndex, safeString, sanitizePublicUrl } = require('./license-public-values');
const { sanitizeWelcomeFieldErrors } = require('../../shared/welcome-settings-contract');
const { validateLoginInput } = require('../license/license-protocol');
const { displayAccountAvatar } = require('../license/account-avatar-projection');
const { createNavigationCancellation } = require('./navigation-cancellation');

const SAFE_GIFT_CATALOG_STATUSES = new Set(['required', 'running', 'updating', 'ready', 'error']);
const SAFE_GIFT_CATALOG_PHASES = new Set(['idle', 'catalog', 'images', 'complete', 'error']);
const ACCOUNT_ERRORS = new Set([
  'ACCOUNT_NAME_LENGTH', 'ACCOUNT_NAME_INVALID', 'ACCOUNT_NAME_MISMATCH', 'ACCOUNT_REGISTRY_UNAVAILABLE',
  'ACCOUNT_WORKSPACE_UNAVAILABLE', 'WORKSPACE_PORT_UNAVAILABLE', 'ACTIVATION_ACCOUNT_MISMATCH',
  'ACTIVATION_CODE_EXPIRED', 'ACTIVATION_CODE_INVALID', 'ACTIVATION_CODE_NOT_USABLE', 'ACTIVATION_CODE_PURPOSE_MISMATCH',
  'ACTIVATION_PROOF_INVALID', 'BUILD_ID_REQUIRED', 'BUILD_NOT_ALLOWED', 'CHALLENGE_ALREADY_USED', 'CHALLENGE_EXPIRED',
  'CHALLENGE_MISMATCH', 'CHALLENGE_NOT_FOUND', 'CHALLENGE_PROTOCOL_MISMATCH', 'CHALLENGE_PURPOSE_MISMATCH',
  'DEVICE_ATTESTATION_INVALID', 'DEVICE_ATTESTATION_REQUIRED', 'DEVICE_ATTESTATION_UNAVAILABLE', 'DEVICE_AUTH_EPOCH_CHANGED',
  'DEVICE_BINDING_INCOMPLETE', 'DEVICE_ENROLLMENT_INVALID', 'DEVICE_FINGERPRINT_MISMATCH', 'DEVICE_HARDWARE_UNSUPPORTED',
  'DEVICE_ENROLLMENT_PAUSED', 'DEVICE_RECOVERY_PAUSED', 'DEVICE_IDENTITY_AMBIGUOUS', 'DEVICE_KEY_ACCESS_DENIED', 'DEVICE_KEY_ALREADY_REGISTERED',
  'DEVICE_KEY_BUSY', 'DEVICE_KEY_CORRUPT', 'DEVICE_KEY_MISSING', 'DEVICE_KEY_MISMATCH', 'DEVICE_KEY_UNAVAILABLE',
  'DEVICE_TPM_HELPER_UNAVAILABLE', 'DEVICE_TPM_HELPER_UNTRUSTED', 'DEVICE_NOT_FOUND',
  'DEVICE_ORIGINAL_KEY_REQUIRED', 'DEVICE_RECOVERY_REQUIRED', 'DEVICE_RECOVERY_TARGET_CHANGED', 'DEVICE_REVOKED',
  'DEVICE_SESSION_INVALID', 'DEVICE_TOKEN_INVALID', 'FINGERPRINT_UNAVAILABLE', 'INTEGRITY_NOT_VERIFIED',
  'INVALID_CREDENTIALS', 'INVALID_DEVICE_PROOF', 'INVALID_RESPONSE', 'LICENSE_NOT_AUTHORIZED', 'LICENSE_REVOKED',
  'LOGIN_CODE_ACCOUNT_MISMATCH', 'LOGIN_CODE_EXPIRED', 'LOGIN_CODE_REVOKED', 'LOGIN_CODE_USED', 'LOGIN_CONTEXT_CHANGED',
  'LOGIN_INPUT_INVALID', 'NETWORK_UNAVAILABLE', 'PAIRING_CODE_ADMIN_ONLY', 'PASSWORD_REQUIRED', 'PASSWORD_TOO_LONG',
  'PASSWORD_TOO_SHORT', 'RATE_LIMITED', 'RECEIPT_STORAGE_UNAVAILABLE', 'REMEMBERED_LOGIN_INVALID', 'REQUEST_TIMEOUT', 'SESSION_REVOKED',
  'SESSION_SUPERSEDED', 'SIGNATURE_INVALID', 'STREAMER_DISABLED', 'TOO_MANY_ACTIVATION_ATTEMPTS',
  'TOO_MANY_CHALLENGE_ATTEMPTS', 'TOO_MANY_LOGIN_ATTEMPTS', 'HTTP_429',
]);

function accountError(error) {
  const code = safeErrorCode(error);
  return ACCOUNT_ERRORS.has(code) || /^HTTP_5\d\d$/.test(code) ? code : 'LICENSE_ERROR';
}

function registerLicenseIpc(options = {}) {
  const {
    ipcMain,
    licenseManager,
    giftCatalog = null,
    getMainWindow = () => null,
    getDesktopBaseUrl = () => '',
  } = options;
  if (!ipcMain || !licenseManager) throw new Error('License IPC dependencies are required.');

  const register = createMainWindowIpcRegistrar({
    ipcMain, getMainWindow, getDesktopBaseUrl, allowLicense: true,
    onInvalidSource: () => ({ ok: false, state: safeState(licenseManager.getState()), error: 'IPC_SOURCE_INVALID' }),
  });
  const channels = new Set();
  const candidateNavigation = createNavigationCancellation(() => licenseManager.cancelCandidate?.());
  const bindCandidate = () => {
    const contents = getMainWindow()?.webContents;
    if (contents?.on) candidateNavigation.bind(contents);
  };
  const safeHandle = (channel, handler) => {
    register(channel, async (_event, payload) => {
      try {
        return await handler(payload);
      } catch (error) {
        const response = {
          ok: false,
          state: safeState(licenseManager.getState()),
          error: safeErrorCode(error),
        };
        const index = safeErrorIndex(error?.index);
        if (index !== undefined) response.index = index;
        const fieldErrors = sanitizeWelcomeFieldErrors(error?.fieldErrors);
        if (fieldErrors.length) response.fieldErrors = fieldErrors;
        return response;
      }
    });
    channels.add(channel);
  };

  safeHandle('license:get-state', () => sanitizeStateResponse(licenseManager.getSnapshot()));
  const loginPage = new Set(['/license']);
  const settingsPage = new Set(['/', '/admin', '/settings']);
  function accountHandle(channel, allowedPaths, argumentCount, handler) {
    const registerAccount = createMainWindowIpcRegistrar({ ipcMain, getMainWindow, getDesktopBaseUrl, allowedPaths });
    registerAccount(channel, async (event, payload) => {
      try { return await handler(payload, event); }
      catch (error) { return { ok: false, error: accountError(error) }; }
    }, { argumentCount });
    channels.add(channel);
  }
  const navigate = path => getMainWindow().loadURL(getDesktopBaseUrl() + path);
  accountHandle('license:list-accounts', loginPage, 0, () => {
    const { accounts, switching, canRememberLogin, canSavePassword } = licenseManager.listAccounts();
    return { ok: true, switching: switching === true, canRememberLogin: canRememberLogin === true,
      canSavePassword: canSavePassword === true, accounts: accounts.map(entry => ({
      accountName: safeString(entry.accountName, 32), current: entry.current === true, remembered: entry.remembered === true,
      accountAvatar: displayAccountAvatar(entry.accountAvatar),
      ...(entry.passwordSaved === true && { passwordSaved: true }),
    })) };
  });
  accountHandle('license:get-selected-account-password', loginPage, 1, accountName => {
    const checked = validateLoginInput({ accountName });
    if (!checked.ok) return checked;
    const saved = licenseManager.getSavedPassword(checked.accountName);
    if (!saved) return { ok: true };
    return { ok: true, password: saved.password, expiresAt: saved.expiresAt };
  });
  accountHandle('license:login', loginPage, 1, async (payload, event) => {
    const input = validateLoginInput(payload);
    if (!input.ok) return input;
    const frame = event.senderFrame;
    const switchUrl = getDesktopBaseUrl() + ACCOUNT_SWITCH_PAGE;
    const fromSwitcher = frame.url === switchUrl;
    bindCandidate();
    const result = sanitizeLoginResponse(await licenseManager.login(payload));
    if (fromSwitcher && result.step === 'authorized' && getMainWindow()?.webContents.mainFrame === frame && frame.url === switchUrl) {
      options.onAccountSwitchAuthorized?.();
    }
    return result;
  });
  accountHandle('license:forget-account', loginPage, 1, async payload => {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
      !Object.hasOwn(payload, 'accountName') || Object.keys(payload).length !== 1) return { ok: false, error: 'LOGIN_INPUT_INVALID' };
    const checked = validateLoginInput({ accountName: payload.accountName });
    if (!checked.ok) return checked;
    return sanitizeAccountAction(await licenseManager.forgetAccount({ accountName: checked.accountName }));
  });
  accountHandle('license:open-account-switcher', settingsPage, 0, async () => {
    if (!licenseManager.isAuthorized()) return { ok: false, error: 'LICENSE_NOT_AUTHORIZED' };
    const result = licenseManager.openAccountSwitcher();
    if (result.ok) {
      try { await navigate(ACCOUNT_SWITCH_PAGE); }
      catch (error) { licenseManager.cancelAccountSwitch(); throw error; }
    }
    return sanitizeAccountAction(result);
  });
  accountHandle('license:cancel-account-switch', loginPage, 0, async () => {
    const result = licenseManager.cancelAccountSwitch();
    if (result.ok) {
      const target = licenseManager.isAuthorized() ? '/admin?desktop=1' : '/license';
      try { await navigate(target); }
      catch { return { ok: false, error: 'ACCOUNT_RETURN_PAGE_UNAVAILABLE' }; }
    }
    return sanitizeAccountAction(result);
  });
  accountHandle('license:logout', new Set([...settingsPage, ...loginPage]), 0, async (_payload, event) => {
    const recoveryPage = loginPage.has(new URL(event.senderFrame.url).pathname);
    const permitted = recoveryPage ? licenseManager.canLogoutOffline?.() : licenseManager.isAuthorized();
    if (!permitted) return { ok: false, error: 'LICENSE_NOT_AUTHORIZED' };
    return sanitizeAccountAction(await licenseManager.logout());
  });
  const activate = (payload) => {
    const input = validateActivationPayload(payload);
    if (!input.ok) return input;
    bindCandidate();
    return licenseManager.activate(input).then((result) => sanitizeActivationResponse(result));
  };
  accountHandle('license:activate', loginPage, 1, activate);
  async function reconnect(operation) {
    await operation();
    const snapshot = licenseManager.getSnapshot();
    return {
      ok: licenseManager.getState() === licenseManager.LicenseState.AUTHORIZED,
      ...sanitizeStateSnapshot(snapshot),
    };
  }
  safeHandle('license:retry', () => reconnect(licenseManager.retry));
  accountHandle('license:resume-connection', loginPage, 0, () => reconnect(licenseManager.resume));
  if (giftCatalog) {
    safeHandle('license:get-gift-catalog-state', () => ({
      ok: true,
      ...sanitizeGiftCatalogState(giftCatalog.getState?.()),
    }));
    safeHandle('license:retry-gift-catalog', async () => {
      if (safeState(licenseManager.getState()) !== 'authorized') {
        return {
          ok: false,
          ...sanitizeGiftCatalogState({
            status: 'required',
            phase: 'idle',
            error: 'LICENSE_REQUIRED',
          }),
        };
      }
      const snapshot = await giftCatalog.initialize?.();
      const state = sanitizeGiftCatalogState(snapshot || giftCatalog.getState?.());
      return { ok: state.status === 'ready', ...state };
    });
  }
  safeHandle('license:get-profile', () =>
    licenseManager.getProfile().then((snapshot) => ({ ok: true, ...sanitizeStateSnapshot(snapshot) })),
  );
  registerLicenseOverlayIpc({ safeHandle, licenseManager, onOverlaySettings: options.onOverlaySettings });
  registerLicenseFixedReplyIpc({ safeHandle, licenseManager, onFixedReplySettings: options.onFixedReplySettings });
  registerLicenseViewerNameIpc({ safeHandle, licenseManager });
  registerLicenseSongsIpc({ safeHandle, licenseManager, getCloudSyncController: options.getCloudSyncController });
  const disposeFontLibrary = registerFontLibraryIpc({ safeHandle, licenseManager, getMainWindow,
    fontLibrary: options.fontLibrary });

  const disposeLicenseState = licenseManager.onStateChanged((snapshot) => {
    const window = getMainWindow();
    if (window && !window.isDestroyed?.())
      window.webContents.send('license:state-changed', sanitizeStateSnapshot(snapshot));
  });
  const disposeGiftCatalogState = giftCatalog?.onStateChanged?.((snapshot) => {
    const window = getMainWindow();
    if (window && !window.isDestroyed?.())
      window.webContents.send('license:gift-catalog-state-changed', sanitizeGiftCatalogState(snapshot));
  });
  return () => {
    candidateNavigation.unbind();
    licenseManager.cancelCandidate?.();
    for (const channel of channels) ipcMain.removeHandler(channel);
    channels.clear();
    disposeFontLibrary();
    disposeGiftCatalogState?.();
    disposeLicenseState?.();
  };
}

function sanitizeStateResponse(snapshot = {}) {
  return { ok: true, ...sanitizeStateSnapshot(snapshot) };
}

function sanitizeActivationResponse(result = {}) {
  const response = { ok: result?.ok === true, state: safeState(result?.state) };
  const error = sanitizeOptionalError(result?.error);
  if (error) response.error = error;
  const streamer = sanitizeStreamer(result?.streamer);
  if (streamer) response.streamer = streamer;
  if (result.ok && result.step === 'relaunch') response.step = 'relaunch';
  return response;
}

function sanitizeAccountAction(result) {
  if (result?.ok !== true) return { ok: false, error: accountError({ code: result?.error }) };
  return result.step === 'relaunch' ? { ok: true, step: 'relaunch' } : { ok: true };
}

function sanitizeLoginResponse(result) {
  if (!result?.ok) {
    const failure = sanitizeAccountAction(result);
    if (Number.isSafeInteger(result?.retryAfterMs) && result.retryAfterMs >= 0) failure.retryAfterMs = result.retryAfterMs;
    return failure;
  }
  if (result.step === 'authorized') return { ok: true, step: 'authorized', state: 'authorized' };
  if (result.step === 'relaunch') return { ok: true, step: 'relaunch' };
  if (result.step === 'code_required' && ['device_changed', 'hardware_unsupported', 'unregistered_key', 'legacy_server'].includes(result.reason)) {
    const response = { ok: true, step: result.step, reason: result.reason };
    if (result.codeError) response.codeError = accountError({ code: result.codeError });
    return response;
  }
  return { ok: false, error: 'INVALID_RESPONSE' };
}

function sanitizeStateSnapshot(snapshot = {}) {
  const response = {
    state: safeState(snapshot?.state),
    error: sanitizeOptionalError(snapshot?.error),
  };
  if (Number.isSafeInteger(snapshot.retryAfterMs) && snapshot.retryAfterMs >= 0) response.retryAfterMs = snapshot.retryAfterMs;
  const streamer = sanitizeStreamer(snapshot?.streamer);
  if (streamer) response.streamer = streamer;
  const device = sanitizeDevice(snapshot?.device);
  if (device) response.device = device;
  return response;
}

function sanitizeGiftCatalogState(snapshot = {}) {
  const total = safeNonNegativeInteger(snapshot?.total);
  const completedAtMs = Date.parse(safeString(snapshot?.completedAt, 32));
  const completed = Math.min(safeNonNegativeInteger(snapshot?.completed), total);
  return {
    status: SAFE_GIFT_CATALOG_STATUSES.has(snapshot?.status) ? snapshot.status : 'required',
    background: snapshot?.background === true,
    phase: SAFE_GIFT_CATALOG_PHASES.has(snapshot?.phase) ? snapshot.phase : 'idle',
    completed,
    total,
    available: Math.min(safeNonNegativeInteger(snapshot?.available), completed),
    failed: Math.min(safeNonNegativeInteger(snapshot?.failed), completed),
    percent: Math.min(100, safeNonNegativeInteger(snapshot?.percent)),
    currentGiftId: safeString(snapshot?.currentGiftId, 32),
    currentGiftName: safeString(snapshot?.currentGiftName, 100),
    completedAt: Number.isFinite(completedAtMs) ? new Date(completedAtMs).toISOString() : null,
    error: sanitizeOptionalError(snapshot?.error),
    warning: sanitizeOptionalError(snapshot?.warning),
  };
}

function safeNonNegativeInteger(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : 0;
}

function sanitizeOptionalError(value) {
  if (value === undefined || value === null || value === '') return null;
  return safeErrorCode({ code: value });
}

function sanitizeStreamer(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const result = {
    accountName: safeString(value.accountName, 32),
    displayName: safeString(value.displayName || value.accountName, 80),
    subdomain: safeString(value.subdomain, 63),
  };
  const songPageUrl = sanitizePublicUrl(value.songPageUrl);
  if (songPageUrl !== undefined) result.songPageUrl = songPageUrl;
  const manageUrl = sanitizePublicUrl(value.manageUrl);
  if (manageUrl !== undefined) result.manageUrl = manageUrl;
  return result;
}

function sanitizeDevice(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return {
    id: safeString(value.id, 128),
    name: safeString(value.name, 100),
    status: safeString(value.status, 32),
    licenseId: safeString(value.licenseId, 128),
  };
}

function validateActivationPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload))
    return {
      ok: false,
      state: 'needs_activation',
      error: 'ACTIVATION_INPUT_INVALID',
    };
  const accountName = safeString(payload.accountName, 65);
  const password = safeString(payload.password, 257);
  const activationCode = safeString(payload.activationCode, 257);
  if (payload.savePassword !== undefined && typeof payload.savePassword !== 'boolean')
    return { ok: false, state: 'needs_activation', error: 'ACTIVATION_INPUT_INVALID' };
  if (accountName.length > 64)
    return {
      ok: false,
      state: 'needs_activation',
      error: 'ACCOUNT_NAME_LENGTH',
    };
  if (password.length > 256) return { ok: false, state: 'needs_activation', error: 'PASSWORD_TOO_LONG' };
  if (activationCode.length > 256)
    return {
      ok: false,
      state: 'needs_activation',
      error: 'ACTIVATION_CODE_INVALID',
    };
  if (!accountName || !password || !activationCode)
    return {
      ok: false,
      state: 'needs_activation',
      error: 'ACTIVATION_INPUT_INVALID',
    };
  return { ok: true, accountName, password, activationCode, ...(payload.savePassword !== undefined && { savePassword: payload.savePassword }) };
}

module.exports = { registerLicenseIpc, validateActivationPayload };
