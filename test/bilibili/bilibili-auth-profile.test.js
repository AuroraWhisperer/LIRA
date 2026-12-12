'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const test = require('node:test');
const { createScratchDirectory } = require('../helpers/scratch-directory');

function loggedInCookies() {
  return [
    { name: 'DedeUserID', value: '123', domain: '.bilibili.com' },
    { name: 'SESSDATA', value: 'fake-session', domain: '.bilibili.com' },
    { name: 'bili_jct', value: 'fake-csrf', domain: '.bilibili.com' },
  ];
}

function loadBilibiliAuth(cookies = loggedInCookies(), safeStorage = { isEncryptionAvailable: () => false }) {
  const originalLoad = Module._load;
  const modulePath = require.resolve('../../src/electron/bilibili-auth');
  const previous = require.cache[modulePath];
  const fakeElectron = {
    safeStorage,
    session: {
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
    Module._load = originalLoad;
    delete require.cache[modulePath];
    if (previous) require.cache[modulePath] = previous;
  }
}

test('Bilibili session identity stays fresh without decrypting snapshot metadata', async (t) => {
  let decryptions = 0;
  const cookies = loggedInCookies();
  const auth = loadBilibiliAuth(cookies, {
    isEncryptionAvailable: () => true,
    decryptString() { decryptions += 1; return JSON.stringify({ savedAt: 'saved', cookies: [] }); },
  });
  const directory = createScratchDirectory('bilibili-auth-profile-', t);
  fs.mkdirSync(path.join(directory, 'bilibili-auth'));
  fs.writeFileSync(path.join(directory, 'bilibili-auth', 'cookies.enc'), Buffer.from('synthetic').toString('base64'));
  assert.equal((await auth.getBilibiliSessionState()).uid, 123);
  cookies.length = 0;
  assert.equal((await auth.getBilibiliSessionState()).loggedIn, false);
  assert.equal(decryptions, 0);
  const state = await auth.getBilibiliAuthState(directory);
  assert.equal(state.lastSavedAt, 'saved');
  assert.equal(decryptions, 1);
});

test('Bilibili account profile loads from the logged-in account when user cards are unavailable', async (t) => {
  const requests = [];
  t.mock.method(global, 'fetch', async (url, options) => {
    requests.push({ url, options });
    return Response.json(url.endsWith('/nav') ? {
      code: 0,
      data: {
        isLogin: true,
        mid: 123,
        uname: '主播小号',
        face: '//i0.hdslb.com/bfs/face/synthetic.jpg',
      },
    } : { code: -412, data: null });
  });
  const profile = await loadBilibiliAuth().getBilibiliAccountProfile();

  assert.deepEqual(profile, {
    uid: 123,
    name: '主播小号',
    avatarUrl: 'https://i0.hdslb.com/bfs/face/synthetic.jpg',
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://api.bilibili.com/x/web-interface/nav');
  assert.match(requests[0].options.headers.Cookie, /SESSDATA=fake-session/);
});

test('Bilibili account profile falls back to the user card when the login profile is unavailable', async (t) => {
  const requests = [];
  t.mock.method(global, 'fetch', async (url) => {
    requests.push(url);
    if (url.endsWith('/nav')) throw new Error('synthetic network failure');
    return Response.json({
      code: 0,
      data: { card: { name: '主播小号', face: 'https://i0.hdslb.com/bfs/face/synthetic.jpg' } },
    });
  });
  const profile = await loadBilibiliAuth().getBilibiliAccountProfile();

  assert.equal(profile.name, '主播小号');
  assert.equal(profile.avatarUrl, 'https://i0.hdslb.com/bfs/face/synthetic.jpg');
  assert.equal(requests.length, 2);
  assert.equal(requests[1], 'https://api.bilibili.com/x/web-interface/card?mid=123');
});

test('Bilibili account profile rejects another account returned by the login endpoint', async (t) => {
  t.mock.method(global, 'fetch', async (url) => Response.json({
    code: 0,
    data: url.endsWith('/nav') ? {
      isLogin: true,
      mid: 456,
      uname: '另一个账号',
      face: 'https://i0.hdslb.com/bfs/face/other.jpg',
    } : {
      card: { name: '当前账号', face: 'https://i0.hdslb.com/bfs/face/current.jpg' },
    },
  }));
  const profile = await loadBilibiliAuth().getBilibiliAccountProfile();

  assert.equal(profile.uid, 123);
  assert.equal(profile.name, '当前账号');
  assert.equal(profile.avatarUrl, 'https://i0.hdslb.com/bfs/face/current.jpg');
});
