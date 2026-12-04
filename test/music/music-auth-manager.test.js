'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { createScratchDirectory } = require('../helpers/scratch-directory');
const { createMusicLoginFixture } = require('../helpers/music-login-window');

const ENCRYPTED_PREFIX = 'synthetic-encrypted:';
const KUGOU_SITE = 'https://www.kugou.com/';
const RECEIPT_URL = 'https://lira-music-session.invalid/';
const RECEIPT_NAME = 'lira_kugou_snapshot';

function createSafeStorage(available) {
  return {
    available,
    isEncryptionAvailable() {
      return this.available;
    },
    encryptString: (text) => Buffer.from(`${ENCRYPTED_PREFIX}${Buffer.from(text).toString('hex')}`),
    decryptString(buffer) {
      const text = buffer.toString();
      if (!text.startsWith(ENCRYPTED_PREFIX)) throw new Error('synthetic decrypt failure');
      return Buffer.from(text.slice(ENCRYPTED_PREFIX.length), 'hex').toString();
    },
  };
}

function matchesCookieFilter(cookie, { url, name }) {
  if (name && cookie.name !== name) return false;
  if (!url) return true;
  const { hostname, protocol } = new URL(url);
  if (cookie.secure && protocol !== 'https:') return false;
  return hostname === cookie.domain.replace(/^\./, '') ||
    (cookie.domain.startsWith('.') && hostname.endsWith(cookie.domain));
}

function createPartitions(initialCookies = {}) {
  const partitions = new Map();
  return {
    partitions,
    fromPartition(name) {
      if (!partitions.has(name)) {
        const partition = { cookieList: [...(initialCookies[name] || [])], set: [], cleared: [] };
        partition.cookies = Object.assign(new EventEmitter(), {
          get: async (filter = {}) => partition.cookieList.filter(cookie => matchesCookieFilter(cookie, filter)),
          set: async ({ url, domain = new URL(url).hostname, path = '/', ...fields }) => {
            const record = { ...fields, domain, path };
            partition.cookieList = partition.cookieList.filter(cookie =>
              cookie.name !== record.name || cookie.domain !== domain || (cookie.path || '/') !== path);
            partition.cookieList.push(record);
            partition.set.push(record);
            partition.cookies.emit('changed', {}, record, 'explicit', false);
          },
          remove: async (url, name) => {
            partition.cookieList = partition.cookieList.filter(cookie => !matchesCookieFilter(cookie, { url, name }));
          },
          flushStore: async () => {},
        });
        partition.clearStorageData = async (options) => {
          partition.cleared.push(options.storages);
          if (options.storages.includes('cookies')) partition.cookieList = [];
        };
        partitions.set(name, partition);
      }
      return partitions.get(name);
    },
  };
}

function loadAuthManager(cookies, { safeStorage = createSafeStorage(false), session } = {}) {
  const Module = require('node:module');
  const originalLoad = Module._load;
  const modulePath = require.resolve('../../src/electron/music-auth-manager');
  const fakeElectron = {
    safeStorage,
    session: session || {
      fromPartition: () => ({
        cookies: { get: async () => cookies },
      }),
    },
  };

  try {
    Module._load = function (request, parent, isMain) {
      if (request === 'electron') return fakeElectron;
      return originalLoad.call(this, request, parent, isMain);
    };
    delete require.cache[modulePath];
    return require(modulePath);
  } finally {
    delete require.cache[modulePath];
    Module._load = originalLoad;
  }
}

function qqCookie(name, value, domain = '.qq.com') {
  return { name, value, domain };
}

test('music platform normalization rejects inherited configuration keys', () => {
  const authManager = loadAuthManager([]);
  for (const platform of ['constructor', '__proto__', 'toString', 'unknown']) {
    assert.throws(() => authManager.normalizeMusicPlatform(platform), /音乐平台/);
  }
  assert.equal(authManager.normalizeMusicPlatform(' QQ '), 'qq');
  assert.equal(authManager.normalizeMusicPlatform('NETEASE'), 'netease');
});

function loginWithWindowGuard(t, authManager) {
  const Module = require('node:module');
  const originalLoad = Module._load;
  const modulePath = require.resolve('../../src/electron/music-login-window');
  let createdWindows = 0;
  t.after(() => assert.equal(createdWindows, 0));
  try {
    Module._load = function (request, parent, isMain) {
      if (request === 'electron')
        return {
          BrowserWindow: class {
            constructor() {
              createdWindows += 1;
              throw new Error('Unexpected login window');
            }
          },
        };
      if (request === './music-auth-manager' && parent.filename === modulePath) return authManager;
      return originalLoad.call(this, request, parent, isMain);
    };
    delete require.cache[modulePath];
    return require(modulePath).loginMusicAccount;
  } finally {
    delete require.cache[modulePath];
    Module._load = originalLoad;
  }
}

test('music login rejects invalid platforms before creating a window or session', async t => {
  const login = loginWithWindowGuard(t, loadAuthManager([]));
  for (const platform of ['constructor', '__proto__', 'unknown']) {
    await assert.rejects(login(null, platform, ''), /音乐平台/);
  }
});

test('Kugou derives the account and token together from the official site session', async () => {
  const site = { name: 'KuGoo', domain: '.kugou.com', path: '/', value: 'KugooID=42&NickName=demo&t=fixture%2Btoken' };
  const mid = { ...site, name: 'kg_mid', value: 'fixture-mid' };
  const cookies = [site, mid, { ...site, name: 'token', value: 'unrelated' }];
  const loginHostOnly = { ...site, domain: 'login-user.kugou.com', value: 'KugooID=17&t=other-fixture' };
  const get = async filter => [...cookies, loginHostOnly].filter(cookie => matchesCookieFilter(cookie, filter));
  const manager = loadAuthManager([], { session: { fromPartition: () => ({ cookies: { get } }) } });
  const { state, cookieHeader } = await manager.getMusicRequestSession('kugou');
  assert.equal(state.loggedIn, true);
  assert.equal(cookieHeader, `KuGoo=${site.value}; kg_mid=fixture-mid; userid=42; token=fixture+token`);
  assert.equal(await manager.getMusicCookieHeader('kugou'), cookieHeader);
  assert.doesNotMatch(JSON.stringify(await manager.getMusicAuthState('kugou', 'test-data')), /fixture|KugooID=42/);

  for (const partial of ['KugooID=42', 't=fixture', 'KugooID=0&t=fixture', 'KugooID=42&t=0', 'KugooID=42&t=fixture%3Bother%3Dx']) {
    site.value = partial;
    const request = await manager.getMusicRequestSession('kugou');
    assert.equal(request.state.loggedIn, false);
    assert.equal(request.cookieHeader, '', 'partial credentials must not be sent to a provider');
  }
});

test('QQ auth recognizes every non-empty QQ Music credential', async () => {
  for (const name of ['qqmusic_key', 'qm_keyst']) {
    const authManager = loadAuthManager([qqCookie(name, 'token')]);
    const state = await authManager.getMusicAuthState('qq', 'test-data');
    assert.equal(state.loggedIn, true, name);
  }
});

test('QQ auth does not treat generic QQ session cookies as music login', async () => {
  for (const name of ['p_skey', 'skey']) {
    const authManager = loadAuthManager([qqCookie(name, 'token'), qqCookie('uin', 'o123456')]);
    const state = await authManager.getMusicAuthState('qq', 'test-data');
    assert.equal(state.loggedIn, false, name);
  }
});

test('QQ auth ignores empty auth cookies and unrelated key cookies', async () => {
  const authManager = loadAuthManager([
    qqCookie('qqmusic_key', ''),
    qqCookie('qm_keyst', ''),
    qqCookie('p_skey', ''),
    qqCookie('skey', ''),
    qqCookie('uin', 'o123456'),
  ]);
  const state = await authManager.getMusicAuthState('qq', 'test-data');
  assert.equal(state.loggedIn, false);
  assert.deepEqual(state.keyCookieNames, ['uin', 'qqmusic_key', 'qm_keyst', 'p_skey', 'skey']);
});

test('QQ auth still filters auth cookies outside the allowed domains', async () => {
  const authManager = loadAuthManager([qqCookie('qqmusic_key', 'token', '.evil.example')]);
  const state = await authManager.getMusicAuthState('qq', 'test-data');
  assert.equal(state.loggedIn, false);
  assert.equal(state.cookieCount, 0);
});

test('Netease auxiliary cookies do not finish login before a session arrives', async () => {
  const cookies = [{ name: '__csrf', value: 'synthetic-csrf', domain: '.music.163.com' }];
  const authManager = loadAuthManager(cookies);
  assert.equal((await authManager.getMusicSessionState('netease')).loggedIn, false);

  cookies.push({ name: 'MUSIC_U', value: 'synthetic-session', domain: '.music.163.com' });
  assert.equal((await authManager.getMusicSessionState('netease')).loggedIn, true);
});

function snapshotFixture(t, { available = true } = {}) {
  const dataDir = createScratchDirectory('lira-music-auth-', t);
  const safeStorage = createSafeStorage(available);
  const session = createPartitions({
    'persist:music-qq': [
      qqCookie('qqmusic_key', 'synthetic-music-secret'),
      qqCookie('qqmusic_key', 'foreign-secret', '.evil.example'),
    ],
  });
  const authManager = loadAuthManager([], { safeStorage, session });
  const snapshotPath = (platform) => path.join(dataDir, 'music-auth', `${platform}.cookies.enc`);
  return { authManager, dataDir, safeStorage, session, snapshotPath };
}

function kugouSnapshotFixture(t) {
  const { authManager, dataDir, session, snapshotPath, safeStorage } = snapshotFixture(t);
  const partition = session.fromPartition(authManager.MUSIC_LOGIN_CONFIG.kugou.partition);
  let flushedCookies = [];
  partition.cookies.flushStore = async () => { flushedCookies = partition.cookieList.slice(); };
  const setAccount = (id, token) => {
    const record = { domain: '.kugou.com', path: '/', name: 'KuGoo', value: `KugooID=${id}&t=${token}` };
    const replaceAccount = jar => [...jar.filter(cookie => cookie.name !== record.name), record];
    partition.cookieList = replaceAccount(partition.cookieList);
    flushedCookies = replaceAccount(flushedCookies);
  };
  const restart = ({ loseSiteCookie = false } = {}) => {
    // Expiring the site's session cookie must not flush a pending local receipt change.
    if (loseSiteCookie) flushedCookies = flushedCookies.filter(cookie => cookie.name !== 'KuGoo');
    partition.cookieList = flushedCookies.slice();
    const loginSession = { cookies: partition.cookies, clearStorageData: options => partition.clearStorageData(options) };
    return loadAuthManager([], { session: { fromPartition: () => loginSession }, safeStorage });
  };
  return { authManager, dataDir, partition, setAccount, restart, safeStorage, file: snapshotPath('kugou') };
}

function accountWrites(partition) {
  return partition.set.filter(cookie => cookie.name === 'KuGoo');
}

test('Kugou client authorization replaces the web account, stays private and restores through the same receipt', async t => {
  const { authManager, dataDir, partition, setAccount, restart, file } = kugouSnapshotFixture(t);
  setAccount(41, 'synthetic-web');
  await authManager.persistMusicCookieSnapshot('kugou', dataDir);
  await authManager.saveKugouClientSession(dataDir, { userid: '42', token: 'synthetic-client', mid: '123456', dfid: '-' });
  let request = await authManager.getMusicRequestSession('kugou');
  assert.equal(request.state.authKind, 'client');
  assert.equal(request.state.loggedIn, true);
  assert.equal(request.cookieHeader, 'userid=42; token=synthetic-client; kg_mid=123456; kg_dfid=-');
  assert.doesNotMatch(JSON.stringify(await authManager.getMusicAuthState('kugou', dataDir)), /synthetic-client|123456|userid/);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /synthetic-client|synthetic-web/);
  assert.equal((await partition.cookies.get({ url: KUGOU_SITE })).length, 0);
  const [client] = await partition.cookies.get({ url: RECEIPT_URL, name: 'lira_kugou_client_session' });
  assert.ok(client.secure && client.httpOnly);
  await partition.cookies.remove(RECEIPT_URL, client.name);
  await partition.cookies.flushStore();
  const set = partition.cookies.set;
  t.mock.method(partition.cookies, 'set', details => set(details.name === client.name && details.domain
    ? { ...details, domain: `.${details.domain.replace(/^\./, '')}` } : details));
  const next = restart();
  await next.restoreMusicCookieSnapshot('kugou', dataDir);
  request = await next.getMusicRequestSession('kugou');
  assert.ok(request.state.loggedIn && request.state.authKind === 'client');
  assert.match(request.cookieHeader, /token=synthetic-client;/);
  await next.logoutMusicAccount('kugou', dataDir);
  await assertKugouStaysSignedOut(restart(), dataDir, partition);
});

test('cancelled or invalid Kugou client authorization preserves the current account', async t => {
  const { authManager, dataDir, setAccount } = kugouSnapshotFixture(t);
  setAccount(41, 'synthetic-web');
  const credentials = { userid: '42', token: 'synthetic-client', mid: '123456', dfid: '-' };
  await assert.rejects(authManager.saveKugouClientSession(dataDir, credentials, AbortSignal.abort()));
  await assert.rejects(authManager.saveKugouClientSession(dataDir, { ...credentials, token: 'invalid;token' }));
  assert.match(await authManager.getMusicCookieHeader('kugou'), /token=synthetic-web$/);
});

test('interrupted Kugou client authorization cannot restore partially written credentials', async t => {
  const { authManager, dataDir, partition, restart } = kugouSnapshotFixture(t);
  const abort = new AbortController();
  const set = partition.cookies.set;
  t.mock.method(partition.cookies, 'set', async details => {
    await set(details);
    if (details.name === 'lira_kugou_client_session') abort.abort();
  });
  await assert.rejects(authManager.saveKugouClientSession(dataDir,
    { userid: '42', token: 'synthetic-client', mid: '123456', dfid: '-' }, abort.signal));
  await assertKugouStaysSignedOut(restart(), dataDir, partition);
});

test('a failed cancellation cleanup cannot promote an unfinished client login after restart', async t => {
  const { authManager, dataDir, partition, restart, file } = kugouSnapshotFixture(t);
  const abort = new AbortController();
  const set = partition.cookies.set;
  t.mock.method(partition.cookies, 'set', async details => {
    await set(details);
    if (details.name === 'lira_kugou_client_session') abort.abort();
  });
  const write = fs.writeFileSync;
  const denied = t.mock.method(fs, 'writeFileSync', (target, value, ...args) => {
    if (String(target).startsWith(`${file}.pending.`) && value === 'logout') {
      throw Object.assign(new Error('synthetic disk failure'), { code: 'ENOSPC' });
    }
    return write(target, value, ...args);
  });
  await assert.rejects(authManager.saveKugouClientSession(dataDir,
    { userid: '42', token: 'synthetic-uncommitted', mid: '123456', dfid: '-' }, abort.signal));
  assert.equal(fs.readFileSync(`${file}.pending`, 'utf8'), 'client-replace');
  const next = restart();
  await next.restoreMusicCookieSnapshot('kugou', dataDir);
  assert.equal((await next.getMusicSessionState('kugou')).loggedIn, false);
  denied.mock.restore();
  await assertKugouStaysSignedOut(restart(), dataDir, partition);
});

async function assertKugouStaysSignedOut(manager, dataDir, partition) {
  await manager.restoreMusicCookieSnapshot('kugou', dataDir);
  const { state, cookieHeader } = await manager.getMusicRequestSession('kugou');
  assert.equal(state.loggedIn, false);
  assert.equal(cookieHeader, '');
  assert.equal(accountWrites(partition).length, 0);
}

function failSnapshotIO(t, method, file, code) {
  const original = fs[method];
  return t.mock.method(fs, method, (target, ...args) => {
    const blocked = method === 'writeFileSync' ? target.startsWith(`${file}.pending.`) : target === file;
    if (blocked) throw Object.assign(new Error(code), { code });
    return original(target, ...args);
  });
}

test('a normally cancelled anonymous Kugou QR reservation leaves the original backup recoverable', async t => {
  const { authManager, dataDir, partition, setAccount, restart, file } = kugouSnapshotFixture(t);
  setAccount(42, 'synthetic-saved');
  await authManager.persistMusicCookieSnapshot('kugou', dataDir);
  const saved = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(saved, /synthetic-saved|KugooID/);
  await partition.cookies.remove(KUGOU_SITE, 'KuGoo');
  const qr = createMusicLoginFixture({ authManager, dataDir, cookies: partition.cookies });
  const completion = qr.open('kugou');
  await new Promise(setImmediate);
  assert.equal(fs.readFileSync(`${file}.pending`, 'utf8'), 'replace');
  // Cookies confined to the QR host cannot change the account used at the site root.
  await partition.cookies.set({ url: 'https://login-user.kugou.com/', name: 'KuGoo', value: 'unrelated' });
  qr.window.close();
  const result = await completion;
  assert.equal(result.snapshot, null);
  assert.equal(result.state.encryptedSnapshotExists, true);
  assert.equal(partition.cookies.listenerCount('changed'), 0);
  assert.equal(fs.readFileSync(file, 'utf8'), saved);
  const next = restart({ loseSiteCookie: true });
  await next.restoreMusicCookieSnapshot('kugou', dataDir);
  assert.match(await next.getMusicCookieHeader('kugou'), /token=synthetic-saved$/);
});

test('a signed-out Kugou main record retires the previous backup', async t => {
  const { authManager, dataDir, partition, setAccount, file } = kugouSnapshotFixture(t);
  setAccount(42, 'synthetic-saved');
  await authManager.persistMusicCookieSnapshot('kugou', dataDir);
  const saved = fs.readFileSync(file);
  setAccount(42, '0');
  assert.equal(await authManager.persistMusicCookieSnapshot('kugou', dataDir), null);
  assert.equal(fs.existsSync(file), false);

  // Simulate a restart before the previous process saved the signed-out record.
  fs.writeFileSync(file, saved);
  assert.equal(await authManager.restoreMusicCookieSnapshot('kugou', dataDir), null);
  assert.equal(accountWrites(partition).length, 0);
  assert.equal(fs.existsSync(file), false);
});

for (const reason of ['previous marker', 'live at open', 'appeared then removed', 'lost receipt', 'new matching pair',
  'unreadable site at open', 'unreadable receipt at close']) {
  test(`anonymous Kugou close cannot release the old backup after ${reason}`, async t => {
    const { authManager, dataDir, partition, setAccount, restart, file } = kugouSnapshotFixture(t);
    setAccount(41, 'fixture-A');
    await authManager.persistMusicCookieSnapshot('kugou', dataDir);
    if (reason !== 'live at open') await partition.cookies.remove(KUGOU_SITE, 'KuGoo');
    if (reason === 'previous marker') fs.writeFileSync(`${file}.pending`, 'replace');
    const failedStart = reason === 'unreadable site at open' && t.mock.method(partition.cookies, 'get', async () => {
      throw new Error('fixture site unavailable');
    });
    const login = await authManager.prepareKugouLoginWindow(dataDir);
    if (failedStart) failedStart.mock.restore();
    if (reason === 'appeared then removed') {
      await partition.cookies.set({ url: KUGOU_SITE, name: 'KuGoo', value: 'KugooID=12&t=0' });
      partition.set.length = 0;
    }
    await partition.cookies.remove(KUGOU_SITE, 'KuGoo');
    if (reason === 'lost receipt') await partition.clearStorageData({ storages: ['cookies'] });
    if (reason === 'new matching pair') {
      const replacement = createSafeStorage(true).encryptString(JSON.stringify({ cookies: [] })).toString('base64');
      fs.writeFileSync(file, replacement);
      const value = createHash('sha256').update(replacement).digest('hex');
      await partition.cookies.set({ url: RECEIPT_URL, name: RECEIPT_NAME, value });
    }
    await partition.cookies.flushStore();
    const get = partition.cookies.get;
    const unavailable = reason === 'unreadable receipt at close' && t.mock.method(partition.cookies, 'get', filter => {
      if (filter.url === RECEIPT_URL) throw new Error('fixture receipt read failure');
      return get(filter);
    });
    const save = authManager.persistMusicCookieSnapshot('kugou', dataDir, login?.cancelAnonymous);
    if (unavailable) {
      await assert.rejects(save, /fixture receipt read failure/);
      unavailable.mock.restore();
    } else await save;
    login?.dispose();
    assert.equal(fs.readFileSync(`${file}.pending`, 'utf8'), 'replace');
    await assertKugouStaysSignedOut(restart(), dataDir, partition);
  });
}

test('Kugou recovers the live replacement account and its rotated token after losing only the site cookie', async t => {
  const { authManager, dataDir, partition, setAccount, restart, file } = kugouSnapshotFixture(t);
  setAccount(41, 'fixture-A');
  await authManager.persistMusicCookieSnapshot('kugou', dataDir);
  for (const token of ['fixture-B', 'fixture-B-renewed']) {
    setAccount(42, token);
    const manager = restart();
    await manager.restoreMusicCookieSnapshot('kugou', dataDir);
    assert.equal(accountWrites(partition).length, 0, 'startup must never replay cookies over a live account');
    assert.ok((await manager.getMusicRequestSession('kugou')).cookieHeader.endsWith(`userid=42; token=${token}`));
  }
  const manager = restart({ loseSiteCookie: true });
  const [receipt] = await partition.cookies.get({ url: RECEIPT_URL, name: RECEIPT_NAME });
  const digest = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  assert.equal(receipt?.value, digest);
  assert.ok(receipt.httpOnly && receipt.secure);
  assert.ok(receipt.expirationDate > Date.now() / 1000);
  await partition.cookies.set({ url: RECEIPT_URL, name: 'another-local-cookie', value: 'fixture' });
  const get = partition.cookies.get;
  const unreadable = t.mock.method(partition.cookies, 'get', async filter => {
    if (filter.url === KUGOU_SITE) throw new Error('unreadable site cookies');
    return get(filter);
  });
  assert.equal(await manager.restoreMusicCookieSnapshot('kugou', dataDir), null);
  assert.equal(accountWrites(partition).length, 0);
  unreadable.mock.restore();
  await manager.restoreMusicCookieSnapshot('kugou', dataDir);
  assert.deepEqual(accountWrites(partition).map(cookie => cookie.value), ['KugooID=42&t=fixture-B-renewed']);
  const { cookieHeader, state } = await manager.getMusicRequestSession('kugou', dataDir);
  assert.ok(state.loggedIn && cookieHeader.endsWith('userid=42; token=fixture-B-renewed'));
  const publicState = await manager.getMusicAuthState('kugou', dataDir);
  for (const output of [cookieHeader, JSON.stringify(publicState)]) {
    assert.ok(!output.includes(RECEIPT_NAME) && !output.includes(digest));
  }
});

test('clearing the whole Kugou partition requires a new login even with an intact encrypted backup', async t => {
  const { authManager, dataDir, partition, setAccount, restart, file } = kugouSnapshotFixture(t);
  setAccount(41, 'fixture-A');
  await authManager.persistMusicCookieSnapshot('kugou', dataDir);
  const backup = fs.readFileSync(file);
  await partition.clearStorageData({ storages: ['cookies'] });
  await partition.cookies.flushStore();
  assert.ok(fs.readFileSync(file).equals(backup));
  await assertKugouStaysSignedOut(restart(), dataDir, partition);
});

test('a stale local receipt or a matching cookie on the Kugou site cannot authorize a different backup', async t => {
  const { authManager, dataDir, partition, setAccount, restart } = kugouSnapshotFixture(t);
  const filter = { url: RECEIPT_URL, name: RECEIPT_NAME };
  setAccount(41, 'fixture-A');
  await authManager.persistMusicCookieSnapshot('kugou', dataDir);
  const [oldReceipt] = await partition.cookies.get(filter);
  setAccount(42, 'fixture-B');
  await authManager.persistMusicCookieSnapshot('kugou', dataDir);
  const [currentReceipt] = await partition.cookies.get(filter);
  assert.notEqual(oldReceipt.value, currentReceipt.value);
  await partition.cookies.set({ ...oldReceipt, url: RECEIPT_URL });
  await partition.cookies.set({ url: KUGOU_SITE, name: RECEIPT_NAME, value: currentReceipt.value, secure: true });
  await partition.cookies.flushStore();
  await assertKugouStaysSignedOut(restart({ loseSiteCookie: true }), dataDir, partition);
});

test('Kugou cannot replay account A after refreshing the backup for live account B fails', async t => {
  const { authManager, dataDir, safeStorage, partition, setAccount, restart } = kugouSnapshotFixture(t);
  setAccount(41, 'fixture-A');
  await authManager.persistMusicCookieSnapshot('kugou', dataDir);
  setAccount(42, 'fixture-B');
  safeStorage.available = false;
  const manager = restart();
  await manager.restoreMusicCookieSnapshot('kugou', dataDir);
  assert.match(await manager.getMusicCookieHeader('kugou'), /token=fixture-B$/);
  safeStorage.available = true;
  assert.equal(await restart({ loseSiteCookie: true }).restoreMusicCookieSnapshot('kugou', dataDir), null);
  assert.equal(accountWrites(partition).length, 0);
});

test('a full disk before the first KuGou replacement marker cannot revive the previous account', async t => {
  const { authManager, dataDir, partition, setAccount, restart, file } = kugouSnapshotFixture(t);
  setAccount(41, 'fixture-A');
  await authManager.persistMusicCookieSnapshot('kugou', dataDir);
  failSnapshotIO(t, 'writeFileSync', file, 'ENOSPC');
  const lock = failSnapshotIO(t, 'rmSync', file, 'EBUSY');
  // The desktop must reserve a change before a new QR window can establish another identity.
  const login = loginWithWindowGuard(t, authManager);
  await assert.rejects(login(null, 'kugou', dataDir), { code: 'KUGOU_BACKUP_LOCKED' });
  lock.mock.restore();
  setAccount(42, 'fixture-B');
  const live = restart();
  await live.restoreMusicCookieSnapshot('kugou', dataDir);
  assert.match(await live.getMusicCookieHeader('kugou'), /token=fixture-B$/);
  await assertKugouStaysSignedOut(restart({ loseSiteCookie: true }), dataDir, partition);
  assert.equal(fs.existsSync(file), false);
});

for (const loss of ['whole partition', 'only the site session cookie']) {
  test(`a Kugou backup surviving three I/O failures cannot log back in after losing ${loss}`, async t => {
    const { authManager, dataDir, partition, setAccount, restart, file } = kugouSnapshotFixture(t);
    setAccount(41, 'fixture-A');
    await authManager.persistMusicCookieSnapshot('kugou', dataDir);
    const backup = fs.readFileSync(file);
    setAccount(42, 'fixture-B');
    const locks = [
      failSnapshotIO(t, 'writeFileSync', file, 'ENOSPC'),
      failSnapshotIO(t, 'rmSync', file, 'EBUSY'),
      failSnapshotIO(t, 'truncateSync', file, 'EACCES'),
    ];
    const manager = restart();
    await manager.restoreMusicCookieSnapshot('kugou', dataDir);
    const locked = { code: 'KUGOU_BACKUP_LOCKED' };
    await assert.rejects(manager.getMusicRequestSession('kugou'), locked);
    const login = loginWithWindowGuard(t, manager);
    await assert.rejects(login(null, 'kugou', dataDir), locked);
    for (const lock of locks) {
      assert.ok(lock.mock.calls.some(call => call.error), 'the injected file error must have been reached');
      lock.mock.restore();
    }
    assert.ok(fs.readFileSync(file).equals(backup));
    if (loss === 'whole partition') {
      await partition.clearStorageData({ storages: ['cookies'] });
      await partition.cookies.flushStore();
    }
    const next = restart({ loseSiteCookie: loss !== 'whole partition' });
    assert.equal((await partition.cookies.get({ url: RECEIPT_URL, name: RECEIPT_NAME })).length, 0);
    await assertKugouStaysSignedOut(next, dataDir, partition);
  });
}

test('a failed Kugou receipt flush keeps the live account usable and a surviving old receipt cannot restore it', async t => {
  const { authManager, dataDir, partition, setAccount, restart, file } = kugouSnapshotFixture(t);
  setAccount(41, 'fixture-A');
  await authManager.persistMusicCookieSnapshot('kugou', dataDir);
  const filter = { url: RECEIPT_URL, name: RECEIPT_NAME };
  const [original] = await partition.cookies.get(filter);
  setAccount(42, 'fixture-B');
  const failedFlush = t.mock.method(partition.cookies, 'flushStore', async () => { throw new Error('jar locked'); });
  const manager = restart();
  await manager.restoreMusicCookieSnapshot('kugou', dataDir);
  failedFlush.mock.restore();
  assert.match((await manager.getMusicRequestSession('kugou')).cookieHeader, /token=fixture-B$/);
  assert.equal(fs.readFileSync(`${file}.pending`, 'utf8'), 'replace');
  const next = restart({ loseSiteCookie: true });
  assert.equal((await partition.cookies.get(filter))[0]?.value, original.value);
  await assertKugouStaysSignedOut(next, dataDir, partition);
});

test('a failed receipt removal with a durable replace marker can retry the live account backup', async t => {
  const { authManager, dataDir, partition, setAccount, restart } = kugouSnapshotFixture(t);
  setAccount(41, 'fixture-A');
  await authManager.persistMusicCookieSnapshot('kugou', dataDir);
  setAccount(42, 'fixture-B');
  const failed = t.mock.method(partition.cookies, 'remove', async () => { throw new Error('temporary'); });
  const manager = restart();
  await manager.restoreMusicCookieSnapshot('kugou', dataDir);
  failed.mock.restore();
  assert.match((await manager.getMusicRequestSession('kugou')).cookieHeader, /token=fixture-B$/);
  await manager.persistMusicCookieSnapshot('kugou', dataDir);
  const next = restart({ loseSiteCookie: true });
  await next.restoreMusicCookieSnapshot('kugou', dataDir);
  assert.match(await next.getMusicCookieHeader('kugou'), /token=fixture-B$/);
});

test('Kugou resumes an interrupted logout before a surviving live account can be used or saved', async t => {
  const { authManager, dataDir, partition, setAccount, restart, file } = kugouSnapshotFixture(t);
  setAccount(41, 'fixture-A');
  await authManager.persistMusicCookieSnapshot('kugou', dataDir);
  const interrupted = t.mock.method(partition, 'clearStorageData', async () => { throw new Error('interrupted'); });
  await assert.rejects(authManager.logoutMusicAccount('kugou', dataDir), /interrupted/);
  assert.equal(await authManager.getMusicCookieHeader('kugou'), '');
  const manager = restart();
  const read = fs.readFileSync;
  const locked = t.mock.method(fs, 'readFileSync', (target, ...args) => {
    if (target === `${file}.pending`) throw new Error('locked intent');
    return read(target, ...args);
  });
  await manager.restoreMusicCookieSnapshot('kugou', dataDir);
  assert.equal(await manager.getMusicCookieHeader('kugou'), '');
  locked.mock.restore();
  await manager.restoreMusicCookieSnapshot('kugou', dataDir);
  assert.equal((await manager.getMusicSessionState('kugou')).loggedIn, false);
  assert.equal(await manager.persistMusicCookieSnapshot('kugou', dataDir), null);
  interrupted.mock.restore();
  await restart().restoreMusicCookieSnapshot('kugou', dataDir);
  assert.equal(partition.cookieList.length, 0);
  assert.equal(accountWrites(partition).length, 0);
  assert.equal(fs.existsSync(file), false);
});

test('Kugou keeps an undeletable backup revoked until logout succeeds on retry', async t => {
  const { authManager, dataDir, partition, setAccount, restart, file } = kugouSnapshotFixture(t);
  setAccount(41, 'fixture-A');
  await authManager.persistMusicCookieSnapshot('kugou', dataDir);
  const remove = fs.rmSync;
  const locked = t.mock.method(fs, 'rmSync', (target, options) => {
    if (target === file) throw Object.assign(new Error('locked backup'), { code: 'EBUSY' });
    return remove(target, options);
  });
  await assert.rejects(authManager.logoutMusicAccount('kugou', dataDir), /locked backup/);
  assert.ok(fs.existsSync(file));
  const manager = restart();
  await manager.restoreMusicCookieSnapshot('kugou', dataDir);
  const request = await manager.getMusicRequestSession('kugou', dataDir);
  assert.equal(request.cookieHeader, '');
  assert.equal(request.state.encryptedSnapshotExists, false);
  assert.equal(accountWrites(partition).length, 0);
  locked.mock.restore();
  const state = await manager.logoutMusicAccount('kugou', dataDir);
  assert.equal(state.loggedIn, false);
  assert.equal(state.encryptedSnapshotExists, false);
  const next = restart();
  await assertKugouStaysSignedOut(next, dataDir, partition);
  setAccount(42, 'fixture-new-login');
  await next.persistMusicCookieSnapshot('kugou', dataDir);
  await restart({ loseSiteCookie: true }).restoreMusicCookieSnapshot('kugou', dataDir);
  assert.deepEqual(accountWrites(partition).map(cookie => cookie.value), ['KugooID=42&t=fixture-new-login']);
});

test('a delayed Kugou cookie read cannot recreate a backup after confirmed logout', async t => {
  const { authManager, dataDir, partition, setAccount, file } = kugouSnapshotFixture(t);
  setAccount(41, 'fixture-before-logout');
  const oldCookies = await partition.cookies.get({ url: KUGOU_SITE });
  const read = Promise.withResolvers();
  const get = partition.cookies.get;
  const delayed = t.mock.method(partition.cookies, 'get', filter => {
    if (filter.url !== KUGOU_SITE) return get(filter);
    delayed.mock.restore();
    return read.promise;
  });
  const save = authManager.persistMusicCookieSnapshot('kugou', dataDir);
  assert.equal((await authManager.logoutMusicAccount('kugou', dataDir)).loggedIn, false);
  read.resolve(oldCookies);
  assert.equal(await save, null);
  assert.equal(fs.existsSync(file), false);
});

test('music cookie snapshots are never written without safeStorage encryption', async (t) => {
  const { authManager, dataDir, snapshotPath } = snapshotFixture(t, { available: false });
  await assert.rejects(authManager.persistMusicCookieSnapshot('qq', dataDir), /登录状态无法安全备份/);
  assert.equal(fs.existsSync(snapshotPath('qq')), false);
  assert.equal(fs.existsSync(path.join(dataDir, 'music-auth')), false);
});

test('music cookie snapshots are encrypted, restore only allowed cookies and report their metadata', async (t) => {
  const { authManager, dataDir, safeStorage, session, snapshotPath } = snapshotFixture(t);
  const saved = await authManager.persistMusicCookieSnapshot('qq', dataDir);
  assert.equal(saved.cookieCount, 1);
  const stored = fs.readFileSync(snapshotPath('qq'), 'utf8');
  assert.doesNotMatch(stored, /synthetic-music-secret|foreign-secret|qqmusic_key/);

  const partition = session.partitions.get('persist:music-qq');
  await authManager.restoreMusicCookieSnapshot('qq', dataDir);
  assert.equal(partition.set.length, 0, 'the matching persistent cookie needs no write');
  const liveCookies = partition.cookieList;
  partition.cookieList = [];
  const restored = await authManager.restoreMusicCookieSnapshot('qq', dataDir);
  assert.deepEqual(restored, { savedAt: saved.savedAt, cookieCount: 1 });
  assert.equal(partition.set.length, 1);
  assert.equal(partition.set[0].value, 'synthetic-music-secret');
  assert.equal(partition.set[0].domain, '.qq.com');

  const decryptions = t.mock.method(safeStorage, 'decryptString');
  partition.cookieList = liveCookies;
  assert.equal((await authManager.getMusicSessionState('qq')).loggedIn, true);
  const partitionReads = t.mock.method(partition.cookies, 'get');
  const request = await authManager.getMusicRequestSession('qq');
  assert.equal(request.state.loggedIn, true);
  assert.equal(request.cookieHeader, 'qqmusic_key=synthetic-music-secret');
  assert.equal(partitionReads.mock.calls.length, 1);
  partition.cookieList = [];
  assert.equal((await authManager.getMusicRequestSession('qq')).cookieHeader, '');
  assert.equal((await authManager.getMusicSessionState('qq')).loggedIn, false, 'session reads stay fresh after Cookie changes');
  assert.equal(decryptions.mock.calls.length, 0, 'session checks never decrypt the stored snapshot');

  const state = await authManager.getMusicAuthState('qq', dataDir);
  assert.equal(state.encryptedSnapshotExists, true);
  assert.equal(state.lastSavedAt, saved.savedAt);
  assert.equal(JSON.stringify(state).includes('synthetic-music-secret'), false);
  assert.equal((await authManager.getMusicAuthState('qq', dataDir)).lastSavedAt, saved.savedAt);
  const beforeHealth = partitionReads.mock.callCount();
  const health = await authManager.getMusicRequestSession('qq', dataDir);
  assert.equal(health.state.encryptedSnapshotExists, true);
  assert.equal(health.state.lastSavedAt, saved.savedAt);
  assert.equal(health.cookieHeader, '', 'use the live partition even when its backup contains a Cookie');
  assert.equal(partitionReads.mock.callCount() - beforeHealth, 1);
  assert.equal(decryptions.mock.calls.length, 1, 'repeated metadata reads share the same successful decryption');
  fs.writeFileSync(snapshotPath('qq'), 'damaged');
  assert.equal((await authManager.getMusicAuthState('qq', dataDir)).lastSavedAt, '');

  safeStorage.available = false;
  assert.equal(await authManager.restoreMusicCookieSnapshot('qq', dataDir), null);
  assert.equal(partition.set.length, 1, 'restore must not run without decryption support');
});

test('corrupt music cookie snapshots restore nothing but remain visible as existing', async (t) => {
  const { authManager, dataDir, session, snapshotPath } = snapshotFixture(t);
  fs.mkdirSync(path.dirname(snapshotPath('qq')), { recursive: true });
  fs.writeFileSync(snapshotPath('qq'), Buffer.from('not encrypted').toString('base64'));

  assert.equal(await authManager.restoreMusicCookieSnapshot('qq', dataDir), null);
  assert.equal(session.partitions.get('persist:music-qq')?.set.length ?? 0, 0);
  const state = await authManager.getMusicAuthState('qq', dataDir);
  assert.equal(state.encryptedSnapshotExists, true);
  assert.equal(state.lastSavedAt, '');
});

test('music logout clears only its own partition and deletes only its own snapshot', async (t) => {
  const { authManager, dataDir, session, snapshotPath } = snapshotFixture(t);
  await authManager.persistMusicCookieSnapshot('qq', dataDir);
  await authManager.persistMusicCookieSnapshot('netease', dataDir);

  const state = await authManager.logoutMusicAccount('qq', dataDir);
  assert.equal(fs.existsSync(snapshotPath('qq')), false);
  assert.equal(fs.existsSync(snapshotPath('netease')), true);
  assert.deepEqual(session.partitions.get('persist:music-qq').cleared, [['cookies', 'localstorage', 'indexdb', 'websql']]);
  assert.deepEqual(session.partitions.get('persist:music-netease').cleared, []);
  assert.equal(state.loggedIn, false);
  assert.equal(state.encryptedSnapshotExists, false);
});
