'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const pkg = require('../../package.json');
const lock = require('../../package-lock.json');
const { readAdminFragment } = require('../../src/server/admin-page');
const { createPackagedApp } = require('../helpers/packaged-app');

test('packaging includes the shared window icon and excludes its build source', async () => {
  const { getMainFileMatchers } = require('app-builder-lib/out/fileMatcher');
  const projectDir = path.resolve(__dirname, '../..');
  const output = path.join(os.tmpdir(), 'lira-icon-matcher-output');
  const matchers = getMainFileMatchers(
    projectDir,
    output,
    (value) => value,
    {},
    {
      info: {
        projectDir,
        buildResourcesDir: path.join(projectDir, pkg.build.directories.buildResources),
        config: pkg.build,
        debugLogger: { isEnabled: false },
      },
    },
    output,
    false,
  );
  const filter = matchers[0].createFilter();
  const windowIcon = path.join(projectDir, 'public/img/shared/lira-app-icon.png');
  assert.equal(filter(windowIcon, await fs.stat(windowIcon)), true);
  const sourceImage = path.join(projectDir, 'build/icon-source.png');
  assert.equal(filter(sourceImage, await fs.stat(sourceImage)), false);
});

test('Playwright remains available only as a development dependency', () => {
  assert.equal(pkg.dependencies.playwright, undefined);
  assert.ok(pkg.devDependencies.playwright);
  assert.equal(lock.packages[''].dependencies.playwright, undefined);
  assert.equal(lock.packages[''].devDependencies.playwright, pkg.devDependencies.playwright);
  assert.equal(lock.packages['node_modules/playwright'].dev, true);
  assert.equal(lock.packages['node_modules/playwright-core'].dev, true);
});

test('CDN font binaries and large images stay external while font catalogs and licenses remain bundled', async () => {
  const { getMainFileMatchers } = require('app-builder-lib/out/fileMatcher');
  const projectDir = path.resolve(__dirname, '../..');
  const output = path.join(projectDir, 'tmp/moonlit-packaging-match');
  const matchers = getMainFileMatchers(projectDir, output, value => value, {}, { info: { projectDir,
    buildResourcesDir: path.join(projectDir, pkg.build.directories.buildResources), config: pkg.build,
    debugLogger: { isEnabled: false } } }, output, false);
  const filter = matchers[0].createFilter();
  let count = 0;
  for (const entry of await fs.readdir(path.join(projectDir, 'public'), { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    const relative = path.relative(projectDir, file).replaceAll('\\', '/');
    if (!/^public\/(img|fonts)\//.test(relative) || !/moonlit|moon-fan|clock-moon-serif/.test(relative)) continue;
    count++; assert.equal(filter(file, await fs.stat(file)), relative === 'public/fonts/clock-moon-serif-400.woff2'
      || relative.startsWith('public/fonts/moonlit-wenkai/') && entry.name.endsWith('.txt'), relative);
  }
  assert.ok(count > 0, 'the packaging scan must include the optional media and shared font inputs');
  for (const relative of ['public/js/overlays/opening-moon-fan.js',
    'public/css/overlays/clock/moonlit-fan.css', 'public/img/overlays/danmaku-previews/transparent.png']) {
    const file = path.join(projectDir, relative); assert.equal(filter(file, await fs.stat(file)), true, relative);
  }
  for (const directory of ['player', 'library']) {
    for (const name of await fs.readdir(path.join(projectDir, 'public/fonts', directory))) {
      const file = path.join(projectDir, 'public/fonts', directory, name);
      assert.equal(filter(file, await fs.stat(file)), name.endsWith('.txt'), file);
    }
  }
  for (const relative of ['src/fonts/catalog.json', 'src/resources/catalog.json', 'public/fonts/lyrics-fallback/notosans-OFL.txt',
    'public/fonts/clock-moon-serif-400.woff2', 'public/fonts/guard-thanks-serif-400.woff2']) {
    const file = path.join(projectDir, relative);
    assert.equal(filter(file, await fs.stat(file)), true, relative);
  }
  for (const entry of require('../../src/resources/catalog.json').files) {
    const filename = path.join(projectDir, 'public', entry.path);
    assert.equal(filter(filename, await fs.stat(filename)), false, entry.path);
  }
});

test('packaging excludes opening samples and only the converted PNG groups', async () => {
  assert.ok(pkg.build.files.includes('!public/img/overlays/opening/**/*'));
  for (const directory of [
    'public/img/overlays/danmaku-ranked',
    'public/img/overlays/danmaku-guard',
  ]) {
    assert.ok(pkg.build.files.includes(`!${directory}/*.png`));
    const sourceDir = path.resolve(__dirname, '../..', directory);
    for (const name of await fs.readdir(sourceDir)) {
      if (!name.endsWith('.png')) continue;
      await fs.access(path.join(sourceDir, `${path.parse(name).name}.webp`));
    }
  }
});

test('packaging omits workspace data, external media and maintenance metadata while retaining runtime assets', async () => {
  const { getMainFileMatchers } = require('app-builder-lib/out/fileMatcher');
  const projectDir = path.resolve(__dirname, '../..');
  const output = path.join(projectDir, 'tmp/woodland-packaging-match');
  const matchers = getMainFileMatchers(projectDir, output, value => value, {}, { info: { projectDir,
    buildResourcesDir: path.join(projectDir, pkg.build.directories.buildResources), config: pkg.build,
    debugLogger: { isEnabled: false } } }, output, false);
  const filter = matchers[0].createFilter();
  // Exercise the filter without opening real user data or requiring local ZIPs.
  const regularFile = await fs.stat(__filename);
  for (const relative of ['data/song-request-data.db', 'tmp/diagnostics.json', 'output/suite.zip']) {
    assert.equal(filter(path.join(projectDir, relative), regularFile), false, relative);
  }
  const publicDir = path.join(projectDir, 'public');
  const guide = readAdminFragment(publicDir, 'pages/admin/toolbox/usage-guide.html');
  const guideImages = new Set(guide.match(/\/img\/usage-guide\/[^"'?#,\s<>]+/g));
  const unusedScreenshots = [];
  for (const entry of await fs.readdir(path.join(publicDir, 'img/usage-guide'), { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    const url = '/' + path.relative(publicDir, file).replaceAll('\\', '/');
    if (filter(file, regularFile) && !guideImages.has(url)) unusedScreenshots.push(url);
  }
  assert.deepEqual(unusedScreenshots, [], 'packaged guide screenshots must have a consumer in the current manual');
  const artwork = 'public/img/overlays/gift-frame/woodland-bloom';
  const excluded = (await fs.readdir(path.join(projectDir, artwork))).map(name => `${artwork}/${name}`);
  excluded.push('public/img/component-previews/gift-frame-default.webp', 'src/electron/AGENTS.md',
    'public/js/admin/AGENTS.md', 'public/img/overlays/danmaku-comet/provenance.json',
    'public/img/overlays/danmaku-flower-letter/SOURCES.md',
    'public/img/admin/gifts/guard-icon-sources.json', 'public/img/overlays/danmaku-harbor/sources.json',
    'src/shared/danmaku-source-manifest.json', 'public/fonts/README.md',
    'public/css/shared/display-fonts.css', 'public/img/playback/home-icons.sources.json',
    'public/fonts/lyrics-fallback/README.md', 'public/fonts/weekly-schedule/README.md',
    'public/pages/gift-audit.html',
    'public/css/gift-audit.css', 'public/js/gift-audit/index.js',
    'public/js/gift-audit/analysis.js', 'public/js/gift-audit/view.js');
  for (const relative of excluded) {
    const file = path.join(projectDir, relative); assert.equal(filter(file, await fs.stat(file)), false, relative);
  }
  const sharedPackage = path.join(projectDir, 'public/js/shared/package.json');
  assert.equal(filter(sharedPackage, await fs.stat(sharedPackage)), true);
  assert.equal(JSON.parse(await fs.readFile(sharedPackage, 'utf8')).type, 'module');
  for (const relative of ['public/js/overlays/gift-effects-frame.js', 'public/css/overlays/gift-effects.css',
    'public/img/gift-avatar-placeholder.svg', 'public/fonts/OFL-NotoSerifSC.txt',
    'public/fonts/weekly-schedule/zcool-xiaowei.woff2', 'public/fonts/weekly-schedule/OFL.txt',
    'public/css/playback/turntable.LICENSE.txt', 'public/fonts/lyrics-fallback/notosans-OFL.txt',
    'public/js/lyrics/desktop-lyric-fonts.js', 'public/img/overlays/danmaku-comet/crane-frame.webp',
    'public/img/admin/gifts/bilibili-guard-captain-thousand.webp',
    'public/img/overlays/danmaku-harbor/captain-frame.png']) {
    const file = path.join(projectDir, relative); assert.equal(filter(file, await fs.stat(file)), true, relative);
  }
});

test('production dependencies omit development files and browser bundles but retain Node entries and licenses', async () => {
  const { getNodeModuleFileMatcher } = require('app-builder-lib/out/fileMatcher');
  const projectDir = path.resolve(__dirname, '../..');
  const output = path.join(projectDir, 'tmp/dependency-packaging-match');
  const filter = getNodeModuleFileMatcher(projectDir, output, value => value, {}, {
    config: pkg.build, debugLogger: { isEnabled: false },
  }).createFilter();
  for (const [included, relatives] of [
    [false, ['@clamber_l/crypto/Readme.MD', '@jixun/qmweb-sign/src/node.ts',
      '@clamber_l/crypto/dist/loader-inline.js', '@jixun/qmweb-sign/tsconfig.json',
      '@jixun/qmweb-sign/dist/web.cjs', '@jixun/qmweb-sign/dist/web.mjs', 'debug/src/browser.js', 'pend/test.js',
      '@jixun/qmweb-sign/src/ag1_cipher.test.ts', 'qrc-decoder/dist/qrc_codec.d.cts',
      'qrc-decoder/dist/qrc_codec.d.mts', 'semver/range.bnf', 'semver/bin/semver.js',
      'js-yaml/bin/js-yaml.js', 'js-yaml/lib/index_vite_proxy.tmp.mjs',
      'pako/dist/pako.js', 'pako/dist/pako_inflate.es5.js', 'js-yaml/dist/js-yaml.min.js']],
    [true, ['@clamber_l/crypto/LICENSE_APACHE', '@clamber_l/crypto/LICENSE_MIT',
      '@clamber_l/crypto/dist/loader.js', '@clamber_l/crypto/dist/um_wasm_bg.wasm',
      '@clamber_l/crypto/dist/loader.mjs', '@jixun/qmweb-sign/dist/node.mjs',
      'debug/src/index.js', 'debug/src/node.js', 'pend/index.js', 'pend/LICENSE',
      '@jixun/qmweb-sign/dist/node.cjs', '@jixun/qmweb-sign/LICENSE',
      'qrc-decoder/dist/qrc_codec.cjs', 'qrc-decoder/dist/qrc_codec.mjs', 'qrc-decoder/LICENSE',
      'pako/index.js', 'pako/lib/inflate.js', 'pako/dist/pako.esm.mjs', 'pako/lib/zlib/README',
      'pako/LICENSE', 'js-yaml/index.js', 'js-yaml/dist/js-yaml.mjs', 'js-yaml/LICENSE',
      'semver/index.js', 'semver/LICENSE']],
  ]) {
    for (const relative of relatives) {
      const file = path.join(projectDir, 'node_modules', relative);
      assert.equal(filter(file, await fs.stat(file)), included, relative);
    }
  }
});

test('afterPack removes only the default example and tolerates prior cleanup', async (t) => {
  assert.equal(typeof pkg.build.afterPack, 'string');
  const afterPack = require(path.resolve(__dirname, '../..', pkg.build.afterPack));
  const { appOutDir, sourceDir, resourcesDir, archivePath, pack } = await createPackagedApp(t);
  const { audioSourceHash } = require('../../scripts/audio-build-integrity');
  const audioDescriptor = path.join(sourceDir, 'src/electron/audio-component-manifest.json');
  await fs.mkdir(path.dirname(audioDescriptor), { recursive: true });
  await fs.writeFile(audioDescriptor, JSON.stringify({ build: {
    sourceSha256: audioSourceHash(), assemblySha256: 'a'.repeat(64),
  }, files: [{ path: 'LiraAudioAssistant.dll', sha256: 'a'.repeat(64) }] }));
  await pack();
  const originalArchive = await fs.readFile(archivePath);
  await fs.writeFile(path.join(resourcesDir, 'default_app.asar'), 'example');
  await fs.writeFile(path.join(resourcesDir, 'app-update.yml'), 'updater');
  const context = {
    appOutDir,
    arch: 'x64',
    electronPlatformName: 'win32',
    packager: {
      appInfo: { version: pkg.version },
      getResourcesDir(directory) {
        assert.equal(directory, appOutDir);
        return resourcesDir;
      },
    },
  };

  await afterPack(context);
  assert.deepEqual((await fs.readdir(resourcesDir)).sort(), [
    'app-update.yml',
    'app.asar',
    'client-integrity-manifest.json',
  ]);
  assert.deepEqual(await fs.readFile(archivePath), originalArchive);
  assert.equal(await fs.readFile(path.join(resourcesDir, 'app-update.yml'), 'utf8'), 'updater');
  await afterPack(context);
  assert.deepEqual((await fs.readdir(resourcesDir)).sort(), [
    'app-update.yml',
    'app.asar',
    'client-integrity-manifest.json',
  ]);
  const before = JSON.parse(await fs.readFile(path.join(resourcesDir, 'client-integrity-manifest.json'), 'utf8'));
  await fs.writeFile(path.join(sourceDir, 'signed-resource.txt'), 'final signed resources');
  await pack();
  await require(path.resolve(__dirname, '../..', pkg.build.afterSign))(context);
  const after = JSON.parse(await fs.readFile(path.join(resourcesDir, 'client-integrity-manifest.json'), 'utf8'));
  assert.notEqual(before.files[0].sha256, after.files[0].sha256);
  assert.equal(after.appVersion, pkg.version);
  assert.equal(after.platform, 'win32');
  assert.equal(after.arch, 'x64');
  await fs.writeFile(audioDescriptor, JSON.stringify({ build: { sourceSha256: '0'.repeat(64) } }));
  await pack();
  await assert.rejects(afterPack(context), { code: 'AUDIO_COMPONENT_OUTDATED' });
});

test('packaged dependencies resolve hoisted, nested and installed optional packages without dev dependencies', async (t) => {
  const { verifyPackagedDependencies } = require('../../scripts/verify-packaged-dependencies');
  const { archivePath } = await createPackagedApp(t, {
    '': { dependencies: { 'qrc-decoder': '1.0.2', updater: '1' }, devDependencies: { playwright: '1' } },
    'node_modules/qrc-decoder': { dependencies: { pako: '2' }, optionalDependencies: { absent: '1' } },
    'node_modules/pako': { version: '2' },
    'node_modules/updater': { dependencies: { pako: '1' }, optionalDependencies: { helper: '1' } },
    'node_modules/updater/node_modules/pako': { version: '1', dependencies: { nested: '1' } },
    'node_modules/updater/node_modules/nested': { dependencies: { updater: '1' } },
    'node_modules/helper': { dependencies: { pako: '2' } },
  });
  assert.doesNotThrow(() => verifyPackagedDependencies(archivePath));
});

test('packaged dependencies reject missing direct, transitive and installed optional child dependencies', async (t) => {
  const { verifyPackagedDependencies } = require('../../scripts/verify-packaged-dependencies');
  // pako exists in the development checkout; it must not satisfy a packaged dependency.
  assert.ok(require.resolve('pako'));
  for (const [name, packages, owner] of [
    ['direct', { '': { dependencies: { pako: '2' } } }, 'package.json'],
    ['transitive', {
      '': { dependencies: { 'qrc-decoder': '1.0.2' } },
      'node_modules/qrc-decoder': { dependencies: { pako: '2' } },
    }, 'node_modules/qrc-decoder/package.json'],
    ['optional child', {
      '': { optionalDependencies: { 'qrc-decoder': '1.0.2' } },
      'node_modules/qrc-decoder': { dependencies: { pako: '2' } },
    }, 'node_modules/qrc-decoder/package.json'],
  ]) {
    await t.test(name, async (t) => {
      const { archivePath } = await createPackagedApp(t, packages);
      assert.throws(() => verifyPackagedDependencies(archivePath), (error) => {
        assert.match(error.message, /Missing packaged production dependencies/);
        assert.ok(error.message.includes(`${owner} -> pako`), error.message);
        return true;
      });
    });
  }
});

test('afterPack refuses an incomplete production dependency graph before generating its manifest', async (t) => {
  const { appOutDir, resourcesDir } = await createPackagedApp(t, {
    '': { dependencies: { 'qrc-decoder': '1.0.2' } },
    'node_modules/qrc-decoder': { dependencies: { pako: '2' } },
  });
  await assert.rejects(require('../../scripts/after-pack')({
    appOutDir,
    arch: 'x64',
    electronPlatformName: 'win32',
    packager: {
      appInfo: { version: pkg.version },
      getResourcesDir: () => resourcesDir,
    },
  }), /qrc-decoder\/package.json -> pako/);
  await assert.rejects(fs.access(path.join(resourcesDir, 'client-integrity-manifest.json')), { code: 'ENOENT' });
});

test('all Windows build commands disable direct publishing and share the final installer gate', async () => {
  assert.equal(pkg.build.publish[0].provider, 'generic');
  assert.equal(pkg.build.publish[0].url, 'https://assets.lirahub.cn/downloads/');
  assert.equal(pkg.build.nsis.artifactName, 'lira-setup-${version}.${ext}');
  assert.equal(pkg.build.artifactName, pkg.build.nsis.artifactName);
  assert.match(pkg.scripts['dist:win'], /--publish never/);
  assert.match(pkg.scripts['dist:win:local'], /--publish never/);
  assert.equal(pkg.build.artifactBuildCompleted, 'scripts/verify-client-installer.js');
  const afterPack = require('../../scripts/after-pack');
  await assert.rejects(
    afterPack({ packager: { info: { options: { publish: 'always' } } } }),
    /Direct builder publishing is disabled/,
  );
});

test('release builder config transfers only the final installer gate to the publisher', async (t) => {
  const { getConfig } = require('app-builder-lib/out/util/config/config');
  // Keep builder diagnostics on the test runner's channel instead of multipart stdout writes.
  t.mock.method(require('builder-util').log, 'info', (fields, message) => t.diagnostic(`${message}: ${fields.file}`));
  const projectDir = path.resolve(__dirname, '../..');
  const regular = await getConfig(projectDir, null, null);
  const release = await getConfig(projectDir, 'scripts/release-builder-config.js', null);
  assert.deepEqual(release, { ...regular, artifactBuildCompleted: null });
});

test('only the hardware build enables the device helper and pins its update publisher', async (t) => {
  const hardware = require('../../scripts/windows-tpm-builder-config');
  assert.equal(hardware.extraMetadata.liraWindowsTpm, true);
  assert.equal(hardware.forceCodeSigning, true);
  const { WinPackager, Arch } = require('app-builder-lib');
  const { getAppUpdatePublishConfiguration } = require('app-builder-lib/out/publish/PublishManager');
  const packager = new WinPackager({ config: hardware, metadata: pkg, appInfo: { channel: null }, projectDir: path.resolve(__dirname, '../..') });
  const publisher = 'CN=Fixture, O=Fixture Studio';
  t.mock.method(require('../../scripts/build-windows-tpm'), 'stageSignedHelper', async () => publisher);
  await hardware.beforePack({ packager });
  const update = await getAppUpdatePublishConfiguration(packager, null, Arch.x64, true);
  assert.deepEqual(update.publisherName, [publisher]);
});
