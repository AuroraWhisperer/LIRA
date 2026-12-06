'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { loadModuleExports } = require('../helpers/frontend-modules');

async function fixture() {
  const { bindAudioAssistantTrackGuard } = await loadModuleExports(path.resolve('public/js/playback/features/audio-assistant-track-guard.js'));
  const listeners = new Map();
  const audio = {
    playbackRate: 1.25, preservesPitch: false,
    addEventListener: (event, listener) => listeners.set(event, listener),
    removeEventListener: (event) => listeners.delete(event),
  };
  let trackKey = 'qq:first';
  let receive;
  let stops = 0;
  const dispose = bindAudioAssistantTrackGuard({
    audio, getTrackKey: () => trackKey,
    bridge: {
      onState(callback) { receive = callback; return () => { receive = null; }; },
      async invoke(request) { assert.deepEqual(JSON.parse(JSON.stringify(request)), { op: 'stop' }); stops++; return { ok: true }; },
    },
  });
  return {
    audio, listeners, dispose, get stops() { return stops; },
    receive: (state) => receive({ ready: true, running: true, internalSource: true, settings: { speedPercent: 150 }, ...state }),
    changeTrack(value) { trackKey = value; listeners.get('loadstart')?.(); },
    hasSubscription: () => receive !== null,
  };
}

test('legacy assistant settings leave playback rate and pitch preservation under player control', async () => {
  const f = await fixture();
  f.receive({});
  assert.equal(f.audio.playbackRate, 1.25);
  f.audio.playbackRate = 0.75;
  for (const state of [{ original: true }, { settings: { speedPercent: 50 } }, { running: false }, { ready: false }]) {
    f.receive(state);
    assert.equal(f.audio.playbackRate, 0.75);
  }
  f.receive({});
  f.dispose();
  assert.equal(f.audio.playbackRate, 0.75);
  assert.equal(f.audio.preservesPitch, false);
  assert.equal(f.listeners.size, 0);
  assert.equal(f.hasSubscription(), false);
});

test('changing the built-in track stops its active assistant session once and ignores stale states', async () => {
  const f = await fixture();
  f.receive({ revision: 1, internalSource: false });
  f.changeTrack('qq:second');
  assert.equal(f.stops, 0, 'A built-in track change must not stop an external session');
  f.receive({ revision: 2 });
  f.changeTrack('qq:second');
  assert.equal(f.stops, 0, 'Reloading the same track is not a song change');
  f.changeTrack('netease:second');
  assert.equal(f.stops, 1);
  f.receive({ revision: 3 });
  f.changeTrack('local:third');
  assert.equal(f.stops, 1);
  f.receive({ revision: 4, running: false });
  f.receive({ revision: 3 });
  f.changeTrack('local:fourth');
  assert.equal(f.stops, 1);
  f.receive({ revision: 5 });
  f.changeTrack('local:fifth');
  assert.equal(f.stops, 2, 'A new processing session follows its own track');
  f.dispose();
});
