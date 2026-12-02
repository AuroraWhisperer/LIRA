'use strict';

/**
 * Owns the Electron `powerMonitor` resume listener and resolves the current
 * license manager for each event.
 */
function createLicenseResumeHandler({
  powerMonitor,
  getLicenseManager,
  afterResume = () => {},
  writeLog = () => {},
} = {}) {
  if (!powerMonitor) throw new Error('powerMonitor is required');
  if (typeof getLicenseManager !== 'function') throw new Error('getLicenseManager must be a function');

  let resumeHandler = null;

  function register() {
    unregister();
    resumeHandler = async function onResume() {
      const manager = getLicenseManager();
      if (!manager) return;
      // Authorization listeners already start recovery when the session changes.
      let stateChanged = false;
      const unsubscribe = manager.onStateChanged(() => { stateChanged = true; });
      const isCurrent = () => !stateChanged && resumeHandler === onResume &&
        manager === getLicenseManager() && manager.isAuthorized();
      try {
        await manager.resume();
        if (isCurrent()) await afterResume(isCurrent);
      } catch (error) {
        writeLog('license-resume-check', error);
      } finally {
        unsubscribe();
      }
    };
    powerMonitor.on('resume', resumeHandler);
  }

  function unregister() {
    if (!resumeHandler) return;
    powerMonitor.removeListener('resume', resumeHandler);
    resumeHandler = null;
  }

  return {
    register,
    unregister,
    get isRegistered() {
      return resumeHandler !== null;
    },
  };
}

module.exports = { createLicenseResumeHandler };
