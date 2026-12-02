'use strict';

const { MAX_LIBRARY_SONGS } = require('../shared/cloud-song-snapshot');
const NUMBERED_SONG_PREFIX = '数字点歌';

function parseSongNumber(text) {
  const digits = text.slice(NUMBERED_SONG_PREFIX.length).trim();
  if (!/^[0-9]{1,4}$/.test(digits)) return 0;
  const number = Number(digits);
  return number <= MAX_LIBRARY_SONGS ? number : 0;
}

// Entries stay in expiration order. A full window suppresses new hints
// without evicting another viewer's active minute or touching queue cooldowns.
function createNumberRangeReplyLimiter() {
  const deadlines = new Map();
  return (scope, roomId, uid) => {
    const now = Date.now();
    for (const [key, until] of deadlines) {
      if (until > now) break;
      deadlines.delete(key);
    }
    const key = JSON.stringify([scope, roomId, uid]);
    if (deadlines.has(key) || deadlines.size >= 1024) return false;
    deadlines.set(key, now + 60_000);
    return true;
  };
}

module.exports = { NUMBERED_SONG_PREFIX, parseSongNumber, createNumberRangeReplyLimiter };
