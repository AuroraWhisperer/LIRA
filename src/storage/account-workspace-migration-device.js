'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { isOwnedDirectory } = require('../shared/file-retention');
const { migrateCacheData } = require('./data-directory-migration');
const { renameWithRetry } = require('../shared/atomic-write');

const FORMAT = 'account-workspaces';
const JOURNAL = '.cache-layout-v1.json'; // This exact path is read by both 6.4.3 startup paths.
const PENDING = '.account-workspace-cache-layout-v2.pending';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function ordinaryFile(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('Unsafe device layout journal.');
  return Boolean(stat);
}

function completedV1(bytes) {
  const journal = JSON.parse(bytes);
  return journal.version === 1 && journal.status === 'complete' && Array.isArray(journal.entries);
}

function hasAccountWorkspaceLayout(deviceDataDir) {
  const root = path.resolve(deviceDataDir);
  const file = path.join(root, JOURNAL);
  if (!ordinaryFile(file)) return false;
  const journal = JSON.parse(fs.readFileSync(file));
  if (journal.version === 1) return false;
  const previous = Buffer.from(typeof journal.previousBase64 === 'string' ? journal.previousBase64 : '', 'base64');
  if (journal.version !== 2 || journal.format !== FORMAT || !previous.length || previous.toString('base64') !== journal.previousBase64 ||
    digest(previous) !== journal.previousSha256 || !completedV1(previous)) {
    throw new Error('Damaged account workspace device layout journal.');
  }
  const cache = path.join(root, 'cache');
  if (fs.lstatSync(cache, { throwIfNoEntry: false }) && !isOwnedDirectory(root, cache)) throw new Error('Unsafe device cache directory.');
  return true;
}

// Called under the device singleton lock before reading the account registry.
// 6.4.3 validates this journal before opening Chromium, license state or business DBs.
function prepareAccountWorkspaceDevice({ deviceDataDir }) {
  const root = path.resolve(deviceDataDir);
  if (!isOwnedDirectory(root, root)) throw new Error('Unsafe device data directory.');
  if (hasAccountWorkspaceLayout(root)) return { status: 'already-prepared' };
  const file = path.join(root, JOURNAL);
  // Let the existing reader finish a pending v1 migration, including its original conflict checks.
  migrateCacheData({ dataDir: root });
  const previous = fs.readFileSync(file);
  if (!completedV1(previous)) throw new Error('Legacy cache layout is incomplete.');
  const next = { version: 2, format: FORMAT, previousBase64: previous.toString('base64'), previousSha256: digest(previous) };
  const pending = path.join(root, PENDING);
  ordinaryFile(pending);
  fs.writeFileSync(pending, JSON.stringify(next) + '\n', { mode: 0o600, flush: true });
  renameWithRetry(pending, file);
  return { status: 'prepared' };
}

module.exports = { hasAccountWorkspaceLayout, prepareAccountWorkspaceDevice };
