'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { createScratchDirectory, removeScratchDirectory } = require('../helpers/scratch-directory');
const { launchElectron } = require('../helpers/shared-electron');

const projectDir = path.resolve(__dirname, '../..');
const entry = path.join(projectDir, require('../../package.json').main);
const main = path.join(projectDir, 'src/electron/main.js');

test('the usage guide Electron fixture starts its admin page with both flush acknowledgement signatures', { timeout: 30000 }, async t => {
  const directory = createScratchDirectory('usage-guide-startup-');
  let electronApp;
  t.after(async () => {
    try { await electronApp?.close(); }
    finally { removeScratchDirectory(directory); }
  });
  require('../../scripts/usage-guide-shots/seed-data.cjs').seed(directory);
  // Keep both the fixture's SQLite databases and its Chromium profile inside this run.
  const probe = path.join(directory, 'fixture.cjs');
  fs.writeFileSync(probe, `
    const manifest = require(${JSON.stringify(require.resolve('../../scripts/usage-guide-shots/manifest'))});
    manifest.OUT_ROOT = manifest.DATA_DIR = __dirname;
    require(${JSON.stringify(require.resolve('../../scripts/usage-guide-shots/electron-fixture.cjs'))});
  `);
  electronApp = await launchElectron({ cwd: projectDir, args: [probe] });
  await electronApp.evaluate(async () => {
    for (let i = 0; i < 150 && !global.usageShots; i++) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    if (!global.usageShots) throw new Error('Usage guide fixture failed to start');
    await global.usageShots.open('admin');
  });
  const page = await electronApp.firstWindow();
  await page.waitForURL('**/admin?desktop=1');
  await page.locator('#queueList').waitFor();
  const replies = await page.evaluate(() => Promise.all([
    window.musicAPI.confirmShutdownFlush(),
    window.musicAPI.confirmShutdownFlush(1),
  ]));
  for (const reply of replies) assert.equal(reply.error, 'SCREENSHOT_FIXTURE_ONLY');
});

test('Electron startup reports load failures and exits instead of remaining in the background', {
  skip: process.platform !== 'win32',
  timeout: 30000,
}, async (t) => {
  for (const scenario of ['missing-dependency', 'missing-diagnostics', 'report-failure', 'loaded']) {
    await t.test(scenario, async () => {
      const directory = createScratchDirectory('electron-startup-');
      const report = path.join(directory, 'report.json');
      const probe = path.join(directory, 'probe.cjs');
      fs.writeFileSync(probe, `
        const fs = require('node:fs');
        const path = require('node:path');
        const Module = require('node:module');
        const { app, dialog } = require('electron');
        const directory = ${JSON.stringify(directory)};
        const report = ${JSON.stringify(report)};
        const scenario = ${JSON.stringify(scenario)};
        app.setPath('userData', directory);
        app.setPath('sessionData', directory);
        app.setPath('crashDumps', path.join(directory, 'crashes'));
        app.disableHardwareAcceleration();
        const messages = [];
        dialog.showErrorBox = (title, message) => {
          messages.push({ title, message });
          fs.writeFileSync(report, JSON.stringify(messages));
          if (scenario === 'report-failure') throw new Error('fixture dialog failed');
        };
        // Suppress Electron's native unhandled-error dialog in the failing baseline.
        process.on('uncaughtException', error => {
          fs.writeFileSync(report, JSON.stringify({ unhandled: error.message }));
        });
        const load = Module._load;
        Module._load = function (request, parent, isMain) {
          if (request === './desktop-logger' && scenario === 'missing-diagnostics' && parent.filename === ${JSON.stringify(entry)}) {
            throw new Error('fixture diagnostic unavailable');
          }
          if (request === './desktop-user-data' && parent.filename === ${JSON.stringify(entry)}) {
            return { resolveDesktopUserDataPaths: () => ({ logDir: path.join(directory, 'logs') }) };
          }
          if (Module._resolveFilename(request, parent) === ${JSON.stringify(main)}) {
            if (scenario !== 'loaded') return require('./missing-startup-dependency');
            app.whenReady().then(() => app.exit(0));
            return {};
          }
          return load.call(this, request, parent, isMain);
        };
        require(${JSON.stringify(entry)});
      `);
      const env = { ...process.env };
      delete env.ELECTRON_RUN_AS_NODE;
      const child = spawn(require('electron'), [probe], { env, windowsHide: true, stdio: 'ignore' });
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill();
      }, 8000);
      try {
        const code = await new Promise((resolve, reject) => {
          child.once('error', reject);
          child.once('close', resolve);
        });
        assert.equal(timedOut, false, 'failed startup must not leave an Electron process running');
        assert.equal(code, scenario === 'loaded' ? 0 : 1);
        assert.equal(fs.existsSync(report), scenario !== 'loaded');
        if (scenario !== 'loaded') {
          const messages = JSON.parse(fs.readFileSync(report, 'utf8'));
          assert.equal(messages.length, 1);
          assert.match(messages[0].message, /missing-startup-dependency/);
          if (scenario !== 'missing-diagnostics') {
            const diagnostic = fs.readFileSync(path.join(directory, 'logs', 'errors', 'desktop.log'), 'utf8');
            assert.match(diagnostic, /desktop:startup-error/);
            assert.match(diagnostic, /missing-startup-dependency/);
          }
        }
      } finally {
        clearTimeout(timer);
        assert.equal(path.dirname(fs.realpathSync(directory)), fs.realpathSync(path.join(projectDir, 'tmp')));
        removeScratchDirectory(directory);
      }
    });
  }
});
