'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { registerAudioAssistantIpc, validConfiguration } = require('../../src/electron/ipc/audio-assistant-ipc');

test('audio configuration rejects unknown fields, invalid types and out-of-range values', () => {
  for (const value of [null, [], {}, { strength: 101 }, { volume: '70' }, { volume: -1 }, { volume: 201 }, { semitones: 1.2 },
    { speedPercent: 49 }, { original: 1 }, { source: 'pid:-1' }, { command: 'exec' }, { outputId: '\0' }]) {
    assert.equal(validConfiguration(value), false, JSON.stringify(value));
  }
  assert.equal(validConfiguration({ strength: -100, volume: 0, semitones: 12, speedPercent: 200, original: false, source: 'file', cableId: '', outputId: '' }), true);
  assert.equal(validConfiguration({ volume: 200 }), true);
});

test('device capture configuration accepts bounded channels and rejects arbitrary source or device payloads', () => {
  for (const value of [
    { source: 'input', inputId: '', inputChannels: 'auto', inputMusic: false },
    { source: 'loopback', loopbackId: '{endpoint}', inputChannels: 'stereo:2' },
    { inputChannels: 'mono:127' },
  ]) assert.equal(validConfiguration(value), true);
  for (const value of [
    { source: 'asio' }, { inputChannels: 'mono:-1' }, { inputChannels: 'stereo:128' },
    { inputChannels: 'stereo:01' }, { inputChannels: 'auto\n' }, { inputChannels: 2 },
    { inputMusic: 'true' }, { inputId: '\0device' }, { loopbackId: 'a'.repeat(1025) },
  ]) assert.equal(validConfiguration(value), false, JSON.stringify(value));
});

test('audio IPC is restricted to the authorized main frame and selected local audio paths', async () => {
  const handlers = new Map();
  const calls = [];
  const frame = { url: 'http://127.0.0.1:3456/admin?desktop=1' };
  const webContents = { mainFrame: frame };
  const event = { sender: webContents, senderFrame: frame };
  const dispose = registerAudioAssistantIpc({
    ipcMain: { handle: (name, callback) => handlers.set(name, callback), removeHandler: (name) => handlers.delete(name) },
    assistant: { invoke: async (...args) => { calls.push(args); return { ok: true }; } },
    component: { getState: () => ({ status: 'idle' }), retry: async () => calls.push(['component:retry']) },
    getMainWindow: () => ({ isDestroyed: () => false, webContents }),
    getDesktopBaseUrl: () => 'http://127.0.0.1:3456',
    isPathAllowedForLocalMedia: (value) => value === 'selected.wav',
    shell: { openExternal: async (url) => calls.push(['external', url]) },
  });
  const invoke = handlers.get('audio-assistant:invoke');
  // The shared source matrix is owned by legacy-ipc-source.test.js.
  assert.equal((await invoke({ ...event, senderFrame: { ...frame } }, { op: 'get' })).error, 'IPC_SOURCE_INVALID');
  assert.equal((await invoke(event, { op: 'file', value: 'private.txt' })).ok, false);
  for (const request of [{ op: 'start', value: 1 }, { op: 'close' }, { op: 'get', command: 'arbitrary' }, { op: 'configure', value: { volume: 201 } },
    { op: 'playerSpeed', value: { sessionId: 'a'.repeat(32), percent: 150 } }])
    assert.equal((await invoke(event, request)).ok, false);
  assert.equal(calls.length, 0);
  await invoke(event, { op: 'file', value: 'selected.wav' });
  await invoke(event, { op: 'configure', value: { volume: 200, speedPercent: 150 } });
  await invoke(event, { op: 'mixer' });
  assert.deepEqual(calls, [['file', 'selected.wav'], ['configure', { volume: 200, speedPercent: 100 }], ['external', 'ms-settings:apps-volume']]);
  const retry = handlers.get('audio-component:retry');
  assert.equal((await retry(event, { url: 'https://untrusted.example/component.zip' })).error, 'IPC_ARGUMENTS_INVALID');
  assert.equal((await retry({ ...event, senderFrame: { ...frame } })).error, 'IPC_SOURCE_INVALID');
  assert.equal((await handlers.get('audio-component:get-state')(event)).status, 'idle');
  await retry(event);
  assert.deepEqual(calls.at(-1), ['component:retry']);
  dispose();
  assert.equal(handlers.size, 0);
});
