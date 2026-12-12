'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { isBilibiliCommandText } = require('../../src/bilibili/danmaku/command-text');

test('danmaku filtering recognizes daily bot commands, song requests and cancellations', () => {
  assert.equal(isBilibiliCommandText('签到'), true);
  assert.equal(isBilibiliCommandText('抽籤'), true);
  assert.equal(isBilibiliCommandText('點歌 晴天'), true);
  assert.equal(isBilibiliCommandText('取消點歌'), true);
  assert.equal(isBilibiliCommandText('帮我抽签'), false);
});
