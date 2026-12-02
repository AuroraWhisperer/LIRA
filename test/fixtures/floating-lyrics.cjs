'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { app, BrowserWindow, ipcMain, screen, session } = require('electron');
const { registerFloatingLyrics } = require('../../src/electron/floating-lyrics');
const { createDesktopRequestAuth } = require('../../src/electron/desktop-request-auth');
const { configureMediaRequestHeaders } = require('../../src/electron/media-request-headers');

const directory = process.argv[2];
app.setPath('userData', directory);
app.setPath('sessionData', directory);
app.setPath('crashDumps', path.join(directory, 'crashes'));
app.on('window-all-closed', () => {});

app.whenReady().then(async () => {
  const requests = [];
  const token = 'floating-lyrics-fixture';
  const server = http.createServer((req, res) => {
    requests.push({ path: req.url, credential: Boolean(req.headers.authorization || req.headers.cookie) });
    if (req.url === '/admin' && req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401).end();
    } else if (req.url === '/css/shared/display-fonts.css') {
      res.writeHead(200, { 'Content-Type': 'text/css', 'Access-Control-Allow-Origin': '*' });
      res.end('@font-face{font-family:Fixture;src:url(/font-library/quicksand)}');
    } else if (req.url === '/font-library/quicksand') {
      res.writeHead(200, { 'Content-Type': 'font/ttf', 'Access-Control-Allow-Origin': '*' });
      fs.createReadStream(path.join(__dirname, '../../public/fonts/glass/quicksand.ttf')).pipe(res);
    } else {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(req.url === '/admin' ? '<!doctype html><iframe src="/frame"></iframe>' : '<!doctype html>');
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const route = await fetch(`${origin}/admin`, { headers: { Authorization: `Bearer ${token}` } });
  if (route.status !== 200) throw new Error(`Fixture /admin: HTTP ${route.status}`);
  await route.arrayBuffer();

  const owner = new BrowserWindow({ show: false, webPreferences: {
    preload: path.resolve(__dirname, '../../src/electron/preload.js'), sandbox: true, contextIsolation: true,
  } });
  const auth = createDesktopRequestAuth({
    desktopSession: session.defaultSession, getMainWindow: () => owner, getBaseUrl: () => origin, getToken: () => token,
  });
  const disposeHeaders = configureMediaRequestHeaders(session.defaultSession, auth);
  let identity = { origin, streamerId: 1, generation: 1 };
  let changed;
  const dispose = registerFloatingLyrics({
    ipcMain, BrowserWindow, screen, session, getMainWindow: () => owner, getDesktopBaseUrl: () => origin,
    getAuthorizedIdentity: () => identity, onAuthorizationChanged(callback) {
      changed = callback;
      return () => { changed = null; };
    },
  });
  global.lyricFixture = { owner, requests, origin, changeOwner(next) { identity = next && { origin, ...next }; changed(); } };
  app.once('before-quit', () => {
    dispose();
    disposeHeaders();
    auth.dispose();
    server.close();
  });
  await owner.loadURL(`${origin}/admin`);
}).catch(error => {
  console.error(error);
  app.exit(1);
});
