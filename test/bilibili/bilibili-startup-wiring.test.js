'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createFixture } = require('../helpers/cloud-sync-controller-fixture');

test('only a completed Bilibili login uploads cloud credentials', async (t) => {
  let result = { cancelled: true, state: { loggedIn: false } };
  const cookie = 'DedeUserID=42; SESSDATA=local; bili_jct=local-csrf';
  const fixture = createFixture({
    bilibiliAuth: {
      login: async () => result,
      getUploadCookie: async () => cookie,
    },
  });
  t.after(() => fixture.controller.dispose());
  const credentialWrites = () => fixture.calls.filter(([op]) => op === 'push-bilibili' || op === 'clear-bilibili');
  await fixture.controller.start();
  await fixture.controller.loginBilibili();
  await fixture.controller.whenIdle();
  assert.equal(credentialWrites().length, 0);

  result = { state: { loggedIn: true } };
  await fixture.controller.loginBilibili();
  await fixture.controller.whenIdle();
  assert.deepEqual(credentialWrites(), [['push-bilibili', cookie]]);
});
