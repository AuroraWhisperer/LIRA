'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { workspaceIdentity } = require('../shared/account-scope');

let partitionPrefix = '';

function accountWorkspace(deviceDataDir, owner) {
  const name = owner ? workspaceIdentity(owner.origin, owner.streamerId).directoryKey : 'signed-out';
  const root = path.resolve(deviceDataDir);
  const directory = path.join(root, 'account-workspaces', name);
  return { directory, dataDir: path.join(directory, 'data'), logDir: path.join(directory, 'logs') };
}

// The installer and all accounts use one device lock. Only the private subtree varies.
function ensureWorkspaceDirectory(deviceDataDir, target) {
  const root = path.resolve(deviceDataDir);
  const relative = path.relative(root, target);
  const segments = relative.split(path.sep);
  if (segments[0] !== 'account-workspaces' || segments.includes('..') || path.isAbsolute(relative)) {
    throw new Error('账号资料路径超出本机工作区。');
  }
  let directory = root;
  for (const segment of segments) {
    directory = path.join(directory, segment);
    try { fs.mkdirSync(directory); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('账号资料路径需要使用本机普通目录。');
  }
}

function workspaceMatchesOwner(workspace, deviceDataDir, owner) {
  return Boolean(workspace && owner && workspace.directory === accountWorkspace(deviceDataDir, owner).directory);
}

function configureWorkspacePaths(app, devicePaths, workspace) {
  ensureWorkspaceDirectory(devicePaths.dataDir, workspace.dataDir);
  ensureWorkspaceDirectory(devicePaths.dataDir, workspace.logDir);
  fs.mkdirSync(devicePaths.browserDir, { recursive: true });
  // Electron 43 reads the Windows safeStorage Local State from sessionData. Keep
  // that path stable and select explicit persistent partitions for private windows.
  app.setPath('userData', devicePaths.browserDir);
  app.setPath('sessionData', devicePaths.browserDir);
  app.setPath('logs', workspace.logDir);
  app.setPath('crashDumps', path.join(workspace.directory, 'Crashpad'));
  partitionPrefix = `lira-${path.basename(workspace.directory)}-`;
}

function workspacePartition(service) {
  return `persist:${partitionPrefix}${service}`;
}

module.exports = { accountWorkspace, configureWorkspacePaths, ensureWorkspaceDirectory, workspaceMatchesOwner, workspacePartition };
