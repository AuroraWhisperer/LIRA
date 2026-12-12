'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { BilibiliApiClient } = require('../../src/bilibili/danmaku/api-client');

const account = { cookieHeader: 'DedeUserID=9; SESSDATA=session; bili_jct=csrf-token', uid: 9 };

test('sends danmaku with visible mention and Bilibili reply metadata', async (t) => {
  const request = t.mock.method(global, 'fetch', async () => Response.json({ code: 0, data: {} }));
  const client = new BilibiliApiClient('123', account);
  const result = await client.sendDanmaku(123, '随机到这首歌', { uid: '456', name: 'Alice' });
  assert.equal(request.mock.callCount(), 1);
  const [url, options] = request.mock.calls[0].arguments;
  const form = new URLSearchParams(options.body);
  assert.equal(url, 'https://api.live.bilibili.com/msg/send');
  assert.equal(form.get('msg'), '随机到这首歌');
  assert.equal(form.get('reply_mid'), '456');
  assert.equal(form.get('reply_uname'), 'Alice');
  assert.equal(form.get('csrf'), 'csrf-token');
  assert.equal(result.message, '随机到这首歌');
});

for (const [reason, auth, reply] of [
  ['missing login', undefined, undefined],
  ['invalid reply UID', account, { uid: 'not-a-uid', name: 'Alice' }],
]) {
  test(`rejects danmaku with ${reason} before calling Bilibili`, async (t) => {
    const request = t.mock.method(global, 'fetch', () => assert.fail('unexpected send'));
    const client = new BilibiliApiClient('123', auth);
    await assert.rejects(client.sendDanmaku(123, 'hello', reply), { name: 'Error' });
    assert.equal(request.mock.callCount(), 0);
  });
}
