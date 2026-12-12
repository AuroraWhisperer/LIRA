'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  assertSmokeHealth,
  assertSmokePagesAndExports,
  assertSmokeLyrics,
  assertSmokeSongsAndSettings,
  assertSmokeQueueAndClearing,
} = require('../helpers/server-smoke-scenarios');
const lifecycle = require('../../src/server/lifecycle');
const { createScratchDirectory } = require('../helpers/scratch-directory');

let _testToken = '';

test('server SC retractions remove feed entries and suppress late packets without filtering display-only prices', async (t) => {
  const { BilibiliDanmakuClient } = require('../../src/bilibili/danmaku-client');
  const { BilibiliApiClient } = require('../../src/bilibili/danmaku/api-client');
  const { createServerRuntime } = require('../../src/server');
  let client;
  t.mock.method(BilibiliDanmakuClient.prototype, 'start', function () { client = this; });
  t.mock.method(BilibiliDanmakuClient.prototype, 'restart', async function () { client = this; });
  t.mock.method(BilibiliApiClient.prototype, 'fetchRoomGuardCount', async () => 0);
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url, options) => {
    assert.equal(new URL(url).hostname, '127.0.0.1', 'SC regression must not access external services');
    return originalFetch(url, options);
  });
  const autoOpen = process.env.AUTO_OPEN_ADMIN;
  process.env.AUTO_OPEN_ADMIN = '0';
  t.after(() => {
    if (autoOpen === undefined) delete process.env.AUTO_OPEN_ADMIN;
    else process.env.AUTO_OPEN_ADMIN = autoOpen;
  });
  const dataDir = createScratchDirectory('server-sc-retraction-', t);
  const runtime = createServerRuntime({ dataDir });
  try {
    const app = await runtime.start({ startPort: 0, deferMaintenance: true });
    const request = async (pathname, options = {}) => {
      const response = await fetch(app.baseUrl + pathname, {
        ...options,
        headers: { Authorization: `Bearer ${runtime.getApiToken()}`, 'Content-Type': 'application/json' },
      });
      assert.equal(response.status, 200);
      return (await response.json()).data;
    };
    await request('/api/settings', {
      method: 'POST', body: JSON.stringify({ roomId: '123', danmakuMonitoringEnabled: true }),
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(client);
    const receive = (id, price = 30) => client.handlers.onSuperChat({
      source: 'superchat', id, price, uid: '42', userName: 'Synthetic viewer',
      message: 'SC regression', messageTimestamp: Date.now(),
    });
    receive('sc-current');
    const before = await request('/api/state');
    assert.equal(before.superChats.length, 1);
    assert.equal(before.danmakuFeed[0].messageId, 'sc-current');

    client.handlers.onSuperChatDelete(['sc-current']);
    const removed = await request('/api/state');
    assert.equal(removed.superChats.length, 0);
    assert.equal(removed.danmakuFeed.length, 0);

    receive('sc-current');
    client.handlers.onSuperChatDelete(['sc-late']);
    receive('sc-late', 1);
    const replayed = await request('/api/state');
    assert.equal(replayed.danmakuFeed.length, 0, 'deleted IDs stay suppressed even below the recording threshold');
    receive('sc-display-only', 1);
    const displayed = await request('/api/state');
    assert.equal(displayed.superChats.length, 0);
    assert.equal(displayed.danmakuFeed.length, 1);
    assert.equal(displayed.danmakuFeed[0].messageId, 'sc-display-only');
  } finally {
    await runtime.stop({ exitProcess: false });
  }
});

function findAvailablePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = address && typeof address === 'object' ? address.port : 0;
      probe.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

function canConnect(port) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const finish = (connected) => {
      socket.destroy();
      resolve(connected);
    };
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.setTimeout(1000, () => finish(false));
  });
}

test('standalone CLI isolates its data and logs from the desktop device unless explicitly overridden', (t) => {
  const { resolveDesktopUserDataPaths } = require('../../src/electron/desktop-user-data');
  const { prepareAccountWorkspaceDevice } = require('../../src/storage/account-workspace-migration-device');
  const { migrateCacheData } = require('../../src/storage/data-directory-migration');
  const { resolveServerRuntimeConfig } = require('../../src/server/runtime-config');
  const rootDir = createScratchDirectory('server-cli-', t);
  const { dataDir: deviceDataDir } = resolveDesktopUserDataPaths({ rootDir, isPackaged: false });
  fs.mkdirSync(deviceDataDir);
  prepareAccountWorkspaceDevice({ deviceDataDir });

  const filename = require.resolve('../../src/server');
  const entryRequire = require('node:module').createRequire(filename);
  const main = { exports: {} };
  entryRequire.main = main;
  let config;
  t.mock.method(require('../../src/server/compatibility-runtime'), 'createServerCompatibility', () => ({
    async startServer(options) { config = resolveServerRuntimeConfig(rootDir, options); },
  }));
  function runCli(env) {
    require('node:vm').runInNewContext(fs.readFileSync(filename, 'utf8'), {
      module: main, require: entryRequire, __dirname: path.join(rootDir, 'src'), process: { env, once() {} },
    }, { filename });
    return config;
  }

  const debug = runCli({});
  assert.equal(debug.DATA_DIR, path.join(deviceDataDir, 'node-debug', 'data'));
  assert.equal(path.dirname(debug.AI_LOG_PATH), path.join(deviceDataDir, 'node-debug', 'logs'));
  migrateCacheData({ dataDir: debug.DATA_DIR });
  const explicit = runCli({ SONG_PLUGIN_DATA_DIR: deviceDataDir });
  assert.equal(explicit.DATA_DIR, deviceDataDir);
  assert.throws(() => migrateCacheData({ dataDir: explicit.DATA_DIR }), /Invalid migration journal/);
});

test('server runtime construction performs no data-directory I/O', async () => {
  const parentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'song-plugin-lazy-runtime-'));
  const dataDir = path.join(parentDir, 'not-created-yet');
  const { createServerRuntime } = require('../../src/server');
  const runtime = createServerRuntime({ dataDir });

  try {
    assert.equal(fs.existsSync(dataDir), false);
    await runtime.stop({ exitProcess: false });
    assert.equal(fs.existsSync(dataDir), false);
  } finally {
    fs.rmSync(parentDir, { recursive: true, force: true });
  }
});

test('server normalizes localhost to the IPv4 loopback address', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'song-plugin-loopback-'));
  const { createServerRuntime } = require('../../src/server');
  const runtime = createServerRuntime({ dataDir });

  try {
    const app = await runtime.start({ host: 'localhost', startPort: 0 });
    const port = app.port;
    assert.equal(app.host, '127.0.0.1');
    assert.equal(app.baseUrl, `http://127.0.0.1:${port}`);
  } finally {
    await runtime.stop({ exitProcess: false });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('server rejects non-loopback host addresses', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'song-plugin-reject-host-'));
  const { createServerRuntime } = require('../../src/server');

  try {
    // Host validation happens during createServerRuntime construction
    assert.throws(
      () => createServerRuntime({ dataDir, host: '0.0.0.0' }),
      /Host must be '127\.0\.0\.1' or 'localhost'/,
    );

    assert.throws(
      () => createServerRuntime({ dataDir, host: '192.168.1.100' }),
      /Host must be '127\.0\.0\.1' or 'localhost'/,
    );

    assert.throws(
      () => createServerRuntime({ dataDir, host: 'example.com' }),
      /Host must be '127\.0\.0\.1' or 'localhost'/,
    );
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('server enforces Host and browser Origin while allowing non-browser clients', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'song-plugin-host-origin-'));
  const { createServerRuntime } = require('../../src/server');
  const runtime = createServerRuntime({ dataDir });

  try {
    const app = await runtime.start({ host: '127.0.0.1', startPort: 0 });
    const token = runtime.getApiToken();
    // http.request keeps a custom Host header; fetch normalizes it.
    const send = ({ method, urlPath, headers, body }) =>
      new Promise((resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port: app.port,
            path: urlPath,
            method,
            headers: { Authorization: `Bearer ${token}`, ...headers },
          },
          async (response) => {
            let text = '';
            for await (const chunk of response) text += chunk;
            resolve({ status: response.statusCode, payload: JSON.parse(text) });
          },
        );
        req.on('error', reject);
        req.end(body);
      });
    const jsonPost = (headers, queueLimit) => ({
      method: 'POST',
      urlPath: '/api/settings',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ queueLimit }),
    });

    for (const [name, request, status, expected] of [
      [
        'mismatched Host',
        { method: 'GET', urlPath: '/api/state', headers: { Host: 'evil.com' } },
        400,
        { error: 'Invalid Host header.' },
      ],
      ['wrong Origin on a state change', jsonPost({ Origin: 'http://evil.com' }, 5), 403, { error: 'Origin not allowed.' }],
      ['non-browser client without Origin', jsonPost({}, 7), 200, { ok: true }],
    ]) {
      const { status: actualStatus, payload } = await send(request);
      assert.equal(actualStatus, status, name);
      for (const [key, value] of Object.entries(expected)) assert.equal(payload[key], value, name);
    }
  } finally {
    await runtime.stop({ exitProcess: false });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('server quiesce rejects new API work and retains the port until cleanup finishes', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'song-plugin-quiesce-'));
  const { createServerRuntime } = require('../../src/server');
  const runtime = createServerRuntime({ dataDir });
  let releaseHook;
  let hookStartedResolve;
  const hookStarted = new Promise((resolve) => {
    hookStartedResolve = resolve;
  });
  runtime.setPreShutdownHook(
    () =>
      new Promise((resolve) => {
        releaseHook = resolve;
        hookStartedResolve();
      }),
  );

  try {
    const app = await runtime.start({ host: '127.0.0.1', startPort: 0 });
    const port = app.port;
    const stop = runtime.stop({ exitProcess: false });
    await hookStarted;

    const response = await fetch(`${app.baseUrl}/api/state`, {
      headers: { Authorization: `Bearer ${runtime.getApiToken()}` },
    });
    assert.equal(response.status, 503);

    const contender = http.createServer();
    await assert.rejects(lifecycle.listenExactly(contender, { port, host: '127.0.0.1' }), { code: 'EADDRINUSE' });

    releaseHook();
    await stop;

    await lifecycle.listenExactly(contender, { port, host: '127.0.0.1' });
    await new Promise((resolve) => contender.close(resolve));
  } finally {
    if (releaseHook) releaseHook();
    await runtime.stop({ exitProcess: false });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('server keeps its core HTTP, state, song and queue behavior', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'song-plugin-smoke-'));
  const originalFetch = global.fetch;
  let shutdownApplication;

  process.env.SONG_PLUGIN_DATA_DIR = dataDir;
  process.env.AUTO_OPEN_ADMIN = '0';
  global.fetch = (input, options) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.hostname === '127.0.0.1') {
      return originalFetch(input, options);
    }
    if (url.hostname === 'raw.githubusercontent.com') {
      return Promise.resolve(new Response("'SEND_GIFT' 'COMBO_SEND'", { status: 200 }));
    }
    return Promise.reject(new Error(`Unexpected external request in smoke test: ${url.hostname}`));
  };

  try {
    const serverModule = require('../../src/server');
    shutdownApplication = serverModule.shutdownApplication;
    const app = await serverModule.startServer({
      host: '127.0.0.1',
      startPort: 0,
    });

    _testToken = serverModule.getApiToken();
    const tokenPath = path.join(dataDir, '.session-token');
    assert.equal(fs.readFileSync(tokenPath, 'utf8').trim(), _testToken);

    const connection = { baseUrl: app.baseUrl, token: _testToken };
    await assertSmokeHealth(connection, dataDir);
    await assertSmokePagesAndExports(connection);
    await assertSmokeLyrics(connection);
    await assertSmokeSongsAndSettings(connection);
    await assertSmokeQueueAndClearing(connection);
  } finally {
    if (shutdownApplication) {
      await shutdownApplication({ exitProcess: false });
      assert.equal(fs.existsSync(path.join(dataDir, '.session-token')), false);
    }
    global.fetch = originalFetch;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('server runtimes isolate sequential data directories', async () => {
  const firstDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'song-plugin-runtime-first-'));
  const secondDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'song-plugin-runtime-second-'));
  const { createServerRuntime } = require('../../src/server');
  let firstRuntime;
  let secondRuntime;

  try {
    firstRuntime = createServerRuntime({ dataDir: firstDataDir });
    await firstRuntime.start({
      host: '127.0.0.1',
      startPort: 0,
    });
    assert.equal(firstRuntime.getSetting('queueLimit'), '50');
    assert.equal(fs.existsSync(path.join(firstDataDir, '.session-token')), true);
    await firstRuntime.stop({ exitProcess: false });
    assert.equal(fs.existsSync(path.join(firstDataDir, '.session-token')), false);

    secondRuntime = createServerRuntime({ dataDir: secondDataDir });
    await secondRuntime.start({
      host: '127.0.0.1',
      startPort: 0,
    });
    assert.equal(fs.existsSync(path.join(secondDataDir, '.session-token')), true);
    await secondRuntime.stop({ exitProcess: false });
    assert.equal(fs.existsSync(path.join(secondDataDir, '.session-token')), false);
  } finally {
    if (firstRuntime) await firstRuntime.stop({ exitProcess: false });
    if (secondRuntime) await secondRuntime.stop({ exitProcess: false });
    fs.rmSync(firstDataDir, { recursive: true, force: true });
    fs.rmSync(secondDataDir, { recursive: true, force: true });
  }
});

test('server restarts preserve unfinished song requests and respect explicit completion and clearing', async () => {
  const { addQueueItem } = require('../../src/music/queue-service');
  const { createDatabases, closeDatabases } = require('../../src/storage/database');
  const { createQueueStore } = require('../../src/storage/queue-store');
  const { createServerRuntime } = require('../../src/server');
  const temporaryRoot = path.resolve(__dirname, '../../tmp');
  fs.mkdirSync(temporaryRoot, { recursive: true });
  const dataDir = fs.mkdtempSync(path.join(temporaryRoot, 'queue-restart-'));
  let runtime;
  let database;

  try {
    database = createDatabases({ dataDir });
    const store = createQueueStore(database.songDb);
    const settings = { queueLimit: '50', allowDuplicate: 'true', onlyFromLibrary: 'false' };
    const context = { store, settings: () => settings, defaults: () => settings };
    const first = addQueueItem(context, { songName: 'Earlier request', createdAt: '2026-10-07T01:00:00.000Z' });
    const pinned = addQueueItem(context, {
      songName: 'Pinned request', createdAt: '2026-10-07T02:00:00.000Z', isPinned: true,
    });
    const legacyCurrent = addQueueItem(context, {
      songName: 'Legacy current request', createdAt: '2026-10-07T03:00:00.000Z',
    });
    store.setStatus(legacyCurrent.id, 'current', '2026-10-07T03:01:00.000Z');
    for (const status of ['done', 'deleted', 'skipped']) {
      const item = addQueueItem(context, { songName: `${status} request` });
      store.setStatus(item.id, status, '2026-10-07T04:00:00.000Z');
    }
    closeDatabases(database);
    database = null;

    const expected = [pinned, first, legacyCurrent].map((item) => ({
      id: item.id, songName: item.song_name, createdAt: item.created_at, pinned: item.is_pinned,
    }));
    const readItems = (queue) => {
      assert.equal(queue.current, null);
      assert.ok(queue.waiting.every((item) => item.status === 'waiting'));
      return queue.waiting.map((item) => ({
        id: item.id, songName: item.song_name, createdAt: item.created_at, pinned: item.is_pinned,
      }));
    };

    for (let restart = 0; restart < 4; restart += 1) {
      runtime = createServerRuntime({ dataDir });
      const app = await runtime.start({ host: '127.0.0.1', startPort: 0 });
      const request = async (urlPath, body) => {
        const response = await fetch(`${app.baseUrl}${urlPath}`, {
          method: body ? 'POST' : 'GET',
          headers: { Authorization: `Bearer ${runtime.getApiToken()}`, 'Content-Type': 'application/json' },
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
        assert.equal(response.status, 200);
        const payload = await response.json();
        assert.equal(payload.ok, true, payload.error);
        return payload.data;
      };
      const state = await request('/api/state');
      assert.deepEqual(readItems(state.queue), expected, `restart ${restart + 1}`);
      if (restart === 1) {
        expected.shift();
        assert.deepEqual(readItems(await request('/api/queue/action', { action: 'next' })), expected);
      }
      if (restart === 2) {
        expected.length = 0;
        assert.deepEqual(readItems(await request('/api/queue/action', { action: 'clear' })), expected);
      }
      await runtime.stop({ exitProcess: false });
      runtime = null;
    }
  } finally {
    if (database) closeDatabases(database);
    if (runtime) await runtime.stop({ exitProcess: false });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('server runtime stops once with an upgraded peer that never sends FIN', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'song-plugin-ws-stop-'));
  const { createServerRuntime } = require('../../src/server');
  const runtime = createServerRuntime({ dataDir });
  let client;
  let watchdog;
  let hookCalls = 0;
  runtime.setPreShutdownHook(async () => {
    hookCalls += 1;
  });
  try {
    const app = await runtime.start({ host: '127.0.0.1', startPort: 0 });
    client = net.createConnection({ host: app.host, port: app.port, allowHalfOpen: true });
    const received = [];
    client.on('data', (chunk) => received.push(chunk));
    await new Promise((resolve, reject) => {
      client.once('error', reject);
      client.once('data', resolve);
      client.on('connect', () =>
        client.write(
          `GET /ws?token=${runtime.getApiToken()} HTTP/1.1\r\nHost: ${app.host}:${app.port}\r\n` +
            'Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n' +
            'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
        ),
      );
    });
    assert.match(Buffer.concat(received).toString(), /101 Switching Protocols/);
    const stop = runtime.stop({ exitProcess: false });
    assert.equal(runtime.stop({ exitProcess: false }), stop);
    await Promise.race([
      stop,
      new Promise((_, reject) => {
        watchdog = setTimeout(() => reject(new Error('runtime stop hung on upgraded peer')), 3000);
      }),
    ]);
    assert.equal(hookCalls, 1);
    assert.equal(runtime.getApiToken(), '');
    assert.equal(fs.existsSync(path.join(dataDir, '.server-runtime.json')), false);
    assert.equal(await canConnect(app.port), false);
    assert.ok(Buffer.concat(received).includes(Buffer.from('"type":"shutdown"')));
  } finally {
    clearTimeout(watchdog);
    client?.destroy();
    await runtime.stop({ exitProcess: false });
    assert.equal(path.dirname(fs.realpathSync(dataDir)), fs.realpathSync(os.tmpdir()));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('server runtime closes cleanly when stop races with start', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'song-plugin-runtime-race-'));
  const { createServerRuntime } = require('../../src/server');
  const runtime = createServerRuntime({ dataDir });
  const port = await findAvailablePort();

  try {
    const startResult = runtime.start({ host: '127.0.0.1', startPort: port });
    const stopResult = runtime.stop();
    const [, stopped] = await Promise.allSettled([startResult, stopResult]);

    assert.equal(stopped.status, 'fulfilled');
    assert.equal(fs.existsSync(path.join(dataDir, '.session-token')), false);
    assert.equal(await canConnect(port), false);
  } finally {
    await runtime.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('server startup rolls back an ephemeral listener when runtime info fails', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'song-plugin-runtime-rollback-'));
  const lifecycle = require('../../src/server/lifecycle');
  const originalWriteRuntimeInfo = lifecycle.writeRuntimeInfo;
  const { createServerRuntime } = require('../../src/server');
  const runtime = createServerRuntime({ dataDir });
  let assignedPort = 0;

  lifecycle.writeRuntimeInfo = (runtimeDataDir, info) => {
    assignedPort = info.port;
    originalWriteRuntimeInfo(runtimeDataDir, info);
    throw new Error('forced runtime info failure');
  };

  try {
    await assert.rejects(runtime.start({ host: '127.0.0.1', startPort: 0 }), /forced runtime info failure/);
    assert.ok(assignedPort > 0);
    assert.equal(await canConnect(assignedPort), false);
    assert.equal(fs.existsSync(path.join(dataDir, '.session-token')), false);
    assert.equal(fs.existsSync(path.join(dataDir, '.server-runtime.json')), false);
  } finally {
    lifecycle.writeRuntimeInfo = originalWriteRuntimeInfo;
    await runtime.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
