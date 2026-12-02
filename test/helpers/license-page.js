'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { loadModuleExports } = require('./frontend-modules');
const SCRIPT = path.resolve(__dirname, '../../public/js/license.js');
const CONFIRM = path.resolve(__dirname, '../../public/js/shared/confirmation-dialog.js');
const initialStatus = fs.readFileSync(path.resolve(__dirname, '../../public/pages/license.html'), 'utf8')
  .match(/id="licenseStatus"[^>]*>([^<]*)</)[1].trim();

async function createLicensePage(result = { state: 'needs_activation' }, { bridge, confirm, timers } = {}) {
  const elements = new Map();
  const windowEvents = new Map();
  const submissions = [];
  const document = { getElementById, createElement: () => ({}) };
  function getElementById(id) {
    if (!elements.has(id)) {
      const attributes = new Map();
      elements.set(id, {
        value: '',
        type: id === 'licensePassword' ? 'password' : '',
        textContent: id === 'licenseStatus' ? initialStatus : '',
        className: '',
        hidden: false,
        disabled: false,
        dataset: {},
        listeners: new Map(),
        focus() { document.activeElement = this; },
        replaceChildren(...options) { this.children = options; },
        addEventListener(event, listener) {
          this.listeners.set(event, listener);
        },
        setAttribute(name, value) {
          attributes.set(name, value);
        },
        getAttribute(name) {
          return attributes.get(name);
        },
      });
    }
    return elements.get(id);
  }
  await loadModuleExports(SCRIPT, {
    document, setTimeout, clearTimeout, ...timers,
    window: {
      liraLicense: {
        async activate(input) {
          submissions.push(input);
          return result;
        },
        ...bridge,
      },
      addEventListener(type, listener) { windowEvents.set(type, listener); },
    },
  }, {
    moduleFixtures: confirm ? new Map([[CONFIRM, { showConfirmationDialog: confirm }]]) : new Map(),
  });
  await new Promise(setImmediate);
  if (!bridge) {
    getElementById('licenseAccountName').value = 'test-account';
    getElementById('licenseActivationCode').value = 'TEST-CODE';
  }
  return {
    getElementById, submissions, document,
    click: id => getElementById(id).listeners.get('click')?.(),
    select(name) {
      const element = getElementById('licenseAccountSelect');
      element.value = name;
      return element.listeners.get('change')();
    },
    windowEvent: type => windowEvents.get(type)?.(),
    submit: () =>
      getElementById('licenseForm').listeners.get('submit')({
        preventDefault() {},
      }),
    dispatchPasswordEvent(type, event = {}) {
      const listener = getElementById('licensePassword').listeners.get(type);
      const dispatchedEvent = {
        isComposing: false,
        data: null,
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        ...event,
      };
      listener?.(dispatchedEvent);
      return dispatchedEvent;
    },
  };
}

module.exports = { createLicensePage };
