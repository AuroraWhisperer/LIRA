'use strict';

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { writeAtomicFile } = require('./atomic-file');
const { accountWorkspace, ensureWorkspaceDirectory } = require('./account-workspace');

// Older browser sources contain only a local port and a page name. Their
// original origin must never start serving a different streamer's private data.
let allocation = Promise.resolve();
function workspacePort(deviceDataDir, owner, options = {}) {
  if (!owner) return Promise.resolve(0);
  // The main process owns the registry. Another selection may arrive while a probe is waiting.
  const result = allocation.then(() => allocatePort(deviceDataDir, owner, options));
  allocation = result.catch(() => {});
  return result;
}

async function allocatePort(deviceDataDir, owner, { legacyOwner, checkAssigned, probe = checkWorkspacePort }) {
  const id = path.basename(accountWorkspace(deviceDataDir, owner).directory);
  const directory = path.join(deviceDataDir, 'account-workspaces');
  ensureWorkspaceDirectory(deviceDataDir, directory);
  const filename = path.join(directory, 'ports.json');
  let ports = {};
  try {
    const file = fs.lstatSync(filename);
    if (!file.isFile() || file.nlink !== 1) throw new Error('本机账号端口记录需要使用普通文件。');
    const record = JSON.parse(fs.readFileSync(filename, 'utf8'));
    if (record?.version !== 1 || !record.ports || Array.isArray(record.ports) || typeof record.ports !== 'object')
      throw new Error('本机账号端口记录无法读取。');
    ports = record.ports;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const used = new Set();
  for (const [key, port] of Object.entries(ports)) {
    if (!/^[0-9a-f]{64}$/.test(key) || !Number.isInteger(port) ||
      (port !== 3000 && (port < 16000 || port >= 32000)) || used.has(port)) throw new Error('本机账号端口记录有冲突。');
    used.add(port);
  }
  if (Object.hasOwn(ports, id)) {
    if (checkAssigned) await probe(ports[id]);
    return ports[id];
  }
  const isLegacy = legacyOwner && accountWorkspace(deviceDataDir, legacyOwner).directory === accountWorkspace(deviceDataDir, owner).directory;
  let port;
  if (!used.has(3000) && isLegacy) {
    port = 3000;
    await probe(port);
  } else {
    const first = parseInt(id.slice(0, 8), 16) % 16000;
    for (let offset = 0; offset < 16000; offset++) {
      const candidate = 16000 + (first + offset) % 16000;
      if (used.has(candidate)) continue;
      try { await probe(candidate); }
      catch (error) {
        if (error.cause?.code === 'EADDRINUSE') continue;
        throw error;
      }
      port = candidate;
      break;
    }
    if (!port) throw Object.assign(new Error('本机没有可分配的账号端口。'), { code: 'WORKSPACE_PORT_UNAVAILABLE' });
  }
  ports[id] = port;
  writeAtomicFile(filename, JSON.stringify({ version: 1, ports }));
  return port;
}

async function checkWorkspacePort(port) {
  const probe = net.createServer();
  await new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen({ port, host: '127.0.0.1', exclusive: true }, resolve);
  }).catch(cause => { throw Object.assign(new Error('WORKSPACE_PORT_UNAVAILABLE', { cause }), { code: 'WORKSPACE_PORT_UNAVAILABLE' }); });
  await new Promise((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
}

module.exports = { workspacePort, checkWorkspacePort };
