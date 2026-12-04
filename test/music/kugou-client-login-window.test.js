'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { EventEmitter, getEventListeners } = require('node:events');
const fs = require('node:fs');
const test = require('node:test');
const { pathToFileURL } = require('node:url');
const vm = require('node:vm');
const { openKugouClientLoginWindow } = require('../../src/electron/kugou-client-login-window');

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5xkAAAAASUVORK5CYII=';
const SESSION = { userid: '123456789', token: 'fixture-private-token', appid: 1005, clientver: 20489,
  mid: '1234567890123456789', uuid: '-', dfid: 'fixture-private-dfid', dev: 'ABCD123456' };
const settle = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => Promise.withResolvers();

function fixture(t, { load, create, check, onAuthorized, fetchImpl, useDefaultClient = false } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const outer = new AbortController();
  const parent = Object.assign(new EventEmitter(), { destroyed: false, isDestroyed() { return this.destroyed; } });
  const calls = { create: [], check: [], cancel: [], save: [], fetch: [] };
  const scripts = [];
  const views = [];
  const elements = { status: { textContent: '' }, qr: { hidden: true, src: '', removeAttribute() { this.src = ''; } } };
  const challenge = { qid: 'fixture-local-qid', status: 'pending', imageUrl: PNG,
    qrUrl: 'https://h5.kugou.com/apps/loginQRCode/html/index.html?qrcode=fixture-private-key',
    expiresAt: Date.now() + 180000, pollIntervalMs: 2000 };
  let window;
  let result;
  let finished = false;
  class BrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      window = this;
      this.options = options;
      this.destroyed = false;
      const session = Object.assign(new EventEmitter(), {
        setPermissionCheckHandler(handler) { this.permissionCheck = handler; },
        setPermissionRequestHandler(handler) { this.permissionRequest = handler; },
        setDevicePermissionHandler(handler) { this.devicePermission = handler; },
        webRequest: { onBeforeRequest(handler) { session.beforeRequest = handler; } },
      });
      this.webContents = Object.assign(new EventEmitter(), {
        session,
        setWindowOpenHandler(handler) { this.popup = handler; },
        async executeJavaScript(script) {
          assert.equal(window.destroyed, false, 'no renderer updates after close');
          scripts.push(script);
          vm.runInNewContext(script, { document: { getElementById: id => elements[id] } });
          views.push({ text: elements.status.textContent, imageUrl: elements.qr.src, hidden: elements.qr.hidden });
        },
      });
    }
    setMenu() {}
    show() { this.shown = true; }
    loadFile(page) { this.page = page; return load || Promise.resolve(); }
    isDestroyed() { return this.destroyed; }
    close() { this.emit('close'); this.destroy(); }
    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.emit('closed');
    }
  }
  const client = {
    async create(options) { calls.create.push(options); return create ? create(options) : { ...challenge }; },
    async check(qid, options) { calls.check.push({ qid, ...options }); return check ? check(qid, options) : { qid, status: 'pending' }; },
    cancel(qid) { calls.cancel.push(qid); },
  };
  t.after(() => window?.close());
  return {
    outer, parent, calls, scripts, views, challenge,
    get window() { return window; },
    get result() { return result; },
    get finished() { return finished; },
    get view() { return views.at(-1); },
    async tick(ms) { t.mock.timers.tick(ms); await settle(); },
    start() {
      result = openKugouClientLoginWindow({ BrowserWindow, mainWindow: parent, signal: outer.signal,
        client: useDefaultClient ? undefined : client,
        onAuthorized(session, signal) { calls.save.push({ session, signal }); return onAuthorized?.(session, signal); },
        async fetchImpl(url, options) {
          calls.fetch.push({ url, ...options });
          assert.ok(fetchImpl, 'unexpected image request');
          return fetchImpl(url, options);
        },
      });
      result.then(() => { finished = true; });
      return result;
    },
  };
}

function assertClean(f) {
  assert.equal(f.parent.listenerCount('closed'), 0);
  assert.equal(getEventListeners(f.outer.signal, 'abort').length, 0);
  assert.equal(f.window.listenerCount('closed'), 0);
  assert.deepEqual(f.window.webContents.eventNames(), []);
  const session = f.window.webContents.session;
  assert.equal(session.listenerCount('will-download'), 0);
  assert.equal(session.beforeRequest, null);
  assert.equal(session.permissionCheck, null);
  assert.equal(session.permissionRequest, null);
  assert.equal(session.devicePermission, null);
}

test('QR login polls serially, waits for persistence and sends only display fields to the page', async t => {
  const saved = deferred();
  const statuses = ['pending', 'scanned', 'authorized'];
  const f = fixture(t, { check: qid => ({ qid, status: statuses.shift(), session: SESSION }), onAuthorized: () => saved.promise });
  f.start();
  await settle();
  assert.equal(f.calls.create.length, 1);
  assert.equal(f.calls.fetch.length, 0, 'inline official PNG needs no second request');
  assert.equal(f.view.imageUrl, PNG);
  await f.tick(1999);
  assert.equal(f.calls.check.length, 0);
  await f.tick(1);
  assert.equal(f.views.length, 1, 'unchanged pending state is not rendered again');
  await f.tick(2000);
  assert.notEqual(f.view.text, f.views[0].text);
  await f.tick(2000);
  assert.equal(f.calls.save.length, 1);
  assert.equal(f.calls.save[0].session, SESSION);
  assert.equal(f.calls.save[0].signal.aborted, false, 'commit remains cancellable while saving');
  assert.equal(f.window.destroyed, false);
  assert.equal(f.finished, false);
  await f.tick(10000);
  assert.equal(f.calls.check.length, 3);
  assert.ok(f.calls.check.every(call => call.qid === f.challenge.qid));
  for (const privateValue of [f.challenge.qid, f.challenge.qrUrl, SESSION.token, SESSION.mid, SESSION.dfid, SESSION.dev]) {
    assert.ok(!f.scripts.join('\n').includes(privateValue));
  }
  saved.resolve();
  assert.deepEqual(await f.result, { cancelled: false });
  assert.equal(f.window.destroyed, true);
  assert.deepEqual(f.calls.cancel, [f.challenge.qid]);
  assertClean(f);
});

test('the default sibling client completes authorization through the window without duplicate requests', async t => {
  const replies = [
    { qrcode: 'fixture-official-key', qrcode_img: PNG },
    { status: 2, userid: 123456789 },
    { status: 4, userid: 123456789, token: SESSION.token },
  ];
  const f = fixture(t, { useDefaultClient: true,
    fetchImpl: async () => Response.json({ status: 1, error_code: 0, data: replies.shift() }),
  });
  f.start();
  await settle();
  assert.equal(f.view.imageUrl, PNG);
  await f.tick(2000);
  await f.tick(2000);
  assert.deepEqual(await f.result, { cancelled: false });
  assert.equal(f.calls.fetch.length, 3, 'one QR and two serial status requests');
  assert.equal(f.calls.save.length, 1);
  assert.equal(f.calls.save[0].session.userid, SESSION.userid);
  assert.equal(f.calls.save[0].session.token, SESSION.token);
  assert.doesNotMatch(f.scripts.join('\n'), /fixture-official-key|fixture-private-token/);
  assertClean(f);
});

test('closing a slow in-flight poll aborts it and discards late authorization without another request', async t => {
  const reply = deferred();
  const f = fixture(t, { check: () => reply.promise });
  f.start();
  await settle();
  await f.tick(2000);
  await f.tick(10000);
  assert.equal(f.calls.check.length, 1);
  f.window.close();
  assert.deepEqual(await f.result, { cancelled: true });
  assert.equal(f.calls.check[0].signal.aborted, true);
  reply.resolve({ qid: f.challenge.qid, status: 'authorized', session: SESSION });
  await settle();
  await f.tick(10000);
  assert.equal(f.calls.save.length, 0);
  assert.equal(f.calls.check.length, 1);
  assert.deepEqual(f.calls.cancel, [f.challenge.qid]);
  assertClean(f);
});

test('cancellation before page load or challenge creation does not leave late work alive', async t => {
  for (const stage of ['load', 'create']) {
    await t.test(stage, async t => {
      const pending = deferred();
      const f = fixture(t, stage === 'load' ? { load: pending.promise } : { create: () => pending.promise });
      f.start();
      await settle();
      f.parent.destroyed = true;
      f.parent.emit('closed');
      assert.deepEqual(await f.result, { cancelled: true });
      if (stage === 'create') assert.equal(f.calls.create[0].signal.aborted, true);
      pending.resolve({ ...f.challenge });
      await settle();
      await f.tick(10000);
      assert.equal(f.calls.create.length, stage === 'load' ? 0 : 1);
      assert.equal(f.calls.check.length, 0);
      assert.equal(f.calls.save.length, 0);
      assert.deepEqual(f.calls.cancel, stage === 'load' ? [] : [f.challenge.qid]);
      assertClean(f);
    });
  }
});

test('outer abort and renderer loss stop scheduled polling', async t => {
  for (const reason of ['abort', 'renderer']) {
    await t.test(reason, async t => {
      const f = fixture(t);
      f.start();
      await settle();
      if (reason === 'abort') f.outer.abort();
      else f.window.webContents.emit('render-process-gone');
      assert.deepEqual(await f.result, { cancelled: true });
      await f.tick(10000);
      assert.equal(f.calls.create[0].signal.aborted, true);
      assert.equal(f.calls.check.length, 0);
      assertClean(f);
    });
  }
});

test('pre-cancelled owners never open a window or request a challenge', async t => {
  for (const reason of ['abort', 'parent']) {
    await t.test(reason, async t => {
      const f = fixture(t);
      if (reason === 'abort') f.outer.abort();
      else f.parent.destroyed = true;
      assert.deepEqual(await f.start(), { cancelled: true });
      assert.equal(f.window, undefined);
      assert.equal(f.calls.create.length, 0);
    });
  }
});

test('window close, parent close and external abort cancel a save and await its rollback', async t => {
  for (const reason of ['window', 'parent', 'abort']) {
    await t.test(reason, async t => {
      const rollback = deferred();
      let abortObserved = false;
      const f = fixture(t, {
        check: qid => ({ qid, status: 'authorized', session: SESSION }),
        async onAuthorized(_session, signal) {
          await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
          abortObserved = true;
          await rollback.promise;
          throw new Error('synthetic cancelled save');
        },
      });
      f.start();
      await settle();
      await f.tick(2000);
      assert.equal(f.calls.save.length, 1);
      if (reason === 'window') f.window.close();
      else if (reason === 'parent') f.parent.emit('closed');
      else f.outer.abort();
      await settle();
      assert.equal(abortObserved, true);
      assert.equal(f.finished, false, 'caller waits for interrupted persistence to finish');
      rollback.resolve();
      assert.deepEqual(await f.result, { cancelled: true });
      await f.tick(10000);
      assert.equal(f.calls.save.length, 1);
      assertClean(f);
    });
  }
});

test('local and server expiry leave a closable notice and never renew the QR', async t => {
  for (const source of ['local', 'server']) {
    await t.test(source, async t => {
      const f = fixture(t, { check: qid => ({ qid, status: 'expired' }) });
      if (source === 'local') f.challenge.expiresAt = Date.now() + 1000;
      f.start();
      await settle();
      await f.tick(source === 'local' ? 1000 : 2000);
      assert.equal(f.view.imageUrl, '');
      assert.equal(f.view.hidden, true);
      assert.equal(f.window.destroyed, false);
      await f.tick(600000);
      assert.equal(f.calls.create.length, 1);
      assert.equal(f.calls.check.length, source === 'local' ? 0 : 1);
      assert.equal(f.calls.save.length, 0);
      f.window.close();
      assert.deepEqual(await f.result, { cancelled: true });
    });
  }
});

test('creation, polling and persistence errors are redacted and stop without retry', async t => {
  for (const stage of ['create', 'check', 'save']) {
    await t.test(stage, async t => {
      const fail = () => { throw new Error(`upstream token=${SESSION.token} ${f.challenge.qrUrl}`); };
      const f = fixture(t, {
        create: stage === 'create' ? fail : undefined,
        check: stage === 'check' ? fail : qid => ({ qid, status: 'authorized', session: SESSION }),
        onAuthorized: stage === 'save' ? fail : undefined,
      });
      f.start();
      await settle();
      if (stage !== 'create') await f.tick(2000);
      assert.equal(f.view.hidden, true);
      assert.ok(f.view.text);
      assert.equal(f.window.destroyed, false);
      assert.doesNotMatch(f.scripts.join('\n'), /fixture-private|upstream/);
      await f.tick(600000);
      assert.equal(f.calls.create.length, 1);
      assert.equal(f.calls.check.length, stage === 'create' ? 0 : 1);
      assert.equal(f.calls.save.length, stage === 'save' ? 1 : 0);
      f.window.close();
      assert.deepEqual(await f.result, { cancelled: true });
    });
  }
});

test('an official HTTPS image is fetched once without cookies and converted before entering the renderer', async t => {
  const f = fixture(t, { fetchImpl: async () => new Response(Buffer.from(PNG.split(',')[1], 'base64')) });
  f.challenge.imageUrl = 'https://image.kgimg.com/qr.png?key=fixture-private-key';
  f.start();
  await settle();
  assert.equal(f.view.imageUrl, PNG);
  assert.equal(f.calls.fetch.length, 1);
  assert.equal(f.calls.fetch[0].credentials, 'omit');
  assert.equal(f.calls.fetch[0].redirect, 'error');
  assert.doesNotMatch(f.scripts.join('\n'), /https:|fixture-private-key/);
  await f.tick(2000);
  assert.equal(f.calls.fetch.length, 1);
  f.window.close();
  assert.deepEqual(await f.result, { cancelled: true });
});

test('untrusted image URLs never reach the renderer or network', async t => {
  for (const imageUrl of ['data:image/svg+xml,<svg onload="alert(1)"/>', 'file:///private.png',
    'https://kgimg.com.evil.invalid/qr.png', 'https://user:password@kgimg.com/qr.png']) {
    await t.test(imageUrl.split(',')[0], async t => {
      const f = fixture(t);
      f.challenge.imageUrl = imageUrl;
      f.start();
      await settle();
      assert.equal(f.calls.fetch.length, 0);
      assert.equal(f.view.imageUrl, '');
      await f.tick(10000);
      assert.equal(f.calls.check.length, 0);
      f.window.close();
      assert.deepEqual(await f.result, { cancelled: true });
    });
  }
});

test('image fetch timeout or window closure aborts the request without retry', async t => {
  for (const reason of ['timeout', 'close']) {
    await t.test(reason, async t => {
      const f = fixture(t, { fetchImpl: (_url, { signal }) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('synthetic image abort')), { once: true });
      }) });
      f.challenge.imageUrl = 'https://image.kgimg.com/qr.png';
      f.start();
      await settle();
      if (reason === 'close') f.window.close();
      else await f.tick(8000);
      assert.equal(f.calls.fetch[0].signal.aborted, true);
      await f.tick(600000);
      assert.equal(f.calls.fetch.length, 1);
      assert.equal(f.calls.check.length, 0);
      if (reason === 'timeout') {
        assert.equal(f.window.destroyed, false);
        assert.equal(f.view.imageUrl, '');
        f.window.close();
      }
      assert.deepEqual(await f.result, { cancelled: true });
    });
  }
});

test('the static window denies renderer privileges, remote resources, navigation and downloads', async t => {
  const f = fixture(t);
  f.start();
  await settle();
  const { webPreferences } = f.window.options;
  assert.equal(webPreferences.contextIsolation, true);
  assert.equal(webPreferences.sandbox, true);
  assert.equal(webPreferences.nodeIntegration, false);
  assert.equal(webPreferences.webSecurity, true);
  assert.equal(webPreferences.webviewTag, false);
  assert.equal(webPreferences.navigateOnDragDrop, false);
  assert.equal(webPreferences.preload, undefined);
  assert.ok(webPreferences.partition.startsWith('lira-kugou-client-login-'));
  const contents = f.window.webContents;
  const session = contents.session;
  assert.equal(session.permissionCheck(), false);
  assert.equal(session.devicePermission(), false);
  session.permissionRequest(null, 'media', granted => assert.equal(granted, false));
  assert.deepEqual(contents.popup({ url: 'https://kugou.com' }), { action: 'deny' });
  for (const name of ['will-navigate', 'will-frame-navigate', 'will-redirect', 'will-attach-webview', 'will-download']) {
    let blocked = false;
    (name === 'will-download' ? session : contents).emit(name, { preventDefault() { blocked = true; } });
    assert.equal(blocked, true, name);
  }
  const pageUrl = pathToFileURL(f.window.page).href;
  for (const [url, resourceType, cancel] of [[pageUrl, 'mainFrame', false], [pageUrl, 'subFrame', true],
    ['https://kugou.com/qr.png', 'image', true], ['file:///private.txt', 'xhr', true]]) {
    session.beforeRequest({ url, method: 'GET', resourceType }, result => assert.equal(result.cancel, cancel));
  }
  const html = fs.readFileSync(f.window.page, 'utf8').replace(/\r\n/g, '\n');
  const csp = html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)[1];
  const hash = createHash('sha256').update(html.match(/<style>([\s\S]*?)<\/style>/)[1]).digest('base64');
  assert.ok(csp.includes(`style-src 'sha256-${hash}'`));
  assert.ok(csp.includes("default-src 'none'"));
  assert.ok(csp.includes('img-src data:'));
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval|https?:/);
  assert.doesNotMatch(html, /<script\b|\bon\w+\s*=/i);
  f.window.close();
  assert.deepEqual(await f.result, { cancelled: true });
  assertClean(f);
});

test('an unavailable local page closes before any QR request', async t => {
  const load = deferred();
  const f = fixture(t, { load: load.promise });
  f.start();
  load.reject(new Error('synthetic load failure'));
  assert.deepEqual(await f.result, { cancelled: true });
  assert.equal(f.calls.create.length, 0);
  assertClean(f);
});
