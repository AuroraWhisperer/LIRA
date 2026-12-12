'use strict';

const fs = require('node:fs');
const path = require('node:path');

function testProcessEnv(directory = path.resolve(__dirname, '../tmp')) {
  const env = { ...process.env };
  // Without ProgramData the NVIDIA driver creates its umdlogs tree in the working directory.
  if (process.platform === 'win32' && !process.env.ProgramData) {
    fs.mkdirSync(directory, { recursive: true });
    env.ProgramData = directory;
  }
  return env;
}

module.exports = { testProcessEnv };
