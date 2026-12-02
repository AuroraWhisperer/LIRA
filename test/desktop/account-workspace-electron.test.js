'use strict';

const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { promisify } = require('node:util');
const { createScratchDirectory } = require('../helpers/scratch-directory');

test('changing the desktop account isolates Chromium sessions and preserves the Windows encryption context', {
  skip: process.platform !== 'win32', timeout: 45000,
}, async t => {
  const root = createScratchDirectory('account-session-', t);
  const probe = path.join(root, 'probe.cjs');
  fs.writeFileSync(probe, `
    const { app, session, safeStorage } = require('electron');
    const fs = require('node:fs');
    const path = require('node:path');
    const { accountWorkspace, configureWorkspacePaths, workspacePartition } = require(${JSON.stringify(require.resolve('../../src/electron/account-workspace'))});
    const root = __dirname;
    const encrypted = path.join(root, 'sample.bin');
    const [id, action] = process.argv.slice(2);
    const profile = accountWorkspace(root, id === 'guest' ? null : {origin:'https://example.test', streamerId:id});
    app.setPath('appData', root);
    configureWorkspacePaths(app, {dataDir:root,browserDir:path.join(root,'browser')}, profile);
    app.disableHardwareAcceleration();
    app.whenReady().then(async () => {
      const stores = ['desktop', 'bilibili'].map(name => session.fromPartition(workspacePartition(name)));
      const url = 'https://session.example.invalid';
      const saved = [];
      for (const store of stores) {
        saved.push((await store.cookies.get({url, name:'fixture'}))[0]?.value ?? null);
        if (action === 'write') {
          await store.cookies.set({url, name:'fixture', value:id, expirationDate: Date.now()/1000+86400});
          await store.cookies.flushStore();
        }
      }
      if (!fs.existsSync(encrypted)) fs.writeFileSync(encrypted, safeStorage.encryptString('fixture-key'));
      const key = safeStorage.decryptString(fs.readFileSync(encrypted));
      fs.writeFileSync(path.join(root, 'result.json'), JSON.stringify({saved,key}));
      app.quit();
    }).catch(err => {console.error(err); app.exit(1);});
  `);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  async function launch(user, action) {
    await promisify(execFile)(require('electron'), [probe, user, action], {
      env, windowsHide: true, timeout: 10000,
    });
    return JSON.parse(fs.readFileSync(path.join(root, 'result.json'), 'utf8'));
  }
  assert.deepEqual((await launch('first', 'write')).saved, [null, null]);
  assert.deepEqual(await launch('second', 'write'), { saved: [null, null], key: 'fixture-key' });
  assert.deepEqual((await launch('guest', 'read')).saved, [null, null]);
  assert.deepEqual((await launch('first', 'read')).saved, ['first', 'first']);
});
