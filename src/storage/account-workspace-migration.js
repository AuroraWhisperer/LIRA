'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { workspaceIdentity } = require('../shared/account-scope');
const { atomicWrite, renameWithRetry } = require('../shared/atomic-write');
const { isOwnedDirectory } = require('../shared/file-retention');
const { DB_FILE_NAMES, createDatabases, closeDatabases } = require('./database');
const { DEFAULT_SETTINGS } = require('./settings-defaults');
const { sourceUri, migrateDatabase } = require('./account-workspace-migration-sqlite');
const { prepareAccountWorkspaceDevice } = require('./account-workspace-migration-device');
const { cloudAccounts, importSongDatabase, repairImportedSongInitials } = require('./account-workspace-migration-songs');
const { importGiftDatabase, importLotteryDatabase } = require('./account-workspace-migration-partitions');
const { importSceneAssets } = require('./account-workspace-migration-assets');
const { repairRecoveredPackages } = require('./account-workspace-package-repair');

const COMPLETED = '.legacy-import-v1.json';
const INTENT = '.importing-v1';
const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });

function completedWorkspace(root, target, scope) {
  if (!stat(target)) return null;
  if (!isOwnedDirectory(root, target)) throw new Error('Unsafe account workspace.');
  const marker = path.join(target, COMPLETED);
  const markerStat = stat(marker);
  if (markerStat) {
    if (!markerStat.isFile() || markerStat.nlink !== 1) throw new Error('Unsafe workspace completion marker.');
    const result = JSON.parse(fs.readFileSync(marker, 'utf8'));
    if (result.version !== 1 || result.scope !== scope || !result.rows || typeof result.rows !== 'object'
      || Array.isArray(result.rows) || Object.values(result.rows).some(count => !Number.isSafeInteger(count) || count < 0)
      || !Number.isSafeInteger(result.files) || result.files < 0) {
      throw new Error('Workspace import marker does not match this account.');
    }
    return result;
  }
  if (fs.readdirSync(target).length) throw new Error('First import needs an empty account workspace.');
  return null;
}

function isAccountWorkspaceReady(root, directory, owner) {
  try {
    const { scope, directoryKey } = workspaceIdentity(owner.origin, owner.streamerId);
    return !path.relative(path.resolve(root, 'account-workspaces', directoryKey, 'data'), path.resolve(directory))
      && Boolean(completedWorkspace(root, directory, scope));
  } catch { return false; }
}

function discardStage(root, stage) {
  if (!stat(stage)) return;
  if (!isOwnedDirectory(root, stage)) throw new Error('Unsafe workspace import staging directory.');
  if (!fs.readdirSync(stage).length) return fs.rmdirSync(stage);
  const intent = path.join(stage, INTENT);
  if (!stat(intent)?.isDirectory() || !isOwnedDirectory(stage, intent)) throw new Error('Unrecognized import staging directory.');
  fs.rmSync(stage, { recursive: true, maxRetries: 4, retryDelay: 50 });
}

// Called under the desktop device lock, after verification and before opening any
// workspace connection. Only output/ is published. A private WAL copy never enters it.
function prepareAccountWorkspace({ deviceDataDir, workspaceDir, origin, streamerId, accountName, legacyIdentity,
  sceneSecretCodec, webFileReferences }) {
  const identity = workspaceIdentity(origin, streamerId);
  const { scope, directoryKey: digest } = identity;
  const root = path.resolve(deviceDataDir);
  const parent = path.join(root, 'account-workspaces', digest);
  const target = path.resolve(workspaceDir);
  if (path.relative(path.join(parent, 'data'), target) || !isOwnedDirectory(root, parent)) {
    throw new Error('Workspace path does not match the verified account.');
  }
  const stage = path.join(path.dirname(parent), `.legacy-import-v1-${digest}`);
  const completed = completedWorkspace(root, target, scope);
  discardStage(root, stage);
  if (completed) {
    if (completed.stylePackageMetadata !== 2) {
      repairRecoveredPackages(target, path.join(target, DB_FILE_NAMES.songDb), sceneSecretCodec);
    }
    const songsRepaired = completed.songInitialsVersion !== 1 && repairImportedSongInitials({
      deviceDataDir: root, workspaceDir: target, origin: identity.origin, streamerId: identity.streamerId,
      importedSongCount: completed.rows.songs,
    }) !== null;
    if (completed.stylePackageMetadata !== 2 || songsRepaired) {
      atomicWrite(target, COMPLETED, JSON.stringify({ ...completed, stylePackageMetadata: 2, ...(songsRepaired && { songInitialsVersion: 1 }) }));
    }
    return { status: 'already-prepared', rows: completed.rows, files: completed.files };
  }

  fs.mkdirSync(stage, { mode: 0o700 });
  fs.mkdirSync(path.join(stage, INTENT));
  const output = path.join(stage, 'output');
  const rows = {};
  let files = 0;
  try {
    fs.mkdirSync(output, { mode: 0o700 });
    const account = { ...identity, accountName, legacyIdentity };
    const source = name => sourceUri(path.join(root, DB_FILE_NAMES[name]), stage);
    const song = source('songDb');
    const gift = source('giftDb');
    const lottery = source('lotteryDb');
    if (song || gift || lottery) {
      const databases = createDatabases({ dataDir: output, defaultSettings: DEFAULT_SETTINGS });
      try {
        let accounts = cloudAccounts(null, account);
        if (song) {
          migrateDatabase(databases.songDb, song, 'song_db', store => {
            accounts = cloudAccounts(store, account);
            importSongDatabase(store, account, accounts, rows);
          }, rows);
          files = importSceneAssets(databases.songDb, root, output, { scope, sceneSecretCodec, webFileReferences });
        }
        if (gift) migrateDatabase(databases.giftDb, gift, 'gift_db', store => importGiftDatabase(store, account, accounts.names), rows);
        if (lottery) {
          if (!databases.lotteryDb) throw new Error('Account lottery database initialization failed.');
          migrateDatabase(databases.lotteryDb, lottery, 'lottery_db', store => importLotteryDatabase(store, account), rows);
        }
      } finally { closeDatabases(databases); }
      for (const snapshot of [song, gift, lottery]) snapshot?.assertUnchanged();
    }
    fs.writeFileSync(path.join(output, COMPLETED), JSON.stringify({ version: 1, scope, rows, files, stylePackageMetadata: 2, songInitialsVersion: 1 }),
      { flag: 'wx', mode: 0o600, flush: true });
    // Windows cannot replace an existing directory. rmdir also checks it is still empty.
    if (stat(target)) fs.rmdirSync(target);
    renameWithRetry(output, target);
    return { status: 'prepared', rows, files };
  } finally {
    discardStage(root, stage);
  }
}

module.exports = { prepareAccountWorkspace, prepareAccountWorkspaceDevice, isAccountWorkspaceReady };
