'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const test = require('node:test');
const { getPath7za } = require('app-builder-lib/out/toolsets/7zip');
const { generateManifest } = require('../../scripts/client-integrity-manifest');
const { validateArchiveEntries, verifyInstaller } = require('../../scripts/verify-client-installer');
const { createPackagedApp } = require('../helpers/packaged-app');

test('installer extraction rejects unsafe paths, links and duplicate resource entries first', () => {
  const baseline = ['resources/', 'resources/app.asar', 'resources/client-integrity-manifest.json'];
  const types = ['d', '-', '-'];
  assert.equal(validateArchiveEntries(baseline, types).length, 3);
  for (const [name, type] of [
    ['resources/app.asar.unpacked/../outside', '-'],
    ['resources/app.asar.unpacked/link', 'l'],
    ['resources/app.asar.unpacked/ads:stream', '-'],
    ['resources/app.asar', '-'],
    ['resources/APP.ASAR', '-'],
    ['RESOURCES/app.asar', '-'],
  ])
    assert.throws(() => validateArchiveEntries([...baseline, name], [...types, type]));
  assert.throws(() => validateArchiveEntries(baseline, ['l', '-', '-']));
});

test(
  'final artifact extraction verifies an embedded payload beyond the tar SFX scan limit',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const { appOutDir: root, resourcesDir } = await createPackagedApp(t);
    const metadata = { appVersion: '1.0.0', platform: 'win32', arch: 'x64' };
    await generateManifest({ resourcesDir, ...metadata });
    const artifact = path.join(root, 'fixture.exe');
    const payload = path.join(root, 'payload.7z');
    const sevenZip = await getPath7za();
    // The safe uninstaller precedes the application archive in the NSIS payload.
    const prefix = Buffer.alloc(1024 * 1024);
    prefix.write('MZ');
    const pack = async () => {
      await fs.rm(payload, { force: true });
      execFileSync(sevenZip, ['a', '-t7z', payload, 'resources'], { cwd: root, windowsHide: true });
      await fs.writeFile(artifact, Buffer.concat([prefix, await fs.readFile(payload), Buffer.from('installer tail')]));
    };
    await pack();
    await fs.writeFile(path.join(resourcesDir, 'app.asar'), 'outside changed');
    assert.deepEqual(await verifyInstaller(artifact, metadata), { totalFiles: 1 });
    await pack();
    await assert.rejects(verifyInstaller(artifact, metadata), { code: 'SIZE_MISMATCH' });
    await fs.unlink(path.join(resourcesDir, 'client-integrity-manifest.json'));
    await pack();
    await assert.rejects(verifyInstaller(artifact, metadata), { code: 'MANIFEST_MISSING' });
  },
);

test('final installer rejects missing runtime dependencies even when every resource hash matches',
  { skip: process.platform !== 'win32' }, async (t) => {
    const { appOutDir, resourcesDir } = await createPackagedApp(t, {
      '': { dependencies: { 'qrc-decoder': '1.0.2' } },
      'node_modules/qrc-decoder': { dependencies: { pako: '2' } },
    });
    const metadata = { appVersion: '1.0.0', platform: 'win32', arch: 'x64' };
    await generateManifest({ resourcesDir, ...metadata });
    const artifact = path.join(appOutDir, 'fixture.exe');
    execFileSync('tar', ['-cf', artifact, '-C', appOutDir, 'resources'], { windowsHide: true });
    await assert.rejects(verifyInstaller(artifact, metadata), /qrc-decoder\/package.json -> pako/);
  });

test('the hardware channel checks the final archive, the pinned helper and its exact update publisher',
  { skip: process.platform !== 'win32' }, async t => {
    const { appOutDir, sourceDir, resourcesDir, pack } = await createPackagedApp(t, { '': { liraWindowsTpm: true } });
    const metadata = { appVersion: '1.0.0', platform: 'win32', arch: 'x64' };
    const pin = 'a'.repeat(64);
    const publisher = 'CN=Fixture, O=Fixture Studio';
    const artifact = path.join(appOutDir, 'installer.exe');
    const helper = path.join(resourcesDir, 'app.asar.unpacked/windows-tpm/Lira.WindowsTpm.dll');
    const pins = path.join(sourceDir, 'src/electron/license/windows-tpm-release.json');
    const config = path.join(resourcesDir, 'app-update.yml');
    const content = Buffer.from('synthetic helper');
    const digest = require('node:crypto').hash('sha256', content);
    const signatures = t.mock.method(require('../../scripts/build-windows-tpm'), 'pinnedPublisher', (_file, actualPin) => {
      assert.equal(actualPin, pin);
      return publisher;
    });
    await fs.mkdir(path.dirname(pins), { recursive: true });
    await fs.mkdir(path.dirname(helper), { recursive: true });
    await fs.writeFile(path.join(appOutDir, 'LIRA.exe'), 'synthetic host');
    await fs.writeFile(helper, content);
    await fs.writeFile(pins, JSON.stringify({ signerSha256: pin, helperSha256: digest }));
    async function archive() {
      await pack();
      await generateManifest({ resourcesDir, ...metadata });
      execFileSync('tar', ['-cf', artifact, '-C', appOutDir, 'LIRA.exe', 'resources'], { windowsHide: true });
    }
    await fs.writeFile(config, `publisherName:\n  - "${publisher}"\n`);
    await archive();
    await verifyInstaller(artifact, metadata, pin);
    assert.deepEqual(signatures.mock.calls.map(call => path.basename(call.arguments[0])), ['Lira.WindowsTpm.dll', 'LIRA.exe', 'installer.exe']);
    for (const invalid of ['provider: generic\n', 'publisherName: "CN=Other"\n', `publisherName: ["${publisher}", "CN=Other"]\n`]) {
      await fs.writeFile(config, invalid);
      await archive();
      await assert.rejects(verifyInstaller(artifact, metadata, pin), { code: 'UPDATE_PUBLISHER_MISMATCH' });
    }
    await fs.writeFile(config, `publisherName:\n  - "${publisher}"\n`);
    for (const [signerSha256, helperSha256] of [['b'.repeat(64), digest], [pin, '0'.repeat(64)]]) {
      await fs.writeFile(pins, JSON.stringify({ signerSha256, helperSha256 }));
      await archive();
      await assert.rejects(verifyInstaller(artifact, metadata, pin), { code: 'TPM_MANIFEST_INVALID' });
    }
    await fs.writeFile(pins, JSON.stringify({ signerSha256: pin, helperSha256: digest }));
    await fs.writeFile(path.join(sourceDir, 'package.json'), JSON.stringify({ liraWindowsTpm: false }));
    await archive();
    await assert.rejects(verifyInstaller(artifact, metadata, pin), { code: 'TPM_RELEASE_INCOMPLETE' });
    await fs.writeFile(path.join(sourceDir, 'package.json'), JSON.stringify({ liraWindowsTpm: true }));
    await fs.unlink(helper);
    await fs.unlink(pins);
    await archive();
    await assert.rejects(verifyInstaller(artifact, metadata, pin));
  });
