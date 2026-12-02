'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { atomicWrite, renameWithRetry } = require('../shared/atomic-write');
const { isOwnedDirectory } = require('../shared/file-retention');
const { createSceneBrowserSourceCodec } = require('../scenes/scene-browser-source-codec');
const { createSceneStore } = require('./scene-store');
const { readPublicSettings } = require('./settings-store');
const { createComponentStyleIndex } = require('./component-style-index');
const { installedPackage, packageBytes } = require('./component-style-package');
const { collectStyleReferences, retainedPackageIds, visiblePackage } = require('./component-style-references');

// Package roots admit only package.json, content-addressed media and web/. Earlier
// repairs staged UUID.tmp at this level. Staging now belongs to the library root.
const REPAIR_TEMP = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.tmp$/;
function packageTemps(directory) {
  return fs.readdirSync(directory).filter(name => REPAIR_TEMP.test(name)).map(name => {
    const file = path.join(directory, name);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unsafe package repair temporary file.');
    return { file, bytes: stat.size };
  });
}

function retainedPackages(songFile, packages, sceneSecretCodec) {
  const stat = fs.lstatSync(songFile);
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unsafe workspace song database.');
  const db = new DatabaseSync(songFile, { readOnly: true });
  try {
    const references = new Set();
    const visit = value => collectStyleReferences(value, references);
    const browser = createSceneBrowserSourceCodec(sceneSecretCodec);
    createSceneStore(db).visitDocuments((document, scope) => visit(browser.decodeDocument(document, scope)));
    visit(readPublicSettings(db));
    for (const { config_json } of db.prepare('SELECT config_json FROM danmaku_appearances').iterate()) visit(JSON.parse(config_json));
    return retainedPackageIds(packages, references);
  } finally { db.close(); }
}

function repairRecoveredPackages(dataDir, songFile, sceneSecretCodec) {
  const library = path.join(dataDir, 'component-library');
  if (!fs.lstatSync(library, { throwIfNoEntry: false })) return;
  if (!isOwnedDirectory(dataDir, library)) throw new Error('Unsafe component library directory.');
  const store = createComponentStyleIndex(library);
  const index = store.read();
  const pendingTemps = [];
  let retained;
  let changed = false;
  for (const pack of index.packages) {
    const directory = path.join(library, pack.id);
    const hasMetadata = pack.bytes !== undefined && pack.createdAt !== undefined;
    if (!fs.lstatSync(directory, { throwIfNoEntry: false })) {
      if (hasMetadata) continue;
      if (!visiblePackage(pack)) {
        retained ??= retainedPackages(songFile, index.packages, sceneSecretCodec);
        if (!retained.has(pack.id)) continue;
      }
      throw new Error('Referenced workspace style package is missing.');
    }
    if (!isOwnedDirectory(library, directory)) throw new Error('Unsafe workspace package directory.');
    const temps = packageTemps(directory);
    if (!temps.length && hasMetadata) continue;
    const file = path.join(directory, 'package.json');
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('Unsafe workspace package manifest.');
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (manifest.id !== pack.id) throw new Error('Recovered package identity mismatch.');
    const bytes = packageBytes(directory) - temps.reduce((sum, temp) => sum + temp.bytes, 0);
    const createdAt = pack.createdAt ?? manifest.createdAt ?? stat.mtimeMs;
    atomicWrite(library, `${pack.id}/package.json`, JSON.stringify(installedPackage(manifest, bytes, createdAt)));
    Object.assign(pack, { bytes, createdAt });
    pendingTemps.push(...temps);
    changed = true;
  }
  if (changed) store.write(index);
  // Keep the evidence for a retry until both corrected metadata copies are durable.
  for (const { file } of pendingTemps) renameWithRetry(file, path.join(library, `${randomUUID()}.tmp`));
}

module.exports = { repairRecoveredPackages };
