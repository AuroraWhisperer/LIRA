'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { createKugouClientLogin, validateKugouClientSession } = require('../../src/electron/kugou-client-login');

const imageUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8N8AAAAASUVORK5CYII=';
const key = '00000000-0000-4000-8000-000000000001';
const account = { userid: 37, token: 'synthetic-client-token+/' };
const success = data => ({ status: 1, error_code: 0, data });
const qr = fields => success({ qrcode: key, qrcode_img: imageUrl, ...fields });
const state = (status, fields) => success({ status, ...fields });

function fixture(t, ...responses) {
  const calls = [];
  const lifetime = new AbortController();
  const client = createKugouClientLogin({ fetchImpl: async (url, init) => {
    const response = responses[calls.length];
    calls.push({ url: new URL(url), init });
    assert.notEqual(response, undefined, 'unexpected request');
    if (typeof response === 'function') return response(url, init);
    return response instanceof Response ? response : Response.json(response);
  } });
  t.after(() => lifetime.abort());
  return { client, calls, create: ({ signal } = {}) => client.create({
    signal: signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal,
  }) };
}

function clock(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1710000000000 });
}

function abortedFetch(_url, { signal }) {
  return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
}

test('official QR creation and polling keep one device and deliver a validated client session once', async t => {
  clock(t);
  const f = fixture(t, qr(), state(1, { token: 'must-not-escape' }), state(2, { userid: 37 }), state(4, {
    ...account, qrcode: key, nickname: 'ignored', vip_token: 'must-not-escape', mid: 'untrusted-device',
  }));
  const challenge = await f.create();
  assert.equal(challenge.status, 'pending');
  assert.equal(challenge.imageUrl, imageUrl);
  assert.equal(new URL(challenge.qrUrl).origin, 'https://h5.kugou.com');
  assert.equal(new URL(challenge.qrUrl).searchParams.get('qrcode'), key);
  assert.notEqual(challenge.qid, key);
  assert.equal('session' in challenge, false);
  const first = f.calls[0].url.searchParams;
  assert.equal(f.calls[0].url.href.startsWith('https://login-user.kugou.com/v2/qrcode?'), true);
  assert.equal(first.get('appid'), '1001');
  assert.equal(first.get('srcappid'), '2919');
  assert.equal(first.get('qrcode_txt'), 'https://h5.kugou.com/apps/loginQRCode/html/index.html?appid=1005&');
  // Canonical wire vector from upstream's web signature contract (not the Android salt).
  const salt = 'NVPh5oo715z5DIWAeQlhMDsWXXQV4hwt';
  const canonical = `appid=1001clienttime=1710000000clientver=20489dfid=-mid=${first.get('mid')}plat=4` +
    'qrcode_txt=https://h5.kugou.com/apps/loginQRCode/html/index.html?appid=1005&srcappid=2919type=1uuid=-';
  assert.equal(first.get('signature'), createHash('md5').update(salt + canonical + salt).digest('hex'));
  assert.equal((await f.client.check(challenge.qid)).status, 'pending');
  assert.deepEqual(await f.client.check(challenge.qid), { qid: challenge.qid, status: 'pending' });
  assert.equal(f.calls.length, 2, 'early checks must not create extra traffic');
  t.mock.timers.tick(challenge.pollIntervalMs);
  assert.equal((await f.client.check(challenge.qid)).status, 'scanned');
  t.mock.timers.tick(challenge.pollIntervalMs);
  const result = await f.client.check(challenge.qid);
  assert.equal(result.status, 'authorized');
  assert.equal(result.session.userid, '37');
  assert.equal(result.session.token, account.token);
  assert.equal(result.session.mid, first.get('mid'));
  assert.equal(result.session.appid, 1005);
  assert.equal('vip_token' in result.session, false);
  assert.equal('nickname' in result.session, false);
  for (const { url, init } of f.calls) {
    assert.equal(url.origin, 'https://login-user.kugou.com');
    assert.equal(url.searchParams.get('mid'), result.session.mid);
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'error');
    assert.equal(init.credentials, 'omit');
    assert.equal(new Headers(init.headers).has('cookie'), false);
    assert.equal(url.searchParams.has('token'), false);
    assert.ok(init.signal instanceof AbortSignal);
  }
  const poll = f.calls[1].url;
  assert.equal(poll.pathname, '/v2/get_userinfo_qrcode');
  assert.equal(poll.searchParams.get('appid'), '1005');
  assert.equal(poll.searchParams.get('qrcode'), key);
  assert.equal(poll.searchParams.get('dev'), result.session.dev);
  await assert.rejects(f.client.check(challenge.qid), { code: 'KUGOU_LOGIN_FINISHED' });
  assert.equal(f.calls.length, 4);
});

test('replacement binds checks to the local qid and discards a late authorization from the old QR', async t => {
  let release;
  const f = fixture(t, qr(), () => new Promise(resolve => { release = resolve; }),
    qr({ qrcode: '00000000-0000-4000-8000-000000000002' }), state(1));
  const old = await f.create();
  const pending = f.client.check(old.qid);
  await assert.rejects(f.client.check(old.qid), { code: 'KUGOU_LOGIN_BUSY' });
  const replacement = await f.create();
  assert.notEqual(replacement.qid, old.qid);
  assert.equal(f.calls[1].init.signal.aborted, true);
  release(Response.json(state(4, account)));
  await assert.rejects(pending, { code: 'KUGOU_LOGIN_CANCELLED' });
  await assert.rejects(f.client.check(old.qid), { code: 'KUGOU_LOGIN_STALE' });
  f.client.cancel(old.qid);
  assert.equal((await f.client.check(replacement.qid)).status, 'pending');
  assert.equal(f.calls.length, 4);
});

test('server expiry and the local deadline end polling without retaining or delivering credentials', async t => {
  clock(t);
  const f = fixture(t, qr(), state(0, account), qr(), abortedFetch);
  const serverExpired = await f.create();
  assert.deepEqual(await f.client.check(serverExpired.qid), { qid: serverExpired.qid, status: 'expired' });
  assert.equal((await f.client.check(serverExpired.qid)).status, 'expired');
  const local = await f.create();
  t.mock.timers.tick(179000);
  const pending = f.client.check(local.qid);
  t.mock.timers.tick(1000);
  assert.deepEqual(await pending, { qid: local.qid, status: 'expired' });
  assert.equal(f.calls[3].init.signal.aborted, true);
  assert.equal((await f.client.check(local.qid)).status, 'expired');
  assert.equal(f.calls.length, 4);
});

test('a wall-clock deadline is checked even before its expiry timer runs', async t => {
  clock(t);
  const f = fixture(t, qr());
  const challenge = await f.create();
  t.mock.timers.setTime(challenge.expiresAt + 1);
  assert.deepEqual(await f.client.check(challenge.qid), { qid: challenge.qid, status: 'expired' });
  assert.equal(f.calls.length, 1);
});

test('create and check AbortSignals cancel their challenge without exposing the caller abort reason', async t => {
  const creating = new AbortController();
  const f = fixture(t, abortedFetch, qr(), abortedFetch);
  const createPromise = f.create({ signal: creating.signal });
  creating.abort(new Error('synthetic-secret-in-abort'));
  await assert.rejects(createPromise, error => error.code === 'KUGOU_LOGIN_CANCELLED' && !error.message.includes('synthetic-secret'));
  const challenge = await f.create();
  const checking = new AbortController();
  const checkPromise = f.client.check(challenge.qid, { signal: checking.signal });
  checking.abort('synthetic-secret-in-abort');
  await assert.rejects(checkPromise, { code: 'KUGOU_LOGIN_CANCELLED' });
  f.client.cancel(challenge.qid);
  f.client.cancel(challenge.qid);
  await assert.rejects(f.client.check(challenge.qid), { code: 'KUGOU_LOGIN_CANCELLED' });
  assert.equal(f.calls.length, 3);
});

test('the create signal remains bound after QR creation and pre-aborted creation does no I/O', async t => {
  const signal = AbortSignal.abort('private-reason');
  const f = fixture(t, qr());
  await assert.rejects(f.create({ signal }), { code: 'KUGOU_LOGIN_CANCELLED' });
  assert.equal(f.calls.length, 0);
  const controller = new AbortController();
  const challenge = await f.create({ signal: controller.signal });
  controller.abort();
  await assert.rejects(f.client.check(challenge.qid), { code: 'KUGOU_LOGIN_CANCELLED' });
  assert.equal(f.calls.length, 1);
});

test('request timeouts cover QR creation and response-body reads, and close the attempt', async t => {
  clock(t);
  const f = fixture(t, abortedFetch, qr(), (_url, { signal }) => new Response(new ReadableStream({
    start(controller) {
      signal.addEventListener('abort', () => controller.error(new Error('private-body-failure')), { once: true });
    },
  })));
  const creating = f.create();
  t.mock.timers.tick(8000);
  await assert.rejects(creating, { code: 'KUGOU_LOGIN_TIMEOUT' });
  const challenge = await f.create();
  const checking = f.client.check(challenge.qid);
  t.mock.timers.tick(8000);
  await assert.rejects(checking, { code: 'KUGOU_LOGIN_TIMEOUT' });
  await assert.rejects(f.client.check(challenge.qid), { code: 'KUGOU_LOGIN_TIMEOUT' });
  assert.equal(f.calls.length, 3);
});

test('verification, redirects and business refusal terminate without fallback hosts or appid variants', async t => {
  for (const response of [
    Response.json(qr(), { headers: { 'ssa-code': 'required' } }),
    new Response(null, { status: 302, headers: { location: 'http://login-user.kugou.com/' } }),
    new Response(null, { status: 403 }),
  ]) {
    const f = fixture(t, response);
    await assert.rejects(f.create(), { code: 'KUGOU_LOGIN_REJECTED' });
    assert.equal(f.calls.length, 1);
  }
  for (const response of [{ status: 0, error_code: 20017, msg: 'private-server-detail' }, state(3)]) {
    const f = fixture(t, qr(), response);
    const challenge = await f.create();
    await assert.rejects(f.client.check(challenge.qid), { code: 'KUGOU_LOGIN_REJECTED' });
    await assert.rejects(f.client.check(challenge.qid), { code: 'KUGOU_LOGIN_REJECTED' });
    assert.equal(f.calls.length, 2);
  }
});

test('only official QR images are accepted, with no generated substitute when the image is absent', async t => {
  const official = fixture(t, qr({ qrcode_img: 'https://staticssl.kugou.com/fixture/qr.png' }));
  assert.equal((await official.create()).imageUrl, 'https://staticssl.kugou.com/fixture/qr.png');
  for (const [qrcode_img, code] of [
    [undefined, 'KUGOU_LOGIN_IMAGE_UNAVAILABLE'],
    ['https://kugou.com.evil.invalid/qr.png', 'KUGOU_LOGIN_INVALID_RESPONSE'],
    ['http://staticssl.kugou.com/qr.png', 'KUGOU_LOGIN_INVALID_RESPONSE'],
    ['data:image/svg+xml;base64,PHN2Zz4=', 'KUGOU_LOGIN_INVALID_RESPONSE'],
    ['data:image/png;base64,bm90LXBuZw==', 'KUGOU_LOGIN_INVALID_RESPONSE'],
  ]) {
    const f = fixture(t, qr({ qrcode_img }));
    await assert.rejects(f.create(), { code });
    assert.equal(f.calls.length, 1);
  }
});

test('declared and streaming response-size limits cancel unread data', async t => {
  for (const declared of [true, false]) {
    let cancelledBody = false;
    const body = new ReadableStream({
      pull(controller) { controller.enqueue(new Uint8Array(65536)); },
      cancel() { cancelledBody = true; },
    });
    const response = new Response(body, declared ? { headers: { 'content-length': '262145' } } : undefined);
    const f = fixture(t, response);
    await assert.rejects(f.create(), { code: 'KUGOU_LOGIN_INVALID_RESPONSE' });
    assert.equal(cancelledBody, true);
    assert.equal(f.calls.length, 1);
  }
});

test('QR echo and scanned identity cannot be substituted before authorization', async t => {
  clock(t);
  const mismatchedKey = fixture(t, qr(), state(4, { ...account, qrcode: 'different-key' }));
  const first = await mismatchedKey.create();
  await assert.rejects(mismatchedKey.client.check(first.qid), { code: 'KUGOU_LOGIN_INVALID_RESPONSE' });
  const wrongAccount = fixture(t, qr(), state(2, { userid: 38 }), state(4, account));
  const second = await wrongAccount.create();
  await wrongAccount.client.check(second.qid);
  t.mock.timers.tick(second.pollIntervalMs);
  await assert.rejects(wrongAccount.client.check(second.qid), { code: 'KUGOU_LOGIN_INVALID_RESPONSE' });
});

test('session validation rejects unsafe credentials and preserves only the client-session contract', () => {
  const value = { ...account, appid: 1005, clientver: 20489, mid: '123456789', uuid: '-', dfid: '-', dev: '012345ABCD' };
  const clean = validateKugouClientSession({ ...value, nickname: 'ignored', cookie: 'private-other-cookie' });
  assert.equal(clean.userid, '37');
  assert.equal(clean.token, account.token);
  assert.equal('cookie' in clean, false);
  assert.equal(validateKugouClientSession({ ...value, token: 'a'.repeat(2048) }).token.length, 2048);
  for (const fields of [
    { userid: Number.MAX_SAFE_INTEGER + 1 }, { token: '0' }, { token: 'bad\r\ntoken' },
    { token: 'a'.repeat(2049) }, { appid: 1014 }, { mid: 'header\rinjection' }, { dev: '../invalid' },
  ]) {
    assert.throws(() => validateKugouClientSession({ ...value, ...fields }), { code: 'KUGOU_LOGIN_INVALID_SESSION' });
  }
});

test('untrusted transport errors are sanitized and an authorized response must contain valid credentials', async t => {
  const secret = 'synthetic-secret-do-not-log';
  const network = fixture(t, () => { throw new Error(`https://example.invalid/?token=${secret}`); });
  await assert.rejects(network.create(), error => error.code === 'KUGOU_LOGIN_NETWORK' &&
    !JSON.stringify(error).includes(secret) && !error.stack.includes(secret));
  const invalid = fixture(t, qr(), state(4, { userid: 37, token: '0' }));
  const challenge = await invalid.create();
  await assert.rejects(invalid.client.check(challenge.qid), { code: 'KUGOU_LOGIN_INVALID_SESSION' });
  await assert.rejects(invalid.client.check(challenge.qid), { code: 'KUGOU_LOGIN_INVALID_SESSION' });
  assert.equal(invalid.calls.length, 2);
});
