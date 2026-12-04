'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createExternalClientLyricResolver } = require('../../src/music/external-client-lyrics');

for (const platform of ['qq', 'netease']) {
  test(`${platform} external lyrics never search or fetch a different provider`, async () => {
    const calls = [];
    const resolver = createExternalClientLyricResolver({
      platform, getRegistry: () => ({}), catalogService: {
        async searchMusicTracks(_registry, input) {
          calls.push(input.platform);
          return { tracks: [
            { source: platform === 'qq' ? 'netease' : 'qq', title: 'Song', artists: ['Artist'] },
            { source: platform, sourceTrackId: '123', title: 'Song', artists: ['Artist'], durationMs: 120000 },
          ] };
        },
      },
      lyricsService: {
        async getMusicTrackLyrics(_registry, { track }) {
          calls.push(track.source);
          return { source: platform, lines: [{ startMs: 0, text: 'Synthetic lyric' }] };
        },
      },
    });
    assert.equal((await resolver({ title: 'Song', artists: ['Artist'] })).source, platform);
    assert.deepEqual(calls, [platform, platform]);
  });
}

test('verified NetEase ID avoids search and an empty result cannot borrow another version', async () => {
  let fetched;
  const resolver = createExternalClientLyricResolver({ platform: 'netease', getRegistry: () => ({}), catalogService: {
    searchMusicTracks: () => assert.fail('exact client ID must avoid fuzzy lookup'),
  },
  lyricsService: {
    async getMusicTrackLyrics(_registry, { track }) { fetched = track; return { source: 'netease', lines: [] }; },
  } });
  assert.equal(await resolver({ sourceTrackId: '123', title: 'Song', artists: ['Artist'] }), null);
  assert.equal(fetched.sourceTrackId, '123');
  assert.equal(fetched.source, 'netease');
});

test('QQ current numeric identity bypasses search even when there are no lyrics', async () => {
  let fetched;
  const resolver = createExternalClientLyricResolver({ platform: 'qq', getRegistry: () => ({}),
    catalogService: { searchMusicTracks: () => assert.fail('do not guess another recording') },
    lyricsService: { async getMusicTrackLyrics(_registry, { track }) {
      fetched = track;
      return { source: 'qq', lines: [] };
    } },
  });
  assert.equal(await resolver({ sourceSongId: 123, title: 'Song', artists: ['Artist'] }), null);
  assert.equal(fetched.sourceSongId, 123);
  assert.equal(fetched.sourceTrackId, '123');
});

test('a matched external instrumental retains its artwork without another lookup', async () => {
  let searches = 0;
  let lyricRequests = 0;
  const resolver = createExternalClientLyricResolver({ platform: 'qq', getRegistry: () => ({}), catalogService: {
    async searchMusicTracks() {
      searches++;
      return { tracks: [{ source: 'qq', sourceTrackId: 'instrumental', title: 'Instrumental', artists: ['Artist'],
        coverUrl: 'https://example.test/instrumental.jpg' }] };
    },
  },
  lyricsService: {
    async getMusicTrackLyrics() { lyricRequests++; return { source: 'qq', lines: [] }; },
  } });
  const result = await resolver({ title: 'Instrumental', artists: ['Artist'] });
  assert.equal(result.coverUrl, 'https://example.test/instrumental.jpg');
  assert.deepEqual(result.lines, []);
  assert.equal(searches, 1);
  assert.equal(lyricRequests, 1);
});

test('a provider failure is reported instead of fetching another platform', async () => {
  const resolver = createExternalClientLyricResolver({ platform: 'qq', getRegistry: () => ({}), catalogService: {
    async searchMusicTracks(_registry, { platform }) { assert.equal(platform, 'qq'); throw new Error('QQ unavailable'); },
  },
  lyricsService: {
    getMusicTrackLyrics: () => assert.fail('must not fetch after failed identity lookup'),
  } });
  await assert.rejects(resolver({ title: 'Song' }), /QQ unavailable/);
});

test('known artists and duration reject a different singer or recording of the same title', async () => {
  let candidates = [{ source: 'qq', title: 'Song', artists: ['Wrong Artist'], durationMs: 120000 }];
  const resolver = createExternalClientLyricResolver({ platform: 'qq', getRegistry: () => ({}), catalogService: {
    searchMusicTracks: async () => ({ tracks: candidates }),
  },
  lyricsService: {
    getMusicTrackLyrics: () => assert.fail('a different recording must not be used'),
  } });
  assert.equal(await resolver({ title: 'Song', artists: ['Artist'], durationMs: 120000 }), null);
  candidates = [{ source: 'qq', title: 'Song', artists: ['Artist'], durationMs: 180000 }];
  assert.equal(await resolver({ title: 'Song', artists: ['Artist'], durationMs: 120000 }), null);
});

test('an exact live duet is retained and uses the closest matching duration', async () => {
  let fetched;
  const resolver = createExternalClientLyricResolver({ platform: 'qq', getRegistry: () => ({}), catalogService: {
    searchMusicTracks: async () => ({ tracks: [
      { source: 'qq', sourceTrackId: 'farther', title: 'Song (Live)', artists: ['First', 'Second'], durationMs: 124000 },
      { source: 'qq', sourceTrackId: 'exact', title: 'Song (Live)', artists: ['Second', 'First'], durationMs: 120000 },
    ] }),
  },
  lyricsService: {
    async getMusicTrackLyrics(_registry, { track }) {
      fetched = track;
      return { source: 'qq', lines: [{ startMs: 0, text: 'Live duet lyric' }] };
    },
  } });
  assert.ok(await resolver({ title: 'Song (Live)', artists: ['first / second'], durationMs: 120000 }));
  assert.equal(fetched.sourceTrackId, 'exact');
});

for (const change of ['song', 'registry']) {
  test(`prepared external searches cannot be reused after a ${change} change`, async () => {
    let registry = {};
    let searches = 0;
    let fetched;
    const resolver = createExternalClientLyricResolver({ platform: 'qq', getRegistry: () => registry,
      catalogService: { async searchMusicTracks(_registry, { keyword }) {
        const title = keyword.split(' ')[0];
        return { tracks: [{ source: 'qq', sourceTrackId: String(++searches), title, artists: ['Artist'] }] };
      } },
      lyricsService: { async getMusicTrackLyrics(_registry, { track }) {
        fetched = track.sourceTrackId;
        return { source: 'qq', lines: [{ startMs: 0, text: 'Current lyric' }] };
      } },
    });
    const prepared = resolver.prepare({ title: 'Song', artists: ['Artist'] });
    if (change === 'registry') registry = {};
    await resolver({ title: change === 'song' ? 'Next' : 'Song', artists: ['Artist'] }, prepared);
    assert.equal(searches, 2);
    assert.equal(fetched, '2');
  });
}
