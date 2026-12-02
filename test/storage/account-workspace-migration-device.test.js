'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { createScratchDirectory } = require('../helpers/scratch-directory');
const { migrateCacheData } = require('../../src/storage/data-directory-migration');
const { prepareAccountWorkspaceDevice } = require('../../src/storage/account-workspace-migration-device');

test('a device upgrade resumes before or after publishing the gate and preserves the exact v1 recovery journal', t => {
  const root = createScratchDirectory('account-device-gate-', t);
  const journal = path.join(root, '.cache-layout-v1.json');
  const original = Buffer.from('{ "entries" : [], "status": "complete", "version": 1 }\r\n');
  fs.writeFileSync(journal, original);
  // Terminate the writer at the publication boundary, with no JS finally block.
  function interrupt(phase) {
    const script = `const fs = require('node:fs'), rename = fs.renameSync;
      const [modulePath, root, journal, phase] = process.argv.slice(1);
      fs.renameSync = (from,to) => {
        if (to !== journal) return rename(from,to);
        if (phase === 'after') rename(from,to);
        process.exit(71);
      };
      require(modulePath).prepareAccountWorkspaceDevice({ deviceDataDir: root });`;
    const child = spawnSync(process.execPath, ['-e', script, require.resolve('../../src/storage/account-workspace-migration-device'),
      root, journal, phase], { encoding: 'utf8', windowsHide: true });
    assert.equal(child.status, 71, child.stderr);
  }
  interrupt('before');
  assert.deepEqual(fs.readFileSync(journal), original);
  assert.equal(migrateCacheData({ dataDir: root }).status, 'already-current');
  interrupt('after');
  assert.throws(() => migrateCacheData({ dataDir: root }), /Invalid migration journal/);
  assert.equal(prepareAccountWorkspaceDevice({ deviceDataDir: root }).status, 'already-prepared');
  const envelope = JSON.parse(fs.readFileSync(journal));
  const previous = Buffer.from(envelope.previousBase64, 'base64');
  assert.deepEqual(previous, original);
  assert.equal(createHash('sha256').update(previous).digest('hex'), envelope.previousSha256);

  // Restore ONLY an isolated single-account fixture, leaving the active root fenced.
  const rollback = createScratchDirectory('account-device-rollback-', t);
  fs.writeFileSync(path.join(rollback, '.cache-layout-v1.json'), previous);
  assert.equal(migrateCacheData({ dataDir: rollback }).status, 'already-current');
  assert.throws(() => migrateCacheData({ dataDir: root }), /Invalid migration journal/);
  fs.writeFileSync(journal, JSON.stringify({ ...envelope, previousSha256: 'damaged' }));
  assert.throws(() => prepareAccountWorkspaceDevice({ deviceDataDir: root }), /Damaged/);
  assert.throws(() => migrateCacheData({ dataDir: root }), /Invalid migration journal/);
});

test('an interrupted v1 cache move finishes under its original rules before the downgrade fence is enabled', t => {
  const root = createScratchDirectory('account-device-layout-', t);
  const previous = path.join(root, 'music-api-cache');
  fs.mkdirSync(previous);
  fs.writeFileSync(path.join(previous, 'sample'), 'kept');
  const journal = path.join(root, '.cache-layout-v1.json');
  fs.writeFileSync(journal, JSON.stringify({ version: 1, status: 'pending', entries: ['music-api-cache'] }));
  assert.equal(prepareAccountWorkspaceDevice({ deviceDataDir: root }).status, 'prepared');
  assert.equal(fs.readFileSync(path.join(root, 'cache', 'music-api-cache', 'sample'), 'utf8'), 'kept');
  assert.throws(() => migrateCacheData({ dataDir: root }), /Invalid migration journal/);
});
