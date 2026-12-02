'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

function renameWithRetry(source, destination) {
  for (let attempt = 0; ; attempt++) {
    try { fs.renameSync(source, destination); return; }
    catch (error) {
      if (attempt >= 4 || !['EPERM', 'EBUSY'].includes(error?.code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50 * (attempt + 1));
    }
  }
}

function atomicWrite(root, filename, contents) {
  fs.mkdirSync(root, { recursive: true });
  const temporary = path.join(root, `${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, contents, { flag: 'wx', mode: 0o600, flush: true });
    renameWithRetry(temporary, path.join(root, filename));
  } finally { fs.rmSync(temporary, { force: true }); }
}

module.exports = { atomicWrite, renameWithRetry };
