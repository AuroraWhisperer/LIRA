'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { createDownloadIdleTimeout } = require('../src/shared/download-idle-timeout');
const { resolveCdnOrigin } = require('../src/resources/resource-download');

const ROOT = path.resolve(__dirname, '..');
const RECEIPT_NAME = 'audio-build.json';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const failure = (code, message) => Object.assign(new Error(message), { code });

function audioSourceHash(projectRoot = ROOT) {
  const files = ['global.json', 'Directory.Build.props', 'scripts/build-audio-assistant.js',
    'scripts/audio-build-integrity.js'];
  function collect(relative) {
    for (const entry of fs.readdirSync(path.join(projectRoot, relative), { withFileTypes: true })) {
      const name = `${relative}/${entry.name}`;
      if (entry.isDirectory() && !['obj', 'bin'].includes(entry.name)) collect(name);
      else if (entry.isFile() && (/\.(cs|csproj|props|targets|resx)$/.test(entry.name) || entry.name === 'packages.lock.json')) files.push(name);
    }
  }
  collect('native/audio-assistant');
  const hash = createHash('sha256');
  for (const name of files.sort()) {
    // Git checkouts may use LF or CRLF; neither changes the compiled source contract.
    const content = fs.readFileSync(path.join(projectRoot, name), 'utf8').replace(/\r\n/g, '\n');
    hash.update(`${name}\0${Buffer.byteLength(content)}\0`).update(content);
  }
  return hash.digest('hex');
}

function recordAudioBuild(directory, sourceSha256, projectRoot = ROOT) {
  if (sourceSha256 !== audioSourceHash(projectRoot))
    throw failure('AUDIO_BUILD_OUTDATED', 'Audio sources changed during compilation; rebuild the audio component.');
  const build = { sourceSha256, assemblySha256: digest(fs.readFileSync(path.join(directory, 'LiraAudioAssistant.dll'))) };
  fs.writeFileSync(path.join(directory, RECEIPT_NAME), JSON.stringify(build, null, 2) + '\n');
  return build;
}

function verifyAudioBuild(directory, projectRoot = ROOT) {
  let build;
  try { build = JSON.parse(fs.readFileSync(path.join(directory, RECEIPT_NAME), 'utf8')); }
  catch { throw failure('AUDIO_BUILD_OUTDATED', 'Audio build provenance is missing; run npm run build:audio-assistant first.'); }
  if (build.sourceSha256 !== audioSourceHash(projectRoot) ||
      build.assemblySha256 !== digest(fs.readFileSync(path.join(directory, 'LiraAudioAssistant.dll'))))
    throw failure('AUDIO_BUILD_OUTDATED', 'Audio output does not match current sources; run npm run build:audio-assistant first.');
  return build;
}

function verifyAudioDescriptor(manifest, projectRoot = ROOT) {
  if (manifest?.build?.sourceSha256 !== audioSourceHash(projectRoot) ||
      !/^[a-f0-9]{64}$/.test(manifest.build.assemblySha256) ||
      manifest.build.assemblySha256 !== manifest.files?.find(file => file.path === 'LiraAudioAssistant.dll')?.sha256)
    throw failure('AUDIO_COMPONENT_OUTDATED', 'Audio descriptor does not match current sources; build and export the audio component before packaging.');
}

async function verifyPublishedAudioComponent({ manifest, fetch = globalThis.fetch, cdnBaseUrl } = {}) {
  const origin = resolveCdnOrigin(cdnBaseUrl);
  const { archive } = manifest;
  const idle = createDownloadIdleTimeout(new AbortController().signal, 300000);
  try {
    const response = await fetch(`${origin}/${archive.path}`, {
      signal: idle.signal, credentials: 'omit', redirect: 'error', cache: 'no-store',
    });
    if (!response.ok || !response.body || Number(response.headers.get('content-length')) > archive.size) {
      await response.body?.cancel();
      throw failure('AUDIO_COMPONENT_UNAVAILABLE', 'Upload the exported audio ZIP to the configured CDN before publishing the client.');
    }
    const hash = createHash('sha256');
    let size = 0;
    for await (const chunk of response.body) {
      idle.signal.throwIfAborted();
      size += chunk.length;
      if (size > archive.size) throw failure('AUDIO_COMPONENT_UNAVAILABLE', 'Published audio ZIP exceeds its declared size.');
      hash.update(chunk);
      idle.progress(size);
    }
    if (size !== archive.size || hash.digest('hex') !== archive.sha256)
      throw failure('AUDIO_COMPONENT_UNAVAILABLE', 'Published audio ZIP does not match the client descriptor.');
  } finally { idle.close(); }
}

module.exports = { RECEIPT_NAME, audioSourceHash, recordAudioBuild, verifyAudioBuild,
  verifyAudioDescriptor, verifyPublishedAudioComponent };
