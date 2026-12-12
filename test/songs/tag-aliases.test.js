'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { matchesLibraryTag } = require('../../src/music/tag-aliases');

test('library tag matching follows the alias table in one direction only', () => {
  assert.equal(matchesLibraryTag(' ROCK ', 'rock'), true);
  assert.equal(matchesLibraryTag('K-Pop', 'k pop'), true);
  assert.equal(matchesLibraryTag('抒情', '情歌'), true);
  assert.equal(matchesLibraryTag('情歌', '抒情'), false);
  assert.equal(matchesLibraryTag('抒情', '情'), false);
  assert.equal(matchesLibraryTag('', ''), false);
});
