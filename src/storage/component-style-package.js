'use strict';

const { listStyleFiles } = require('./component-style-files');

function packageBytes(directory) {
  return listStyleFiles(directory).reduce((bytes, file) => bytes + (file.name === 'package.json' ? 0 : file.bytes), 0);
}

function installedPackage(fields, bytes, createdAt = Date.now()) {
  if (!Number.isSafeInteger(bytes) || bytes < 0 || !Number.isFinite(createdAt)) {
    throw new Error('Invalid installed style package metadata.');
  }
  return { ...fields, bytes, createdAt };
}

module.exports = { installedPackage, packageBytes };
