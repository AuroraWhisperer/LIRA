'use strict';

const base = require('../package.json').build;
const windowsTpm = require('./build-windows-tpm');
const verifyInstallerArtifact = require('./verify-client-installer');

module.exports = {
  ...base,
  extraMetadata: { liraWindowsTpm: true },
  async beforePack({ packager }) {
    packager.platformSpecificBuildOptions.signtoolOptions.publisherName = [await windowsTpm.stageSignedHelper()];
  },
  artifactBuildCompleted: event => verifyInstallerArtifact(event, windowsTpm.requiredSignerPin(process.env.LIRA_WINDOWS_TPM_SIGNER_SHA256)),
  forceCodeSigning: true,
  electronFuses: { ...base.electronFuses, enableEmbeddedAsarIntegrityValidation: true, onlyLoadAppFromAsar: true },
  files: [...base.files, {
    from: 'tmp/windows-tpm-build', to: 'src/electron/license', filter: ['windows-tpm-release.json'],
  }],
  extraResources: [...(base.extraResources || []), {
    from: 'tmp/windows-tpm-build', to: 'app.asar.unpacked/windows-tpm', filter: ['Lira.WindowsTpm.dll'],
  }],
  win: {
    ...base.win,
    signtoolOptions: { ...base.win.signtoolOptions, signingHashAlgorithms: ['sha256'], sign: './scripts/sign-windows.js' },
  },
};
