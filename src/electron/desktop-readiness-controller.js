'use strict';

const { LicenseState } = require('./license/license-runtime-policy');

function createDesktopReadinessController({
  licenseManager,
  runtime,
  remoteGiftController,
  cloudSyncController,
  getMainWindow,
  baseUrl,
  writeLog,
  audioComponent,
  audioAssistant,
}) {
  let active = false;
  let disposed = false;
  let windowReady = false;
  let audioMayBeActive = false;
  let recoveryGeneration = 0;
  const initialRoute =
    licenseManager.getState() === LicenseState.AUTHORIZED && runtime.isGiftCatalogInitialized() ? 'admin' : 'license';
  const navigation = createMainNavigation({
    getMainWindow,
    baseUrl,
    writeLog,
  });
  const navigateMain = navigation.navigate;
  let unsubscribeCatalog = null;
  let unsubscribeLicense = null;

  function resumeAuthorizedWork(startup) {
    audioMayBeActive = true;
    if (windowReady) prepareAudio();
    runtime.initializeFontLibrary?.()?.catch?.(error => writeLog('font-library', error));
    const generation = recoveryGeneration;
    const authorizationGeneration = licenseManager.getAuthorizationGeneration();
    // Source switching must freeze before waiting for cloud restoration.
    const giftStart = remoteGiftController?.start();
    const cloudReady = startup
      ? cloudSyncController?.start().catch((error) => writeLog('cloud-sync', error))
      : cloudSyncController?.whenIdle();
    const resume = cloudReady?.then(() => {
      if (
        active &&
        generation === recoveryGeneration &&
        authorizationGeneration === licenseManager.getAuthorizationGeneration() &&
        licenseManager.getState() === LicenseState.AUTHORIZED
      ) {
        return runtime.resumeAuthorizedWork?.();
      }
    });
    Promise.all([giftStart, resume]).catch((error) => writeLog('license-resume', error));
  }

  function prepareAudio() {
    audioComponent?.initialize().catch(error => writeLog('audio-component', error));
  }

  function onWindowReady() {
    if (disposed || windowReady) return;
    windowReady = true;
    if (active && licenseManager.getState() === LicenseState.AUTHORIZED) prepareAudio();
  }

  function onCatalogChanged(snapshot) {
    if (
      active &&
      snapshot?.status === 'ready' &&
      licenseManager.getState() === LicenseState.AUTHORIZED &&
      runtime.isGiftCatalogInitialized()
    ) {
      navigateMain('admin');
    }
  }

  function onLicenseChanged(snapshot) {
    if (!active) return;
    recoveryGeneration += 1;
    writeLog('license-state', {
      event: 'changed',
      state: snapshot.state,
      error: snapshot.error || null,
    });
    if (snapshot.state === LicenseState.AUTHORIZED) {
      resumeAuthorizedWork(false);
      const ready = runtime.isGiftCatalogInitialized();
      navigateMain(ready ? 'admin' : 'license');
      refreshGiftCatalog(runtime, ready ? 'authorized-session' : 'first-authorization', writeLog);
    } else {
      remoteGiftController?.stop();
    }
    if (
      snapshot.state !== LicenseState.AUTHORIZED &&
      snapshot.state !== LicenseState.CHECKING &&
      snapshot.state !== LicenseState.AUTHORIZING
    ) {
      if (audioMayBeActive) {
        audioMayBeActive = false;
        audioAssistant?.invoke('stop').then(({ ok, error }) => {
          if (!ok) writeLog('audio-assistant-stop', error);
        });
      }
      runtime.pauseAuthorizedWork?.();
      navigateMain('license');
    }
  }

  function start() {
    if (active || disposed) return;
    active = true;
    unsubscribeCatalog = runtime.onGiftCatalogInitializationStateChanged(onCatalogChanged);
    unsubscribeLicense = licenseManager.onStateChanged(onLicenseChanged);
    navigateMain(initialRoute);
    if (licenseManager.getState() === LicenseState.AUTHORIZED) {
      resumeAuthorizedWork(true);
      refreshGiftCatalog(
        runtime,
        runtime.isGiftCatalogInitialized() ? 'authorized-startup' : 'first-authorized-startup',
        writeLog,
      );
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    active = false;
    recoveryGeneration += 1;
    navigation.dispose();
    unsubscribeCatalog?.();
    unsubscribeLicense?.();
  }

  function onAccountSwitchAuthorized() {
    if (!active || licenseManager.getState() !== LicenseState.AUTHORIZED) return;
    // The switch IPC opened its own page. A same-workspace login can keep the existing authorized state.
    navigateMain(runtime.isGiftCatalogInitialized() ? 'admin' : 'license', { fromSwitcher: true });
  }

  return { initialRoute, start, onWindowReady, onAccountSwitchAuthorized, dispose };
}

function refreshGiftCatalog(runtime, reason, writeLog) {
  const initialization = runtime.initializeGiftCatalog({ force: true, reason });
  initialization?.catch?.((error) => writeLog('gift-catalog-initialization', error));
  return initialization;
}

// Navigation owns route deduplication and loadURL completion generations.
function createMainNavigation({ getMainWindow, baseUrl, writeLog }) {
  let active = true;
  let mainRoute = '';
  let loading = false;
  let navigationGeneration = 0;
  function navigateMain(route, { fromSwitcher = false } = {}) {
    const window = getMainWindow();
    if (!active || !window || window.isDestroyed()) return;
    if (mainRoute === route && (loading || !fromSwitcher)) return;
    mainRoute = route;
    loading = true;
    const generation = ++navigationGeneration;
    const pathname = route === 'admin' ? '/admin?desktop=1' : '/license';
    window.loadURL(baseUrl + pathname).then(() => {
      if (generation === navigationGeneration) loading = false;
    }, (error) => {
      if (active && generation === navigationGeneration && mainRoute === route) {
        loading = false;
        mainRoute = '';
      }
      writeLog('license-navigation', error);
    });
  }

  return {
    navigate: navigateMain,
    dispose() {
      active = false;
      navigationGeneration += 1;
    },
  };
}

module.exports = { createDesktopReadinessController };
