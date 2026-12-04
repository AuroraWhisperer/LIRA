'use strict';

const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { readResponseBytes } = require('../shared/response-body');

const PAGE = path.join(__dirname, 'kugou-client-login.html');
const PAGE_URL = pathToFileURL(PAGE).href;
const MAX_IMAGE_BYTES = 256 * 1024;
const PNG_HEADER = Buffer.from('89504e470d0a1a0a', 'hex');
const TEXT = {
  pending: '请用手机酷狗音乐 App 扫码。',
  scanned: '扫码成功，请在手机酷狗上确认授权。',
  saving: '已确认授权，正在保存…',
  expired: '二维码已过期。请关闭此窗口后重新授权。',
  error: '无法完成授权。请关闭此窗口后重新打开并扫码。',
};

async function imageDataUrl(value, signal, fetchImpl) {
  const invalidImage = () => new Error('Invalid QR image');
  if (typeof value !== 'string' || value.length > MAX_IMAGE_BYTES * 1.4) throw invalidImage();
  const data = /^data:image\/png;base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  let bytes;
  if (data) {
    bytes = Buffer.from(data[1], 'base64');
    if (bytes.toString('base64') !== data[1]) throw invalidImage();
  } else {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash ||
        !['kugou.com', 'kgimg.com'].some(host => url.hostname === host || url.hostname.endsWith(`.${host}`))) {
      throw invalidImage();
    }
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), 8000);
    const requestSignal = AbortSignal.any([signal, timeout.signal]);
    try {
      const response = await fetchImpl(url, { signal: requestSignal, credentials: 'omit', redirect: 'error' });
      requestSignal.throwIfAborted();
      if (!response.ok || response.redirected) {
        await response.body?.cancel();
        throw invalidImage();
      }
      bytes = await readResponseBytes(response, MAX_IMAGE_BYTES, invalidImage);
      requestSignal.throwIfAborted();
    } finally {
      clearTimeout(timer);
    }
  }
  if (bytes.length > MAX_IMAGE_BYTES || !bytes.subarray(0, 8).equals(PNG_HEADER)) throw invalidImage();
  return `data:image/png;base64,${bytes.toString('base64')}`;
}

// client is injectable for lifecycle tests; persistence belongs to the caller.
async function openKugouClientLoginWindow({ BrowserWindow, mainWindow, signal, onAuthorized, client, fetchImpl = fetch }) {
  if (signal?.aborted || mainWindow?.isDestroyed()) return { cancelled: true };
  client ||= require('./kugou-client-login').createKugouClientLogin({ fetchImpl });
  const window = new BrowserWindow({
    width: 440, height: 540, useContentSize: true,
    title: '授权酷狗云歌单', parent: mainWindow || undefined,
    show: false, resizable: false, maximizable: false, fullscreenable: false,
    backgroundColor: '#ffffff', autoHideMenuBar: true,
    webPreferences: {
      partition: `lira-kugou-client-login-${randomUUID()}`,
      contextIsolation: true, sandbox: true, nodeIntegration: false,
      webSecurity: true, webviewTag: false, navigateOnDragDrop: false, devTools: false,
    },
  });
  window.setMenu(null);
  const contents = window.webContents;
  const session = contents.session;
  const controller = new AbortController();
  let closed = false;
  let challenge;
  let pollTimer;
  let saveJob;
  let lastView;
  let resolveCompletion;
  const completion = new Promise(resolve => { resolveCompletion = resolve; });

  const block = event => event.preventDefault();
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  for (const event of ['will-navigate', 'will-frame-navigate', 'will-redirect', 'will-attach-webview']) {
    contents.on(event, block);
  }
  session.setPermissionCheckHandler(() => false);
  session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  session.setDevicePermissionHandler(() => false);
  session.on('will-download', block);
  session.webRequest.onBeforeRequest(({ url, method, resourceType }, callback) => {
    callback({ cancel: !(method === 'GET' && url === PAGE_URL && resourceType === 'mainFrame') });
  });

  function stopPolling() {
    clearTimeout(pollTimer);
    if (challenge) {
      client.cancel(challenge.qid);
      challenge = undefined;
    }
  }

  function finish(cancelled) {
    if (closed) return;
    closed = true;
    controller.abort();
    stopPolling();
    signal?.removeEventListener('abort', cancel);
    mainWindow?.removeListener('closed', cancel);
    window.removeListener('closed', cancel);
    contents.removeListener('render-process-gone', cancel);
    for (const event of ['will-navigate', 'will-frame-navigate', 'will-redirect', 'will-attach-webview']) {
      contents.removeListener(event, block);
    }
    if (!window.isDestroyed()) window.destroy();
    session.removeListener('will-download', block);
    session.webRequest.onBeforeRequest(null);
    session.setPermissionCheckHandler(null);
    session.setPermissionRequestHandler(null);
    session.setDevicePermissionHandler(null);
    // The caller uses the lifetime signal to roll back an interrupted save.
    Promise.resolve(saveJob).catch(() => {}).then(() => resolveCompletion({ cancelled }));
  }

  function cancel() { finish(true); }

  async function render(text, imageUrl = '') {
    if (closed) return;
    // Only these display fields cross into the scriptless page, never the challenge/session.
    const view = JSON.stringify({ text, imageUrl });
    if (view === lastView) return;
    await contents.executeJavaScript(`(() => {
      const view = ${view};
      document.getElementById('status').textContent = view.text;
      const image = document.getElementById('qr');
      if (view.imageUrl) image.src = view.imageUrl;
      else image.removeAttribute('src');
      image.hidden = !view.imageUrl;
    })()`);
    lastView = view;
  }

  async function showStopped(text) {
    controller.abort();
    stopPolling();
    try { await render(text); } catch { finish(true); }
  }

  function schedulePoll() {
    if (closed || controller.signal.aborted) return;
    pollTimer = setTimeout(() => { void poll(); },
      Math.max(0, Math.min(challenge.pollIntervalMs, challenge.expiresAt - Date.now())));
  }

  async function poll() {
    if (closed || controller.signal.aborted) return;
    try {
      if (Date.now() >= challenge.expiresAt) return await showStopped(TEXT.expired);
      const state = await client.check(challenge.qid, { signal: controller.signal });
      if (closed || controller.signal.aborted) return;
      if (state.status === 'expired' || Date.now() >= challenge.expiresAt) {
        await showStopped(TEXT.expired);
      } else if (state.status === 'authorized') {
        stopPolling();
        await render(TEXT.saving);
        if (closed) return;
        saveJob = Promise.resolve().then(() => {
          if (!closed) return onAuthorized(state.session, controller.signal);
        });
        await saveJob;
        if (!closed) finish(false);
      } else if (state.status === 'pending' || state.status === 'scanned') {
        await render(TEXT[state.status], challenge.imageUrl);
        schedulePoll();
      } else {
        await showStopped(TEXT.error);
      }
    } catch {
      await showStopped(TEXT.error);
    }
  }

  async function start() {
    try { await window.loadFile(PAGE); } catch { finish(true); return; }
    if (closed) return;
    window.show();
    try {
      challenge = await client.create({ signal: controller.signal });
      if (closed) { stopPolling(); return; }
      const imageUrl = await imageDataUrl(challenge.imageUrl, controller.signal, fetchImpl);
      if (closed) return;
      if (Date.now() >= challenge.expiresAt) { await showStopped(TEXT.expired); return; }
      challenge.imageUrl = imageUrl;
      await render(TEXT.pending, imageUrl);
      schedulePoll();
    } catch {
      await showStopped(TEXT.error);
    }
  }

  window.once('closed', cancel);
  contents.once('render-process-gone', cancel);
  mainWindow?.once('closed', cancel);
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted || mainWindow?.isDestroyed()) cancel();
  else void start();
  return completion;
}

module.exports = { openKugouClientLoginWindow };
