'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { execFileSync } = require('node:child_process');
const { verifyAudioBuild } = require('../../scripts/audio-build-integrity');
const { createScratchDirectory, removeScratchDirectory, SCRATCH_ROOT } = require('../helpers/scratch-directory');

function checkNativeBuild(root) {
  const projectRoot = createScratchDirectory('audio-build-check-');
  const write = (name, bytes) => {
    const filename = path.join(projectRoot, name);
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    fs.writeFileSync(filename, bytes);
  };
  const run = (command, args) => execFileSync(command, args, { cwd: projectRoot, windowsHide: true,
    encoding: 'utf8', timeout: 90000, env: { ...process.env, DOTNET_CLI_TELEMETRY_OPTOUT: '1' } });
  try {
    for (const name of ['global.json', 'Directory.Build.props', 'scripts/build-audio-assistant.js',
      'scripts/audio-build-integrity.js']) write(name, fs.readFileSync(path.join(root, name)));
    write('native/audio-assistant/AudioAssistant.csproj', `<Project Sdk="Microsoft.NET.Sdk">
      <PropertyGroup><OutputType>Exe</OutputType><TargetFramework>net10.0</TargetFramework>
      <RuntimeIdentifiers>win-x64</RuntimeIdentifiers><RestorePackagesWithLockFile>true</RestorePackagesWithLockFile>
      <ImplicitUsings>enable</ImplicitUsings><AssemblyName>LiraAudioAssistant</AssemblyName>
      <UseSharedCompilation>false</UseSharedCompilation><NuGetAudit>false</NuGetAudit></PropertyGroup>
    </Project>`);
    write('native/audio-assistant/Program.cs', 'Console.WriteLine("old-code");\n');
    // The main native build has already restored this SDK's runtime packs.
    write('NuGet.Config', '<configuration><packageSources><clear /></packageSources></configuration>');
    for (const name of ['qq-split.onnx', 'rubberband-x64.dll', 'EarTrumpet-LICENSE.txt', 'NAudio-LICENSE.txt',
      'ONNXRuntime-LICENSE.txt', 'ONNXRuntime-ThirdPartyNotices.txt', 'RubberBand-LICENSE.txt'])
      write(`vendor/${name}`, `synthetic ${name}`);
    run('dotnet', ['restore', 'native/audio-assistant/AudioAssistant.csproj', '-r', 'win-x64']);
    const build = () => run(process.execPath, [__filename, 'build', projectRoot]);
    build();
    const output = path.join(projectRoot, 'build/audio-assistant');
    const executable = path.join(output, 'LiraAudioAssistant.exe');
    assert.equal(run(executable, []).trim(), 'old-code');
    const before = verifyAudioBuild(output, projectRoot);
    const program = path.join(projectRoot, 'native/audio-assistant/Program.cs');
    const timestamp = fs.statSync(program);
    write('native/audio-assistant/Program.cs', 'Console.WriteLine("new-code");\n');
    fs.utimesSync(program, timestamp.atime, timestamp.mtime);
    build();
    const after = verifyAudioBuild(output, projectRoot);
    assert.equal(run(executable, []).trim(), 'new-code', 'Restored source timestamps must not retain old compiled behavior');
    assert.notEqual(after.sourceSha256, before.sourceSha256);
    assert.notEqual(after.assemblySha256, before.assemblySha256);
    console.log('Native build provenance checks passed: changed source with preserved timestamps recompiles.');
  } finally {
    assert.equal(path.dirname(fs.realpathSync(projectRoot)), fs.realpathSync(SCRATCH_ROOT));
    removeScratchDirectory(projectRoot);
  }
}

if (require.main === module) {
  const projectRoot = process.argv[3];
  const filename = path.join(projectRoot, 'scripts/build-audio-assistant.js');
  process.argv = [process.execPath, filename, path.join(projectRoot, 'vendor')];
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    require: createRequire(path.resolve(__dirname, '../../scripts/build-audio-assistant.js')),
    __dirname: path.dirname(filename), process, console,
  }, { filename });
}

module.exports = { checkNativeBuild };
