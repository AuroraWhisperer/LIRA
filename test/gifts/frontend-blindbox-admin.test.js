'use strict';

const assert = require('node:assert/strict');

const path = require('node:path');
const test = require('node:test');
const { loadModuleExports } = require('../helpers/frontend-modules');
const { createClock } = require('../helpers/toast-dom');

const ROOT_DIR = path.join(__dirname, '../..');

test('blind box calendar fits each month while keeping its weekday positions', async () => {
  const elements = new Map();
  function element() {
    const classes = new Set();
    const listeners = new Map();
    return {
      dataset: {}, children: [],
      classList: {
        toggle(name, active) {
          if (active) classes.add(name);
          else classes.delete(name);
        },
        contains: (name) => classes.has(name),
      },
      setAttribute() {}, focus() {},
      addEventListener: (name, listener) => listeners.set(name, listener),
      click: () => listeners.get('click')?.(),
      querySelector: () => null, querySelectorAll: () => [],
      append(child) { this.children.push(child); },
      replaceChildren(fragment) { this.children = fragment.children; },
    };
  }
  function getElementById(id) {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  }
  const days = getElementById('blindBoxAnalysisDateDays');
  days.querySelectorAll = () => days.children;
  const { createBlindBoxDatePicker } = await loadModuleExports(
    path.join(ROOT_DIR, 'public', 'js', 'admin', 'gifts', 'blindbox-analysis-dates.js'),
    {
      document: {
        getElementById, addEventListener() {},
        createElement: element, createDocumentFragment: element,
      },
    },
  );
  const picker = createBlindBoxDatePicker({ onChange() {} });
  for (const [month, dayCount, weekdayOffset] of [
    ['2021-02', 28, 0],
    ['2024-02', 29, 3],
  ]) {
    const firstDate = `${month}-01`;
    picker.setSelection({ startDate: firstDate, endDate: firstDate });
    getElementById('blindBoxAnalysisDateTrigger').click();
    const monthDays = days.children.filter((button) => !button.classList.contains('is-outside'));
    assert.equal(monthDays.length, dayCount, month);
    assert.equal(days.children.indexOf(monthDays[0]), weekdayOffset, `${month} keeps weekday alignment`);
    assert.equal(monthDays.at(-1).dataset.date, `${month}-${dayCount}`, month);
  }
});

async function createAnalysisHarness({ autoResolve = false, filters = {}, startAt = new Date(2026, 10, 26, 12) } = {}) {
  const elements = new Map();
  const optionCounts = { created: 0 };
  const element = (id = '') => {
    if (id && elements.has(id)) return elements.get(id);
    const listeners = new Map();
    const node = {
      id, hidden: true, dataset: {}, textContent: '', innerHTML: '', disabled: false,
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      addEventListener: (name, listener) => listeners.set(name, listener),
      emit: (name, event) => listeners.get(name)?.(event),
      setAttribute() {}, getAttribute: () => null, focus() {}, children: [],
      replaceChildren(...children) { this.children = children; },
      querySelector: () => element(), querySelectorAll: () => [],
    };
    if (id) elements.set(id, node);
    return node;
  };
  const clock = createClock();
  const start = startAt.getTime();
  class ClockDate extends Date {
    constructor(...args) { super(...(args.length ? args : [start + clock.now()])); }
    static now() { return start + clock.now(); }
  }
  const requests = [];
  const window = {};
  const document = Object.assign(new EventTarget(), {
    hidden: false, readyState: 'complete', activeElement: null, body: element(),
    getElementById: (id) => element(id), querySelector: () => null, querySelectorAll: () => [],
  });
  const [{ giftAnalysis }, { eventBus }, { stateService }] = await loadModuleExports([
    path.join(ROOT_DIR, 'public/js/admin/gifts/blindbox-analysis.js'),
    path.join(ROOT_DIR, 'public/js/shared/event-bus.js'),
    path.join(ROOT_DIR, 'public/js/admin/state.js'),
  ], {
    window,
    HTMLElement: class {},
    Option: class {
      constructor(label, value) { this.textContent = label; this.value = value; optionCounts.created += 1; }
    },
    AbortController,
    URLSearchParams,
    document,
    ...clock,
    Date: ClockDate,
    fetch: (url, { signal }) => {
      const request = Promise.withResolvers();
      requests.push({ url, signal, ...request });
      if (autoResolve) request.resolve(result(1));
      return request.promise;
    },
  });
  function result(count, selectedFilters = filters, table = {}) {
    return { ok: true, text: async () => JSON.stringify({ ok: true, data: {
      filters: selectedFilters, summary: { boxCount: count }, items: [], pagination: {}, ...table,
    } }) };
  }
  const clickSort = (sort) => element('blindBoxAnalysisHead').emit('click', {
    target: { closest: () => ({ dataset: { blindSort: sort } }) },
  });
  const reconnect = (viewRevision) => {
    stateService.applySnapshot({ gifts: { viewRevision } }, Infinity, true);
    eventBus.emit('gift:received', { reason: 'connect' });
  };
  return { giftAnalysis, eventBus, clock, requests, element, optionCounts, clickSort, reconnect,
    setHidden(hidden) {
      document.hidden = hidden;
      document.dispatchEvent(new Event('visibilitychange'));
    },
    async finish(index, count = 1, selectedFilters, table) {
      requests[index].resolve(result(count, selectedFilters, table));
      await new Promise(setImmediate);
    } };
}

test('today analysis refreshes at each local midnight and closes its timer', async () => {
  const { giftAnalysis, clock, requests } = await createAnalysisHarness({ autoResolve: true, startAt: new Date(2026, 10, 26, 23, 59, 59) });
  giftAnalysis.open();
  await new Promise(setImmediate);
  clock.tick(1000);
  await new Promise(setImmediate);
  assert.equal(requests.length, 2);
  clock.tick(24 * 60 * 60 * 1000);
  await new Promise(setImmediate);
  assert.equal(requests.length, 3);
  giftAnalysis.close();
  clock.tick(24 * 60 * 60 * 1000);
  assert.equal(requests.length, 3);
});

test('hidden analysis resumes the requested order and rejects stale reads across midnight and source changes', async () => {
  const { giftAnalysis, clock, requests, element, finish, clickSort, reconnect, setHidden } =
    await createAnalysisHarness({ startAt: new Date(2026, 10, 26, 23, 59, 59) });
  reconnect('a');
  giftAnalysis.open({ viewer: 'uid:a' });
  await finish(0, 2, { selectedViewer: 'uid:a' }, { sort: 'profit', direction: 'desc' });
  clickSort('profit');
  setHidden(true);
  assert.equal(requests[1].signal.aborted, true);
  await finish(1, 99);
  assert.equal(element('blindBoxAnalysisCount').textContent, '2');
  setHidden(false);
  assert.match(requests[2].url, /sort=profit&direction=asc&viewer=uid%3Aa/);
  await finish(2, 3, { selectedViewer: 'uid:a' }, { sort: 'profit', direction: 'asc' });
  element('blindBoxAnalysisNext').emit('click');
  setHidden(true);
  clock.tick(2000);
  assert.equal(requests.length, 4);
  setHidden(false);
  assert.match(requests[4].url, /page=1&.*direction=asc&viewer=uid%3Aa/);
  await finish(4, 4, { selectedViewer: 'uid:a' }, { sort: 'profit', direction: 'asc' });
  setHidden(true);
  reconnect('b');
  reconnect('b');
  assert.equal(requests.length, 5);
  setHidden(false);
  assert.doesNotMatch(requests[5].url, /viewer=|sort=/);
  assert.equal(element('blindBoxAnalysisCount').textContent, '0');
  await finish(5, 5);
  await finish(3, 99);
  assert.equal(element('blindBoxAnalysisCount').textContent, '5');
  giftAnalysis.close();
});

test('open blind box analysis refreshes throughout continuous gift traffic and stops after closing', async () => {
  const filters = { viewers: Array.from({ length: 1000 }, (_, i) => ({ value: `uid:${i}`, label: `Viewer ${i}` })) };
  const { giftAnalysis, eventBus, clock, requests, optionCounts } = await createAnalysisHarness({ autoResolve: true, filters });

  eventBus.emit('gift:received', { reason: 'bilibili:gift' });
  clock.tick(1000);
  assert.equal(requests.length, 0, 'a closed workspace ignores gift events');
  giftAnalysis.open();
  await new Promise(setImmediate);
  assert.equal(requests.length, 1);
  const initialOptions = optionCounts.created;
  assert.match(requests[0].url, /^\/api\/gifts\/blind-box-analysis\?view=users&page=1/);
  for (let i = 0; i < 240; i++) {
    eventBus.emit('gift:received', { reason: 'bilibili:gift' });
    clock.tick(250);
    await new Promise(setImmediate);
  }
  assert.equal(requests.length, 121, 'continuous gifts share bounded refreshes without postponing them forever');
  assert.equal(optionCounts.created, initialOptions, 'unchanged refreshes retain the filter options');
  giftAnalysis.close();
  eventBus.emit('gift:received', { reason: 'bilibili:gift' });
  clock.tick(1000);
  assert.equal(requests.length, 121);
});

test('blind box filter selections update without replacing unchanged options and changed labels rebuild', async () => {
  const { giftAnalysis, eventBus, clock, element, finish } = await createAnalysisHarness();
  const viewers = [{ value: 'uid:a', label: 'A' }, { value: 'uid:b', label: 'B' }];
  giftAnalysis.open();
  await finish(0, 1, { viewers, selectedViewer: 'uid:a', boxes: ['Box A'] });
  const viewerSelect = element('blindBoxAnalysisViewer');
  const original = viewerSelect.children;
  viewerSelect.emit('change', { target: { value: 'uid:b' } });
  await finish(1, 2, { viewers, selectedViewer: 'uid:b', boxes: ['Box A'] });
  assert.equal(viewerSelect.children, original);
  assert.equal(viewerSelect.value, 'uid:b');
  eventBus.emit('gift:received');
  clock.tick(500);
  await finish(2, 3, { viewers: [{ value: 'uid:b', label: 'Renamed B' }], selectedViewer: 'uid:b', boxes: [] });
  assert.equal(viewerSelect.children.length, 2);
  assert.equal(viewerSelect.children[1].textContent, 'Renamed B');
  assert.equal(viewerSelect.value, 'uid:b');
  assert.equal(element('blindBoxAnalysisBox').children.length, 1);
  giftAnalysis.close();
});

test('empty opening records distinguish expired details from a filter with no openings', async () => {
  const { giftAnalysis, element, finish } = await createAnalysisHarness();
  const body = element('blindBoxAnalysisBody');
  giftAnalysis.open({ view: 'records' });
  await finish(0, 1);
  assert.match(body.innerHTML, /保留期/);
  element('blindBoxAnalysisBox').emit('change', { target: { value: '另一个盒型' } });
  await finish(1, 0);
  assert.doesNotMatch(body.innerHTML, /保留期/);
  giftAnalysis.close();
});

test('blind box sorting resets the page and carries the selected order through pagination and filters', async () => {
  const { giftAnalysis, element, requests, finish, clickSort } = await createAnalysisHarness();
  const filters = { selectedBox: '红盒' };
  const query = () => {
    const params = new URL(requests.at(-1).url, 'http://localhost').searchParams;
    return ['sort', 'direction', 'page', 'box', 'viewer'].map(key => params.get(key));
  };
  const reply = (sort, direction, page) => finish(requests.length - 1, 25, filters, {
    sort, direction, pagination: { page, totalPages: 2 },
  });
  giftAnalysis.open({ view: 'records', box: '红盒' });
  await reply('createdAt', 'desc', 1);
  element('blindBoxAnalysisNext').emit('click');
  await reply('createdAt', 'desc', 2);
  clickSort('profit');
  assert.deepEqual(query(), ['profit', 'desc', '1', '红盒', null]);
  await reply('profit', 'desc', 1);
  clickSort('profit');
  assert.deepEqual(query(), ['profit', 'asc', '1', '红盒', null]);
  await reply('profit', 'asc', 1);
  element('blindBoxAnalysisNext').emit('click');
  assert.deepEqual(query(), ['profit', 'asc', '2', '红盒', null]);
  await reply('profit', 'asc', 2);
  element('blindBoxAnalysisViewer').emit('change', { target: { value: 'uid:b' } });
  assert.deepEqual(query(), ['profit', 'asc', '1', '红盒', 'uid:b']);
  giftAnalysis.close();
});

test('blind box header and retry button repeat a failed sort from the last displayed order', async () => {
  const { giftAnalysis, requests, element, clickSort, finish } = await createAnalysisHarness();
  giftAnalysis.open();
  await finish(0, 3, {}, { sort: 'profit', direction: 'desc' });
  const fail = async () => {
    requests.at(-1).resolve({ ok: false, status: 503, text: async () => '' });
    await new Promise(setImmediate);
  };
  clickSort('profit');
  await fail();
  assert.match(element('blindBoxAnalysisHead').innerHTML, /aria-sort="descending"/);
  clickSort('profit');
  await fail();
  element('blindBoxAnalysisRetry').emit('click');
  assert.deepEqual(requests.slice(1).map(({ url }) => {
    const params = new URL(url, 'http://localhost').searchParams;
    return `${params.get('sort')} ${params.get('direction')}`;
  }), ['profit asc', 'profit asc', 'profit asc']);
  await finish(3, 3, {}, { sort: 'profit', direction: 'asc' });
  assert.match(element('blindBoxAnalysisHead').innerHTML, /aria-sort="ascending"/);
  giftAnalysis.close();
});

test('gift refreshes finish slow analysis reads while newer filters and closing reject stale results', async () => {
  const { giftAnalysis, eventBus, clock, requests, element, finish } = await createAnalysisHarness();
  giftAnalysis.open();
  for (let i = 0; i < 4; i++) {
    eventBus.emit('gift:received', { reason: 'bilibili:gift' });
    clock.tick(250);
  }
  assert.equal(requests.length, 1, 'gift refreshes cannot continuously abort a slow read');
  assert.equal(requests[0].signal.aborted, false);
  await finish(0);
  clock.tick(500);
  assert.equal(requests.length, 2);
  eventBus.emit('gift:received', { reason: 'bilibili:gift' });
  clock.tick(1000);
  assert.equal(requests.length, 2);
  element('blindBoxAnalysisViewer').emit('change', { target: { value: 'uid:new' } });
  assert.equal(requests.length, 3);
  assert.equal(requests[1].signal.aborted, true);
  assert.match(requests[2].url, /viewer=uid%3Anew/);
  await finish(2, 9);
  await finish(1, 2);
  assert.equal(element('blindBoxAnalysisCount').textContent, '9');
  clock.tick(1000);
  assert.equal(requests.length, 3, 'the newer filtered read consumes earlier invalidation');
  giftAnalysis.open();
  giftAnalysis.close();
  assert.equal(requests[3].signal.aborted, true);
  await finish(3, 20);
  assert.equal(element('blindBoxAnalysisCount').textContent, '9');
});

test('source changes reset blind box analysis filters and reject old reads while reconnect consumes queued refreshes', async () => {
  const { giftAnalysis, eventBus, clock, requests, element, finish, clickSort, reconnect } = await createAnalysisHarness();
  const oldFilters = { selectedViewer: 'uid:old', viewers: [{ value: 'uid:old', label: 'Old viewer' }],
    selectedBox: 'Old box', boxes: ['Old box'] };
  reconnect('source-a');
  giftAnalysis.open({ viewer: 'uid:old', box: 'Old box' });
  await finish(0, 5, oldFilters);
  element('blindBoxAnalysisNext').emit('click');
  eventBus.emit('gift:received', { reason: 'gift:source' });
  assert.equal(requests[1].signal.aborted, true);
  assert.equal(requests.length, 3);
  const sourceQuery = new URL(requests[2].url, 'http://localhost').searchParams;
  assert.equal(sourceQuery.get('page'), '1');
  assert.equal(sourceQuery.has('viewer'), false);
  assert.equal(sourceQuery.has('box'), false);
  assert.equal(element('blindBoxAnalysisViewer').children.length, 1);
  assert.equal(element('blindBoxAnalysisBox').children.length, 1);
  assert.equal(element('blindBoxAnalysisCount').textContent, '0');
  await finish(2, 10, {}, { sort: 'profit', direction: 'desc' });
  await finish(1, 99, oldFilters);
  assert.equal(element('blindBoxAnalysisCount').textContent, '10');
  assert.equal(element('blindBoxAnalysisViewer').value, '');
  clickSort('profit');
  await finish(3, 10, {}, { sort: 'profit', direction: 'asc' });
  eventBus.emit('gift:received', { reason: 'bilibili:gift' });
  reconnect('source-a');
  assert.equal(requests.length, 5);
  assert.match(requests[4].url, /sort=profit&direction=asc/);
  reconnect('source-b');
  assert.equal(requests.length, 6);
  assert.equal(requests[4].signal.aborted, true);
  assert.doesNotMatch(requests[5].url, /[?&](sort|direction)=/);
  await finish(5, 8, {}, { sort: 'profit', direction: 'desc' });
  await finish(4, 99, {}, { sort: 'profit', direction: 'asc' });
  clock.tick(1000);
  assert.equal(requests.length, 6, 'reconnect consumes the queued ordinary gift refresh');
  assert.equal(element('blindBoxAnalysisCount').textContent, '8');
  giftAnalysis.close();
  eventBus.emit('gift:received', { reason: 'gift:source' });
  assert.equal(requests.length, 6, 'closed workspaces clear old data without reading');
  assert.equal(element('blindBoxAnalysisCount').textContent, '0');
});

test('blindbox controls keep a stable IPv4 source URL that follows saved settings', async () => {
  const elements = {
    blindboxOverlayTop: { value: '' },
    blindboxOverlayTitle: { value: '  盲盒 & 观众  ' },
    blindboxWinnersOnly: { checked: true },
    blindboxHeartBoxOnly: { checked: true },
    blindboxOverlayUrl: {},
  };
  const { localOverlayOrigin } = await loadModuleExports(path.join(ROOT_DIR, 'public/js/shared/utils.js'));
  const { createBlindboxSettings } = await loadModuleExports(path.join(ROOT_DIR, 'public/js/admin/settings-blindbox.js'));
  const settings = createBlindboxSettings({
    documentRef: { getElementById: (id) => elements[id] },
    locationRef: { protocol: 'http:', hostname: 'localhost', port: '3012' },
    localOverlayOrigin,
    value: (id) => elements[id].value,
  });
  elements.blindboxOverlayTop.value = '4';
  settings.updateOverlayUrl();
  assert.equal(elements.blindboxOverlayUrl.textContent, 'http://127.0.0.1:3012/blindbox');
  elements.blindboxOverlayTop.value = '';
  elements.blindboxOverlayTitle.value = '';
  elements.blindboxWinnersOnly.checked = false;
  elements.blindboxHeartBoxOnly.checked = false;
  assert.equal(settings.buildOverlayUrl(), 'http://127.0.0.1:3012/blindbox');
});

async function createBlindboxAppearanceHarness() {
  const document = require('../helpers/parameter-dom').createParameterDocument();
  const field = id => document.getElementById(id);
  const listeners = new Map();
  const writes = [];
  document.defaultView = { addEventListener: (name, listener) => listeners.set(name, listener) };
  field('blindboxWinnersOnly').type = 'checkbox';
  field('blindboxOverlayTitle').type = 'text';
  const { createBlindboxSettings } = await loadModuleExports(
    path.join(ROOT_DIR, 'public/js/admin/settings-blindbox.js'), { document, location: { search: '' }, URLSearchParams },
  );
  createBlindboxSettings({
    documentRef: document, toast() {}, getGifts: () => null, getState: () => null,
    localOverlayOrigin: () => 'http://127.0.0.1',
    saveSettings(patch) {
      const request = Promise.withResolvers();
      writes.push({ patch, ...request });
      return request.promise;
    },
  }).init();
  return { document, field, writes,
    receive: settings => listeners.get('app:settings-state')({ detail: settings }),
    blur(input) { document.activeElement = null; input.listeners.blur?.(); },
  };
}

test('blindbox fields catch up with the latest focused snapshot on blur without saving it back', async () => {
  const { document, field, writes, receive, blur } = await createBlindboxAppearanceHarness();
  const winners = field('blindboxWinnersOnly');
  const title = field('blindboxOverlayTitle');
  receive({ blindboxWinnersOnly: 'true', blindboxOverlayTitle: 'Client' });
  document.activeElement = winners;
  receive({ blindboxWinnersOnly: 'false' });
  blur(winners);
  assert.equal(winners.checked, false);

  document.activeElement = title;
  receive({ blindboxOverlayTitle: 'Canvas A' });
  receive({ blindboxOverlayTitle: 'Canvas B' });
  assert.equal(title.value, 'Client', 'the snapshot does not interrupt a focused text field');
  blur(title);
  assert.equal(title.value, 'Canvas B');
  assert.equal(writes.length, 0, 'catching up must not submit a stale value');
});

test('blindbox native change before blur preserves the submitted edit over an earlier snapshot', async () => {
  const { document, field, writes, receive, blur } = await createBlindboxAppearanceHarness();
  const title = field('blindboxOverlayTitle');
  receive({ blindboxOverlayTitle: 'Client' });
  document.activeElement = title;
  title.value = 'Client edit';
  title.listeners.input();
  receive({ blindboxOverlayTitle: 'Canvas edit' });
  title.listeners.change();
  blur(title);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].patch.blindboxOverlayTitle, 'Client edit');
  assert.equal(title.value, 'Client edit', 'blur cannot replace the pending local submission');
  receive({ blindboxOverlayTitle: 'Client edit' });
  writes[0].resolve();
  await new Promise(setImmediate);
  assert.equal(title.value, 'Client edit');
});

test('blindbox castle stepper clamps at zero and respects remaining visibility toggle', async () => {
  const { field, writes, receive } = await createBlindboxAppearanceHarness();
  const showRemaining = field('blindboxShowCastlesRemaining');
  showRemaining.type = 'checkbox';
  const remaining = field('blindboxCastlesRemaining');
  remaining.type = 'number';
  const dec = field('blindboxCastlesDec');
  const inc = field('blindboxCastlesInc');

  receive({ blindboxHeartBoxOnly: 'true', blindboxShowCastlesRemaining: 'false', blindboxCastlesRemaining: '0' });
  assert.equal(dec.disabled, true);
  assert.equal(inc.disabled, true);
  inc.listeners.click?.();
  assert.equal(writes.length, 0, 'disabled stepper does not write');

  receive({ blindboxShowCastlesRemaining: 'true', blindboxCastlesRemaining: '0' });
  assert.equal(dec.disabled, false);
  assert.equal(inc.disabled, false);
  dec.listeners.click?.();
  assert.equal(writes.length, 0, 'clamping at zero skips redundant writes');

  inc.listeners.click?.();
  assert.equal(remaining.value, '1');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].patch.blindboxCastlesRemaining, '1');

  dec.listeners.click?.();
  assert.equal(remaining.value, '0');
  assert.equal(writes.length, 2);
  assert.equal(writes[1].patch.blindboxCastlesRemaining, '0');
});

test('blindbox style buttons save selection, update live preview, and sync incoming snapshots', async () => {
  const { field, writes, receive } = await createBlindboxAppearanceHarness();
  const picker = field('blindboxStylePicker');
  const buttons = picker.children;
  assert.deepEqual(
    buttons.map(btn => btn.dataset.blindboxStyleOption),
    ['classic', 'porcelain', 'layers', 'prism', 'podium'],
  );
  const byStyle = Object.fromEntries(buttons.map(btn => [btn.dataset.blindboxStyleOption, btn]));
  assert.equal(byStyle.classic.getAttribute('aria-pressed'), 'true');
  assert.equal(byStyle.podium.getAttribute('aria-pressed'), 'false');

  byStyle.podium.listeners.click?.();
  assert.equal(writes.length, 1);
  assert.deepEqual({ ...writes[0].patch }, { blindboxStyle: 'podium' });
  assert.equal(byStyle.podium.getAttribute('aria-pressed'), 'true');
  assert.equal(byStyle.classic.getAttribute('aria-pressed'), 'false');
  assert.equal(field('blindboxPreviewCanvas').children[0]?.dataset.blindboxStyle, 'podium');
  assert.equal(field('blindboxThemeSwatches').hidden, true);
  assert.match(field('blindboxThemeFontLabel').textContent, /固定亮色适配配色/);
  writes[0].resolve();
  await new Promise(setImmediate);

  receive({ blindboxStyle: 'porcelain', overlayFontFamily: 'PingFang SC' });
  assert.equal(writes.length, 1, 'incoming snapshot must not write back');
  assert.equal(byStyle.porcelain.getAttribute('aria-pressed'), 'true');
  assert.equal(byStyle.podium.getAttribute('aria-pressed'), 'false');
  assert.equal(field('blindboxPreviewCanvas').children[0]?.dataset.blindboxStyle, 'porcelain');

  receive({ blindboxStyle: 'classic' });
  assert.equal(byStyle.classic.getAttribute('aria-pressed'), 'true');
  assert.equal(field('blindboxThemeSwatches').hidden, false);
  assert.match(field('blindboxThemeFontLabel').textContent, /与点歌板共用字体和配色/);
});

test('classic blindbox desktop preview follows the same saved theme as a published canvas layer', async () => {
  const { field, receive, writes } = await createBlindboxAppearanceHarness();
  const { DEFAULT_SETTINGS } = require('../../src/storage/settings-defaults');
  const { createSceneSharedAppearance } = require('../../src/server/scene-shared-appearance');
  const values = { ...DEFAULT_SETTINGS, themeFontScale: '1.4', themeRadius: '24', backdropBlur: '8',
    glowIntensity: '4', enableGradient: 'true', gradientEnd: '#345678' };
  const context = { settings: { get: () => values, setMany: patch => Object.assign(values, patch) }, system: {} };
  const snapshot = { blindboxStyle: 'classic', themeRadius: '8' };
  const canvas = createSceneSharedAppearance(context).read('blindbox', snapshot);
  assert.equal(canvas.themeRadius, '24');
  assert.equal(canvas.gradientEnd, '#345678');
  receive(values);
  let panel = field('blindboxPreviewCanvas').children[0];
  assert.equal(panel.style['--overlay-radius'], '24px');
  assert.equal(panel.style['--overlay-font-scale'], '1.4');
  assert.ok(panel.classList.contains('gradient-bg'));
  assert.equal(panel.style['--overlay-gradient-b'], '120');

  const scale = field('blindboxAppearance-themeFontScale');
  scale.value = '1.6';
  scale.listeners.change();
  assert.deepEqual({ ...writes[0].patch }, { themeFontScale: '1.6' });
  context.settings.setMany(writes[0].patch);
  writes[0].resolve();
  assert.equal(createSceneSharedAppearance(context).read('blindbox', snapshot).themeFontScale, '1.6');

  createSceneSharedAppearance(context).patch('blindbox', snapshot, { glowIntensity: '12', enableGradient: 'false' });
  receive(values);
  panel = field('blindboxPreviewCanvas').children[0];
  assert.equal(panel.style['--overlay-glow-size'], '12px');
  assert.ok(!panel.classList.contains('gradient-bg'));
  assert.equal(snapshot.themeRadius, '8');
});
