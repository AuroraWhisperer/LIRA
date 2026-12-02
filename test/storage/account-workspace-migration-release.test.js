'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { createScratchDirectory } = require('../helpers/scratch-directory');
const { prepareAccountWorkspaceDevice } = require('../../src/storage/account-workspace-migration-device');

// Executed by Electron from the extracted release. Every Electron/SQLite path is in the fixture.
function electronProbe(currentRepo) {
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const path = require('node:path');
  const { app, dialog, safeStorage } = require('electron');
  const phase = process.argv[2];
  const root = path.join(__dirname, 'data');
  const browserDir = path.join(root, 'browser');
  for (const [name, dir] of Object.entries({ appData: path.join(__dirname, 'appdata'), userData: browserDir,
    sessionData: browserDir, logs: path.join(__dirname, 'logs'), crashDumps: path.join(__dirname, 'crashes') })) {
    fs.mkdirSync(dir, { recursive: true });
    app.setPath(name, dir);
  }
  app.disableHardwareAcceleration();
  if (phase === 'downgrade') {
    // Capture the release's native startup error without blocking unattended tests on a modal.
    dialog.showErrorBox = (_title, message) => fs.writeFileSync(path.join(__dirname, 'diagnostic.txt'), message);
    app.once('ready', () => app.exit(32));
    require(path.join(__dirname, 'src/electron/main'));
    return;
  }
  const source = phase === 'seed' ? __dirname : currentRepo;
  const load = name => require(path.join(source, 'src', name));
  const owner = { origin: 'https://fixture.example', streamerId: 42, accountName: 'fixture' };
  const scope = JSON.stringify([owner.origin, String(owner.streamerId)]);
  const sceneId = '52aa2c3f-2394-4d7f-90dc-726b53f114da';
  const packId = '9e07fa6b-7f33-4aad-9c20-e44fa4cadb5e';
  const url = `/component-web/${packId}/entry.html`;
  const relative = path.join('component-library', packId, 'web', 'entry.html');
  let workspace;
  if (phase !== 'seed') {
    const { accountWorkspace, configureWorkspacePaths, ensureWorkspaceDirectory } = load('electron/account-workspace');
    workspace = accountWorkspace(root, owner);
    configureWorkspacePaths(app, { dataDir: root, browserDir }, phase === 'prepare' ? accountWorkspace(root, null) : workspace);
    ensureWorkspaceDirectory(root, workspace.directory);
  }
  app.whenReady().then(() => {
    const secret = load('ai/secret-codec').createElectronSecretCodec(safeStorage);
    const capabilities = load('scenes/scene-capability-codec').createSceneCapabilityCodec(secret);
    const sources = load('scenes/scene-browser-source-codec').createSceneBrowserSourceCodec(secret);
    if (phase === 'prepare') {
      load('storage/account-workspace-migration').prepareAccountWorkspace({ deviceDataDir: root, workspaceDir: workspace.dataDir,
        ...owner, sceneSecretCodec: secret, webFileReferences: load('server/component-web-references').webFileReferences });
    } else {
      const { createDatabases, closeDatabases } = load('storage/database');
      const db = createDatabases({ dataDir: phase === 'seed' ? root : workspace.dataDir });
      try {
        const scenes = load('storage/scene-store').createSceneStore(db.songDb);
        if (phase === 'seed') {
          const item = { type: 'browser', id: packId, appearance: { config: { url, viewportWidth: 800, viewportHeight: 600 } } };
          const document = sources.encode({ id: sceneId, items: [item] }, scope);
          const issued = capabilities.issue(scope, sceneId, 1);
          scenes.create({ document, scope, capability: issued.capability });
          scenes.bindCanvas(scope, sceneId);
          fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
          fs.writeFileSync(path.join(root, relative), '<p>release fixture</p>');
          fs.writeFileSync(path.join(__dirname, 'original-token'), issued.token);
        } else {
          const record = scenes.get(scope, scenes.getCanvas(scope).outputId);
          assert.equal(capabilities.decode(scope, sceneId, record.capability), fs.readFileSync(path.join(__dirname, 'original-token'), 'utf8'));
          assert.equal(sources.decode(record, scope).document.items[0].appearance.config.url, url);
          assert.equal(fs.readFileSync(path.join(workspace.dataDir, relative), 'utf8'), '<p>release fixture</p>');
        }
      } finally { closeDatabases(db); }
    }
    app.quit();
  }).catch(error => { console.error(error); app.exit(1); });
}

test('the tagged 6.4.3 scene reopens with Windows safeStorage and the same release refuses the upgraded device root', {
  skip: process.platform !== 'win32', timeout: 60000,
}, async t => {
  const repo = path.resolve(__dirname, '../..');
  const dir = createScratchDirectory('account-release-643-', t);
  const root = path.join(dir, 'data');
  const options = { cwd: repo, encoding: 'utf8', windowsHide: true };
  if (spawnSync('git', ['cat-file', '-e', 'v6.4.3^{commit}'], options).status !== 0) return t.skip('Requires the v6.4.3 release tag');
  const archive = path.join(dir, 'release.tar');
  execFileSync('git', ['archive', `--output=${archive}`, 'v6.4.3', 'src', 'public/js', 'package.json'], options);
  execFileSync('tar', ['-xf', archive, '-C', dir], options);
  const probe = path.join(dir, 'probe.cjs');
  fs.writeFileSync(probe, `(${electronProbe})(${JSON.stringify(repo)});`);
  const env = { ...process.env, SONG_PLUGIN_DATA_DIR: root };
  delete env.ELECTRON_RUN_AS_NODE;
  function run(phase, status = 0) {
    const child = spawnSync(require('electron'), [probe, phase], { ...options, cwd: dir, env, timeout: 12000 });
    assert.equal(child.status, status, child.error?.message || child.stderr);
  }
  run('seed');
  const original = path.join(root, 'song-request-data.db');
  const bytes = fs.readFileSync(original);
  prepareAccountWorkspaceDevice({ deviceDataDir: root });
  run('prepare');
  run('open');
  run('downgrade', 1);
  assert.match(fs.readFileSync(path.join(dir, 'diagnostic.txt'), 'utf8'), /Invalid migration journal:.*\.cache-layout-v1\.json/);
  const { createServerRuntime } = require(path.join(dir, 'src/server'));
  const runtime = createServerRuntime({ dataDir: root, host: '127.0.0.1' });
  await assert.rejects(runtime.start({ startPort: 0 }), /Invalid migration journal/);
  assert.deepEqual(fs.readFileSync(original), bytes);
});
