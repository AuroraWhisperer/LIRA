'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const fontArg = '--lira-lyric-fonts=';
const fontSheet = process.argv.find(arg => arg.startsWith(fontArg))?.slice(fontArg.length);
if (fontSheet) {
  window.addEventListener('DOMContentLoaded', () => {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.crossOrigin = 'anonymous';
    link.href = fontSheet;
    document.head.append(link);
  }, { once: true });
}

// The first admin snapshot can arrive before the page's module has subscribed.
const pending = new Map();
const listeners = new Set();
ipcRenderer.on('floating-lyrics:update', (_event, update) => {
  if (!listeners.size) pending.set(update.kind, update);
  else for (const listener of listeners) listener(update);
});

contextBridge.exposeInMainWorld('floatingLyricView', {
  onUpdate(callback) {
    if (typeof callback !== 'function') return () => {};
    listeners.add(callback);
    for (const update of pending.values()) callback(update);
    pending.clear();
    return () => { listeners.delete(callback); };
  },
});
