'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { handleApi } = require('../../src/server/api-routes');
const {
  DEFAULT_LABELS,
  cleanClockLabel,
  getClockConfig,
  normalizeClockSettingValue,
} = require('../../src/server/clock-contract');
const settingsRoutes = require('../../src/server/routes/settings-routes');
const { DEFAULT_SETTINGS } = require('../../src/storage/settings-store');
const { CLOCK_FLIP_COLORS: FLIP_COLORS } = require('../../public/js/shared/clock-settings.js');
const { loadModuleExports } = require('../helpers/frontend-modules');
const { assertClockRoundTrip } = require('../helpers/clock-round-trip');

const ROOT_DIR = path.join(__dirname, '../..');
const CLOCK_ENTRY = path.join(ROOT_DIR, 'public', 'js', 'overlays', 'clock.js');
const CLOCK_PREVIEW_ENTRY = path.join(ROOT_DIR, 'public', 'js', 'admin', 'clock-preview.js');
const MOON_DEFAULTS = { moonMode: 'light', moonIntervalSeconds: 30 };
const read = (...parts) => fs.readFileSync(path.join(ROOT_DIR, ...parts), 'utf8');

test('clock overlay script never writes markup through innerHTML', () => {
  assert.doesNotMatch(read('public', 'js', 'overlays', 'clock.js'), /innerHTML/);
});

test('clock reads fall back per stored JSON field and omit fields missing from older settings', () => {
  const legacy = getClockConfig({});
  assert.ok(!Object.hasOwn(legacy, 'styleOptions') && !Object.hasOwn(legacy, 'styleParameters'));

  const badOptions = getClockConfig({ clockStyleOptions: '{"peach":{"unknown":true}}',
    clockStyleParameters: '{"peach":{"shadow":{"x":-0,"opacity":25}}}' });
  assert.deepEqual(badOptions.styleOptions, getClockConfig({ clockStyleOptions: '{}' }).styleOptions);
  assert.equal(badOptions.styleParameters.peach.shadow.x, 0);
  assert.equal(badOptions.styleParameters.peach.shadow.opacity, 25);

  const badParameters = getClockConfig({ clockStyleOptions: '{"peach":{"showDate":false}}', clockStyleParameters: '{' });
  assert.equal(badParameters.showDate, false);
  assert.deepEqual(badParameters.styleParameters, {});
});

test('clock settings are persisted through validated keys and exposed by the clock page read-only capability', async () => {
  assert.equal(cleanClockLabel('\u0000  今晚   一起值班  '), '今晚 一起值班');
  assert.equal(cleanClockLabel('abcdefghijklmnopq'), 'abcdefghijklmnop');
  const fallback = getClockConfig({ clockStyle: 'space', clockShowDate: 'maybe', clockShowSeconds: 'maybe',
    clockHourFormat: '48', clockLabel: '' });
  assert.equal(fallback.style, 'peach');
  assert.equal(fallback.showDate, true);
  assert.equal(fallback.showSeconds, true);
  assert.equal(fallback.hourFormat, '24');
  assert.equal(fallback.label, DEFAULT_LABELS.peach);

  const writes = [];
  let configureCalls = 0;
  const context = {
    settings: {
      defaults: DEFAULT_SETTINGS,
      get() {
        return Object.fromEntries(writes);
      },
      setMany(values) {
        writes.push(...Object.entries(values));
        return Object.keys(values);
      },
    },
    bilibili: {
      configure() {
        configureCalls += 1;
      },
    },
    broadcastSnapshot() {},
    system: {
      getState() {
        return { settings: {} };
      },
    },
  };
  const response = {
    writeHead(status) {
      this.status = status;
    },
    end(value) {
      this.payload = JSON.parse(value);
    },
  };

  await settingsRoutes.routes['POST /api/settings'](
    context,
    {
      async body() {
        return { clockStyle: 'space' };
      },
    },
    response,
  );
  assert.equal(response.status, 400);
  assert.deepEqual(writes, []);
  assert.equal(configureCalls, 0);

  await settingsRoutes.routes['POST /api/settings'](
    context,
    { async body() { return { clockStyle: 'flip', clockFlipFaceColor: 'url(invalid)' }; } },
    response,
  );
  assert.equal(response.status, 400);
  assert.deepEqual(writes, [], 'an invalid color rejects the whole settings patch');

  await settingsRoutes.routes['POST /api/settings'](
    context,
    {
      async body() {
        return {
          clockStyle: ' starlight ',
          clockShowDate: 0,
          clockShowSeconds: '1',
          clockHourFormat: 12,
          clockLabel: '\u0000  今晚   一起值班  ',
          clockFlipFrameColor: '#e4e4e4',
          clockFlipFaceColor: '#ffffff',
          clockFlipTextColor: '#123ABC',
        };
      },
    },
    response,
  );
  assert.equal(response.status, 200);
  assert.deepEqual(Object.fromEntries(writes.filter(([key]) => key !== 'clockStyleOptions')), {
    clockStyle: 'starlight', clockShowDate: 'false', clockShowSeconds: 'true', clockHourFormat: '12',
    clockLabel: '今晚 一起值班', clockFlipFrameColor: '#e4e4e4', clockFlipFaceColor: '#ffffff', clockFlipTextColor: '#123abc',
  });
  assert.equal(configureCalls, 1);

  const publicResponse = {
    writeHead(status) {
      this.status = status;
    },
    end(value) {
      this.payload = JSON.parse(value);
    },
  };
  await handleApi(
    { ...context, sessionToken: 'required-token' },
    {
      method: 'GET',
      headers: {
        authorization: `Bearer ${require('../../src/server/access-policy').createOverlayToken('required-token', 'clock')}`,
      },
    },
    publicResponse,
    new URL('http://127.0.0.1:3000/api/clock/config'),
  );
  assert.equal(publicResponse.status, 200);
  assert.partialDeepStrictEqual(publicResponse.payload, {
    ok: true,
    data: {
      style: 'starlight', showDate: false, showSeconds: true, hourFormat: '12', label: '今晚 一起值班',
      flipFrameColor: '#e4e4e4', flipFaceColor: '#ffffff', flipTextColor: '#123abc',
      styleOptions: { starlight: { label: '今晚 一起值班' }, peach: { label: DEFAULT_LABELS.peach } },
    },
  });
});

test('fixed clock URLs preserve explicit visibility, hour format and empty labels', async () => {
  const style = 'digital';
  const overlay = await loadModuleExports(CLOCK_ENTRY, { URLSearchParams });
  const admin = await loadModuleExports(CLOCK_PREVIEW_ENTRY, { URL });
  const config = {
    ...FLIP_COLORS, ...MOON_DEFAULTS,
    style,
    showDate: false,
    showSeconds: true,
    hourFormat: '12',
    label: '',
  };

  const fixedUrl = admin.buildClockUrl('http://127.0.0.1:3000/clock', config);
  const params = new URL(fixedUrl).searchParams;
  const queryConfig = overlay.readClockConfig(params);
  const merged = overlay.mergeClockConfig({ ...config, showDate: true, showSeconds: false, hourFormat: '24', label: 'Saved label' }, queryConfig, params);
  assert.equal(merged.style, style);
  assert.equal(merged.showDate, false);
  assert.equal(merged.showSeconds, true);
  assert.equal(merged.hour12, true);
  assert.equal(merged.label, '');
});

test('clock overlay loads saved settings while explicit legacy parameters still override each field', async () => {
  const module = await loadModuleExports(CLOCK_ENTRY, { URLSearchParams });
  const saved = {
    style: 'starlight',
    showDate: false,
    showSeconds: false,
    hourFormat: '12',
    label: '自定义夜班',
  };

  let params = new URLSearchParams('');
  let merged = module.mergeClockConfig(saved, module.readClockConfig(params), params);
  assert.equal(merged.style, saved.style);
  assert.equal(merged.showDate, false);
  assert.equal(merged.showSeconds, false);
  assert.equal(merged.hour12, true);
  assert.equal(merged.label, saved.label);

  params = new URLSearchParams('style=peach&seconds=1');
  merged = module.mergeClockConfig(saved, module.readClockConfig(params), params);
  assert.equal(merged.style, 'peach');
  assert.equal(merged.showSeconds, true);
  assert.equal(merged.showDate, false);
  assert.equal(merged.hour12, true);
  assert.equal(merged.label, DEFAULT_LABELS.peach);

  params = new URLSearchParams('label=');
  merged = module.mergeClockConfig(saved, module.readClockConfig(params), params);
  assert.equal(merged.style, 'starlight');
  assert.equal(merged.label, DEFAULT_LABELS.starlight);
});

test('clock URLs select their saved style profile before applying explicit overrides', async () => {
  const overlay = await loadModuleExports(CLOCK_ENTRY, { URLSearchParams });
  const saved = {
    style: 'starlight', showDate: true, showSeconds: true, label: '当前客户端样式',
    styleOptions: { peach: { showDate: false, showSeconds: false, hourFormat: '12', label: '', flipFaceColor: '#123456' } },
  };
  const params = new URLSearchParams('style=peach&seconds=1');
  const merged = overlay.mergeClockConfig(saved, overlay.readClockConfig(params), params);
  assert.equal(merged.style, 'peach');
  assert.equal(merged.showDate, false);
  assert.equal(merged.showSeconds, true);
  assert.equal(merged.hour12, true);
  assert.equal(merged.flipFaceColor, '#123456');
  assert.equal(merged.label, DEFAULT_LABELS.peach);
  saved.styleOptions.peach.label = '该样式的自定义文案';
  assert.equal(overlay.mergeClockConfig(saved, overlay.readClockConfig(params), params).label, '该样式的自定义文案');
});

test('clock card keeps custom text that matches another style default', async () => {
  const module = await loadModuleExports(CLOCK_PREVIEW_ENTRY);
  assert.equal(module.usesDefaultClockLabel('peach', DEFAULT_LABELS.peach), true);
  assert.equal(module.usesDefaultClockLabel('peach', DEFAULT_LABELS.starlight), false);
  assert.equal(module.usesDefaultClockLabel('timeline-horizontal', ''), true);
});

test('choosing the native clock underlying imported CSS removes the CSS and keeps the label', async () => {
  const { clockStyleChange } = await loadModuleExports(CLOCK_PREVIEW_ENTRY);
  const draft = { style: 'peach', label: '自定义文案', cssStyle: { id: 'imported', engine: 'native' } };
  const selected = { ...draft, ...clockStyleChange(draft, 'peach') };
  assert.equal(selected.cssStyle, null);
  assert.equal(selected.label, draft.label);
});

test('flip colors are validated, persisted and exposed only through the clock projection', async () => {
  const admin = await loadModuleExports(CLOCK_PREVIEW_ENTRY, { URL });
  const overlay = await loadModuleExports(CLOCK_ENTRY, { URLSearchParams });
  const config = { ...MOON_DEFAULTS, style: 'flip', showDate: true, showSeconds: true, hourFormat: '24', label: '',
    flipFrameColor: '#cb69e380', flipFaceColor: '#ffffff', flipTextColor: '#bc59d6' };
  assertClockRoundTrip(config);
  assert.equal(normalizeClockSettingValue('clockFlipTextColor', ' #ABCDEF '), '#abcdef');
  for (const bad of ['red', '#fff', '#abcdzz', 'url(https://example.test)', '', null]) {
    assert.equal(normalizeClockSettingValue('clockFlipFaceColor', bad), null);
  }
  const params = new URL(admin.buildClockUrl('http://127.0.0.1:3000/clock', config)).searchParams;
  assert.equal(overlay.readClockConfig(params).flipFrameColor, config.flipFrameColor);
  params.delete('flipFaceColor');
  params.set('flipTextColor', 'bad');
  const merged = overlay.mergeClockConfig({ ...config, flipFaceColor: '#123456' }, overlay.readClockConfig(params), params);
  assert.equal(merged.flipFrameColor, '#cb69e380');
  assert.equal(merged.flipFaceColor, '#123456');
  assert.equal(merged.flipTextColor, FLIP_COLORS.flipTextColor);
  assert.equal(getClockConfig({ clockStyle: 'orbit' }).style, 'orbit');
  assert.equal(getClockConfig({ clockStyle: 'flip', clockFlipFaceColor: 'invalid' }).flipFaceColor, FLIP_COLORS.flipFaceColor);
});

test('moon palettes round-trip through settings, scene appearances and scoped overlay responses', async () => {
  const { normalizeSettingsPatch } = require('../../src/server/settings-contract');
  const { normalizeSceneConfig } = require('../../src/server/scene-components');
  const admin = await loadModuleExports(CLOCK_PREVIEW_ENTRY, { URL });
  const overlay = await loadModuleExports(CLOCK_ENTRY, { URLSearchParams });
  for (const mode of ['light', 'dark', 'auto']) {
    const config = { ...getClockConfig({ clockStyle: 'moonlit-fan' }), moonMode: mode, moonIntervalSeconds: 7 };
    assert.equal(normalizeClockSettingValue('clockMoonMode', mode), mode);
    const params = new URL(admin.buildClockUrl('http://127.0.0.1:3000/clock', config)).searchParams;
    assert.equal(overlay.readClockConfig(params).moonMode, mode);
    assert.equal(overlay.readClockConfig(params).moonIntervalSeconds, 7);
  }
  assertClockRoundTrip({ ...getClockConfig({ clockStyle: 'moonlit-fan' }), moonMode: 'auto', moonIntervalSeconds: 7 });
  for (const value of ['', 'night', true, null]) {
    assert.ok(normalizeSettingsPatch({ clockMoonMode: value }, DEFAULT_SETTINGS).error);
  }
  for (const value of ['', 0, -1, 1.5, 86401, 'NaN', true, null]) {
    assert.ok(normalizeSettingsPatch({ clockMoonIntervalSeconds: value }, DEFAULT_SETTINGS).error);
  }
  assert.equal(getClockConfig({ clockMoonMode: 'bad', clockMoonIntervalSeconds: 0 }).moonMode, 'light');
  assert.equal(getClockConfig({ clockMoonIntervalSeconds: 0 }).moonIntervalSeconds, 30);
  const legacy = { style: 'moonlit-fan', showDate: true, showSeconds: true, hourFormat: '24', label: '', ...FLIP_COLORS };
  assert.deepEqual(normalizeSceneConfig('clock', legacy), { ...legacy, ...MOON_DEFAULTS });
  assert.throws(() => normalizeSceneConfig('clock', { ...legacy, moonMode: 'bad' }), { code: 'INVALID_SCENE_CONFIG' });
  const params = new URLSearchParams('moonMode=dark');
  const merged = overlay.mergeClockConfig({ ...legacy, moonMode: 'auto', moonIntervalSeconds: 7 },
    overlay.readClockConfig(params), params);
  assert.equal(merged.moonMode, 'dark');
  assert.equal(merged.moonIntervalSeconds, 7);
});
