'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { KUGOU_LOGIN_CONFIG } = require('../../src/electron/kugou-music-auth');
const { createMusicLoginFixture: createFixture } = require('../helpers/music-login-window');

test('music login closed before the first page finishes still settles and releases timers', async () => {
  const fixture = createFixture({ loadPending: true });
  let result;
  const completion = fixture.open().then((value) => (result = value));
  fixture.window.close();
  fixture.finishLoad();
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(result, 'closing during initial navigation must settle the IPC operation');
  assert.equal(result.platform, 'qq');
  assert.equal(fixture.timers.size, 0);
  assert.equal(fixture.window.webContents.session.cookies.listenerCount('changed'), 0);
  await completion;
});

test('music login resolves safely when the final authentication lookup fails', async () => {
  const failure = new Error('session unavailable');
  const fixture = createFixture({
    getAuthState: async () => {
      throw failure;
    },
  });
  let result;
  const completion = fixture.open().then((value) => (result = value));
  await new Promise((resolve) => setImmediate(resolve));
  fixture.window.close();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fixture.asyncErrors.length, 0, 'closed listeners must not reject without an owner');
  assert.ok(result, 'a failed final lookup must not leave IPC pending');
  assert.equal(result.state.loggedIn, false);
  assert.equal(fixture.timers.size, 0);
  assert.equal(fixture.logs.find(([scope]) => scope === 'music-auth-state')[1], failure);
  await completion;
});

test('music login remains usable after a subframe fails to load', async () => {
  const fixture = createFixture();
  const completion = fixture.open();
  await new Promise((resolve) => setImmediate(resolve));
  try {
    fixture.window.webContents.emit(
      'did-fail-load',
      {},
      -105,
      'ERR_NAME_NOT_RESOLVED',
      'https://invalid.example/',
      false,
    );
    assert.equal(fixture.window.isDestroyed(), false);
    assert.equal(fixture.window.webContents.session.cookies.listenerCount('changed'), 1);
    fixture.window.webContents.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'https://y.qq.com/', true);
    assert.equal(fixture.logs.at(-1)[1].platform, 'qq');
  } finally {
    fixture.window.close();
    await completion;
  }
});

test('music login rejects off-provider redirects without opening an external browser', async () => {
  const fixture = createFixture();
  const completion = fixture.open();
  await new Promise(setImmediate);
  try {
    for (const [url, isMainFrame, allowed] of [
      ['https://y.qq.com/login', true, true],
      ['https://outside.example/login', true, false],
      ['http://y.qq.com/login', true, false],
      ['https://outside.example/captcha', false, true],
    ]) {
      let prevented = false;
      fixture.window.webContents.emit('will-redirect', { preventDefault() { prevented = true; } }, url, false, isMainFrame);
      assert.equal(prevented, !allowed, url);
    }
    assert.deepEqual(fixture.external, []);
  } finally {
    fixture.window.close();
    await completion;
  }
});

test('Kugou confines the login callback and SMS captcha and closes the window with its owner', async () => {
  const fixture = createFixture();
  const parent = new EventEmitter();
  const completion = fixture.open('kugou', parent);
  await new Promise(setImmediate);
  const { webContents, popup } = fixture.window;
  const login = 'https://login-user.kugou.com';
  const callback = 'https://staticssl.kugou.com/common/html/login/regok.html?callback=UsLoginCallback';
  const initiator = { origin: login, parent: null };
  const callbackPage = { origin: 'https://staticssl.kugou.com', parent: null };
  const mainFrame = { origin: 'null', parent: null };
  const child = { origin: 'null', parent: initiator };
  const captcha = 'https://turing.captcha.gtimg.com/1/template/drag_ele.html';
  const fallback = 'https://turing.captcha.qcloud.com/template/drag_ele.html';
  try {
    for (const [url, frame, source, allowed, eventName = 'will-frame-navigate'] of [
      [callback, mainFrame, initiator, true],
      [callback, mainFrame, callbackPage, false],
      [callback, mainFrame, { origin: login, parent: initiator }, false],
      [`${callback}&return_to=elsewhere`, mainFrame, initiator, false],
      ['https://www.kugou.com/song/', mainFrame, initiator, false],
      [captcha, child, initiator, true],
      [fallback, child, initiator, true],
      [captcha, mainFrame, initiator, false],
      [captcha, { parent: callbackPage }, callbackPage, false],
      [captcha, { parent: child }, initiator, false],
      [captcha, child, child, false],
      ['https://turing.captcha.gtimg.com/other', child, initiator, false, 'will-redirect'],
    ]) {
      let prevented = false;
      const isMainFrame = frame.parent === null;
      const event = { url, frame, initiator: source, isMainFrame, preventDefault() { prevented = true; } };
      webContents.emit(eventName, event, url, false, isMainFrame);
      assert.equal(prevented, !allowed, url);
    }
    assert.equal(popup({ url: KUGOU_LOGIN_CONFIG.loginUrl }).action, 'deny');
    const outside = 'https://elsewhere.example/';
    let prevented = false;
    webContents.emit('will-navigate', { preventDefault() { prevented = true; } }, outside);
    assert.ok(prevented);
    assert.deepEqual(fixture.external, []);
  } finally {
    parent.emit('closed');
    await completion;
  }
  assert.ok(fixture.window.isDestroyed());
  assert.equal(webContents.session.listenerCount('will-download'), 0);
  assert.equal(fixture.timers.size, 0);
});

test('only a normal Kugou window close can release its anonymous reservation', async () => {
  for (const close of ['normal', 'owner', 'renderer', 'load failure', 'abort', 'failed session read']) {
    let released = false;
    let disposed = false;
    const reservation = { dispose() { disposed = true; }, cancelAnonymous() { if (!disposed) released = true; } };
    const fixture = createFixture({ reservation,
      getSessionState: async () => { throw new Error('fixture session unavailable'); },
      persistMusicCookieSnapshot: async (_platform, _dir, cancelAnonymous) => { await cancelAnonymous?.(); return null; },
    });
    const parent = new EventEmitter();
    const controller = new AbortController();
    const completion = fixture.open('kugou', parent, controller.signal);
    await new Promise(setImmediate);
    if (close === 'owner') parent.emit('closed');
    else if (close === 'renderer') fixture.window.webContents.emit('render-process-gone');
    else if (close === 'load failure') fixture.window.webContents.emit('did-fail-load', {}, -105, 'fixture', '', true);
    else if (close === 'abort') controller.abort();
    else {
      if (close === 'failed session read') await [...fixture.timers][0]();
      fixture.window.close();
    }
    await completion;
    assert.equal(released, close === 'normal', close);
    assert.equal(disposed, true, close);
  }
});

test('music login coalesces cookie bursts and retries after a failed pending auth check', async () => {
  let reads = 0;
  let rejectCheck;
  const pending = new Promise((_resolve, reject) => {
    rejectCheck = reject;
  });
  const fixture = createFixture({
    getAuthState: () => {
      reads += 1;
      return reads === 1 ? pending : Promise.resolve({ loggedIn: true });
    },
  });
  const completion = fixture.open();
  await new Promise(setImmediate);
  const poll = [...fixture.timers][0];
  try {
    for (let change = 0; change < 2000; change += 1) {
      fixture.window.webContents.session.cookies.emit('changed');
    }
    assert.equal(reads, 1, 'one pending cookie read must own all overlapping completion checks');
    rejectCheck(new Error('synthetic temporary session failure'));
    await new Promise(setImmediate);
    poll();
    const result = await completion;
    assert.equal(result.state.loggedIn, true);
    assert.equal(reads, 3, 'retry and final snapshot read must still run');
    assert.equal(fixture.timers.size, 0);
    assert.equal(fixture.window.webContents.session.cookies.listenerCount('changed'), 0);
    assert.deepEqual(fixture.asyncErrors, []);
  } finally {
    rejectCheck(new Error('synthetic cleanup'));
    fixture.window.close();
    await completion;
  }
});

test('music completion polling uses session state and preserves the final full state', async () => {
  let checks = 0;
  let fullReads = 0;
  const fixture = createFixture({
    getSessionState: async () => ({ loggedIn: ++checks > 1 }),
    getAuthState: async () => { fullReads += 1; return { loggedIn: true, lastSavedAt: 'saved' }; },
  });
  const completion = fixture.open();
  await new Promise(setImmediate);
  const poll = [...fixture.timers][0];
  await poll();
  assert.equal(fullReads, 0);
  await poll();
  const result = await completion;
  assert.equal(fullReads, 1);
  assert.equal(result.state.lastSavedAt, 'saved');
  assert.equal(fixture.timers.size, 0);
});
