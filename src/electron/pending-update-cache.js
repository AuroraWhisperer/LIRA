'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { isOwnedDirectory } = require('../shared/file-retention');

function regularFile(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  return stat?.isFile() && stat.nlink === 1 ? stat : null;
}

function unchanged(file, before) {
  const after = regularFile(file);
  return after && ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].every(key => after[key] === before[key]);
}

// A manual upgrade can leave the last download behind. Never empty the updater's directory.
async function pruneObsoletePendingUpdate(updatesDir, currentVersion) {
  const root = path.dirname(updatesDir);
  const pending = path.join(updatesDir, 'lira-updater', 'pending');
  if (!isOwnedDirectory(root, pending)) return;
  const info = path.join(pending, 'update-info.json');
  const record = regularFile(info);
  if (!record || record.size > 4096) return;
  const { fileName, sha512 } = JSON.parse(fs.readFileSync(info, 'utf8'));
  const match = typeof fileName === 'string' && /^lira-setup-(\d+\.\d+\.\d+)\.exe$/.exec(fileName);
  if (!match || currentVersion.compare(match[1]) <= 0 || typeof sha512 !== 'string' || sha512.length !== 88) return;

  const installer = path.join(pending, fileName);
  const blockmap = path.join(pending, 'current.blockmap');
  const pkg = regularFile(installer);
  const map = regularFile(blockmap);
  const expected = [fileName, 'update-info.json'];
  if (map) expected.push('current.blockmap');
  const hasOtherFiles = () => fs.readdirSync(pending).some(name => !expected.includes(name));
  if (!pkg || hasOtherFiles()) return;

  const hash = createHash('sha512');
  for await (const chunk of fs.createReadStream(installer, { highWaterMark: 256 * 1024 })) hash.update(chunk);
  if (hash.digest('base64') !== sha512 || !isOwnedDirectory(root, pending) || hasOtherFiles()
    || !unchanged(info, record) || !unchanged(installer, pkg) || (map && !unchanged(blockmap, map))) return;

  // If the installer is still in use, leave its metadata intact for the next launch.
  fs.unlinkSync(installer);
  if (map) fs.unlinkSync(blockmap);
  fs.unlinkSync(info);
}

module.exports = { pruneObsoletePendingUpdate };
