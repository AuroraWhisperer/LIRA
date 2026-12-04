'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { routes: settingsRoutes } = require('../../src/server/routes/settings-routes');
const { createSettingsStore } = require('../../src/storage/settings-store');
const { createDesktopAccountRegistry } = require('../../src/electron/license/desktop-accounts');
const { createAccountAvatarProjection } = require('../../src/electron/license/account-avatar-projection');
const { createLicenseManager } = require('../../src/electron/license/license-manager');
const { createLicenseStateStore } = require('../../src/electron/license/license-state-store');
const { createDeviceKeyStore } = require('../../src/electron/license/device-key-store');
const { buildAuthPayload } = require('../../src/electron/license/license-protocol');
const { RemoteLicenseError } = require('../../src/electron/license/remote-license-error');
const { createRemoteLicenseClient } = require('../../src/electron/license/remote-license-client');
const { createLicenseIpcFixture } = require('../helpers/license-ipc-fixture');
const { migrateTestSongDb } = require('../helpers/song-database');
const { workspacePort } = require('../../src/electron/account-workspace-ports');

const origin = 'https://auth.example.test';
const first = { accountName: 'alpha', streamerId: 11, deviceId: 'device-a', licenseId: 'license-a' };
const second = { accountName: 'beta', streamerId: 12, deviceId: 'device-b', licenseId: 'license-b' };
const owner = ({ streamerId }) => ({ origin, streamerId });
const thumbnail = require('../fixtures/account-avatar-thumbnail.json');

function fixture(t) {
  const scratch = path.resolve(__dirname, '../../tmp');
  fs.mkdirSync(scratch, { recursive: true });
  const deviceDataDir = fs.mkdtempSync(path.join(scratch, 'desktop-accounts-'));
  t.after(() => fs.rmSync(deviceDataDir, { recursive: true, force: true }));
  const vault = new Map();
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: value => {
      const ciphertext = crypto.randomBytes(32);
      vault.set(ciphertext.toString('hex'), value);
      return ciphertext;
    },
    decryptString: bytes => {
      const plain = vault.get(bytes.toString('hex'));
      if (!plain) throw Error('synthetic decrypt failure');
      return plain;
    },
  };
  const legacy = createLicenseStateStore({ dataDir: deviceDataDir });
  const oldKey = createDeviceKeyStore({ dataDir: deviceDataDir, safeStorage }).prepareActivation();
  oldKey.commit();
  legacy.write({ ...first, publicKeyPem: oldKey.keyPair.publicKeyPem, keyProtection: 'dpapi' });

  const registry = receiptProtection => createDesktopAccountRegistry({ deviceDataDir, safeStorage, baseUrl: origin, receiptProtection });
  const remote = {
    baseUrl: origin,
    getDeviceCapabilities: async () => ({ schemaVersion: 1, accountLogin: 'attested-v1', newEnrollment: true, targetedRecovery: true }),
    challenge: async () => ({ challengeId: 'challenge', nonce: 'nonce' }),
    verify: async () => session(first),
    profile: async () => ({ streamer: { id: first.streamerId, accountName: first.accountName } }),
  };
  const changes = [];
  const manager = (accountRegistry, extra) => {
    const workspaceOwner = extra?.workspaceOwner === undefined ? accountRegistry.readStartup().active : extra.workspaceOwner;
    const result = createLicenseManager({
      accountRegistry, workspaceOwner, remoteClient: remote, safeStorage,
      onWorkspaceSelected(next) {
        changes.push(next);
        return next?.streamerId !== workspaceOwner?.streamerId || next?.origin !== workspaceOwner?.origin;
      },
      fingerprintProvider: { collect: async () => ({ machineGuidHash: '1'.repeat(64), smbiosUuidHash: '2'.repeat(64) }) },
      buildInfoProvider: () => ({ appVersion: '6.4.3', buildId: 'fixture', integrityStatus: 'verified' }),
      ...extra,
    });
    t.after(result.dispose);
    return result;
  };
  return { deviceDataDir, registry, safeStorage, manager, changes, remote, legacy, oldKey };
}

function session(account) {
  return { ...account, protocolVersion: 2, accessToken: `token-${account.accountName}`, sessionId: crypto.randomUUID(),
    expiresInSeconds: 600 };
}

test('a profile timeout after renewing the owned session leaves it available for the next automatic reconnect', async t => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  const f = fixture(t);
  await f.manager(f.registry()).bootstrap();
  const revoked = [];
  const renewals = [];
  f.remote.revokeDesktopCredential = async ({ receipt }) => { revoked.push(receipt); return { ok: true }; };
  f.remote.verify = async ({ renewalSessionId }) => {
    renewals.push(renewalSessionId);
    if (revoked.includes('owned')) throw new RemoteLicenseError('SESSION_REVOKED');
    return { ...session(first), sessionId: 'original', sessionRevokeReceipt: 'owned' };
  };
  const active = f.manager(f.registry());
  await active.bootstrap();
  t.mock.timers.setTime(now + 601000);
  assert.equal(active.getState(), 'needs_connection');
  const profile = f.remote.profile;
  f.remote.profile = async () => { throw new RemoteLicenseError('REQUEST_TIMEOUT', '', { retryable: true }); };
  await active.resume();
  await new Promise(setImmediate);
  f.remote.profile = profile;
  await active.resume();
  assert.deepEqual(renewals, [undefined, 'original', 'original']);
  assert.deepEqual(revoked, []);
  assert.equal(active.isAuthorized(), true);
});

test('offline logout from a neutral fallback can immediately accept another login in the same process', async t => {
  const f = fixture(t);
  await f.manager(f.registry()).bootstrap();
  const { hardwareProvider } = hardwareFixture(f, second);
  const neutral = f.manager(f.registry(), { workspaceOwner: null, hardwareProvider });
  f.remote.challenge = async () => { throw new RemoteLicenseError('NETWORK_UNAVAILABLE', '', { retryable: true }); };
  await neutral.bootstrap();
  assert.equal(neutral.canLogoutOffline(), true);
  assert.deepEqual(await neutral.logout(), { ok: true });
  assert.equal((await neutral.login({ accountName: second.accountName, password: 'fixture' })).step, 'relaunch');
});

test('legacy key verification commits migration evidence and hands off before the neutral graph gets a token', async t => {
  const f = fixture(t);
  const registry = f.registry();
  assert.deepEqual(registry.readStartup(), { active: null, signedOut: false });
  assert.equal(registry.readVerifiedLegacyIdentity(), null);
  const neutral = f.manager(registry, {
    onWorkspaceSelected(next) {
      assert.deepEqual(next, owner(first));
      assert.deepEqual(f.registry().readStartup().active, next);
      assert.equal(neutral.getAccessToken(), '');
    },
  });
  await neutral.bootstrap();
  assert.equal(neutral.isAuthorized(), false);
  assert.equal(registry.readVerifiedLegacyIdentity().deviceId, first.deviceId);
  const restored = f.manager(f.registry());
  await restored.bootstrap();
  assert.equal(restored.getAccessToken(), 'token-alpha');
  await restored.logout();
  assert.deepEqual(f.registry().readStartup(), { active: null, signedOut: true });
  assert.equal(restored.getAccessToken(), '');
  f.remote.challenge = () => assert.fail('automatic retry after user logout');
  const signedOut = f.manager(f.registry());
  await signedOut.bootstrap();
  await signedOut.retry();
  await signedOut.resume();
  assert.equal(signedOut.getState(), 'needs_activation');
  assert.deepEqual(signedOut.listAccounts().accounts, [{ accountName: 'alpha', accountAvatar: 'fox', current: false, remembered: false }]);
  await signedOut.forgetAccount({ accountName: 'alpha' });
  assert.equal(signedOut.listAccounts().accounts.length, 0);
});

test('the picker projects committed avatars only from the authorized workspace and forgets the display copy', t => {
  const f = fixture(t);
  const registry = f.registry();
  assert.equal(registry.list()[0].accountAvatar, 'fox'); // Unverified legacy slot.
  registry.commit(first, session(first), { legacy: true });
  let avatar = 'otter';
  let authorized = null;
  const readAvatar = t.mock.fn(() => avatar);
  const project = createAccountAvatarProjection({
    owner: owner(first), registry, getAuthorizedIdentity: () => authorized, onError: assert.fail,
  });
  project(readAvatar);
  assert.equal(readAvatar.mock.callCount(), 0);
  authorized = owner(first);
  project(readAvatar);
  assert.equal(f.registry().list()[0].accountAvatar, 'otter', 'authorization backfills an existing workspace');
  avatar = thumbnail;
  project(readAvatar);
  registry.commit(second, session(second));
  registry.projectActiveAvatar(owner(second), () => 'panda');
  avatar = 'owl';
  const reads = readAvatar.mock.callCount();
  project(readAvatar); // The index already changed even if the old process still sees A.
  authorized = owner(second);
  project(readAvatar);
  assert.equal(readAvatar.mock.callCount(), reads, 'a handoff must stop reads of the old A workspace');
  assert.deepEqual(f.registry().list().map(item => [item.accountName, item.accountAvatar]),
    [[second.accountName, 'panda'], [first.accountName, thumbnail]]);
  registry.forget(first.accountName);
  authorized = owner(first);
  project(readAvatar);
  assert.deepEqual(f.registry().list().map(item => item.accountName), [second.accountName]);
  const index = fs.readFileSync(path.join(f.deviceDataDir, 'license/desktop-accounts.json'), 'utf8');
  assert.ok(!index.includes(thumbnail) && !index.includes(first.accountName));
  assert.equal(readAvatar.mock.callCount(), reads);
});

test('a failed registry replace repairs the saved thumbnail only while its workspace owns the active account', async t => {
  const actions = ['same-value retry', 'list', 'quit', 'logout', 'switch', 'authorization lost', 'active slot replaced'];
  for (const action of actions) await t.test(action, async t => {
    const f = fixture(t);
    const registry = f.registry();
    await f.manager(registry).bootstrap();
    const { hardwareProvider } = hardwareFixture(f, second);
    const manager = f.manager(registry, { hardwareProvider });
    await manager.bootstrap();
    const getAuthorizedIdentity = () => manager.isAuthorized() ? owner(manager.getCloudSyncIdentity()) : null;
    assert.deepEqual(getAuthorizedIdentity(), owner(first));
    const onError = t.mock.fn();
    let quitting = false;
    const project = createAccountAvatarProjection({ owner: owner(first), registry, getAuthorizedIdentity,
      isShuttingDown: () => quitting, onError });
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    migrateTestSongDb(db);
    let avatarReads = 0;
    const store = createSettingsStore(db, {
      onAccountAvatarCommitted: read => project(() => { avatarReads++; return read(); }),
    });
    const context = { settings: { defaults: store.getDefaultSettings(), setMany: store.setSettings },
      bilibili: { configure() {} }, broadcastSnapshot() {} };
    async function save(patch) {
      const request = { body: async () => patch, query: new URLSearchParams('return=minimal') };
      const response = { writeHead(status) { this.status = status; }, end() {} };
      await settingsRoutes['POST /api/settings'](context, request, response);
      assert.equal(response.status, 200);
    }
    store.setSetting('accountAvatar', thumbnail);
    const index = path.join(f.deviceDataDir, 'license', 'desktop-accounts.json');
    const rename = fs.renameSync;
    let replacements = 0;
    t.mock.method(fs, 'renameSync', (from, to) => {
      if (to === index && ++replacements === 1) throw Object.assign(Error('synthetic registry replace failure'), { code: 'EIO' });
      return rename(from, to);
    });
    await save({ accountAvatar: 'fox' });
    assert.equal(onError.mock.callCount(), 1);
    assert.equal(db.prepare("SELECT value FROM settings WHERE key = 'accountAvatar'").get().value, 'fox');
    assert.equal(f.registry().list()[0].accountAvatar, thumbnail, 'the failed rename left the old file intact');
    store.setSetting('openingEnabled', 'true');
    assert.equal(avatarReads, 2);
    assert.equal(replacements, 1);

    if (action === 'authorization lost' || action === 'active slot replaced') {
      if (action === 'authorization lost') manager.dispose();
      else {
        const other = f.registry();
        other.commit(second, session(second));
        other.projectActiveAvatar(owner(second), () => 'panda');
      }
      const before = fs.readFileSync(index, 'utf8');
      await save({ accountAvatar: 'fox' });
      registry.list();
      assert.equal(fs.readFileSync(index, 'utf8'), before);
      assert.equal(avatarReads, 2);
      return;
    }
    if (action === 'same-value retry') {
      await save({ accountAvatar: 'fox', openingEnabled: false });
      await save({ accountAvatar: 'fox' });
    }
    if (action === 'list') assert.equal(manager.listAccounts().accounts[0].accountAvatar, 'fox');
    if (action === 'quit') {
      quitting = true;
      project(() => { throw Error('unexpected workspace read during shutdown'); });
      registry.flushPendingAvatar();
      manager.dispose();
      assert.equal(onError.mock.callCount(), 1);
    }
    if (action === 'logout') assert.ok((await manager.logout()).ok);
    if (action === 'switch') {
      assert.ok(manager.openAccountSwitcher().ok);
      assert.equal((await manager.login({ accountName: second.accountName, password: 'fixture-password' })).step, 'relaunch');
      assert.deepEqual(f.registry().readStartup().active, owner(second));
      assert.equal(f.registry().activeEntry().accountAvatar, undefined);
    }
    assert.equal(f.registry().list().find(account => account.accountName === first.accountName).accountAvatar, 'fox');
    assert.equal(fs.readFileSync(index, 'utf8').includes(thumbnail), false);
    assert.equal(avatarReads, action === 'same-value retry' ? 3 : 2);
  });
});

test('an unrelated software key or a mismatching server principal cannot select a legacy workspace', async t => {
  const f = fixture(t);
  const state = f.legacy.read();
  const other = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  f.legacy.write({ ...state, publicKeyPem: other.publicKey.export({ type: 'spki', format: 'pem' }) });
  let checks = 0;
  f.remote.verify = () => { checks++; return session(second); };
  const manager = f.manager(f.registry());
  await manager.bootstrap();
  assert.equal(checks, 0);
  f.legacy.write(state);
  await manager.retry();
  assert.equal(checks, 1);
  assert.equal(manager.isAuthorized(), false);
  assert.equal(f.registry().readVerifiedLegacyIdentity(), null);
  assert.deepEqual(f.changes, []);
});

function hardwareFixture(f, account) {
  const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const publicKeyPem = pair.publicKey.export({ type: 'spki', format: 'pem' });
  const keyId = crypto.hash('sha256', pair.publicKey.export({ type: 'spki', format: 'der' }));
  const key = { publicKeyPem, signCanonical: payload => crypto.sign('sha256', Buffer.from(payload), pair.privateKey).toString('base64') };
  const hardwareProvider = { openExisting: async scope => {
    assert.deepEqual(scope, { origin, accountName: account.accountName });
    return key;
  } };
  const challenge = () => ({ protocolVersion: 2, nonce: crypto.randomUUID(), challengeId: crypto.randomUUID(),
    expiresAt: new Date(Date.now() + 120000).toISOString() });
  f.remote.loginStart = async request => {
    assert.equal(request.keyId, keyId);
    return { ...account, step: 'challenge', challenge: challenge() };
  };
  const verify = request => {
    assert.equal(request.deviceId, account.deviceId);
    assert.ok(crypto.verify('sha256', Buffer.from(buildAuthPayload(request)), pair.publicKey, Buffer.from(request.signature, 'base64')));
    return { ...session(account), sessionRevokeReceipt: `session-receipt-${crypto.randomUUID()}` };
  };
  f.remote.loginVerify = verify;
  return { hardwareProvider, keyId, key, challenge, verify };
}

for (const signOutB of [false, true]) {
  test(`offline upgrade selects B first, then recovers A's original key and port${signOutB ? ' after B signed out' : ''}`, async t => {
    const f = fixture(t);
    let expectedPublicKey = f.oldKey.keyPair.publicKeyPem;
    if (signOutB) {
      // 6.4.3 lost the rebind reply. B must never move or consume A's encrypted pending key.
      const pending = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      expectedPublicKey = pending.publicKey.export({ type: 'spki', format: 'pem' });
      const key = pending.privateKey.export({ type: 'pkcs8', format: 'pem' });
      fs.writeFileSync(f.registry().legacyKeyStore.pendingKeyPath, f.safeStorage.encryptString(key));
    }
    const { hardwareProvider, verify } = hardwareFixture(f, second);
    const ports = new Map();
    const prepareWorkspace = async (next, historical) => {
      if (!next) return;
      const record = next.streamerId === first.streamerId ? first : second;
      assert.equal(next.accountName, record.accountName);
      if (record === first) assert.deepEqual(historical, { origin, ...first });
      else assert.equal(historical, null);
      ports.set(record, await workspacePort(f.deviceDataDir, next, { legacyOwner: historical, probe: async () => {} }));
    };
    const options = { hardwareProvider, prepareWorkspace };
    f.remote.challenge = async () => { throw new RemoteLicenseError('NETWORK_UNAVAILABLE', '', { retryable: true }); };
    const revoked = [];
    f.remote.revokeDesktopCredential = async ({ receipt }) => { revoked.push(receipt); return { ok: true }; };
    const neutral = f.manager(f.registry(), options);
    await neutral.bootstrap();
    assert.equal(neutral.getState(), 'needs_connection');
    assert.equal((await neutral.login({ accountName: 'beta', password: 'fixture-b' })).step, 'relaunch');
    neutral.dispose();
    assert.notEqual(ports.get(second), 3000);
    assert.equal(f.registry().readVerifiedLegacyIdentity(), null);
    const challenge = () => ({ challengeId: crypto.randomUUID(), nonce: crypto.randomUUID() });
    f.remote.challenge = challenge;
    f.remote.verify = verify;
    f.remote.profile = async () => ({ streamer: { id: second.streamerId, accountName: second.accountName } });
    let active = f.manager(f.registry(), options);
    await active.bootstrap();
    assert.equal(active.getAccessToken(), 'token-beta');
    if (signOutB) {
      assert.equal((await active.logout()).step, 'relaunch');
      active.dispose();
      active = f.manager(f.registry(), options);
      await active.bootstrap();
    } else {
      active.openAccountSwitcher();
    }
    assert.ok(active.listAccounts().accounts.some(item => item.accountName === first.accountName && !item.remembered));
    f.remote.loginStart = async input => {
      assert.equal(input.accountName, first.accountName);
      assert.equal(input.keyId, null);
      if (input.password !== 'fixture-a') throw new RemoteLicenseError('INVALID_CREDENTIALS');
      return { step: 'code_required', reason: 'unregistered_key' };
    };
    const password = { accountName: first.accountName, password: 'fixture-a' };
    let signatures = 0;
    f.remote.verify = async request => {
      signatures++;
      assert.equal(request.deviceId, first.deviceId);
      assert.ok(crypto.verify('sha256', Buffer.from(buildAuthPayload(request)),
        expectedPublicKey, Buffer.from(request.signature, 'base64')));
      return session(first); // Older server: no sessionRevokeReceipt.
    };
    assert.equal((await active.login({ ...password, password: 'incorrect' })).error, 'INVALID_CREDENTIALS');
    assert.equal(signatures, 0);
    assert.equal((await active.login(password)).error, 'LOGIN_CONTEXT_CHANGED'); // Protected profile is still B.
    assert.equal(active.getAccessToken(), signOutB ? '' : 'token-beta');
    assert.equal(f.registry().readVerifiedLegacyIdentity(), null);
    f.remote.profile = async () => ({ streamer: { id: first.streamerId, accountName: first.accountName } });
    assert.equal((await active.login(password)).step, 'relaunch');
    assert.equal(active.getAccessToken(), '');
    active.dispose();
    assert.deepEqual(f.registry().readVerifiedLegacyIdentity(), { origin, ...first });
    assert.equal(ports.get(first), 3000);
    assert.equal(await workspacePort(f.deviceDataDir, owner(second)), ports.get(second));
    const a = f.manager(f.registry(), options);
    await a.bootstrap();
    assert.equal(a.getAccessToken(), 'token-alpha');
    await new Promise(setImmediate);
    const beforeExit = revoked.length;
    await a.forgetAccount({ accountName: first.accountName });
    await new Promise(setImmediate);
    assert.equal(revoked.length, beforeExit);
    const fresh = f.manager(f.registry(), options);
    const beforeRetry = signatures;
    await fresh.bootstrap();
    await fresh.retry();
    assert.equal((await fresh.login({ accountName: first.accountName })).error, 'PASSWORD_REQUIRED');
    assert.equal(signatures, beforeRetry);
    assert.ok(!fresh.listAccounts().accounts.some(item => item.accountName === first.accountName));
    assert.deepEqual(f.registry().readVerifiedLegacyIdentity(), { origin, ...first });
  });
}

test('same-account IPC login returns the authorized workspace without issuing a cancellable replacement session', async t => {
  const f = fixture(t);
  const registry = f.registry();
  const original = { ...session(first), sessionId: 'original', sessionRevokeReceipt: 'original-receipt' };
  registry.commit({ ...first, publicKeyPem: f.oldKey.keyPair.publicKeyPem, keyProtection: 'dpapi' }, original,
    { ...f.oldKey.keyPair, passwordToSave: 'saved-password' });
  f.remote.verify = async () => original;
  const a = f.manager(registry, { hardwareProvider: null });
  await a.bootstrap();
  const page = createLicenseIpcFixture({ framePath: '/license?view=switch', licenseManager: a });
  t.after(page.dispose);

  const sessions = new DatabaseSync(':memory:');
  t.after(() => sessions.close());
  sessions.exec("CREATE TABLE device_sessions(id TEXT PRIMARY KEY, status TEXT); INSERT INTO device_sessions VALUES ('original','active')");
  const issued = Promise.withResolvers();
  const response = Promise.withResolvers();
  t.after(() => response.resolve());
  let starts = 0;
  f.remote.loginStart = async () => {
    starts++;
    return { ...first, step: 'challenge', challenge: { protocolVersion: 2, challengeId: 'login', nonce: 'nonce' } };
  };
  f.remote.loginVerify = async () => {
    // Password login replaces the device's active session before its response reaches the desktop.
    sessions.exec("UPDATE device_sessions SET status='superseded' WHERE status='active'; INSERT INTO device_sessions VALUES ('candidate','active')");
    issued.resolve();
    await response.promise;
    return { ...session(first), sessionId: 'candidate', sessionRevokeReceipt: 'candidate-receipt' };
  };
  const revoked = [];
  f.remote.revokeDesktopCredential = async ({ receipt }) => {
    revoked.push(receipt);
    sessions.exec("UPDATE device_sessions SET status='revoked' WHERE id='candidate'");
    return { ok: true };
  };
  assert.equal(a.openAccountSwitcher().ok, true);
  const input = { accountName: ' ALPHA ', password: 'manually-entered-password', savePassword: true };
  const pending = page.invoke('license:login', input);
  await Promise.race([issued.promise, pending]);
  a.cancelAccountSwitch();
  response.resolve();
  const result = await pending;
  await new Promise(setImmediate);
  assert.equal(sessions.prepare("SELECT status FROM device_sessions WHERE id='original'").get().status, 'active');
  assert.equal(result.step, 'authorized');
  // A repeated IPC call after cancellation must not re-enter password issuance either.
  assert.equal((await page.invoke('license:login', input)).step, 'authorized');
  assert.equal(registry.getSavedPassword(first.accountName).password, 'saved-password');
  assert.equal((await page.invoke('license:login', { ...input, savePassword: false })).step, 'authorized');
  assert.equal(registry.getSavedPassword(first.accountName), null);
  assert.equal(starts, 0);
  assert.deepEqual(revoked, []);
  assert.equal(registry.activeEntry().sessionId, original.sessionId);
  assert.equal(a.getAccessToken(), original.accessToken);
  assert.equal(a.listAccounts().switching, false);
  await a.logout();
  assert.equal(f.registry().getSavedPassword(first.accountName), null);
});

test('a staged switch preserves A through code-required, cancel, late verification and failed workspace preparation', async t => {
  const f = fixture(t);
  await f.manager(f.registry()).bootstrap();
  const { hardwareProvider, verify, challenge } = hardwareFixture(f, second);
  let migrationAllowed = false;
  const a = f.manager(f.registry(), { hardwareProvider, prepareWorkspace(next) {
    if (next?.streamerId === second.streamerId && !migrationAllowed) throw Error('MIGRATION_FAILED');
  } });
  await a.bootstrap();
  f.registry().projectActiveAvatar(owner(first), () => 'otter');
  assert.equal(a.openAccountSwitcher().ok, true);
  const password = { accountName: 'beta', password: 'fixture-password' };
  const start = f.remote.loginStart;
  f.remote.loginStart = async () => ({ step: 'code_required', reason: 'unregistered_key' });
  assert.equal((await a.login(password)).step, 'code_required');
  assert.equal(a.getAccessToken(), 'token-alpha');
  f.remote.loginStart = start;
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  const entered = Promise.withResolvers();
  f.remote.loginVerify = async request => {
    entered.resolve();
    await waiting;
    return verify(request);
  };
  const pending = a.login(password);
  await entered.promise;
  a.cancelAccountSwitch();
  release();
  assert.equal((await pending).error, 'LOGIN_CONTEXT_CHANGED');
  assert.equal(a.getAccessToken(), 'token-alpha');
  assert.equal(a.listAccounts().accounts.find(item => item.current).accountAvatar, 'otter');

  // The signed login must use the challenge issued after password validation.
  const issued = challenge();
  f.remote.loginStart = async () => ({ step: 'challenge', ...second, challenge: issued });
  f.remote.challenge = () => assert.fail('manual verification requested an ordinary challenge');
  f.remote.activate = () => assert.fail('a prefilled code was consumed during device login');
  f.remote.loginVerify = request => {
    assert.equal(request.challengeId, issued.challengeId);
    assert.equal(request.nonce, issued.nonce);
    return verify(request);
  };
  assert.equal((await a.login({ ...password, activationCode: 'VALID-UNUSED' })).error, 'MIGRATION_FAILED');
  assert.deepEqual(f.registry().readStartup().active, owner(first));
  assert.equal(a.getAccessToken(), 'token-alpha');
  migrationAllowed = true;
  assert.equal((await a.login(password)).step, 'relaunch');
  assert.equal(a.getAccessToken(), '');
  assert.deepEqual(f.registry().readStartup().active, owner(second));
  await a.retry();
  assert.equal(a.isAuthorized(), false);
});

test('async port preparation rejects or cancels B before commit and revokes just the discarded credentials', async t => {
  const f = fixture(t);
  await f.manager(f.registry()).bootstrap();
  const { hardwareProvider, verify } = hardwareFixture(f, second);
  const entered = Promise.withResolvers();
  const probe = Promise.withResolvers();
  let portUnavailable = false;
  const a = f.manager(f.registry(), { hardwareProvider, async prepareWorkspace(next) {
    if (next.streamerId !== second.streamerId) return;
    if (portUnavailable) throw Object.assign(Error('private port detail'), { code: 'WORKSPACE_PORT_UNAVAILABLE' });
    entered.resolve();
    await probe.promise;
  } });
  const revoked = [];
  f.remote.revokeDesktopCredential = async ({ receipt }) => { revoked.push(receipt); return { ok: true }; };
  let index = 0;
  f.remote.loginVerify = request => ({
    ...verify(request), sessionRevokeReceipt: `session-${++index}`, rememberedGrant: {
      grantId: 'grant', token: 'fixture-secret', revokeReceipt: `grant-${index}`, expiresAt: new Date(Date.now() + 600000).toISOString(),
    },
  });
  await a.bootstrap();
  const input = { accountName: 'beta', password: 'fixture-password', remember: true };
  const waiting = a.login(input);
  await entered.promise;
  assert.deepEqual(f.registry().readStartup().active, owner(first));
  a.cancelAccountSwitch();
  probe.resolve();
  assert.equal((await waiting).error, 'LOGIN_CONTEXT_CHANGED');
  portUnavailable = true;
  assert.equal((await a.login(input)).error, 'WORKSPACE_PORT_UNAVAILABLE');
  await new Promise(setImmediate);
  assert.deepEqual(revoked.sort(), ['grant-1', 'grant-2', 'session-1', 'session-2']);
  assert.equal(a.getAccessToken(), 'token-alpha');
  assert.deepEqual(f.registry().readStartup().active, owner(first));
});

test('a restore cancelled during its asynchronous workspace check cannot install the old selection', async t => {
  const f = fixture(t);
  const entered = Promise.withResolvers();
  const probe = Promise.withResolvers();
  const revoked = [];
  f.remote.verify = async () => ({ ...session(first), sessionRevokeReceipt: 'discarded' });
  f.remote.revokeDesktopCredential = async ({ receipt }) => { revoked.push(receipt); return { ok: true }; };
  const neutral = f.manager(f.registry(), { async prepareWorkspace() { entered.resolve(); await probe.promise; } });
  const restoring = neutral.bootstrap();
  await entered.promise;
  neutral.cancelCandidate();
  probe.resolve();
  await restoring;
  await new Promise(setImmediate);
  assert.deepEqual(revoked, ['discarded']);
  assert.equal(f.registry().readStartup().active, null);
  assert.equal(f.registry().readVerifiedLegacyIdentity(), null);
  assert.equal(neutral.isAuthorized(), false);
});

test('a confirmed code requirement enrolls only attested hardware and keeps a rejected code in the form', async t => {
  const f = fixture(t);
  const { hardwareProvider, keyId, key, verify } = hardwareFixture(f, second);
  const attestation = { akPublic: 'fixture-ak', ekCertificate: 'fixture-ek' };
  const certification = { signature: 'fixture-signature' };
  key.getEnrollmentMaterial = async () => ({ attestation });
  key.attest = async start => { assert.equal(start.enrollmentId, 'enrollment'); return certification; };
  f.remote.loginStart = async () => ({ step: 'code_required', reason: 'unregistered_key' });
  let checkCode = 0;
  f.remote.enrollmentStart = async input => {
    checkCode++;
    assert.deepEqual(input, { accountName: 'beta', password: 'fixture', code: 'CODE', keyId, attestation });
    if (checkCode === 1) throw new RemoteLicenseError('LOGIN_CODE_EXPIRED');
    return { enrollmentId: 'enrollment' };
  };
  f.remote.activate = async input => {
    assert.equal(input.enrollmentId, 'enrollment');
    assert.deepEqual(input.proof, certification);
    assert.equal(input.keyProtection, 'tpm');
    return { ...second, protocolVersion: 2, streamer: { accountName: second.accountName } };
  };
  f.remote.verify = verify;
  const manager = f.manager(f.registry(), { hardwareProvider });
  const password = { accountName: 'beta', password: 'fixture' };
  assert.equal((await manager.login(password)).step, 'code_required');
  assert.equal(checkCode, 0);
  assert.equal((await manager.login({ ...password, activationCode: 'CODE' })).codeError, 'LOGIN_CODE_EXPIRED');
  assert.equal(f.registry().readStartup().active, null);
  assert.equal((await manager.login({ ...password, activationCode: 'CODE' })).step, 'relaunch');
  assert.deepEqual(f.registry().readStartup().active, owner(second));
});

test('admin recovery preserves proof with the original software key before the server replaces it', async t => {
  const f = fixture(t);
  const { hardwareProvider: forB } = hardwareFixture(f, second);
  assert.equal((await f.manager(f.registry(), { hardwareProvider: forB }).login({
    accountName: 'beta', password: 'fixture',
  })).step, 'relaunch');
  const { hardwareProvider, key, verify } = hardwareFixture(f, first);
  const evidence = { origin, ...first };
  key.getEnrollmentMaterial = () => ({ attestation: { akPublic: 'synthetic' } });
  key.attest = () => ({ secret: 'synthetic' });
  f.remote.enrollmentStart = async () => {
    assert.deepEqual(f.registry().readVerifiedLegacyIdentity(), evidence);
    return { enrollmentId: 'synthetic' };
  };
  let replaced = false;
  f.remote.activate = async input => {
    assert.equal(input.intent, 'recover_device');
    replaced = true;
    return { ...first, protocolVersion: 2, streamer: { accountName: 'alpha' } };
  };
  f.remote.verify = async request => {
    if (replaced) return verify(request);
    assert.ok(crypto.verify('sha256', Buffer.from(buildAuthPayload(request)), f.oldKey.keyPair.publicKeyPem,
      Buffer.from(request.signature, 'base64')));
    return session(first);
  };
  const b = f.manager(f.registry(), { hardwareProvider, async prepareWorkspace(next, historical) {
    assert.deepEqual(historical, evidence);
    throw Error('ACCOUNT_WORKSPACE_UNAVAILABLE');
  } });
  const result = await b.login({ accountName: 'alpha', password: 'fixture', activationCode: 'CODE', intent: 'recover_device' });
  assert.equal(result.error, 'ACCOUNT_WORKSPACE_UNAVAILABLE');
  assert.ok(replaced);
  assert.deepEqual(f.registry().readStartup().active, owner(second));
  assert.deepEqual(f.registry().readVerifiedLegacyIdentity(), evidence);
});

test('a legacy computer that lost its proof uses the same code field and resumes without claiming old files', async t => {
  const f = fixture(t);
  const account = { ...first, deviceId: 'new-device', licenseId: 'new-license' };
  const credentials = { accountName: account.accountName, password: 'fixture' };
  let redemptions = 0;
  const registry = f.registry();
  const client = f.manager(registry, { hardwareProvider: null, prepareWorkspace: (_, historical) => {
    assert.equal(historical, null);
  } });
  f.remote.loginStart = async ({ password }) => {
    if (password !== credentials.password) throw new RemoteLicenseError('INVALID_CREDENTIALS');
    return { step: 'code_required', reason: 'unregistered_key' };
  };
  f.remote.activate = async () => {
    redemptions++;
    return { ...session(account), streamer: { id: account.streamerId, accountName: account.accountName } };
  };
  let reconnect = false;
  f.remote.verify = async ({ deviceId }) => {
    if (deviceId === first.deviceId) throw new RemoteLicenseError('DEVICE_FINGERPRINT_MISMATCH');
    if (!reconnect) throw new RemoteLicenseError('NETWORK_UNAVAILABLE');
    return session(account);
  };
  assert.equal((await client.login(credentials)).step, 'code_required');
  assert.equal((await client.login({ ...credentials, activationCode: 'CODE' })).error, 'NETWORK_UNAVAILABLE');
  assert.equal(registry.stagedSoftware(account.accountName).deviceId, account.deviceId);
  reconnect = true;
  assert.equal((await client.login({ ...credentials, password: 'wrong' })).error, 'INVALID_CREDENTIALS');
  assert.equal((await client.login(credentials)).step, 'relaunch');
  assert.equal(registry.activeEntry().identity.deviceId, account.deviceId);
  assert.equal(registry.readVerifiedLegacyIdentity(), null);
  assert.equal(redemptions, 1);
});

test('the ordinary build resumes an authorized software login without overwriting the installed key or reusing the code', async t => {
  const f = fixture(t);
  await f.manager(f.registry()).bootstrap();
  const a = f.manager(f.registry());
  await a.bootstrap();
  const originalKey = fs.readFileSync(f.registry().legacyKeyStore.keyPath);
  const password = { accountName: 'beta', password: 'fixture', remember: true, savePassword: true };
  f.remote.loginStart = async input => {
    assert.equal(input.keyId, null);
    assert.equal(input.remember, false);
    return { step: 'code_required', reason: 'unregistered_key' };
  };
  assert.equal((await a.login(password)).reason, 'unregistered_key');
  let publicKey;
  f.remote.activate = async input => {
    assert.equal(input.keyProtection, 'dpapi');
    publicKey = input.publicKey;
    return { ...second, protocolVersion: 2, streamer: { accountName: 'beta' } };
  };
  f.remote.verify = async () => { throw new RemoteLicenseError('NETWORK_UNAVAILABLE'); };
  assert.equal((await a.login({ ...password, activationCode: 'CODE' })).error, 'NETWORK_UNAVAILABLE');
  assert.equal(f.registry().getSavedPassword('beta'), null);
  assert.equal(a.getAccessToken(), 'token-alpha');
  a.dispose();
  const restart = f.manager(f.registry());
  f.remote.activate = () => assert.fail('an already redeemed code was requested');
  f.remote.verify = async request => {
    assert.ok(crypto.verify('sha256', Buffer.from(buildAuthPayload(request)), publicKey, Buffer.from(request.signature, 'base64')));
    return session(second);
  };
  f.remote.profile = async () => ({ streamer: { id: second.streamerId, accountName: 'beta' } });
  const pendingPath = f.registry().candidateKeyStore('beta').pendingKeyPath;
  const remove = fs.rmSync;
  const cleanup = t.mock.method(fs, 'rmSync', (filename, options) => {
    if (filename === pendingPath) throw Object.assign(Error('fixture file is busy'), { code: 'EBUSY' });
    return remove(filename, options);
  });
  assert.equal((await restart.login(password)).step, 'relaunch');
  cleanup.mock.restore();
  assert.ok(fs.existsSync(pendingPath));
  assert.deepEqual(f.registry().readStartup().active, owner(second));
  assert.equal(f.registry().getSavedPassword('beta').password, password.password);
  assert.equal(f.registry().stagedSoftware('beta'), undefined);
  assert.deepEqual(fs.readFileSync(f.registry().legacyKeyStore.keyPath), originalKey);
});

test('a signed-out account uses its original software key on the same computer and asks for a code on a changed computer', async t => {
  const f = fixture(t);
  const registry = f.registry();
  const { keyPair } = f.oldKey;
  registry.commit({ ...second, publicKeyPem: keyPair.publicKeyPem, keyProtection: 'dpapi' }, session(second), keyPair);
  registry.signOut();
  const client = f.manager(f.registry(), { hardwareProvider: null });
  const credentials = { accountName: second.accountName, password: 'fixture' };
  let changed = true;
  f.remote.loginStart = async body => {
    assert.equal(body.deviceId, second.deviceId);
    assert.equal(body.keyId, crypto.hash('sha256', crypto.createPublicKey(keyPair.publicKeyPem).export({ type: 'spki', format: 'der' })));
    return { step: 'challenge', ...second, challenge: { protocolVersion: 2, challengeId: 'login-challenge', nonce: 'login-nonce' } };
  };
  f.remote.loginVerify = async body => {
    assert.ok(crypto.verify('sha256', Buffer.from(buildAuthPayload(body)), keyPair.publicKeyPem, Buffer.from(body.signature, 'base64url')));
    if (changed) throw new RemoteLicenseError('DEVICE_FINGERPRINT_MISMATCH', '', { status: 403 });
    return session(second);
  };
  assert.equal((await client.login(credentials)).step, 'code_required');
  assert.equal(registry.readStartup().signedOut, true);
  changed = false;
  assert.equal((await client.login(credentials)).step, 'relaunch');
  assert.equal(registry.activeEntry().identity.deviceId, second.deviceId);
  assert.equal(registry.openKey(registry.activeEntry()), keyPair.privateKeyPem);
});

test('only an older login endpoint rejecting the stored-device field retries with the previous password request', async t => {
  const f = fixture(t);
  const registry = f.registry();
  const { keyPair } = f.oldKey;
  registry.commit({ ...second, publicKeyPem: keyPair.publicKeyPem, keyProtection: 'dpapi' }, session(second), keyPair);
  registry.signOut();
  const client = f.manager(registry, { hardwareProvider: null });
  const credentials = { accountName: second.accountName, password: 'fixture' };
  const attempts = [];
  let error = new RemoteLicenseError('INVALID_LOGIN_REQUEST', '', { status: 400 });
  f.remote.loginStart = async body => {
    attempts.push(body);
    if (body.deviceId) throw error;
    return { step: 'code_required', reason: 'unregistered_key' };
  };
  assert.equal((await client.login(credentials)).step, 'code_required');
  assert.equal(attempts.length, 2);
  assert.equal(attempts[1].password, credentials.password);
  assert.equal(attempts[1].keyId, null);
  error = new RemoteLicenseError('DEVICE_REVOKED', '', { status: 403 });
  assert.equal((await client.login(credentials)).error, 'DEVICE_REVOKED');
  assert.equal(attempts.length, 3);
});

test('saved passwords belong to one account and origin and expire at their original deadline after logout', t => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  const f = fixture(t);
  const registry = f.registry();
  const passwordA = '  密码 A!  ';
  const passwordB = '另一个 B! ';
  registry.commit(first, session(first), { passwordToSave: passwordA });
  registry.commit(second, session(second), { passwordToSave: passwordB });
  registry.signOut();
  const reopened = f.registry();
  assert.equal(reopened.getSavedPassword('alpha').password, passwordA);
  assert.equal(reopened.getSavedPassword('beta').password, passwordB);
  const filename = path.join(f.deviceDataDir, 'license/desktop-accounts.json');
  const stored = fs.readFileSync(filename, 'utf8');
  for (const value of [passwordA, passwordB]) assert.ok(!stored.includes(value));
  const otherServer = createDesktopAccountRegistry({ deviceDataDir: f.deviceDataDir, safeStorage: f.safeStorage,
    baseUrl: 'https://another.example.test' });
  assert.equal(otherServer.getSavedPassword('alpha'), null);
  const index = JSON.parse(stored);
  const [beta, alpha] = index.accounts;
  beta.savedPassword = alpha.savedPassword;
  fs.writeFileSync(filename, JSON.stringify(index));
  assert.equal(reopened.getSavedPassword('beta'), null);
  reopened.forget('beta');
  t.mock.timers.tick(29 * 86400000);
  reopened.commit(first, session(first), { passwordToSave: passwordA });
  assert.equal(reopened.getSavedPassword('alpha').password, passwordA);
  t.mock.timers.tick(86400000);
  assert.equal(reopened.getSavedPassword('alpha'), null);
  assert.equal(JSON.parse(fs.readFileSync(filename)).accounts[0].savedPassword, undefined);
});

test('registration saves the verified password and expired-session logins honor rejection and opt-out', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = fixture(t);
  const client = f.manager(f.registry(), { workspaceOwner: owner(second), hardwareProvider: null });
  const page = createLicenseIpcFixture({ framePath: '/license', licenseManager: client });
  t.after(page.dispose);
  let validPassword = ' first fixture ';
  const checkPassword = input => {
    if (input.password !== validPassword) throw new RemoteLicenseError('INVALID_CREDENTIALS');
  };
  f.remote.activate = async input => {
    checkPassword(input);
    return { ...second, protocolVersion: 2, streamer: { id: second.streamerId, accountName: second.accountName } };
  };
  f.remote.verify = async () => session(second);
  f.remote.loginStart = async input => {
    checkPassword(input);
    return { step: 'code_required', reason: 'unregistered_key' };
  };
  const input = { accountName: second.accountName, password: validPassword, activationCode: 'CODE', savePassword: true };
  assert.equal((await page.invoke('license:activate', input)).ok, true);
  const readPassword = () => client.getSavedPassword(second.accountName)?.password;
  assert.equal(readPassword(), validPassword);
  t.mock.timers.tick(601000);
  assert.equal((await client.login({ ...input, password: 'typo' })).error, 'INVALID_CREDENTIALS');
  assert.equal(readPassword(), validPassword);
  validPassword = ' second fixture ';
  assert.equal((await client.login(input)).error, 'INVALID_CREDENTIALS');
  assert.equal(readPassword(), undefined);
  assert.equal((await client.login({ ...input, password: validPassword })).ok, true);
  assert.equal(readPassword(), validPassword);
  t.mock.timers.tick(601000);
  assert.equal((await client.login({ ...input, password: validPassword, savePassword: false })).ok, true);
  assert.equal(readPassword(), undefined);
});

test('the ordinary build requires the original component for an already hardware-bound account', async t => {
  const f = fixture(t);
  const registry = f.registry();
  const { key } = hardwareFixture(f, second);
  registry.commit({ ...second, keyProtection: 'tpm', publicKeyPem: key.publicKeyPem }, session(second));
  const client = f.manager(registry);
  const input = { accountName: second.accountName, password: 'fixture', activationCode: 'CODE' };
  for (const intent of [undefined, 'recover_device']) {
    assert.equal((await client.login({ ...input, intent })).error, 'DEVICE_TPM_HELPER_UNAVAILABLE');
  }
  assert.equal(registry.activeEntry().identity.keyProtection, 'tpm');
});

test('a cancelled legacy software enrollment retains only the redeemed identity and resumes after a fresh password check', async t => {
  const f = fixture(t);
  await f.manager(f.registry()).bootstrap();
  const a = f.manager(f.registry());
  await a.bootstrap();
  f.remote.getDeviceCapabilities = async () => ({
    schemaVersion: 1, accountLogin: 'legacy-only', newEnrollment: false, targetedRecovery: false,
  });
  const entered = Promise.withResolvers();
  const reply = Promise.withResolvers();
  f.remote.activate = async () => { entered.resolve(); return reply.promise; };
  a.openAccountSwitcher();
  const credentials = { accountName: second.accountName, password: 'fixture' };
  const pending = a.login({ ...credentials, activationCode: 'ONE-CODE' });
  await entered.promise;
  a.cancelAccountSwitch();
  reply.resolve({ ...second, protocolVersion: 2, streamer: { id: second.streamerId, accountName: second.accountName } });
  assert.equal((await pending).error, 'LOGIN_CONTEXT_CHANGED');
  assert.equal(f.registry().stagedSoftware(second.accountName).deviceId, second.deviceId);
  assert.equal(a.getAccessToken(), 'token-alpha');
  f.remote.activate = () => assert.fail('a redeemed code was submitted again');
  f.remote.loginStart = async () => { throw new RemoteLicenseError('NOT_FOUND', undefined, { status: 404 }); };
  assert.equal((await a.login(credentials)).reason, 'legacy_server');
  f.remote.loginStart = async input => {
    assert.equal(input.accountName, second.accountName);
    assert.equal(input.keyId, null);
    if (input.password !== credentials.password) throw new RemoteLicenseError('INVALID_CREDENTIALS');
    return { step: 'code_required', reason: 'unregistered_key' };
  };
  f.remote.verify = async () => session(second);
  f.remote.profile = async () => ({ streamer: { id: second.streamerId, accountName: second.accountName } });
  assert.equal((await a.login({ ...credentials, password: 'incorrect' })).error, 'INVALID_CREDENTIALS');
  assert.equal((await a.login(credentials)).step, 'relaunch');
  assert.equal(f.registry().stagedSoftware(second.accountName), undefined);
});

test('a software enrollment reply cannot recreate a staged identity after the account selects a hardware key', async t => {
  const f = fixture(t);
  await f.manager(f.registry()).bootstrap();
  const { hardwareProvider } = hardwareFixture(f, second);
  const a = f.manager(f.registry(), { hardwareProvider });
  await a.bootstrap();
  const modern = f.remote.getDeviceCapabilities;
  f.remote.getDeviceCapabilities = async () => ({
    schemaVersion: 1, accountLogin: 'legacy-only', newEnrollment: false, targetedRecovery: false,
  });
  const entered = Promise.withResolvers();
  const reply = Promise.withResolvers();
  f.remote.activate = async () => { entered.resolve(); return reply.promise; };
  const credentials = { accountName: second.accountName, password: 'fixture' };
  const enrolling = a.login({ ...credentials, activationCode: 'ONE-CODE' });
  await entered.promise;
  a.cancelAccountSwitch();
  f.remote.getDeviceCapabilities = modern;
  assert.equal((await a.login(credentials)).step, 'relaunch');
  reply.resolve({ ...second, protocolVersion: 2, streamer: { id: second.streamerId, accountName: second.accountName } });
  assert.equal((await enrolling).error, 'LOGIN_CONTEXT_CHANGED');
  assert.equal(f.registry().activeEntry().identity.keyProtection, 'tpm');
  assert.equal(f.registry().stagedSoftware(second.accountName), undefined);
});

test('only a trusted HTTP 200 v1 declaration permits legacy login and a modern declaration pins the origin', async t => {
  const f = fixture(t);
  const unavailable = { openExisting: async () => { throw Error('DEVICE_TPM_HELPER_UNTRUSTED'); } };
  const input = { accountName: 'beta', password: 'fixture', activationCode: 'CODE' };
  const legacy = { schemaVersion: 1, accountLogin: 'legacy-only', newEnrollment: false, targetedRecovery: false };
  let declaration;
  let status = 200;
  const { getDeviceCapabilities } = createRemoteLicenseClient({ baseUrl: origin, fetchImpl: async (url, options) => {
    assert.equal(url, `${origin}/api/device/capabilities`);
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, undefined);
    return Response.json(declaration, { status });
  } });
  f.remote.getDeviceCapabilities = getDeviceCapabilities;
  const confirmed = f.manager(f.registry(), { hardwareProvider: unavailable });
  for (declaration of [{ ...legacy, newEnrollment: 0 }, { ...legacy, targetedRecovery: true },
    { ...legacy, schemaVersion: 2 }, { ...legacy, accountLogin: 'unknown' }]) {
    assert.equal((await confirmed.login(input)).error, 'DEVICE_TPM_HELPER_UNTRUSTED');
  }
  declaration = legacy;
  status = 404;
  assert.equal((await confirmed.login(input)).error, 'DEVICE_TPM_HELPER_UNTRUSTED');
  status = 201;
  assert.equal((await confirmed.login(input)).error, 'INVALID_RESPONSE');
  status = 200;
  assert.equal((await confirmed.login({ ...input, activationCode: '' })).reason, 'legacy_server');
  f.remote.activate = async body => {
    assert.equal(body.keyProtection, 'dpapi');
    return { ...second, protocolVersion: 2, streamer: { accountName: 'beta' } };
  };
  f.remote.verify = async () => session(second);
  assert.equal((await confirmed.login(input)).step, 'relaunch');
  const fresh = fixture(t); // Reinstall with no record of the server's earlier hardware bindings.
  fresh.remote.getDeviceCapabilities = getDeviceCapabilities;
  declaration = { ...legacy, accountLogin: 'attested-v1' }; // Both enrollment writes are currently paused.
  const { hardwareProvider, key } = hardwareFixture(fresh, second);
  fresh.remote.loginStart = async () => ({ step: 'code_required', reason: 'unregistered_key' });
  key.getEnrollmentMaterial = async () => { throw Error('DEVICE_ATTESTATION_UNAVAILABLE'); };
  fresh.remote.activate = () => assert.fail('a failed attestation attempted software activation');
  const modern = fresh.manager(fresh.registry(), { hardwareProvider });
  assert.equal((await modern.login(input)).error, 'DEVICE_ATTESTATION_UNAVAILABLE');
  declaration = legacy;
  const rollback = fresh.manager(fresh.registry(), { hardwareProvider: unavailable });
  assert.equal((await rollback.login(input)).error, 'DEVICE_TPM_HELPER_UNTRUSTED');
});

test('Windows replays exact protected receipts after an offline logout and process handoff without safeStorage',
  { skip: process.platform !== 'win32' }, async t => {
  const f = fixture(t);
  const { hardwareProvider, challenge, verify } = hardwareFixture(f, second);
  f.safeStorage.isEncryptionAvailable = () => false;
  f.remote.loginStart = async request => {
    assert.equal(request.remember, false);
    return { step: 'challenge', ...second, challenge: challenge() };
  };
  let verifications = 0;
  f.remote.loginVerify = request => {
    verifications++;
    return { ...verify(request), sessionRevokeReceipt: 'fixture-exact-session-receipt',
      rememberedGrant: { token: 'unrequested-fixture-grant', revokeReceipt: 'fixture-exact-grant-receipt' } };
  };
  f.remote.revokeDesktopCredential = () => { throw new RemoteLicenseError('NETWORK_UNAVAILABLE', '', { retryable: true }); };
  const neutral = f.manager(f.registry(), { hardwareProvider });
  assert.equal((await neutral.login({ accountName: 'beta', password: 'fixture-password', remember: true, savePassword: true })).step, 'relaunch');
  neutral.dispose();
  assert.equal(f.registry().getRemembered('beta'), null);
  const stored = fs.readFileSync(path.join(f.deviceDataDir, 'license/desktop-accounts.json'), 'utf8');
  assert.equal(JSON.parse(stored).accounts[0].savedPassword, undefined);
  assert.doesNotMatch(stored, /fixture-exact|unrequested-fixture-grant|fixture-password|token-beta|BEGIN PRIVATE KEY/u);
  const next = f.manager(f.registry(), { hardwareProvider });
  f.remote.challenge = () => { throw new RemoteLicenseError('NETWORK_UNAVAILABLE', '', { retryable: true }); };
  await next.bootstrap();
  assert.equal(next.getState(), 'needs_connection');
  assert.equal((await next.login({ accountName: 'beta' })).error, 'PASSWORD_REQUIRED');
  const page = createLicenseIpcFixture({ framePath: '/license', licenseManager: next });
  t.after(page.dispose);
  assert.equal((await page.invoke('license:logout')).step, 'relaunch');
  next.dispose();
  assert.equal(f.registry().readStartup().signedOut, true);
  const replay = `
    const { createDesktopAccountRegistry } = require('./src/electron/license/desktop-accounts');
    const { createLicenseManager } = require('./src/electron/license/license-manager');
    const [deviceDataDir, baseUrl] = process.argv.slice(1);
    const accountRegistry = createDesktopAccountRegistry({ deviceDataDir, baseUrl });
    const received = [];
    const manager = createLicenseManager({ accountRegistry, onWorkspaceSelected() {}, remoteClient: {
      baseUrl, revokeDesktopCredential({ receipt }) { received.push(receipt); return { ok: true }; },
    } });
    manager.bootstrap().then(() => setImmediate(() => {
      manager.dispose();
      process.stdout.write(JSON.stringify(received));
    }));
  `;
  const received = JSON.parse(execFileSync(process.execPath, ['-e', replay, f.deviceDataDir, origin],
    { cwd: path.resolve(__dirname, '../..'), encoding: 'utf8', timeout: 15000, windowsHide: true }));
  assert.deepEqual(received.sort(), ['fixture-exact-grant-receipt', 'fixture-exact-session-receipt']);
  assert.equal(f.registry().revocations().length, 0);
  const signedOut = f.manager(f.registry(), { hardwareProvider });
  const waitPage = createLicenseIpcFixture({ framePath: '/license', licenseManager: signedOut });
  t.after(waitPage.dispose);
  await signedOut.bootstrap();
  await waitPage.invoke('license:resume-connection');
  await new Promise(setImmediate);
  assert.deepEqual(signedOut.listAccounts().accounts, [{ accountName: 'beta', accountAvatar: 'fox', current: false, remembered: false },
    { accountName: 'alpha', accountAvatar: 'fox', current: false, remembered: false }]);
  assert.equal((await waitPage.invoke('license:logout')).error, 'LICENSE_NOT_AUTHORIZED');
  assert.equal(verifications, 1);
});

test('an unavailable receipt protector prevents issuance and preserves the active account', async t => {
  const f = fixture(t);
  await f.manager(f.registry()).bootstrap();
  const { hardwareProvider } = hardwareFixture(f, second);
  const a = f.manager(f.registry({ prepare() { throw Error('RECEIPT_STORAGE_UNAVAILABLE'); } }), { hardwareProvider });
  await a.bootstrap();
  f.safeStorage.isEncryptionAvailable = () => false;
  f.remote.loginVerify = () => assert.fail('issued without a protected receipt store');
  assert.equal((await a.login({ accountName: 'beta', password: 'fixture' })).error, 'RECEIPT_STORAGE_UNAVAILABLE');
  assert.equal(a.getAccessToken(), 'token-alpha');
  assert.deepEqual(f.registry().readStartup().active, owner(first));
});

test('a remembered grant survives relaunch and renewal, rotates at its original deadline and exits offline', async t => {
  const f = fixture(t);
  const { hardwareProvider, keyId, challenge, verify } = hardwareFixture(f, second);
  const firstGrant = { grantId: 'grant-1', token: 'fixture-grant-secret', revokeReceipt: 'revoke-grant-1',
    expiresAt: new Date(Date.now() + 500000).toISOString() };
  f.remote.loginVerify = request => ({ ...verify(request), rememberedGrant: firstGrant });
  const neutral = f.manager(f.registry(), { hardwareProvider });
  const logged = await neutral.login({ accountName: 'beta', password: 'fixture-password', remember: true });
  assert.equal(logged.step, 'relaunch');
  const onDisk = fs.readFileSync(path.join(f.deviceDataDir, 'license/desktop-accounts.json'), 'utf8');
  for (const value of [firstGrant.token, firstGrant.revokeReceipt, 'fixture-password', 'token-beta']) assert.ok(!onDisk.includes(value));
  const next = f.manager(f.registry(), { hardwareProvider });
  const received = [];
  f.remote.revokeDesktopCredential = async ({ receipt }) => { received.push(receipt); return { ok: true }; };
  f.remote.verify = request => ({ ...verify(request), sessionId: request.renewalSessionId || 'restored' });
  f.remote.profile = async () => ({ streamer: { id: second.streamerId, accountName: 'beta' } });
  await next.bootstrap();
  f.remote.profile = async token => {
    if (token === 'token-beta' && !f.renewed) {
      f.renewed = true;
      throw new RemoteLicenseError('DEVICE_TOKEN_INVALID', undefined, { status: 401 });
    }
    return { streamer: { accountName: 'beta' } };
  };
  await next.getProfile();
  assert.ok(f.renewed);
  assert.equal(next.listAccounts().accounts[0].remembered, true);
  assert.ok(!received.includes(firstGrant.revokeReceipt));
  f.remote.profile = async () => { throw new RemoteLicenseError('SESSION_REVOKED', '', { status: 401 }); };
  await assert.rejects(next.getProfile(), { code: 'SESSION_REVOKED' });
  const hardwareOpen = t.mock.method(hardwareProvider, 'openExisting', async () => null);
  assert.equal((await next.login({ accountName: 'beta' })).error, 'DEVICE_KEY_MISSING');
  hardwareOpen.mock.mockImplementation(async () => ({ publicKeyPem: f.oldKey.keyPair.publicKeyPem }));
  assert.equal((await next.login({ accountName: 'beta' })).error, 'DEVICE_KEY_MISMATCH');
  hardwareOpen.mock.mockImplementation(async () => { throw Error('DEVICE_KEY_BUSY'); });
  assert.equal((await next.login({ accountName: 'beta' })).error, 'DEVICE_KEY_BUSY');
  hardwareOpen.mock.restore();
  f.remote.rememberedStart = request => {
    assert.deepEqual(request, { accountName: 'beta', keyId, grantId: firstGrant.grantId, token: firstGrant.token });
    return { step: 'challenge', ...second, challenge: challenge() };
  };
  const rotated = { ...firstGrant, grantId: 'grant-2', token: 'rotated-secret', revokeReceipt: 'revoke-grant-2' };
  f.remote.rememberedVerify = request => ({ ...verify(request), sessionRevokeReceipt: 'revoke-old-session', rememberedGrant: rotated });
  assert.equal((await next.login({ accountName: 'beta' })).step, 'authorized');
  assert.equal(f.registry().getRemembered('beta').expiresAt, Date.parse(firstGrant.expiresAt));
  f.remote.revokeDesktopCredential = async () => { throw new RemoteLicenseError('NETWORK_UNAVAILABLE', '', { retryable: true }); };
  await next.logout();
  assert.equal(f.registry().getRemembered('beta'), null);
  assert.equal(f.registry().readStartup().signedOut, true);
  next.dispose();
  f.remote.revokeDesktopCredential = async ({ receipt }) => { received.push(receipt); return { ok: true }; };
  const signedOut = f.manager(f.registry(), { hardwareProvider });
  await signedOut.bootstrap();
  await new Promise(setImmediate);
  assert.ok(received.includes('revoke-old-session'));
  assert.ok(received.includes(rotated.revokeReceipt));
  assert.equal(signedOut.getAccessToken(), '');
});
