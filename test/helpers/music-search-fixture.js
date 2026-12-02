'use strict';

function emptyMusicSearchResult(url) {
  if (url.hostname === 'c.y.qq.com') return { code: 0, data: { song: { list: [] } } };
  if (url.hostname === 'music.163.com') return { code: 200, result: { songCount: 0 } };
  throw new Error(`Unexpected music search host: ${url.hostname}`);
}

module.exports = { emptyMusicSearchResult };
