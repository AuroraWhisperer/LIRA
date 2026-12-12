'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { loadModuleExports } = require('../helpers/frontend-modules');

const ROOT_DIR = path.resolve(__dirname, '../..');
const DESKTOP_LYRIC_MODULE = path.join(ROOT_DIR, 'public/js/admin/desktop-lyric.js');

function createFontNode(tagName = 'select') {
  return {
    tagName: tagName.toUpperCase(), children: [], dataset: {}, value: '', textContent: '',
    prepend(child) { child.parentNode = this; this.children.unshift(child); },
    insertBefore(child, reference) {
      child.remove();
      child.parentNode = this;
      this.children.splice(reference ? this.children.indexOf(reference) : this.children.length, 0, child);
      return child;
    },
    appendChild(child) { child.parentNode = this; this.children.push(child); return child; },
    replaceChildren(...children) {
      this.children = []; children.forEach(child => this.appendChild(child));
      this.value = children[0]?.value || '';
    },
    remove() {
      if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(child => child !== this);
    },
    querySelector(selector) {
      const key = selector.includes('data-local-fonts') ? 'localFonts'
        : selector.includes('data-saved-fonts') ? 'savedFonts' : 'sharedFonts';
      return this.children.find(child => child.dataset[key] === 'true') || null;
    },
    get options() { return this.children.flatMap(child => child.tagName === 'OPTGROUP' ? child.children : [child]); },
  };
}

async function initFontSelect(queryLocalFonts, fonts) {
  const select = createFontNode();
  const elements = new Map([
    ['desktopLyricForm', { addEventListener() {} }],
    ['desktopLyricFontFamily', select],
  ]);
  let queryCount = 0;
  const { createDesktopLyric } = await loadModuleExports(DESKTOP_LYRIC_MODULE, {
    console: { ...console, warn() {} },
    document: {
      createElement: createFontNode,
      fonts,
      getElementById: id => elements.get(id) || null,
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    window: {
      addEventListener() {},
      queryLocalFonts() {
        queryCount += 1;
        return queryLocalFonts();
      },
    },
  });
  createDesktopLyric({ forms: {}, preview: { init() {} } }).initDesktopLyricForm();
  await nextTurn();
  assert.equal(queryCount, 1);
  return select;
}

test('desktop lyric settings automatically offer local fonts', async () => {
  const select = await initFontSelect(async () => [{ family: '宋体' }]);
  assert.ok(select.options.some(option => option.value === '"宋体"' && !option.disabled));
});

test('desktop lyric local font detection keeps built-ins when permission is denied', async () => {
  const faces = [{ family: 'Lira Kuaile', status: 'loaded' }];
  faces.load = async descriptor => faces.filter(face => descriptor.includes(`"${face.family}"`));
  const select = await initFontSelect(async () => {
    throw new DOMException('Permission denied', 'NotAllowedError');
  }, faces);
  assert.ok(select.options.some(option => option.value === '"Lira Kuaile"' && !option.disabled));
  assert.equal(select.querySelector('optgroup[data-local-fonts="true"]'), null);
});

test('desktop lyric settings debounce input and serialize the latest automatic save', async () => {
  const listeners = new Map();
  const windowListeners = new Map();
  const saves = [];
  const form = {
    addEventListener(type, handler) {
      listeners.set(type, handler);
    },
  };
  const autosaveState = { dataset: {}, setAttribute() {}, classList: { toggle() {} } };
  const resetListeners = new Map();
  let confirmReset = false;
  const values = {
    desktopLyricFontFamily: 'Microsoft YaHei',
    desktopLyricTextColor: '#123456',
    desktopLyricSungColor: '#ff220080',
    desktopLyricFontSize: '56',
    desktopLyricShadowBlur: '8',
    desktopLyricShowRoma: 'false',
  };
  const elements = new Map(Object.entries(values).map(([id, value]) => [id, { value }]));
  const numberListeners = new Map();
  elements.get('desktopLyricFontSize').addEventListener = () => {};
  elements.set('desktopLyricFontSizeNumber', {
    value: values.desktopLyricFontSize, addEventListener: (type, handler) => numberListeners.set(type, handler),
  });
  elements.set('desktopLyricSungColorInherited', { checked: true });
  elements.set('desktopLyricFontFamily', Object.assign(createFontNode(), { value: values.desktopLyricFontFamily }));
  const lyricSourceInputs = [
    { value: 'netease', checked: true },
    { value: 'qq', checked: false },
  ];
  const smartLyricMatch = { checked: true };
  elements.set('desktopLyricForm', form);
  elements.set('desktopLyricAutosaveState', autosaveState);
  elements.set('weSingSmartLyricMatch', smartLyricMatch);
  elements.set('desktopLyricResetBtn', {
    addEventListener(type, handler) {
      resetListeners.set(type, handler);
    },
  });
  let scheduledTimer = null;
  let saveGate = Promise.withResolvers();
  let authoritativeSettings = {};
  const [{ createDesktopLyric }, { FormsService }, { setValue }, { DESKTOP_LYRIC_DEFAULTS }] = await loadModuleExports([
    DESKTOP_LYRIC_MODULE,
    path.join(ROOT_DIR, 'public/js/admin/forms.js'),
    path.join(ROOT_DIR, 'public/js/shared/utils.js'),
    path.join(ROOT_DIR, 'public/js/lyrics/desktop-lyric-defaults.js'),
  ], {
    document: {
      createElement: createFontNode,
      getElementById(id) {
        return elements.get(id) || null;
      },
      querySelector(selector) {
        if (selector === 'input[name="weSingLyricSource"]:checked') {
          return lyricSourceInputs.find((input) => input.checked) || null;
        }
        return null;
      },
      querySelectorAll(selector) {
        if (selector === 'input[name="weSingLyricSource"]') return lyricSourceInputs;
        return [];
      },
    },
    setTimeout(callback) {
      scheduledTimer = callback;
      return 1;
    },
    clearTimeout() {
      scheduledTimer = null;
    },
    window: {
      addEventListener(type, handler) {
        windowListeners.set(type, handler);
      },
    },
  });

  const rangeForms = new FormsService();
  rangeForms.refreshParameterRanges = () => {};
  const desktopLyric = createDesktopLyric({
    utils: { setValue, dangerConfirm: async () => confirmReset },
    forms: {
      bindRangePair(id, ...args) {
        if (id === 'desktopLyricFontSize') rangeForms.bindRangePair(id, ...args);
      },
    },
    preview: { init() {}, applySettings() {} },
    async saveSettings(patch) {
      saves.push(patch);
      const saved = { ...authoritativeSettings, ...patch };
      authoritativeSettings = saved;
      await saveGate.promise;
      return saved;
    },
    confirmSettings: async () => authoritativeSettings,
  });
  desktopLyric.initDesktopLyricForm();

  listeners.get('input')();
  assert.equal(saves.length, 0);
  assert.equal(scheduledTimer, null);
  const receiveSettings = settings => {
    authoritativeSettings = settings;
    windowListeners.get('app:settings-state')({ detail: settings });
  };
  receiveSettings({
    ...values,
    desktopLyricEnabled: 'false',
    advancedLyricEnabled: 'true',
    advancedLyricLayout: 'corners',
    advancedLyricMaterial: 'chalk',
    weSingLyricSource: 'netease',
    weSingSmartLyricMatch: 'true',
  });
  assert.equal(elements.get('desktopLyricShowRoma').checked, false, 'The saved romanization choice is restored.');
  const fontSizeNumber = elements.get('desktopLyricFontSizeNumber');
  fontSizeNumber.value = '6';
  receiveSettings({ ...authoritativeSettings, unrelatedSetting: 'changed' });
  assert.equal(fontSizeNumber.value, '6', 'an unrelated broadcast preserves an unfinished number entry');
  numberListeners.get('input')();
  listeners.get('input')();
  assert.equal(fontSizeNumber.value, '6', 'A partially typed number must survive local draft updates.');
  fontSizeNumber.value = '60';
  numberListeners.get('input')();
  listeners.get('input')();
  scheduledTimer();
  assert.equal(saves.length, 1);
  assert.equal(saves[0].desktopLyricFontSize, '60');
  assert.equal(Object.hasOwn(saves[0], 'desktopLyricTextColor'), false, 'Only edited fields are submitted.');
  assert.equal(elements.get('desktopLyricSungColorInherited').checked, false);
  assert.equal(elements.get('desktopLyricFontFamily').value, 'Microsoft YaHei', 'An explicitly saved font is preserved.');
  assert.equal(Object.hasOwn(saves[0], 'desktopLyricFallbackFontFamily'), false,
    'Changing visible settings must not overwrite the retired fallback field.');

  lyricSourceInputs[0].checked = false;
  lyricSourceInputs[1].checked = true;
  smartLyricMatch.checked = false;
  listeners.get('change')();
  receiveSettings({ ...authoritativeSettings,
    desktopLyricShadowBlur: '19',
    weSingLyricSource: 'netease', weSingSmartLyricMatch: 'true' });
  assert.equal(lyricSourceInputs[0].checked, false);
  assert.equal(lyricSourceInputs[1].checked, true);
  assert.equal(smartLyricMatch.checked, false);

  elements.get('desktopLyricFontSize').value = '64';
  elements.get('desktopLyricSungColorInherited').checked = true;
  elements.get('desktopLyricShowRoma').checked = true;
  elements.get('desktopLyricTextColor').value = '#abcdef80';
  listeners.get('change')();
  assert.equal(saves.length, 1, 'a second write waits for the in-flight request');
  saveGate.resolve();
  await nextTurn();

  assert.equal(saves.length, 2);
  assert.equal(saves[1].desktopLyricFontSize, '64');
  assert.equal(saves[1].desktopLyricSungColor, '');
  assert.equal(saves[1].desktopLyricShowRoma, 'true');
  assert.equal(saves[1].desktopLyricTextColor, '#abcdef80');
  assert.equal(saves[1].weSingLyricSource, 'qq');
  assert.equal(saves[1].weSingSmartLyricMatch, 'false');
  assert.equal(Object.hasOwn(saves[1], 'desktopLyricShadowBlur'), false,
    'A pending desktop save cannot overwrite another field just saved from the canvas.');
  assert.equal(elements.get('desktopLyricShadowBlur').value, '19');

  await resetListeners.get('click')();
  assert.equal(saves.length, 2, 'cancelled reset keeps the saved settings');
  confirmReset = true;
  await resetListeners.get('click')();
  assert.equal(saves.length, 3);
  assert.equal(saves[2].desktopLyricFontSize, DESKTOP_LYRIC_DEFAULTS.desktopLyricFontSize);
  assert.equal(Object.hasOwn(saves[2], 'weSingLyricSource'), false);
  assert.equal(lyricSourceInputs[1].checked, true);
  assert.equal(smartLyricMatch.checked, false);
  assert.equal(Object.hasOwn(saves[2], 'advancedLyricLayout'), false, 'Basic reset must preserve the advanced composition.');
  assert.equal(desktopLyric.collectDesktopLyric().advancedLyricLayout, 'corners');
  assert.equal(desktopLyric.collectDesktopLyric().advancedLyricMaterial, 'chalk');
  assert.equal(Object.hasOwn(saves[2], 'desktopLyricEnabled'), false, 'Appearance edits preserve legacy output settings.');
  assert.equal(Object.hasOwn(saves[2], 'advancedLyricEnabled'), false);

  await nextTurn();
  saveGate = Promise.withResolvers();
  elements.get('desktopLyricFontSize').value = '68';
  listeners.get('change')();
  assert.equal(saves.at(-1).desktopLyricFontSize, '68');
  receiveSettings(authoritativeSettings);
  receiveSettings({ ...authoritativeSettings, desktopLyricFontSize: '70' });
  saveGate.resolve();
  await nextTurn();
  assert.equal(elements.get('desktopLyricFontSize').value, '70',
    'A late automatic-save response must not overwrite a newer canvas setting.');
  assert.equal(autosaveState.dataset.state, 'error', 'A superseded save must not claim success.');
});
