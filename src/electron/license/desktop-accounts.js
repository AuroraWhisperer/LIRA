'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { writeAtomicFile } = require('../atomic-file');
const { normalizeRemoteRootOrigin } = require('../../shared/remote-url-policy');
const { resolveConfiguredBaseUrl } = require('./license-transport');
const { createLicenseStateStore, pickSafeFields } = require('./license-state-store');
const { createDeviceKeyStore } = require('./device-key-store');
const { createReceiptProtection } = require('./desktop-receipt-protection');
const { displayAccountAvatar } = require('./account-avatar-projection');
const { DEFAULT_ACCOUNT_AVATAR, isAccountAvatar } = require('../../../public/js/shared/account-avatar.js');

const PASSWORD_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

function createDesktopAccountRegistry({ deviceDataDir, safeStorage, baseUrl, receiptProtection } = {}) {
  const origin = normalizeRemoteRootOrigin(resolveConfiguredBaseUrl(baseUrl));
  if (!origin || !deviceDataDir) throw Error('ACCOUNT_REGISTRY_CONFIG_INVALID');
  const directory = path.join(path.resolve(deviceDataDir), 'license');
  const filename = path.join(directory, 'desktop-accounts.json');
  const legacyStateStore = createLicenseStateStore({ dataDir: deviceDataDir });
  const fallback = receiptProtection ?? createReceiptProtection(origin);
  let pendingAvatar = null;

  function read() {
    let data;
    try {
      data = JSON.parse(fs.readFileSync(filename, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') {
        const identity = legacyStateStore.read();
        return { version: 1, active: null, signedOut: false, accounts: [], revocations: [],
          pendingLegacy: identity && { origin, identity } };
      }
      throw Error('ACCOUNT_REGISTRY_UNAVAILABLE');
    }
    if (data?.version !== 1 || typeof data.signedOut !== 'boolean' ||
      !Array.isArray(data.accounts) || !Array.isArray(data.revocations) ||
      (data.active !== null && (data.signedOut || !normalizeRemoteRootOrigin(data.active?.origin) ||
        !Number.isSafeInteger(data.active?.streamerId) || data.active.streamerId <= 0 || !data.accounts.some(entry =>
          entry.origin === data.active.origin && entry.listed === true && entry.identity.streamerId === data.active.streamerId)))) {
      throw Error('ACCOUNT_REGISTRY_UNAVAILABLE');
    }
    return data;
  }

  function passwordExpired(entry) {
    return entry.savedPassword && !(entry.savedPassword.expiresAt > Date.now());
  }

  function write(data) {
    for (const entry of data.accounts) {
      if (passwordExpired(entry)) delete entry.savedPassword;
    }
    fs.mkdirSync(directory, { recursive: true });
    writeAtomicFile(filename, JSON.stringify(data));
  }

  function readForPicker() {
    const data = read();
    if (data.accounts.some(passwordExpired)) write(data);
    return data;
  }

  function readStartup() {
    try {
      const data = read();
      if (data.active?.origin === origin) return { active: { origin, streamerId: data.active.streamerId }, signedOut: false };
      return { active: null, signedOut: data.signedOut || Boolean(data.active) };
    } catch {
      // A damaged index must never look like an installation eligible for legacy bootstrap.
      return { active: null, signedOut: true };
    }
  }

  function canProtect() {
    return Boolean(safeStorage?.isEncryptionAvailable?.() &&
      (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend?.() !== 'basic_text'));
  }

  function seal(value) {
    if (!canProtect()) throw Error('DEVICE_KEY_UNAVAILABLE');
    return safeStorage.encryptString(value).toString('base64');
  }

  function open(ciphertext) {
    if (!canProtect() || !ciphertext) return null;
    try { return safeStorage.decryptString(Buffer.from(ciphertext, 'base64')); }
    catch { return null; }
  }

  function prepareReceipts() {
    if (!canProtect()) fallback.prepare();
  }

  function sealReceipt(receipt) {
    if (typeof receipt !== 'string' || !receipt || receipt.length > 2048) throw Error('INVALID_RESPONSE');
    if (canProtect()) {
      try { return seal(receipt); }
      catch { return fallback.seal(receipt); }
    }
    return fallback.seal(receipt);
  }

  function openReceipt(ciphertext) {
    return ciphertext?.startsWith('dpapi1.') ? fallback.open(ciphertext) : open(ciphertext);
  }

  function byName(data, name) {
    return data.accounts.find(entry => entry.origin === origin && entry.listed && entry.identity.accountName === name);
  }

  function openSavedPassword(entry) {
    const saved = entry?.savedPassword;
    if (!saved || saved.expiresAt <= Date.now()) return null;
    try {
      const value = JSON.parse(open(saved.sealed));
      if (value?.origin !== origin || value.streamerId !== entry.identity.streamerId ||
        value.accountName !== entry.identity.accountName || value.expiresAt !== saved.expiresAt ||
        typeof value.password !== 'string' || !value.password) return null;
      return { password: value.password, expiresAt: value.expiresAt };
    } catch {
      return null;
    }
  }

  function updateSavedPassword(entry, password) {
    if (password === undefined || (password && openSavedPassword(entry)?.password === password)) return;
    delete entry.savedPassword;
    if (!password || !canProtect()) return;
    const { streamerId, accountName } = entry.identity;
    const expiresAt = Date.now() + PASSWORD_RETENTION_MS;
    try {
      entry.savedPassword = { expiresAt, sealed: seal(JSON.stringify({ origin, streamerId, accountName, expiresAt, password })) };
    } catch {
      process.emitWarning('Could not save the account password.', { code: 'LIRA_PASSWORD_STORAGE_UNAVAILABLE' });
    }
  }

  function clearRejectedPassword(name, password) {
    const data = read();
    const entry = byName(data, name);
    if (openSavedPassword(entry)?.password !== password) return;
    delete entry.savedPassword;
    write(data);
  }

  function clearSavedPassword(name) {
    const data = read();
    const entry = byName(data, name);
    if (!entry?.savedPassword) return;
    updateSavedPassword(entry, null);
    write(data);
  }

  function pendingLegacyIdentity(data = read()) {
    const pending = data.pendingLegacy;
    return pending?.origin === origin ? pending.identity : null;
  }

  function sealLegacy({ streamerId, accountName, deviceId, licenseId }) {
    return seal(JSON.stringify({ origin, streamerId, accountName, deviceId, licenseId }));
  }

  function preserveVerifiedLegacy(identity) {
    const data = read();
    data.legacy = sealLegacy(identity);
    write(data);
  }

  function stagedSoftware(name, data = read()) {
    return data.stagedSoftware?.find(item => item.origin === origin && item.identity.accountName === name)?.identity;
  }

  function clearStaged(data, name) {
    if (data.stagedSoftware) data.stagedSoftware = data.stagedSoftware
      .filter(item => item.origin !== origin || item.identity.accountName !== name);
  }

  function stageSoftware(identity) {
    const data = read();
    clearStaged(data, identity.accountName);
    (data.stagedSoftware ||= []).push({ origin, identity: pickSafeFields(identity) });
    write(data);
  }

  function activeEntry(data) {
    if (data.active?.origin !== origin) return null;
    return data.accounts.find(entry => entry.origin === origin && entry.identity.streamerId === data.active.streamerId);
  }

  function queue(data, sealed, targetOrigin = origin) {
    if (sealed && !data.revocations.some(item => item.origin === targetOrigin && item.sealed === sealed))
      data.revocations.push({ origin: targetOrigin, sealed });
  }

  function retireSession(data, entry) {
    if (!entry) return;
    queue(data, entry.sessionRevoke, entry.origin);
    delete entry.sessionRevoke;
    delete entry.sessionId;
  }

  function retireRemembered(data, entry) {
    queue(data, entry.remembered?.revoke, entry.origin);
    delete entry.remembered;
  }

  function list() {
    const data = readForPicker();
    flushPendingAvatar(data);
    const accounts = data.accounts.filter(entry => entry.origin === origin && entry.listed).map(entry => ({
      accountName: entry.identity.accountName,
      accountAvatar: displayAccountAvatar(entry.accountAvatar),
      current: entry.identity.streamerId === activeEntry(data)?.identity.streamerId,
      remembered: Boolean(entry.remembered?.expiresAt > Date.now() && open(entry.remembered.secret)),
      ...(entry.savedPassword && canProtect() && { passwordSaved: true }),
    }));
    const pending = pendingLegacyIdentity(data);
    if (pending && !data.pendingLegacy.hidden && !byName(data, pending.accountName)) {
      accounts.push({ accountName: pending.accountName, accountAvatar: DEFAULT_ACCOUNT_AVATAR, current: false, remembered: false });
    }
    return accounts;
  }

  function setEntryAvatar(entry, avatar) {
    if (avatar === DEFAULT_ACCOUNT_AVATAR) delete entry.accountAvatar;
    else entry.accountAvatar = avatar;
  }

  // Use the already verified display value while the outgoing workspace still owns the active slot.
  function mergePendingAvatar(data) {
    if (!pendingAvatar) return false;
    const entry = activeEntry(data);
    if (!entry?.listed || entry.identity.streamerId !== pendingAvatar.streamerId || !pendingAvatar.isOwnerAuthorized?.()) return false;
    setEntryAvatar(entry, pendingAvatar.avatar);
    return true;
  }

  function flushPendingAvatar(data) {
    if (!pendingAvatar) return;
    data ??= read();
    if (mergePendingAvatar(data)) write(data);
    pendingAvatar = null;
  }

  function projectActiveAvatar(owner, readAvatar, isOwnerAuthorized) {
    if (owner?.origin !== origin) return;
    const data = read();
    const entry = activeEntry(data);
    if (!entry?.listed || entry.identity.streamerId !== owner.streamerId) return;
    const avatar = readAvatar();
    if (!isAccountAvatar(avatar)) return;
    if ((entry.accountAvatar ?? DEFAULT_ACCOUNT_AVATAR) !== avatar) {
      pendingAvatar = { streamerId: owner.streamerId, avatar, isOwnerAuthorized };
      setEntryAvatar(entry, avatar);
      write(data);
    }
    pendingAvatar = null;
  }

  function getRemembered(name) {
    const entry = byName(read(), name);
    const secret = entry?.remembered?.expiresAt > Date.now() && open(entry.remembered.secret);
    return secret ? { identity: entry.identity, grantId: entry.remembered.grantId, secret, expiresAt: entry.remembered.expiresAt } : null;
  }

  function commit(identity, result, { privateKeyPem, keyAccountName, legacy, remembered, replaceRemembered, passwordToSave } = {}) {
    const data = read();
    mergePendingAvatar(data);
    clearStaged(data, identity.accountName);
    const active = data.active && data.accounts.find(item =>
      item.origin === data.active.origin && item.identity.streamerId === data.active.streamerId);
    let entry = data.accounts.find(item => item.origin === origin && item.identity.streamerId === identity.streamerId);
    if (active && active !== entry) retireSession(data, active);
    const sameName = byName(data, identity.accountName);
    if (sameName && sameName !== entry) {
      sameName.listed = false;
      delete sameName.accountAvatar;
      delete sameName.savedPassword;
      retireRemembered(data, sameName);
    }
    if (entry) data.accounts.splice(data.accounts.indexOf(entry), 1);
    else entry = { origin };
    if (entry.sessionId && entry.sessionId !== result.sessionId) retireSession(data, entry);
    const keyChanged = entry.identity && (entry.identity.deviceId !== identity.deviceId ||
      entry.identity.publicKeyPem !== identity.publicKeyPem);
    if (replaceRemembered || keyChanged) retireRemembered(data, entry);
    if (privateKeyPem) entry.key = seal(privateKeyPem);
    if (identity.keyProtection === 'tpm') {
      delete entry.key;
      entry.keyAccountName = keyAccountName || identity.accountName;
    } else {
      delete entry.keyAccountName;
    }
    if (result.sessionRevokeReceipt) entry.sessionRevoke = sealReceipt(result.sessionRevokeReceipt);
    entry.sessionId = result.sessionId;
    if (remembered && canProtect()) {
      entry.remembered = { grantId: remembered.grantId, secret: seal(remembered.token),
        revoke: sealReceipt(remembered.revokeReceipt), expiresAt: remembered.expiresAt };
    } else if (result.rememberedGrant?.revokeReceipt) {
      queue(data, sealReceipt(result.rememberedGrant.revokeReceipt));
    }
    if (entry.identity?.accountName !== identity.accountName) delete entry.savedPassword;
    entry.identity = pickSafeFields(identity);
    updateSavedPassword(entry, passwordToSave);
    entry.listed = true;
    data.accounts.unshift(entry);
    data.active = { origin, streamerId: identity.streamerId };
    data.signedOut = false;
    if (legacy) data.legacy = sealLegacy(identity);
    if (legacy || (data.legacy && pendingLegacyIdentity(data)?.streamerId === identity.streamerId)) {
      delete data.pendingLegacy;
    }
    write(data);
    pendingAvatar = null;
    return data.active;
  }

  function signOut(forget = false) {
    const data = read();
    if (!forget) mergePendingAvatar(data);
    const entry = activeEntry(data);
    if (entry) {
      clearStaged(data, entry.identity.accountName);
      retireSession(data, entry);
      retireRemembered(data, entry);
      if (forget) data.accounts.splice(data.accounts.indexOf(entry), 1);
    }
    data.active = null;
    data.signedOut = true;
    write(data);
    pendingAvatar = null;
  }

  function forget(name) {
    const data = read();
    const entry = byName(data, name);
    const pending = pendingLegacyIdentity(data);
    clearStaged(data, name);
    if (entry) {
      if (entry === activeEntry(data)) throw Error('LOGIN_CONTEXT_CHANGED');
      retireRemembered(data, entry);
      data.accounts.splice(data.accounts.indexOf(entry), 1);
    }
    if (pending?.accountName === name) data.pendingLegacy.hidden = true;
    write(data);
  }

  function clearRemembered(name) {
    const data = read();
    const entry = byName(data, name);
    if (!entry?.remembered) return;
    retireRemembered(data, entry);
    write(data);
  }

  function recordRenewal(result) {
    if (!result?.sessionRevokeReceipt) return false;
    const data = read();
    const entry = activeEntry(data);
    if (!entry || entry.sessionId !== result.sessionId || entry.identity.deviceId !== result.deviceId ||
      entry.identity.licenseId !== result.licenseId || entry.identity.streamerId !== result.streamerId) return false;
    if (!entry.sessionRevoke) {
      entry.sessionRevoke = sealReceipt(result.sessionRevokeReceipt);
      write(data);
    }
    return true;
  }

  function sawAccountLogin(data = read()) {
    return data.accountLoginOrigins?.includes(origin) ||
      data.accounts.some(entry => entry.origin === origin && entry.identity.keyProtection === 'tpm');
  }

  function noteAccountLogin() {
    const data = read();
    if (data.accountLoginOrigins?.includes(origin)) return;
    data.accountLoginOrigins = [...(data.accountLoginOrigins || []), origin];
    write(data);
  }

  function revocations() {
    return read().revocations.filter(item => item.origin === origin).map(({ sealed }) => ({ sealed, token: openReceipt(sealed) }));
  }

  function acknowledge(sealed) {
    const data = read();
    data.revocations = data.revocations.filter(item => item.origin !== origin || item.sealed !== sealed);
    write(data);
  }

  function discardIssued(result) {
    const receipts = [result?.sessionRevokeReceipt, result?.rememberedGrant?.revokeReceipt]
      .filter(receipt => typeof receipt === 'string' && receipt);
    if (!receipts.length) return;
    const data = read();
    for (const token of receipts) queue(data, sealReceipt(token));
    write(data);
  }

  return {
    origin, readStartup, canProtect, prepareReceipts, list, projectActiveAvatar, flushPendingAvatar,
    commit, getRemembered, signOut, forget, clearRemembered, clearRejectedPassword, clearSavedPassword,
    getSavedPassword: name => openSavedPassword(byName(readForPicker(), name)),
    revocations, acknowledge, discardIssued, recordRenewal, sawAccountLogin, noteAccountLogin, stageSoftware, stagedSoftware,
    preserveVerifiedLegacy,
    softwareEntry(name) {
      const data = read();
      if (stagedSoftware(name, data)) return null;
      const entry = byName(data, name);
      const identity = entry?.identity;
      return identity?.publicKeyPem && (!identity.keyProtection || identity.keyProtection === 'dpapi') ? entry : null;
    },
    keyAccountName: name => byName(read(), name)?.keyAccountName || name,
    hasHardwareBinding: name => byName(read(), name)?.identity.keyProtection === 'tpm',
    pendingLegacyIdentity: () => pendingLegacyIdentity(),
    automaticLegacyIdentity() {
      const data = read();
      return data.active || data.signedOut || data.pendingLegacy?.hidden ? null : pendingLegacyIdentity(data);
    },
    readVerifiedLegacyIdentity() {
      const sealed = read().legacy;
      if (typeof sealed !== 'string') return null;
      try {
        const legacy = JSON.parse(open(sealed));
        return legacy?.origin === origin && Number.isSafeInteger(legacy.streamerId) && legacy.streamerId > 0 &&
          ['accountName', 'deviceId', 'licenseId'].every(key => typeof legacy[key] === 'string' && legacy[key]) ? legacy : null;
      } catch { return null; }
    },
    activeEntry: () => activeEntry(read()),
    openKey: entry => open(entry.key),
    legacyKeyStore: createDeviceKeyStore({ dataDir: deviceDataDir, safeStorage }),
    candidateKeyStore(accountName) {
      const id = crypto.createHash('sha256').update(`${origin}\n${accountName}`).digest('hex');
      return createDeviceKeyStore({ dataDir: path.join(directory, 'candidates', id), safeStorage });
    },
  };
}

module.exports = { createDesktopAccountRegistry };
