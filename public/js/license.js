import { showConfirmationDialog } from './shared/confirmation-dialog.js';
import { createLicenseAccountForm } from './license-account-form.js';
import { isClientBuildError, licenseErrorMessage } from './license-errors.js';
import { createLicensePreparation } from './license-preparation.js';

const api = window.liraLicense;
const get = id => document.getElementById(id);
const loginCard = get('licenseLoginCard');
const submitButton = get('licenseSubmitBtn');
const retryButton = get('licenseRetryBtn');
const cancelButton = get('licenseCancelSwitch');
const recoveryLogout = get('licenseRecoveryLogout');
const updateLink = get('licenseUpdateLink');
const status = get('licenseStatus');
let snapshot = { state: 'needs_activation' };
let accounts = { accounts: [], switching: false };
let choosingFromRecovery = false;
let returnedToLogin = false;
let activity = '';
let revision = 0;
let stateRevision = 0;
let admittedAccount = '';
let buildBlockVisible = false;
let stateDuringCancel = null;
const renewalWait = { until: 0, timer: null };
const loginWait = { until: 0, timer: null, message: '', code: '' };
let pageFailure = '';
let disposed = false;

const form = createLicenseAccountForm({
  api,
  onEdit() {
    revision++;
    activity = '';
    showLoginPrompt();
    syncControls();
  },
  onReturnCurrent: cancelSwitch,
});
const preparation = createLicensePreparation({ api, onBack: returnToLogin });

function blockedByClientBuild() {
  return !accounts.switching && !choosingFromRecovery && snapshot.state === 'blocked' && isClientBuildError(snapshot.error);
}

function setStatus(message, tone = '', code) {
  status.textContent = message;
  status.className = `license-status${tone ? ` ${tone}` : ''}`;
  updateLink.hidden = !(isClientBuildError(code) || (blockedByClientBuild() && !pageFailure));
}

function showError(code, operation) {
  setStatus(licenseErrorMessage(code, operation), 'error', code);
}

function responseError(result) {
  return Object.assign(new Error(), { code: result?.error });
}

function showLoginPrompt(error) {
  if (loginWait.until > Date.now()) setStatus(loginWait.message, 'error', loginWait.code);
  else if (error) showError(error);
  else if (accounts.switching && form.currentSelected) setStatus('展开列表选择其他账号。登录成功后，原账号在本机的直播组件会停止输出。');
  else setStatus(form.currentSelected ? '展开账号列表，选择其他账号。' : '');
}

function activeName() {
  return snapshot.streamer?.accountName || admittedAccount || accounts.accounts.find(account => account.current)?.accountName || '';
}

function resetAccountForm() {
  const ordinaryEntry = snapshot.state === 'needs_activation' && !snapshot.error;
  form.setAccounts(accounts, ordinaryEntry ? '' : activeName());
}

function recoveryView() {
  return !accounts.switching && !choosingFromRecovery && Boolean(activeName()) &&
    ['needs_connection', 'checking'].includes(snapshot.state);
}

function canLeaveRecovery() {
  return recoveryView() && snapshot.state === 'needs_connection' && typeof api?.logout === 'function' &&
    accounts.accounts.some(account => account.current && account.accountName === activeName());
}

function preparingWorkspace() {
  return snapshot.state === 'authorized' && !accounts.switching && !choosingFromRecovery && !returnedToLogin;
}

function syncControls() {
  const recovering = recoveryView();
  const updateRequired = blockedByClientBuild();
  if (updateRequired && !buildBlockVisible) form.setMode(form.registration);
  buildBlockVisible = updateRequired;
  const returnFailed = pageFailure === 'return';
  const waiting = activity === 'handoff' || activity === 'loading' || Boolean(pageFailure);
  const locked = Boolean(activity);
  const hideFields = recovering || updateRequired || waiting;
  get('licenseContext').hidden = !returnFailed && (!(recovering || accounts.switching || updateRequired) || waiting);
  get('licenseContextTitle').textContent = returnFailed ? '返回账号页面' : updateRequired ? '更新 LIRA 后继续'
    : recovering ? `重新连接「${activeName()}」` : '切换 LIRA 账号';
  get('licenseAccountModes').hidden = hideFields || accounts.switching;
  get('licenseLoginMode').disabled = get('licenseRegisterMode').disabled = locked;
  get('licenseFields').hidden = hideFields;
  get('licenseFields').disabled = locked || updateRequired || returnFailed;
  form.syncPasswordFill(!hideFields && !preparingWorkspace() && activity !== 'cancel' && activity !== 'forget');
  const canSubmit = form.registration ? api?.activate : api?.login || (!accounts.switching && api?.activate);
  submitButton.hidden = hideFields || form.currentSelected;
  submitButton.disabled = locked || loginWait.until > Date.now() || !canSubmit;
  const canRetry = !accounts.switching && !choosingFromRecovery &&
    (['needs_connection', 'blocked'].includes(snapshot.state) || recovering || returnedToLogin);
  retryButton.hidden = !pageFailure && (waiting || !canRetry);
  retryButton.disabled = locked || (!pageFailure && !returnedToLogin && renewalWait.until > Date.now());
  retryButton.className = recovering || pageFailure ? 'license-submit' : 'license-retry';
  retryButton.textContent = returnFailed ? '重新打开账号页' : pageFailure ? '重新读取账号' : returnedToLogin ? '继续准备'
    : snapshot.state === 'blocked' ? '重新验证' : '重试连接';
  get('licenseChooseAccount').hidden = !recovering || waiting || !api?.login;
  get('licenseChooseAccount').disabled = locked;
  recoveryLogout.hidden = waiting || !canLeaveRecovery();
  recoveryLogout.disabled = locked;
  cancelButton.hidden = !(accounts.switching || choosingFromRecovery) || waiting;
  cancelButton.disabled = locked && !(activity === 'login' && accounts.switching);
  cancelButton.textContent = choosingFromRecovery ? '返回原账号' : '取消切换';
}

function respectRetryAfter(wait, ms) {
  if (!Number.isSafeInteger(ms) || ms <= 0) return;
  wait.until = Math.max(wait.until, Date.now() + ms);
  clearTimeout(wait.timer);
  // Browsers accept at most a signed 32-bit delay for a single timer.
  function waitUntilAllowed() {
    const remaining = wait.until - Date.now();
    wait.timer = remaining > 0 ? setTimeout(waitUntilAllowed, Math.min(remaining, 2_147_483_647)) : null;
    syncControls();
  }
  waitUntilAllowed();
}

function presentState() {
  syncControls();
  const preparing = preparingWorkspace();
  loginCard.hidden = preparing;
  if (preparing) {
    form.clearSecrets();
    preparation.show(activeName());
    return;
  }
  preparation.hide();
  if (accounts.switching || choosingFromRecovery) return;
  if (snapshot.state === 'blocked') showError(snapshot.error);
  else if (!recoveryView() && loginWait.until > Date.now()) setStatus(loginWait.message, 'error', loginWait.code);
  else if (returnedToLogin) setStatus('本机授权已通过，可继续准备。', 'good');
  else if (snapshot.state === 'checking') setStatus('正在检查本机设备授权…', 'loading');
  else if (snapshot.state === 'authorizing') setStatus('正在验证账号与本机授权…', 'loading');
  else if (snapshot.error) showError(snapshot.error);
  else if (snapshot.state === 'needs_connection') setStatus(renewalWait.until > Date.now()
    ? '暂时无法重新连接，请稍后重试。' : '尚未连接授权服务器，请重试连接。', 'error');
  else setStatus(api?.login || api?.activate ? '' : '登录功能未就绪，请重启 LIRA 后重试。');
}

function receiveState(next) {
  if (disposed || activity === 'handoff') return;
  if (admittedAccount && next.streamer?.accountName && next.streamer.accountName !== admittedAccount) return;
  // A return navigation can settle after a renewal of the original account.
  if (activity === 'cancel') {
    stateDuringCancel = next;
    return;
  }
  stateRevision++;
  if (activity === 'loading' || pageFailure) {
    snapshot = next;
    return;
  }
  // Keep the original session for “返回原账号”, even while a candidate login is pending.
  if (choosingFromRecovery) {
    if (next.streamer?.accountName && next.streamer.accountName !== activeName()) return;
    snapshot = next;
    respectRetryAfter(renewalWait, next.retryAfterMs);
    return;
  }
  // A renewal of the original session is not the result of a candidate login.
  if ((accounts.switching || activity === 'login') && next.state === 'authorized') return;
  const wasRecovering = recoveryView();
  const originalLost = (accounts.switching || snapshot.state === 'authorized') && ['needs_connection', 'blocked'].includes(next.state) &&
    (!next.streamer?.accountName || next.streamer.accountName === activeName());
  if (originalLost) {
    revision++;
    activity = '';
    accounts = { ...accounts, switching: false };
    choosingFromRecovery = false;
  } else if ((activity && activity !== 'retry') || accounts.switching) {
    return;
  }
  if (next.state !== 'authorized') returnedToLogin = false;
  snapshot = next;
  if (originalLost || (wasRecovering && !recoveryView() && next.state !== 'authorized')) resetAccountForm();
  respectRetryAfter(renewalWait, next.retryAfterMs);
  presentState();
}

async function initialize() {
  const request = ++revision;
  const initialState = stateRevision;
  activity = 'loading';
  if (pageFailure) setStatus('正在重新读取本机账号…', 'loading');
  pageFailure = '';
  syncControls();
  try {
    const [list, state] = await Promise.all([api?.listAccounts?.(), api?.getState?.()]);
    if (request !== revision) return;
    if (api?.listAccounts && (!Array.isArray(list?.accounts) || typeof list.switching !== 'boolean'))
      throw responseError(list);
    if (api?.getState && initialState === stateRevision && (!state?.state || state.ok === false))
      throw responseError(state);
    accounts = list || { accounts: [], switching: false };
    if (state && initialState === stateRevision) snapshot = state;
    activity = '';
    if (accounts.switching && ['needs_connection', 'blocked'].includes(snapshot.state)) receiveState(snapshot);
    else {
      resetAccountForm();
      respectRetryAfter(renewalWait, snapshot.retryAfterMs);
      if (accounts.switching || choosingFromRecovery) showLoginPrompt(accounts.switching && snapshot.error);
      presentState();
    }
    if (!loginCard.hidden && !get('licenseFields').hidden) form.focusEntry();
  } catch (error) {
    if (request !== revision) return;
    activity = '';
    pageFailure = 'load';
    syncControls();
    showError(error?.code, '读取本机账号');
    retryButton.focus();
  }
}

function waitForNavigation(message) {
  activity = 'handoff';
  form.clearSecrets();
  syncControls();
  setStatus(message, 'loading');
}

async function submit(event) {
  event.preventDefault();
  if (form.pendingFill) {
    const selection = revision;
    await form.pendingFill;
    if (selection !== revision) return;
  }
  if (activity || submitButton.hidden || submitButton.disabled) return;
  const { input, quick, error, field } = form.submission();
  if (error) {
    setStatus(error, 'error');
    field.focus();
    return;
  }
  const request = ++revision;
  const useLogin = !form.registration && typeof api.login === 'function';
  activity = 'login';
  syncControls();
  setStatus('正在验证账号与本机授权…', 'loading');
  let result;
  try {
    // Older preloads only expose activate. The legacy form requires an administrator code.
    result = useLogin ? await api.login(input) : await api.activate(input);
  } catch (error) {
    result = { ok: false, error: error?.code };
  }
  if (request !== revision) return;
  activity = '';
  syncControls();
  if (useLogin && result?.ok === true && result.step === 'code_required') {
    setStatus(form.requireCode(result), result.codeError ? 'error' : '');
    return;
  }
  if (result?.ok === true && result.step === 'relaunch') {
    waitForNavigation(`正在打开「${input.accountName}」的工作区…`);
    return;
  }
  if (result?.ok === true && (useLogin ? result.step === 'authorized' : result.state === 'authorized')) {
    admittedAccount = input.accountName;
    accounts = { ...accounts, switching: false };
    form.setAccounts(accounts, input.accountName);
    returnedToLogin = choosingFromRecovery = false;
    clearTimeout(renewalWait.timer);
    renewalWait.timer = null;
    renewalWait.until = 0;
    snapshot = { state: 'authorized', streamer: { accountName: input.accountName } };
    presentState();
    return;
  }
  const reason = result?.error;
  if (!choosingFromRecovery && !useLogin && result?.state === 'blocked') {
    snapshot = result;
    syncControls();
  }
  let message = licenseErrorMessage(reason, form.registration ? '注册' : '登录');
  if (reason === 'LOGIN_CONTEXT_CHANGED' || reason === 'DEVICE_KEY_ALREADY_REGISTERED') {
    form.setMode(false, input.accountName);
    form.focusEntry();
  }
  const grantRejected = ['PASSWORD_REQUIRED', 'REMEMBERED_LOGIN_INVALID', 'INVALID_CREDENTIALS'].includes(reason);
  if (quick && (grantRejected || ['DEVICE_KEY_MISSING', 'DEVICE_KEY_MISMATCH', 'DEVICE_HARDWARE_UNSUPPORTED'].includes(reason))) {
    form.requirePassword();
    if (grantRejected) message = '快捷登录已失效，请用此账号的密码登录。';
    get('licensePassword').focus();
  } else if (reason === 'INVALID_CREDENTIALS') {
    form.clearFilledPassword();
    get('licensePassword').focus();
  }
  setStatus(message, 'error', reason);
  loginWait.message = message;
  loginWait.code = reason;
  respectRetryAfter(loginWait, result?.retryAfterMs);
}

function retry() {
  if (activity) return;
  if (pageFailure === 'return') return cancelSwitch();
  if (pageFailure === 'load') return initialize();
  if (returnedToLogin && snapshot.state === 'authorized') {
    returnedToLogin = false;
    loginCard.hidden = true;
    return preparation.retry();
  }
  return reconnect(api?.retry);
}

async function reconnect(method) {
  if (!method || activity || renewalWait.until > Date.now() || accounts.switching || choosingFromRecovery) return;
  const request = ++revision;
  const initialState = stateRevision;
  activity = 'retry';
  syncControls();
  setStatus(activeName() ? `正在重新连接「${activeName()}」…` : '正在检查本机设备授权…', 'loading');
  try {
    const result = await method();
    if (request !== revision) return;
    activity = '';
    if (initialState !== stateRevision) presentState();
    else if (result?.state) receiveState(result);
    else throw responseError(result);
  } catch (error) {
    if (request !== revision) return;
    activity = '';
    syncControls();
    if (initialState === stateRevision) showError(error?.code, '重新验证账号');
  }
}

function returnToLogin() {
  returnedToLogin = true;
  form.setMode(false, activeName() || undefined);
  presentState();
  retryButton.focus();
}

async function cancelSwitch() {
  if (activity && activity !== 'login') return;
  const request = ++revision;
  form.setMode(false);
  if (choosingFromRecovery && !accounts.switching && !activity) {
    choosingFromRecovery = false;
    presentState();
    get('licenseChooseAccount').focus();
    return;
  }
  activity = 'cancel';
  syncControls();
  try {
    // Only the canceled switch returns to the account tab on this window's original origin.
    window.sessionStorage?.setItem('lira.returnToAccountSettings', '1');
    const result = await api.cancelAccountSwitch();
    if (request !== revision) return;
    if (result?.ok !== true) throw responseError(result);
    stateDuringCancel = null;
    pageFailure = '';
    waitForNavigation('正在返回原账号…');
  } catch (error) {
    if (request !== revision) return;
    window.sessionStorage?.removeItem('lira.returnToAccountSettings');
    activity = '';
    if (error?.code === 'ACCOUNT_RETURN_PAGE_UNAVAILABLE') pageFailure = 'return';
    syncControls();
    showError(error?.code, '返回原账号');
    if (stateDuringCancel) {
      const latest = stateDuringCancel;
      stateDuringCancel = null;
      receiveState(latest);
    }
    if (pageFailure === 'return') retryButton.focus();
  }
}

async function logoutFromRecovery() {
  if (activity || !canLeaveRecovery()) return;
  const request = ++revision;
  activity = 'logout';
  syncControls();
  try {
    const confirmed = await showConfirmationDialog({
      title: `退出此电脑上的 LIRA 账号「${activeName()}」？`,
      description: '恢复联网后会停在账号选择页。用户名、有效期内已保存的密码、账号资料和设备授权会保留。',
      confirmLabel: '退出登录',
      cancelLabel: '取消',
      variant: 'caution',
    });
    if (request !== revision) return;
    if (confirmed) {
      const result = await api.logout();
      if (request !== revision) return;
      if (result?.ok !== true) throw responseError(result);
      admittedAccount = '';
      form.clearSecrets();
      await initialize();
      return;
    }
  } catch (error) {
    if (request !== revision) return;
    showError(error?.code, '退出登录');
  }
  activity = '';
  syncControls();
  recoveryLogout.focus();
}

async function forgetAccount() {
  const account = form.selected();
  if (activity || !account || !api?.forgetAccount) return;
  const request = ++revision;
  activity = 'forget';
  syncControls();
  const confirmed = await showConfirmationDialog({
    title: `忘记此电脑上的「${account.accountName}」？`,
    description: account.current
      ? '将清除本机记住的用户名、密码和快捷登录，同时退出当前账号并停止其直播组件输出。账号资料和设备授权会保留。'
      : '将清除本机记住的用户名、密码和快捷登录。重新输入账号和密码后，可打开已保存的数据。',
    confirmLabel: account.current ? '退出并忘记' : '忘记此账号',
    variant: 'caution',
  });
  if (request !== revision) return;
  activity = '';
  if (!confirmed) {
    syncControls();
    get('licenseForgetAccount').focus();
    return;
  }
  activity = 'forget';
  form.clearSecrets();
  try {
    const result = await api.forgetAccount({ accountName: account.accountName });
    if (request !== revision) return;
    if (result?.ok !== true) throw responseError(result);
    if (result?.step === 'relaunch') return waitForNavigation('正在打开账号选择页…');
    if (account.current) {
      admittedAccount = '';
      choosingFromRecovery = returnedToLogin = false;
    }
    setStatus('');
    await initialize();
  } catch (error) {
    if (request !== revision) return;
    activity = '';
    form.setMode(false);
    syncControls();
    showError(error?.code, '忘记此账号');
  }
}

get('licenseForm').addEventListener('submit', submit);
retryButton.addEventListener('click', retry);
recoveryLogout.addEventListener('click', logoutFromRecovery);
cancelButton.addEventListener('click', cancelSwitch);
get('licenseForgetAccount').addEventListener('click', forgetAccount);
get('licenseChooseAccount').addEventListener('click', () => {
  choosingFromRecovery = true;
  form.setMode(false, activeName());
  showLoginPrompt();
  presentState();
  form.focusEntry();
});
window.addEventListener('online', () => {
  if (recoveryView() && snapshot.state === 'needs_connection') void reconnect(api?.resumeConnection);
});

const desktop = window.songAssistantDesktop;
const maximizeButton = get('licenseMaximizeBtn');
get('licenseMinimizeBtn').addEventListener('click', () => desktop?.minimizeWindow?.());
maximizeButton.addEventListener('click', () => desktop?.maximizeWindow?.());
get('licenseCloseBtn').addEventListener('click', () => desktop?.closeWindow?.());
const stopMaximized = desktop?.onWindowMaximized?.(maximized => {
  maximizeButton.dataset.maximized = String(maximized);
  maximizeButton.title = maximized ? '还原' : '最大化';
  maximizeButton.setAttribute('aria-label', maximizeButton.title);
});
const stopState = api?.onStateChanged?.(receiveState);
window.addEventListener('pagehide', () => {
  disposed = true;
  revision++;
  clearTimeout(renewalWait.timer);
  clearTimeout(loginWait.timer);
  form.clearSecrets();
  preparation.hide();
  preparation.dispose?.();
  stopState?.();
  stopMaximized?.();
});
void initialize();
