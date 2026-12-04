'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const assert = require('node:assert/strict');
const test = require('node:test');
const { exportAudioComponent } = require('../../scripts/export-audio-component');
const { verifyAudioDirectory, extractAudioComponent } = require('../../src/electron/audio-component-files');
const { audioSourceHash, recordAudioBuild, verifyAudioDescriptor,
  verifyPublishedAudioComponent } = require('../../scripts/audio-build-integrity');
const { createHash } = require('node:crypto');

async function fixture(t) {
  const root = await fs.mkdtemp(path.resolve(__dirname, '../../tmp/audio-export-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'source');
  const output = path.join(root, 'output');
  const descriptor = path.join(root, 'manifest.json');
  const projectRoot = path.join(root, 'project');
  for (const name of ['global.json', 'Directory.Build.props', 'scripts/build-audio-assistant.js',
    'scripts/audio-build-integrity.js', 'native/audio-assistant/AudioAssistant.csproj',
    'native/audio-assistant/RouteSession.cs', 'native/audio-assistant/packages.lock.json']) {
    await fs.mkdir(path.dirname(path.join(projectRoot, name)), { recursive: true });
    await fs.writeFile(path.join(projectRoot, name), `fixture input: ${name}`);
  }
  for (const name of ['LiraAudioAssistant.exe', 'LiraAudioAssistant.dll', 'LiraAudioAssistant.runtimeconfig.json',
    'coreclr.dll', 'onnxruntime.dll', 'vendor/lira.onnx', 'vendor/rubberband-x64.dll', 'LiraAudioAssistant.pdb']) {
    await fs.mkdir(path.dirname(path.join(source, name)), { recursive: true });
    await fs.writeFile(path.join(source, name), Buffer.from(name.repeat(100)));
  }
  return { root, source, output, descriptor, projectRoot,
    built: () => recordAudioBuild(source, audioSourceHash(projectRoot), projectRoot) };
}

test('audio export is reproducible, independently versioned, and installs exactly its declared production files', async t => {
  const f = await fixture(t);
  const { root, source, descriptor } = f;
  f.built();
  const first = exportAudioComponent(f);
  const second = exportAudioComponent(f);
  assert.equal(second.id, first.id);
  assert.equal(second.sha256, first.sha256);
  const manifest = JSON.parse(await fs.readFile(descriptor, 'utf8'));
  assert.equal(manifest.files.some(file => file.path.endsWith('.pdb')), false);
  const installed = path.join(root, 'installed');
  await fs.mkdir(installed);
  await extractAudioComponent(first.filename, manifest, installed, new AbortController().signal);
  assert.equal(await verifyAudioDirectory(installed, manifest, new AbortController().signal), true);
  await fs.writeFile(path.join(source, 'LiraAudioAssistant.dll'), 'changed audio implementation');
  assert.throws(() => exportAudioComponent(f), { code: 'AUDIO_BUILD_OUTDATED' });
  f.built();
  const changed = exportAudioComponent(f);
  assert.notEqual(changed.id, first.id);
  assert.deepEqual(await fs.readdir(path.dirname(changed.filename)), [path.basename(changed.filename)]);
});

test('changed native sources cannot export or package an older build', async t => {
  const f = await fixture(t);
  assert.throws(() => exportAudioComponent(f), { code: 'AUDIO_BUILD_OUTDATED' });
  f.built();
  exportAudioComponent(f);
  const original = await fs.readFile(f.descriptor, 'utf8');
  const manifest = JSON.parse(original);
  verifyAudioDescriptor(manifest, f.projectRoot);
  await fs.appendFile(path.join(f.projectRoot, 'native/audio-assistant/RouteSession.cs'), '\nupdated guard');
  assert.throws(() => exportAudioComponent(f), { code: 'AUDIO_BUILD_OUTDATED' });
  assert.throws(() => verifyAudioDescriptor(manifest, f.projectRoot), { code: 'AUDIO_COMPONENT_OUTDATED' });
  assert.equal(await fs.readFile(f.descriptor, 'utf8'), original);
  f.built();
  exportAudioComponent(f);
  verifyAudioDescriptor(JSON.parse(await fs.readFile(f.descriptor, 'utf8')), f.projectRoot);
});

test('publication requires the exact audio archive to be available from the CDN', async () => {
  const bytes = Buffer.from('exported audio component');
  const manifest = { archive: { path: 'client/resources/audio/audio-win-x64-test.zip', size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex') } };
  const verify = response => verifyPublishedAudioComponent({ manifest,
    cdnBaseUrl: 'https://assets.example.com', fetch: async () => response });
  await verify(new Response(bytes));
  await assert.rejects(verify(new Response(null, { status: 404 })), { code: 'AUDIO_COMPONENT_UNAVAILABLE' });
  await assert.rejects(verify(new Response(Buffer.alloc(bytes.length))), { code: 'AUDIO_COMPONENT_UNAVAILABLE' });
  await assert.rejects(verify(new Response(bytes.subarray(1))), { code: 'AUDIO_COMPONENT_UNAVAILABLE' });
});
