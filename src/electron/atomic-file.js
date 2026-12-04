'use strict';

const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { renameWithRetry: renameSyncWithRetry, renameWithRetryAsync: renameWithRetry } = require('../shared/atomic-write');

function writeAtomicFile(filePath, contents) {
  const temporaryPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporaryPath, contents, { flag: 'wx', mode: 0o600 });
    renameSyncWithRetry(temporaryPath, filePath);
  } catch (error) {
    try { fs.rmSync(temporaryPath, { force: true }); }
    catch { throw error; }
    throw error;
  }
}

async function writeAtomicFileAsync(filePath, contents, fileSystem = fs.promises) {
  const temporaryPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    await fileSystem.writeFile(temporaryPath, contents, { flag: 'wx', flush: true });
    await renameWithRetry(temporaryPath, filePath, { fileSystem });
  } catch (error) {
    try { await fileSystem.unlink(temporaryPath); }
    catch { throw error; }
    throw error;
  }
}

module.exports = { writeAtomicFile, writeAtomicFileAsync, renameWithRetry };
