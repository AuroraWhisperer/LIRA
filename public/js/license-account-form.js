import { licenseErrorMessage } from './license-errors.js';

export function createLicenseAccountForm({ api, onEdit, onReturnCurrent }) {
  const get = id => document.getElementById(id);
  const select = get('licenseAccountSelect');
  const username = get('licenseAccountName');
  const password = get('licensePassword');
  const passwordToggle = get('licensePasswordToggle');
  const code = get('licenseActivationCode');
  const recoveryButton = get('licenseRecoveryMode');
  const codeHelp = get('licenseCodeHelp');
  const remember = get('licenseRemember');
  const savePassword = get('licenseSavePassword');
  const supportsLogin = typeof api?.login === 'function';
  let accounts = [];
  let canRememberLogin = false;
  let canSavePassword = false;
  let switching = false;
  let registration = true;
  let needsCode = false;
  let recovery = false;
  let passwordEdited = false;
  let fillRequested = false;
  let fillVersion = 0;
  let pendingFill = null;
  let filledUntil = 0;
  let expiryTimer = null;

  function selected() {
    return registration ? undefined : accounts.find(account => account.accountName === select.value);
  }

  function codeName() {
    if (registration) return '注册激活码';
    return recovery ? '管理员恢复码' : '登录码';
  }

  function setPasswordVisible(visible) {
    const label = visible ? '隐藏密码' : '显示密码';
    password.type = visible ? 'text' : 'password';
    passwordToggle.setAttribute('aria-label', label);
    passwordToggle.setAttribute('aria-pressed', String(visible));
    passwordToggle.title = label;
    get('licensePasswordIcon').setAttribute('href', `/img/shared/password-visibility.svg#${visible ? 'eye-off' : 'eye'}`);
  }

  function cancelFill() {
    fillVersion++;
    fillRequested = false;
    pendingFill = null;
    filledUntil = 0;
    clearTimeout(expiryTimer);
  }

  function clearFilledPassword() {
    if (filledUntil) {
      password.value = '';
      setPasswordVisible(false);
    }
    cancelFill();
  }

  function checkFillExpiry() {
    if (!filledUntil) return;
    const remaining = filledUntil - Date.now();
    if (remaining <= 0) clearFilledPassword();
    else {
      clearTimeout(expiryTimer);
      expiryTimer = setTimeout(checkFillExpiry, Math.min(remaining, 2_147_483_647));
    }
  }

  async function fillPassword(version) {
    let saved;
    try { saved = await api.getSelectedAccountPassword(); }
    catch { return; }
    if (version !== fillVersion || password.value || !saved?.ok || !saved.password || !(saved.expiresAt > Date.now())) return;
    setPasswordVisible(false);
    password.value = saved.password;
    filledUntil = saved.expiresAt;
    checkFillExpiry();
  }

  function syncPasswordFill(visible) {
    if (!visible) {
      if (fillRequested) clearFilledPassword();
      return;
    }
    if (fillRequested || passwordEdited || password.disabled || !selected()?.passwordSaved || !api.getSelectedAccountPassword) return;
    const version = fillVersion;
    fillRequested = true;
    pendingFill = fillPassword(version).finally(() => {
      if (version === fillVersion) pendingFill = null;
    });
  }

  function quickLogin() {
    const account = selected();
    return supportsLogin && account?.remembered && !passwordEdited && (!account.passwordSaved || savePassword.checked);
  }

  function clearSecrets() {
    cancelFill();
    passwordEdited = false;
    password.value = '';
    code.value = '';
    remember.checked = false;
    needsCode = recovery = false;
    setPasswordVisible(false);
  }

  function sync() {
    const account = selected();
    const current = switching && account?.current;
    const quick = quickLogin() && !current;
    const credentials = !current && !quick;
    const loginOptions = credentials && !registration && supportsLogin;
    const required = registration || needsCode || recovery || !supportsLogin;
    const label = codeName();
    get('licenseLoginMode').setAttribute('aria-pressed', String(!registration));
    get('licenseRegisterMode').setAttribute('aria-pressed', String(registration));
    get('licenseAccountChoice').hidden = registration || !accounts.length;
    get('licenseForgetAccount').hidden = !account || !api?.forgetAccount;
    get('licenseRememberedNote').hidden = !quick;
    get('licenseAccountField').hidden = Boolean(account);
    username.disabled = Boolean(account);
    password.disabled = Boolean(current || (quick && !account.passwordSaved));
    get('licensePasswordField').hidden = password.disabled;
    get('licenseSavePasswordField').hidden = password.disabled || !canSavePassword;
    password.setAttribute('autocomplete', registration ? 'new-password' : 'current-password');
    get('licenseRememberField').hidden = !loginOptions || !canRememberLogin;
    get('licenseCodes').hidden = !credentials;
    get('licenseCodeLabel').textContent = registration || recovery ? label : `${label}（${required ? '本次必填' : '可选'}）`;
    const optionalHint = '已授权的电脑可留空';
    code.placeholder = registration ? 'XXXX-XXXX-XXXX-XXXX' : required ? `请输入${label}` : optionalHint;
    code.disabled = !credentials;
    code.required = credentials && required;
    codeHelp.hidden = !required;
    codeHelp.textContent = registration ? '向管理员领取注册激活码，每个码只能用一次。'
      : recovery ? '原电脑重装或设备密钥丢失时，请管理员核对原设备并发放恢复码。仍需填写账号密码。'
      : required ? '向管理员领取这个账号的登录码。' : optionalHint;
    recoveryButton.hidden = !loginOptions;
    recoveryButton.setAttribute('aria-pressed', String(recovery));
    recoveryButton.textContent = recovery ? '返回普通登录' : '使用管理员恢复码';
    get('licenseSubmitLabel').textContent = registration ? '注册并进入' : quick ? '进入' : '登录并进入';
  }

  function focusEntry() {
    const account = selected();
    if (!account) username.focus();
    else if (switching && account.current) select.focus();
    else if (supportsLogin && account.remembered) get('licenseSubmitBtn').focus();
    else password.focus();
  }

  function setAccounts(list, recoveryName = '') {
    accounts = list.accounts;
    canRememberLogin = list.canRememberLogin === true;
    canSavePassword = list.canSavePassword === true;
    switching = list.switching;
    const options = accounts.map(account => {
      const option = document.createElement('option');
      option.value = account.accountName;
      option.textContent = account.current ? `${account.accountName}（当前账号）` : account.accountName;
      if (account.accountAvatar) option.dataset.accountAvatar = account.accountAvatar;
      return option;
    });
    const other = document.createElement('option');
    other.value = '';
    other.textContent = '使用其他账号';
    select.replaceChildren(...options, other);
    const current = accounts.find(account => account.current);
    // Logout retains the username but clears both the current slot and its remembered grant.
    const savedLogin = (!current && accounts.length > 0) || accounts.some(account => account.remembered || account.passwordSaved);
    const initialName = switching ? current?.accountName : recoveryName || accounts[0]?.accountName;
    setMode(!switching && !recoveryName && !savedLogin, initialName || '');
  }

  function setMode(register, accountName) {
    registration = register;
    if (accountName !== undefined) {
      const listed = accounts.some(account => account.accountName === accountName);
      select.value = listed ? accountName : '';
      username.value = listed ? '' : accountName;
    }
    clearSecrets();
    savePassword.checked = canSavePassword;
    sync();
  }

  function submission() {
    const account = selected();
    const accountName = account?.accountName || username.value.trim().toLowerCase();
    if (!account) username.value = accountName;
    if (!accountName) return { error: '请输入用户名。', field: username };
    if (accountName.length < 2 || accountName.length > 32)
      return { error: licenseErrorMessage('ACCOUNT_NAME_LENGTH'), field: username };
    if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(accountName))
      return { error: licenseErrorMessage('ACCOUNT_NAME_INVALID'), field: username };
    if (quickLogin()) return { input: { accountName }, quick: true };
    checkFillExpiry();
    if (!password.value) return { error: '请输入密码。', field: password };
    const activationCode = code.disabled ? '' : code.value.trim();
    if (code.required && !activationCode) return { error: `请输入${codeName()}。`, field: code };
    const input = { accountName, password: password.value };
    // A login with the saved value must not start a new retention period, even if verification crosses its deadline.
    if (canSavePassword && (!filledUntil || !savePassword.checked)) input.savePassword = savePassword.checked;
    if (activationCode) input.activationCode = activationCode;
    if (canRememberLogin && remember.checked && !registration && supportsLogin) input.remember = true;
    if (recovery) input.intent = 'recover_device';
    return { input };
  }

  function requirePassword() {
    const account = selected();
    if (account) accounts = accounts.map(item => item === account ? { ...item, remembered: false } : item);
    sync();
  }

  function requireCode(result) {
    needsCode = true;
    if (selected()?.remembered) requirePassword();
    if (result.codeError) code.value = '';
    sync();
    code.focus();
    if (result.codeError) return licenseErrorMessage(result.codeError, '登录', codeName());
    if (result.reason === 'hardware_unsupported')
      return '这台电脑暂不支持免码验证，请联系管理员。已有授权可使用管理员为原设备发放的恢复码。';
    if (result.reason === 'legacy_server') return '此授权服务器需要登录码。请填写管理员为此账号发放的登录码。';
    return '此账号需要验证这台电脑。请输入管理员提供的登录码，已有授权可联系管理员核对。';
  }

  select.addEventListener('change', () => {
    username.value = '';
    clearSecrets();
    savePassword.checked = canSavePassword;
    sync();
    onEdit();
    if (switching && selected()?.current) return onReturnCurrent();
    focusEntry();
  });
  username.addEventListener('input', () => {
    clearSecrets();
    sync();
    onEdit();
  });
  for (const [id, register] of [['licenseLoginMode', false], ['licenseRegisterMode', true]]) {
    get(id).addEventListener('click', () => {
      if (switching || registration === register) return;
      if (!register && username.value) select.value = '';
      setMode(register);
      onEdit();
      focusEntry();
    });
  }
  password.addEventListener('input', () => {
    cancelFill();
    passwordEdited = true;
    sync();
  });
  savePassword.addEventListener('change', sync);
  passwordToggle.addEventListener('click', () => {
    checkFillExpiry();
    setPasswordVisible(password.type === 'password');
  });
  recoveryButton.addEventListener('click', () => {
    recovery = !recovery;
    code.value = '';
    sync();
    onEdit();
    code.focus();
  });
  sync();
  return {
    selected, submission, requireCode, requirePassword, clearSecrets, clearFilledPassword, syncPasswordFill, focusEntry, setMode, setAccounts, codeName,
    get pendingFill() { return pendingFill; },
    get registration() { return registration; },
    get currentSelected() { return switching && selected()?.current; },
  };
}
