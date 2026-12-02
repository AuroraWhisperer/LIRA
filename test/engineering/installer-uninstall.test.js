'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { NsisScriptGenerator } = require('app-builder-lib/out/targets/nsis/nsisScriptGenerator');

const { resolveInstallerTools } = require('../helpers/installer-tools');
const { createScratchDirectory } = require('../helpers/scratch-directory');
const { compiler, plugins } = resolveInstallerTools();
const quote = (value) => value.replaceAll('$', () => '$$');
const installerPath = path.join(__dirname, '../../build/installer.nsh');

function runUninstaller(executable, installDir, updated, ready, tempDir) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ['/S', ...(updated ? ['--updated'] : []), `_?=${installDir}`], {
      cwd: path.dirname(executable),
      // Native NSIS plug-ins also extract to the process temp directory.
      env: { ...process.env, TEMP: tempDir, TMP: tempDir },
      // NSIS requires the final _?= path unquoted, including embedded spaces.
      windowsVerbatimArguments: true,
      windowsHide: true,
      stdio: 'ignore',
    });
    let phase = 'startup';
    let failure;
    const expire = () => {
      failure = new Error(`Uninstaller ${phase} timed out`);
      child.kill();
    };
    // Native startup has its own budget; removal retains the original 10s deadline.
    let deadline = setTimeout(expire, 30000);
    const started = setInterval(() => {
      if (!fs.existsSync(ready)) return;
      clearInterval(started);
      clearTimeout(deadline);
      phase = 'removal';
      deadline = setTimeout(expire, 10000);
    }, 20);
    child.once('error', error => { failure = error; });
    child.once('close', status => {
      clearInterval(started);
      clearTimeout(deadline);
      if (failure) reject(failure); else resolve(status);
    });
  });
}

test('uninstall data removal requires an unchecked option and a default-no confirmation', () => {
  const installer = fs.readFileSync(installerPath, 'utf8');
  assert.match(installer, /!include "installer-uninstall\.nsh"/);
  const source = fs.readFileSync(path.join(__dirname, '../../build/installer-uninstall.nsh'), 'utf8');
  assert.match(source, /\$\{NSD_Uncheck\} \$liraDeleteDataCheckbox/);
  assert.match(
    source,
    /MessageBox MB_YESNO\|MB_ICONEXCLAMATION\|MB_DEFBUTTON2[^\n]+\/SD IDNO IDYES liraDataDeletionConfirmed/,
  );
  assert.match(source, /StrCpy \$liraDeleteDataConfirmed "0"/);
  assert.equal(require('../../package.json').build.nsis.oneClick, false);
});

test('installer cleanup compiles with warnings treated as errors', {
  skip: process.platform !== 'win32' || !compiler,
}, (t) => {
  const root = createScratchDirectory('installer-cleanup-compile-', t);
  const script = path.join(root, 'fixture.nsi');
  fs.writeFileSync(script, [
    'Unicode true',
    'Name "LIRA isolated installer cleanup"',
    'RequestExecutionLevel user',
    `OutFile "${quote(path.join(root, 'fixture.exe'))}"`,
    '!include LogicLib.nsh',
    `!include "${quote(path.resolve(__dirname, '../../build/installer-uninstall.nsh'))}"`,
    'Section',
    'Push "$INSTDIR\\backup.partial"',
    'Call liraRemoveTree',
    'SectionEnd',
  ].join('\n'));
  const result = spawnSync(compiler, ['/V2', '/WX', '-INPUTCHARSET', 'UTF8', script], {
    encoding: 'utf8', windowsHide: true, timeout: 30000,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test(
  'NSIS uninstall distinguishes retained data, confirmed deletion and upgrades',
  {
    skip:
      process.platform !== 'win32' || !compiler || !plugins
        ? 'Requires Windows, LIRA_TEST_MAKENSIS and LIRA_TEST_NSIS_PLUGINS'
        : false,
  },
  async (t) => {
    const removal = fs.readFileSync(path.join(__dirname, '../../build/installer-uninstall.nsh'), 'utf8');
    const flags = new NsisScriptGenerator();
    flags.flags(['updated']);
    for (const [name, approved, silent, updated] of [
      ['default-retention', false, false, false],
      ['confirmed-deletion', true, false, false],
      ['silent-retention', false, true, false],
      ['silent-rejects-deletion', true, true, false],
      ['interactive-upgrade', true, false, true],
      ['silent-upgrade', true, true, true],
      ['mixed-files-upgrade', false, true, true],
      ['linked-data', true, false, false],
      ['linked-data-root', true, false, false],
      ['linked-legacy-data', true, false, false],
      ['locked-logs', false, true, false],
      ['locked-uninstaller', false, true, false],
      ['empty-install-root', false, true, false],
      ['drive-install-root', false, true, false],
      ['linked-install-root', false, true, false],
    ]) {
      await t.test(name, async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lira-uninstall-test-'));
        const installDir = path.join(root, '安装目录 LIRA');
        const appData = path.join(root, 'roaming');
        const legacyData = path.join(appData, 'com.aurorawhisperer.lira', 'data');
        const legacyBrowser = path.join(appData, 'lira');
        const outside = path.join(root, 'other-application');
        const backup = installDir + '.lira-data-backup';
        const tempDir = path.join(root, 'temp');
        const directories = ['data', 'logs', 'updates', 'resources'].map((name) => path.join(installDir, name));
        try {
          for (const directory of [...directories, legacyData, legacyBrowser, outside, backup, tempDir]) {
            assert.ok(path.resolve(directory).startsWith(root + path.sep));
            fs.mkdirSync(directory, { recursive: true });
            fs.writeFileSync(path.join(directory, directory === directories[3] ? 'app.asar' : 'fixture.txt'), directory);
          }
          fs.writeFileSync(path.join(installDir, 'LIRA.exe'), 'program fixture');
          fs.writeFileSync(path.join(installDir, 'Uninstall LIRA.exe'), 'uninstaller fixture');
          if (name === 'default-retention') fs.chmodSync(path.join(installDir, 'Uninstall LIRA.exe'), 0o444);
          const marker = path.join(installDir, 'lira-installation.ini');
          fs.writeFileSync(marker, '[installation]\r\nappId=com.aurorawhisperer.lira\r\n');
          const mixed = name === 'default-retention' || name === 'mixed-files-upgrade';
          const unrelated = [path.join(installDir, 'personal-document.txt'), path.join(installDir, 'resources', 'personal-backup.txt')];
          if (mixed) for (const file of unrelated) fs.writeFileSync(file, 'unrelated user file');
          // Vendor distribution is independent evidence for the package list.
          // A new Electron root file must be considered when updating cleanup.
          const packageFiles = name === 'default-retention'
            ? fs.readdirSync(path.join(path.dirname(require.resolve('electron/package.json')), 'dist'), { withFileTypes: true }).filter(entry => entry.isFile())
              .map(entry => entry.name === 'electron.exe' ? 'LIRA.exe' : entry.name === 'LICENSE' ? 'LICENSE.electron.txt' : entry.name)
            : [];
          for (const file of packageFiles) fs.writeFileSync(path.join(installDir, file), 'package file');
          if (name === 'linked-data') {
            fs.symlinkSync(outside, path.join(installDir, 'data', 'external'), 'junction');
          }
          if (name === 'linked-data-root' || name === 'linked-legacy-data') {
            const link = name === 'linked-data-root' ? directories[0] : path.dirname(legacyData);
            fs.renameSync(link, path.join(root, 'original-data'));
            fs.symlinkSync(outside, link, 'junction');
          }
          const invalidRoot = name.endsWith('install-root');
          let selectedDir = installDir;
          if (name === 'empty-install-root') selectedDir = '';
          if (name === 'drive-install-root') selectedDir = path.parse(root).root;
          if (name === 'linked-install-root') {
            selectedDir = path.join(root, 'installation-link');
            fs.symlinkSync(outside, selectedDir, 'junction');
          }
          const failureReport = path.join(root, 'uninstall-error.txt');
          const lockTarget = {
            'silent-retention': path.join(installDir, 'LIRA.exe'),
            'locked-logs': path.join(directories[1], 'fixture.txt'),
            'locked-uninstaller': path.join(installDir, 'Uninstall LIRA.exe'),
          }[name];
          const source = removal
            .replaceAll('$APPDATA', '${FIXTURE_APPDATA}')
            .replaceAll('$TEMP', '${FIXTURE_TEMP}')
            // Release only after Windows actually refused the first deletion.
            .replace('  liraApplicationFileBusy:', label => name === 'silent-retention'
              ? `${label}\n    StrCmp $R2 0 +3\n    System::Call 'kernel32::CloseHandle(p R2)'\n    StrCpy $R2 0`
              : label)
            .replace(/MessageBox MB_OK\|MB_ICONSTOP ("[^\n]+") \/SD IDOK/g, (_line, message) =>
              `FileOpen $9 "${quote(failureReport)}" w\nFileWriteUTF16LE $9 ${message}\nFileClose $9`);
          assert.doesNotMatch(source, /\$(?:APPDATA|LOCALAPPDATA|TEMP)\b|ReadReg|WriteReg|DeleteReg/);
          const script = path.join(root, 'fixture.nsi');
          const executable = path.join(root, 'fixture.exe');
          const uninstaller = path.join(root, 'fixture-uninstaller.exe');
          const ready = path.join(root, 'uninstaller-ready');
          fs.writeFileSync(
            script,
            [
              'Unicode true',
              'Name "LIRA isolated uninstall test"',
              'RequestExecutionLevel user',
              '!include MUI2.nsh',
              '!define BUILD_UNINSTALLER',
              `!addincludedir "${quote(path.resolve(__dirname, '../../node_modules/app-builder-lib/templates/nsis/include'))}"`,
              '!include StdUtils.nsh',
              `!addplugindir /x86-unicode "${quote(plugins)}"`,
              `OutFile "${quote(executable)}"`,
              `!define FIXTURE_APPDATA "${quote(appData)}"`,
              `!define FIXTURE_TEMP "${quote(tempDir)}"`,
              '!define APP_PACKAGE_NAME "lira"',
              'Var installMode',
              flags.build(),
              '!pragma warning error 6000',
              source,
              // electron-builder loads the project's include before common.nsh defines these names.
              '!define APP_EXECUTABLE_FILENAME "LIRA.exe"',
              '!define UNINSTALL_FILENAME "Uninstall LIRA.exe"',
              '!insertmacro liraDeclareApplicationFileRemoval',
              '!insertmacro customUnWelcomePage',
              '!insertmacro MUI_UNPAGE_INSTFILES',
              '!insertmacro MUI_UNPAGE_FINISH',
              '!insertmacro MUI_LANGUAGE "SimpChinese"',
              'Function .onInit',
              `WriteUninstaller "${quote(uninstaller)}"`,
              'SetErrorLevel 0',
              'Quit',
              'FunctionEnd',
              'Function un.onInit',
              `FileOpen $9 "${quote(ready)}" w`,
              'FileClose $9',
              '!insertmacro customUnInit',
              `StrCpy $INSTDIR "${quote(selectedDir)}"`,
              'StrCpy $installMode "current"',
              `StrCpy $liraDeleteDataConfirmed "${approved ? '1' : '0'}"`,
              `SetSilent ${silent ? 'silent' : 'normal'}`,
              ...(lockTarget ? [
                `System::Call 'kernel32::CreateFileW(w "${quote(lockTarget)}", i 0x80000000, i 3, p 0, i 3, i 0, p 0) p .R2'`,
                'StrCmp $R2 -1 0 +3',
                'SetErrorLevel 3',
                'Quit',
              ] : []),
              // Invalid-root fixtures execute only validation, never the removal macro.
              `!insertmacro ${invalidRoot ? 'liraValidateUninstallDirectory' : 'customRemoveFiles'}`,
              'SetErrorLevel 0',
              'Quit',
              'FunctionEnd',
              'Section',
              'SectionEnd',
              'Section "Uninstall"',
              '!insertmacro customUnInstall',
              'SectionEnd',
            ].join('\n'),
          );
          const build = spawnSync(compiler, ['/V2', '-INPUTCHARSET', 'UTF8', script], {
            encoding: 'utf8',
            windowsHide: true,
            timeout: 30000,
          });
          assert.equal(build.error, undefined);
          assert.equal(build.status, 0, build.stdout + build.stderr);
          const writeUninstaller = spawnSync(executable, ['/S'], {
            windowsHide: true,
            timeout: 10000,
          });
          assert.equal(writeUninstaller.error, undefined);
          assert.equal(writeUninstaller.status, 0);
          const status = await runUninstaller(uninstaller, installDir, updated, ready, tempDir);
          assert.ok(fs.existsSync(ready), 'the uninstaller must enter its isolated removal fixture');
          const failed = invalidRoot || name.startsWith('locked-');
          const failure = fs.existsSync(failureReport) ? fs.readFileSync(failureReport, 'utf16le') : '';
          assert.equal(status, failed ? 2 : 0, `${name}\n${failure}`);
          const retainsData = !approved || silent || updated;
          assert.equal(fs.existsSync(marker), retainsData);
          for (const directory of [directories[0], legacyData, legacyBrowser]) {
            assert.equal(fs.existsSync(directory), retainsData, directory);
            if (retainsData) assert.equal(fs.readFileSync(path.join(directory, 'fixture.txt'), 'utf8'), directory);
          }
          if (!failed) {
            for (const directory of directories.slice(1, 3)) {
              assert.equal(fs.existsSync(directory), updated, directory);
            }
            assert.equal(fs.existsSync(directories[3]), mixed);
            assert.equal(fs.existsSync(path.join(installDir, 'LIRA.exe')), false);
            assert.equal(fs.existsSync(installDir), retainsData);
            if (mixed) for (const file of unrelated) assert.equal(fs.readFileSync(file, 'utf8'), 'unrelated user file');
            for (const file of packageFiles) assert.equal(fs.existsSync(path.join(installDir, file)), false, file);
          } else if (name === 'locked-uninstaller') {
            assert.ok(failure.includes(lockTarget), failure);
            assert.equal(fs.existsSync(path.join(installDir, 'LIRA.exe')), false);
          } else {
            assert.equal(fs.readFileSync(path.join(directories[1], 'fixture.txt'), 'utf8'), directories[1]);
          }
          assert.equal(fs.existsSync(path.join(installDir, 'Uninstall LIRA.exe')), failed);
          for (const directory of [outside, backup]) {
            assert.equal(fs.readFileSync(path.join(directory, 'fixture.txt'), 'utf8'), directory);
          }
        } finally {
          const resolved = fs.realpathSync(root);
          assert.equal(path.dirname(resolved), fs.realpathSync(os.tmpdir()));
          assert.ok(path.basename(resolved).startsWith('lira-uninstall-test-'));
          fs.rmSync(resolved, { recursive: true, force: true });
        }
      });
    }
  },
);
