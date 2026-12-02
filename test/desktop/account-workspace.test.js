'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { accountWorkspace, workspaceMatchesOwner } = require('../../src/electron/account-workspace');
const { workspacePort, checkWorkspacePort } = require('../../src/electron/account-workspace-ports');
const { createScratchDirectory } = require('../helpers/scratch-directory');
const { listenHttpServer } = require('../helpers/transport-fixtures');
const { createWorkspaceGiftRetention } = require('../../src/server/workspace-gift-retention');

test('old browser-source URLs are reserved for the proven legacy owner even if a different account logs in first', async t => {
  const root = createScratchDirectory('account-ports-', t);
  const a = { origin: 'https://one.example.test', streamerId: '123' };
  const b = { origin: 'https://two.example.test', streamerId: '123' };
  const attempts = [];
  const busy = Object.assign(new Error(), { cause: { code: 'EADDRINUSE' } });
  const first = await workspacePort(root, b, { probe: async port => {
    attempts.push(port);
    if (attempts.length === 1) throw busy;
  } });
  assert.equal(attempts.length, 2);
  assert.equal(first, attempts[1]);
  assert.notEqual(first, 3000);
  await assert.rejects(workspacePort(root, a, { legacyOwner: a, probe: async () => { throw busy; } }));
  assert.equal(await workspacePort(root, a, { legacyOwner: a, probe: async () => {} }), 3000);
  await assert.rejects(workspacePort(root, b, { checkAssigned: true, probe: async () => { throw busy; } }));
  assert.equal(await workspacePort(root, b), first);
  assert.equal(await workspacePort(root, null), 0);
  const active = accountWorkspace(root, a);
  assert.equal(workspaceMatchesOwner(active, root, b), false);
  assert.equal(workspaceMatchesOwner(active, root, null), false);
  assert.equal(workspaceMatchesOwner(active, root, { ...a, streamerId: 123 }), true);
});

test('preparing a switch refuses a busy local origin without touching its listener', async t => {
  const { origin } = await listenHttpServer(t, { getPhase: () => 'starting' });
  await assert.rejects(checkWorkspacePort(Number(new URL(origin).port)), { code: 'WORKSPACE_PORT_UNAVAILABLE' });
  assert.equal((await fetch(`${origin}/api/health`)).status, 200);
});

test('losing the desktop license closes direct reads of private uploads as well as API access', async t => {
  let authorized = true;
  const { origin } = await listenHttpServer(t, { dataDir: path.join(createScratchDirectory('private-uploads-', t), 'data'),
    isLicenseAuthorized: () => authorized, getSettings: () => ({}) });
  const url = `${origin}/opening-media/fixture.mp3`;
  assert.notEqual((await fetch(url)).status, 423);
  authorized = false;
  assert.equal((await fetch(url)).status, 423);
});

test('shared image eviction retains inactive and legacy references and defers after an unclean shutdown', t => {
  const root = createScratchDirectory('account-gift-images-', t);
  const cached = path.join(root, 'cache', 'overtime-gift-images');
  fs.mkdirSync(cached, { recursive: true });
  const original = '1-1234567890abcdef.webp';
  const newer = '2-1234567890abcdef.png';
  fs.writeFileSync(path.join(root, 'song-request-data.db'), '');
  fs.writeFileSync(path.join(cached, original), '');
  function make(id, refs) {
    const { dataDir } = accountWorkspace(root, { origin: 'https://example.test', streamerId: id });
    fs.mkdirSync(dataDir, { recursive: true });
    return createWorkspaceGiftRetention(root, dataDir, visit => refs.forEach(visit));
  }
  const prefix = '/overtime-gift-images/';
  const a = make(1, [{ artwork: prefix + newer, title: 'private scene name' }]);
  a.open();
  a.close();
  const b = make(2, []);
  fs.writeFileSync(path.join(root, 'account-workspaces', '.legacy-public-gift-images-v1.json'), '[');
  b.open();
  const publicNames = [];
  b.visit(value => publicNames.push(value));
  assert.deepEqual(publicNames.sort(), [prefix + original, prefix + newer]);
  b.close();
  a.open();
  // Simulate termination with outstanding private edits, then start B again.
  b.open();
  assert.throws(() => b.visit(() => {}));
});
