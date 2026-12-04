'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const path = require('node:path');
const test = require('node:test');
const { createAudioAssistant } = require('../../src/electron/audio-assistant');

function worker() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => child.emit('exit', 1);
  child.stdin.on('finish', () => child.emit('exit', 0));
  return child;
}

test('audio helper is lazy, reused for concurrent requests, and drains on shutdown', async () => {
  const child = worker();
  let launches = 0;
  const states = [];
  const assistant = createAudioAssistant({ executable: 'worker.exe', dataDir: 'isolated', exists: () => true,
    onState: (state) => states.push(state),
    spawnProcess: (_exe, _args, options) => {
      launches++;
      assert.ok(options.env.LIRA_AUDIO_DATA_DIR.endsWith('audio-assistant'));
      assert.equal(options.env.LIRA_AUDIO_DEVICE_DATA_DIR, 'isolated');
      queueMicrotask(() => child.stdout.write(JSON.stringify({ type: 'state', state: {
        ready: true, running: false, pendingRecovery: true, recoveryDeferred: true,
      } }) + '\n'));
      return child;
    },
  });
  child.stdin.on('data', (data) => {
    const request = JSON.parse(data.toString());
    child.stdout.write(JSON.stringify({ id: request.id, ok: true }) + '\n');
  });
  assert.equal(launches, 0);
  assert.equal((await assistant.invoke('stop')).ok, true);
  assert.equal(launches, 0);
  const results = await Promise.all([assistant.invoke('get'), assistant.invoke('configure', { strength: -50 })]);
  assert.equal(launches, 1);
  assert.ok(results.every((item) => item.ok));
  assert.ok(results.every((item) => item.state.pendingRecovery && item.state.recoveryDeferred),
    'The desktop must preserve the native distinction between safe deferral and recovery failure');
  assert.equal(states[0].revision, 1);
  await assistant.dispose();
  assert.equal(assistant.getState().ready, false);
});

test('account audio settings stay private while recovery uses the same device root', async t => {
  const deviceDataDir = path.resolve('tmp', 'synthetic-audio-device');
  for (const account of ['a', 'b']) {
    const dataDir = path.join(deviceDataDir, 'account-workspaces', account.repeat(64), 'data');
    const child = worker();
    child.stdin.on('data', bytes => {
      child.stdout.write(JSON.stringify({ id: JSON.parse(bytes).id, ok: true }) + '\n');
    });
    const assistant = createAudioAssistant({ executable: 'worker.exe', dataDir, deviceDataDir, exists: () => true,
      spawnProcess: (_exe, _args, options) => {
        assert.equal(options.env.LIRA_AUDIO_DATA_DIR, path.join(dataDir, 'audio-assistant'));
        assert.equal(options.env.LIRA_AUDIO_DEVICE_DATA_DIR, deviceDataDir);
        queueMicrotask(() => child.stdout.write('{"type":"state","state":{"ready":true}}\n'));
        return child;
      },
    });
    t.after(() => assistant.dispose());
    assert.equal((await assistant.invoke('recover')).ok, true);
    await assistant.dispose();
  }
});

test('audio helper exit rejects outstanding work and permits a clean later launch', async () => {
  let child;
  const assistant = createAudioAssistant({ executable: 'worker.exe', dataDir: 'isolated', exists: () => true,
    spawnProcess: () => { child = worker(); queueMicrotask(() => child.stdout.write('{"type":"state","state":{"ready":true}}\n')); return child; },
  });
  const pending = assistant.invoke('start');
  await new Promise((resolve) => setImmediate(resolve));
  child.emit('exit', 1);
  assert.equal((await pending).ok, false);
  assert.equal(assistant.getState().running, false);
  const retry = assistant.invoke('get');
  await new Promise((resolve) => setImmediate(resolve));
  child.stdout.write('{"id":2,"ok":true}\n');
  assert.equal((await retry).ok, true);
  await assistant.dispose();
});

test('a start waiting for its worker cannot cross license loss and reauthorization', async t => {
  let authorized = true;
  const prepared = Promise.withResolvers();
  const child = worker();
  const commands = [];
  child.stdin.on('data', bytes => {
    const { id, op } = JSON.parse(bytes);
    commands.push(op);
    child.stdout.write(JSON.stringify({ id, ok: true }) + '\n');
  });
  const assistant = createAudioAssistant({ dataDir: 'isolated', exists: () => true,
    getExecutable: () => prepared.promise, canStart: () => authorized,
    spawnProcess: () => { queueMicrotask(() => child.stdout.write('{"type":"state","state":{"ready":true}}\n')); return child; },
  });
  t.after(() => assistant.dispose());
  const start = assistant.invoke('start');
  authorized = false;
  await assistant.invoke('stop');
  const whileRevoked = assistant.invoke('start');
  authorized = true;
  prepared.resolve('worker.exe');
  assert.equal((await start).ok, false);
  assert.equal((await whileRevoked).ok, false);
  assert.deepEqual(commands, []);
  assert.equal((await assistant.invoke('start')).ok, true);
  assert.deepEqual(commands, ['start']);
});

for (const action of ['resume', 'stop', 'unresponsive']) {
  test(`a paused player's pending audio start handles ${action} after its command timeout`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const child = worker();
    const turns = () => new Promise(resolve => setImmediate(resolve));
    const publish = state => child.stdout.write(JSON.stringify({ type: 'state', state: { ready: true, ...state } }) + '\n');
    const reply = id => child.stdout.write(JSON.stringify({ id, ok: true }) + '\n');
    let startId;
    let checks = 0;
    child.stdin.on('data', bytes => {
      const { op, id } = JSON.parse(bytes);
      if (op === 'start') {
        startId = id;
        publish({ starting: true, source: 'auto', sourceProcessId: 73 });
      } else if (op === 'get') {
        checks++;
        if (action !== 'unresponsive') reply(id);
      } else if (op === 'stop') {
        publish({ starting: false, running: false });
        reply(startId);
        reply(id);
      }
    });
    const assistant = createAudioAssistant({ executable: 'worker', dataDir: 'isolated', exists: () => true,
      spawnProcess: () => { queueMicrotask(() => publish({})); return child; },
    });
    t.after(() => assistant.dispose());
    const start = assistant.invoke('start');
    await turns();
    t.mock.timers.tick(45000);
    await turns();
    assert.equal(child.stdin.writableEnded, false, 'reaching 45s must allow the worker to answer a liveness query');
    assert.equal(checks, 1);
    t.mock.timers.tick(45000);
    await turns();
    if (action === 'unresponsive') {
      assert.equal((await start).ok, false);
      assert.equal(child.stdin.writableEnded, true);
    } else {
      assert.equal(checks, 2);
      assert.equal(child.stdin.writableEnded, false);
      if (action === 'stop') assert.equal((await assistant.invoke('stop')).ok, true);
      else { publish({ starting: false, running: true }); reply(startId); }
      const result = await start;
      assert.equal(result.ok, true);
      assert.equal(result.state.running, action === 'resume');
    }
  });
}

test('missing audio resources report recovery instructions without launching anything', async () => {
  const assistant = createAudioAssistant({ executable: 'missing.exe', dataDir: 'isolated', exists: () => false });
  const result = await assistant.invoke('get');
  assert.equal(result.ok, false);
  await assistant.dispose();
});

test('closing during component preparation cannot launch an audio process afterward', async () => {
  const prepared = Promise.withResolvers();
  let launches = 0;
  const assistant = createAudioAssistant({ getExecutable: () => prepared.promise, dataDir: 'isolated',
    exists: () => true, spawnProcess: () => { launches++; return worker(); } });
  const request = assistant.invoke('get');
  await assistant.dispose();
  prepared.resolve('verified-worker.exe');
  assert.equal((await request).ok, false);
  assert.equal(launches, 0);
});

test('internal audio source is derived from this Electron instance process IDs, never the player display name', async () => {
  const child = worker();
  const assistant = createAudioAssistant({ executable: 'worker.exe', dataDir: 'isolated', exists: () => true,
    getProcessIds: () => [11, 22],
    spawnProcess: () => {
      queueMicrotask(() => publish({ ready: true, sourceProcessId: 22 }));
      return child;
    },
  });
  function publish(state) { child.stdout.write(JSON.stringify({ type: 'state', state }) + '\n'); }
  child.stdin.on('data', (data) => child.stdout.write(JSON.stringify({ id: JSON.parse(data).id, ok: true }) + '\n'));
  assert.equal((await assistant.invoke('get')).state.internalSource, true);
  publish({ ready: true, sourceProcessId: 33, song: 'LIRA · Test', internalSource: true });
  assert.equal(assistant.getState().internalSource, false);
  publish({ ready: true, source: 'file', sourceProcessId: null });
  assert.equal(assistant.getState().internalSource, false);
  publish({ ready: true, sourceProcessId: 11 });
  assert.equal(assistant.getState().internalSource, true);
  await assistant.dispose();
  assert.equal(assistant.getState().internalSource, false);
});
