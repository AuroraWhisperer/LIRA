'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const vm = require('node:vm');
const { loadModuleExports } = require('../helpers/frontend-modules');

test('native transport reopens after pause/seek, ignores old packets and disconnects without duplicate output', async () => {
  const { createNativeOutput } = await loadModuleExports(path.resolve('public/js/playback/features/native-output.js'), { setTimeout, clearTimeout });
  const calls = [];
  const audio = new EventTarget();
  Object.assign(audio, { paused: false, ended: false, pause() { this.paused = true; this.dispatchEvent(new Event('pause')); } });
  let node;
  let fault;
  let sequence = 0;
  class Context {
    constructor(options) { calls.push(['context', options]); }
    audioWorklet = { addModule: async () => {} };
    destination = {};
    createMediaElementSource() { return { connect() {}, disconnect() { calls.push(['disconnect']); } }; }
    resume = async () => { calls.push(['resume']); };
    suspend = async () => { calls.push(['suspend']); };
    setSinkId = async id => { calls.push(['sink', id]); };
    close = async () => { calls.push(['close']); };
  }
  class Worklet {
    constructor(_context, _name, options) { node = this; this.options = options; }
    port = { onmessage: null, postMessage: value => calls.push(['route', value]), close() {} };
    connect() {}
    disconnect() {}
  }
  const output = createNativeOutput(audio, { AudioContextClass: Context, WorkletNodeClass: Worklet,
    onFault: error => calls.push(['fault', error]), bridge: {
      onFault(callback) { fault = callback; return () => { fault = null; }; },
      async invoke(request) {
        calls.push([request.op, request.value]);
        if (request.op === 'open' && request.value.deviceId === 'offline') return { ok: false, error: 'offline' };
        return { ok: true, data: request.op === 'open' ? { stream: ++sequence } : [] };
      },
    },
  });
  await output.select('directsound:port');
  assert.equal(calls.find(call => call[0] === 'context')[1].sampleRate, 48000);
  assert.equal(node.options.channelCountMode, 'explicit', 'Web Audio must mix the input before the stereo worklet');
  assert.equal(node.options.channelCount, 2);
  assert.equal(node.options.channelInterpretation ?? 'speakers', 'speakers');
  assert.ok(calls.findIndex(call => call[0] === 'sink' && call[1] === '') <
    calls.findIndex(call => call[0] === 'open'));
  node.port.onmessage({ data: { stream: 1, pcm: new ArrayBuffer(8192) } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.filter(call => call[0] === 'write').length, 1);
  audio.pause();
  assert.equal(calls.at(-1)[0], 'suspend');
  node.port.onmessage({ data: { stream: 1, pcm: new ArrayBuffer(8192) } });
  assert.equal(calls.filter(call => call[0] === 'write').length, 1);
  await output.prepare();
  assert.equal(sequence, 2);
  audio.dispatchEvent(new Event('seeking'));
  assert.equal(output.currentId, '');
  await output.prepare();
  assert.equal(sequence, 3);
  fault({ stream: 1, error: 'stale' });
  assert.equal(calls.filter(call => call[0] === 'fault').length, 0);
  fault({ stream: 3, error: 'device lost' });
  assert.equal(calls.at(-1)[0], 'fault');
  await output.browser('browser-port');
  assert.ok(calls.some(call => call[0] === 'sink' && call[1] === 'browser-port'));
  assert.ok(calls.findLastIndex(call => call[0] === 'suspend') > calls.findLastIndex(call => call[0] === 'resume'));
  audio.paused = false;
  audio.dispatchEvent(new Event('playing'));
  assert.equal(calls.at(-1)[0], 'resume', 'browser playback still uses the media-element graph');
  audio.pause();
  await assert.rejects(output.select('offline'), /offline/);
  assert.equal(calls.at(-1)[0], 'suspend', 'failed validation while already paused must suspend the graph');
  await output.select('waveout:port');
  assert.equal(output.currentId, '', 'validating a saved device must release native output while the song is paused');
  await output.prepare();
  assert.equal(output.currentId, 'waveout:port');
  output.dispose();
  assert.equal(fault, null);
  assert.equal(calls.at(-1)[0], 'close');
});

test('audio worklet duplicates mono and preserves stereo without rendering native output locally', () => {
  let Processor;
  const messages = [];
  vm.runInNewContext(fs.readFileSync(path.resolve('public/js/playback/features/output-worklet.js'), 'utf8'), {
    AudioWorkletProcessor: class { port = { postMessage: data => messages.push(data) }; },
    registerProcessor: (_name, type) => { Processor = type; },
  });
  const processor = new Processor();
  const left = new Float32Array(1024).fill(.25);
  const right = new Float32Array(1024).fill(-.5);
  for (const input of [[left], [left, right]]) {
    const rendered = [new Float32Array(1024), new Float32Array(1024)];
    const expectedRight = input[1] || left;
    processor.port.onmessage({ data: { native: true, stream: 12 } });
    processor.process([input], [rendered]);
    assert.equal(messages.length, 1);
    const packet = messages.pop();
    assert.equal(packet.stream, 12);
    assert.ok(new Float32Array(packet.pcm).every((sample, i) => sample === (i % 2 ? expectedRight[0] : left[0])));
    assert.ok(rendered.every(channel => channel.every(sample => sample === 0)));
    processor.port.onmessage({ data: { native: false, stream: 0 } });
    processor.process([input], [rendered]);
    assert.deepEqual(rendered[0], left);
    assert.deepEqual(rendered[1], expectedRight);
    assert.equal(messages.length, 0);
  }
});

test('pause and disposal during AudioContext resume cancel the pending native open', async () => {
  const { createNativeOutput } = await loadModuleExports(path.resolve('public/js/playback/features/native-output.js'), { setTimeout, clearTimeout });
  for (const cancel of ['pause', 'dispose']) {
    const resumed = Promise.withResolvers();
    const enteredResume = Promise.withResolvers();
    const calls = [];
    const audio = new EventTarget();
    Object.assign(audio, { paused: false, ended: false });
    class Context {
      audioWorklet = { addModule: async () => {} };
      destination = {};
      createMediaElementSource() { return { connect() {}, disconnect() {} }; }
      setSinkId = async () => {};
      resume = async () => { enteredResume.resolve(); await resumed.promise; };
      suspend = async () => {};
      close = async () => {};
    }
    class Worklet {
      port = { postMessage() {}, close() {} };
      connect() {}
      disconnect() {}
    }
    const output = createNativeOutput(audio, { AudioContextClass: Context, WorkletNodeClass: Worklet,
      onFault: assert.fail, bridge: {
        onFault() { return () => {}; },
        async invoke(request) { calls.push(request.op); return { ok: true, data: { stream: 1 } }; },
      },
    });
    const selection = output.select('wasapi:test');
    await enteredResume.promise;
    if (cancel === 'dispose') output.dispose();
    else { audio.paused = true; audio.dispatchEvent(new Event('pause')); }
    resumed.resolve();
    await selection;
    assert.deepEqual(calls, ['stop'], cancel);
    assert.equal(output.currentId, '');
    output.dispose();
  }
});
