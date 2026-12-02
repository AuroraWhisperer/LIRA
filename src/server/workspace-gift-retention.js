'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { isOwnedDirectory } = require('../shared/file-retention');
const { resolveDataPaths } = require('../shared/data-paths');
const { atomicWrite } = require('../shared/atomic-write');

const MANIFEST = '.public-gift-images-v1.json';
const IMAGE = /^(?:[1-9]\d{0,19}-[a-f0-9]{16}|source-[a-f0-9]{64})\.(?:gif|jpe?g|png|webp)$/;
const PREFIX = '/overtime-gift-images/';

// Only public cache filenames cross the workspace boundary. No account database
// or private material needs to be opened by another account's cache maintenance.
function createWorkspaceGiftRetention(deviceRoot, dataDir, visitActive) {
  if (path.resolve(deviceRoot) === path.resolve(dataDir)) return { open() {}, close() {}, visit: visitActive };
  const workspaces = path.join(deviceRoot, 'account-workspaces');
  const current = path.dirname(dataDir);
  const currentId = path.basename(current);
  const manifest = path.join(current, MANIFEST);
  const legacy = path.join(workspaces, '.legacy-public-gift-images-v1.json');
  let opened = false;

  function check(directory) {
    if (!isOwnedDirectory(deviceRoot, directory)) throw Error('Public gift references unavailable');
  }
  function read(file) {
    check(path.dirname(file));
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1) throw Error('Invalid public gift reference file');
    const names = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(names) || !names.every(name => typeof name === 'string' && IMAGE.test(name)))
      throw new SyntaxError('Invalid public gift references');
    return names;
  }
  function open() {
    if (currentId === 'signed-out') return;
    check(current);
    if (path.dirname(current) !== workspaces || !/^[a-f0-9]{64}$/.test(currentId)) throw Error('Invalid account workspace');
    // A crash after any subsequent edit leaves an unknown reference set. Other
    // accounts then skip eviction until this owner next closes cleanly.
    fs.rmSync(manifest, { force: true });
    opened = true;
    if (!fs.existsSync(path.join(deviceRoot, 'song-request-data.db'))) return;
    try { read(legacy); return; } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) return;
    }
    const cache = resolveDataPaths(deviceRoot).giftImagesDir;
    if (fs.existsSync(cache)) check(cache);
    const names = fs.existsSync(cache) ? fs.readdirSync(cache).filter(name => IMAGE.test(name)) : [];
    atomicWrite(workspaces, path.basename(legacy), JSON.stringify(names));
  }
  function close() {
    if (!opened) return;
    const names = new Set();
    function collect(value) {
      if (typeof value === 'string') {
        for (const [, name] of value.matchAll(/\/overtime-gift-images\/([A-Za-z0-9._-]+)/g)) {
          if (IMAGE.test(name)) names.add(name);
        }
      } else if (value && typeof value === 'object') Object.values(value).forEach(collect);
    }
    visitActive(collect);
    check(current);
    atomicWrite(current, MANIFEST, JSON.stringify([...names]));
    opened = false;
  }
  function visit(visitValue) {
    if (!opened) throw Error('Workspace public gift references unavailable');
    visitActive(visitValue);
    const visitFile = file => read(file).forEach(name => visitValue(PREFIX + name));
    if (fs.existsSync(path.join(deviceRoot, 'song-request-data.db'))) visitFile(legacy);
    check(workspaces);
    for (const name of fs.readdirSync(workspaces)) {
      if (name !== currentId && /^[a-f0-9]{64}$/.test(name)) visitFile(path.join(workspaces, name, MANIFEST));
    }
  }
  return { open, close, visit };
}

module.exports = { createWorkspaceGiftRetention };
