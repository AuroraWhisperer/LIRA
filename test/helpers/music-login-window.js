'use strict';

const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { KUGOU_LOGIN_CONFIG } = require('../../src/electron/kugou-music-auth');

function createMusicLoginFixture({ loadPending = false, getAuthState = async () => ({ loggedIn: false }),
  getSessionState = getAuthState, reservation, persistMusicCookieSnapshot = async () => ({ cookieCount: 0 }),
  authManager, cookies = new EventEmitter(), dataDir = 'synthetic-data' } = {}) {
  const timers = new Set();
  const asyncErrors = [];
  const external = [];
  const logs = [];
  let window;
  let finishLoad;
  const load = loadPending ? new Promise((resolve) => (finishLoad = resolve)) : Promise.resolve();
  class BrowserWindow extends EventEmitter {
    constructor() {
      super();
      window = this;
      this.destroyed = false;
      this.webContents = new EventEmitter();
      this.webContents.session = Object.assign(new EventEmitter(), {
        cookies, setPermissionRequestHandler() {}, setPermissionCheckHandler() {}, setDevicePermissionHandler() {},
      });
      this.webContents.setWindowOpenHandler = handler => { this.popup = handler; };
    }
    isDestroyed() {
      return this.destroyed;
    }
    loadURL() {
      return load;
    }
    close() {
      this.emit('close');
      this.destroy();
    }
    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      for (const listener of this.rawListeners('closed')) {
        Promise.resolve(listener.call(this)).catch((error) => asyncErrors.push(error));
      }
    }
  }
  const module = { exports: {} };
  const addTimer = (callback) => {
    timers.add(callback);
    return callback;
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../../src/electron/music-login-window.js'), 'utf8'), {
    module,
    console: { log() {} },
    setInterval: addTimer,
    setTimeout: addTimer,
    clearInterval: (timer) => timers.delete(timer),
    clearTimeout: (timer) => timers.delete(timer),
    require(name) {
      if (name === 'electron') return { BrowserWindow, shell: { openExternal: async (url) => external.push(url) } };
      if (name === './music-auth-manager') {
        return authManager || {
          prepareKugouLoginWindow: () => reservation,
          MUSIC_LOGIN_CONFIG: {
            qq: { name: 'QQ音乐', partition: 'test', loginUrl: 'https://y.qq.com/', allowedHosts: ['y.qq.com'] },
            kugou: KUGOU_LOGIN_CONFIG,
          },
          normalizeMusicPlatform: (value) => value,
          persistMusicCookieSnapshot,
          getMusicAuthState: getAuthState,
          getMusicSessionState: getSessionState,
        };
      }
      if (name === './login-window') {
        const shared = { exports: {} };
        vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../../src/electron/login-window.js'), 'utf8'), {
          module: shared,
          setInterval: addTimer,
          setTimeout: addTimer,
          clearInterval: (timer) => timers.delete(timer),
          clearTimeout: (timer) => timers.delete(timer),
          require: require('node:module').createRequire(path.join(__dirname, '../../src/electron/login-window.js')),
        });
        return shared.exports;
      }
      return require('node:module').createRequire(path.join(__dirname, '../../src/electron/music-login-window.js'))(name);
    },
  });
  return {
    open: (platform = 'qq', parent = null, signal) => module.exports.loginMusicAccount(parent, platform, dataDir, {
      signal, writeLog: (...args) => logs.push(args),
    }),
    logs,
    get window() {
      return window;
    },
    timers,
    asyncErrors,
    external,
    finishLoad: () => finishLoad(),
  };
}

module.exports = { createMusicLoginFixture };
