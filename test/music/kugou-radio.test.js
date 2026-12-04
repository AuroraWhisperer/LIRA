'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createKugouHome } = require('../../src/music/providers/kugou-home');

function song(id) {
  return { hash: id.toString(16).padStart(32, '0'), songname: `Song ${id}`, author_name: 'Artist' };
}

function fixture(nextBatch) {
  let session = { state: { loggedIn: false }, cookieHeader: '' };
  const calls = [];
  const home = createKugouHome({
    getSession: async () => session,
    fetchImpl: async (url, options) => {
      assert.equal(url.pathname, '/v2/personal_recommend');
      calls.push(JSON.parse(options.body));
      const rows = await nextBatch(calls.length);
      return Response.json({ status: 1, error_code: 0, data: { song_list: rows } });
    },
  });
  return { home, calls, setSession(value) { session = value; } };
}

test('KuGou radio gathers small upstream batches up to the requested track count', async () => {
  const f = fixture(round => Array.from({ length: 5 }, (_, i) => song((round - 1) * 5 + i + 1)));
  const tracks = await f.home.getRadioTracks({ limit: 18 });
  assert.equal(tracks.length, 18);
  assert.equal(new Set(tracks.map(track => track.sourceTrackId)).size, 18);
  assert.equal(f.calls.length, 4);
});

test('KuGou radio removes overlapping songs and stops when a batch adds nothing', async () => {
  const f = fixture(round => (round === 1 ? [1, 2, 3, 4, 5] : [4, 5, 6, 7, 8]).map(song));
  const tracks = await f.home.getRadioTracks({ limit: 20 });
  assert.equal(tracks.length, 8);
  assert.equal(new Set(tracks.map(track => track.sourceTrackId)).size, 8);
  assert.equal(f.calls.length, 3);
});

test('KuGou radio bounds sparse batch reads and stops on an empty upstream response', async () => {
  const sparse = fixture(round => [song(round)]);
  const tracks = await sparse.home.getRadioTracks({ limit: 100 });
  assert.equal(tracks.length, 4);
  assert.equal(sparse.calls.length, 4);

  const empty = fixture(() => []);
  assert.equal((await empty.home.getRadioTracks({ limit: 20 })).length, 0);
  assert.equal(empty.calls.length, 1);
});

test('KuGou radio discards accumulated tracks when the account changes during a later batch', async () => {
  const f = fixture(round => {
    if (round === 2) f.setSession({ state: { loggedIn: true }, cookieHeader: 'userid=37; token=fixture' });
    return Array.from({ length: 5 }, (_, i) => song((round - 1) * 5 + i + 1));
  });
  await assert.rejects(f.home.getRadioTracks({ limit: 20 }), { statusCode: 409 });
  assert.equal(f.calls.length, 2);
});
