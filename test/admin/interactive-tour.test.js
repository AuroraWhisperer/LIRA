'use strict';

const assert = require('node:assert/strict');

const path = require('node:path');
const test = require('node:test');
const { loadModuleExports } = require('../helpers/frontend-modules');
const { startComponentPreviewServer } = require('../helpers/component-preview-server');
const { useSharedBrowser } = require('../helpers/shared-browser');
const { TOUR_CONFIG_FIRST_RUN_SHOWN_KEY } = require('../../public/js/admin/interactive-tour-config.js');

const openBrowserSession = useSharedBrowser();

async function openTour(t, content = '') {
  const server = await startComponentPreviewServer({ parentHtml: `<!doctype html><link rel="stylesheet" href="/css/styles-base.css"><link rel="stylesheet" href="/css/admin/toolbox/interactive-tour.css"><body>${content}</body>` });
  const browser = openBrowserSession();
  t.after(async () => { await browser.close(); await server.close(); });
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const url = `${server.origin}/preview-test-host`;
  assert.equal((await fetch(url)).status, 200);
  await page.goto(url);
  await page.evaluate(async () => {
    const { createInteractiveTourController } = await import('/js/admin/interactive-tour.js');
    window.tour = createInteractiveTourController();
  });
  return page;
}

let tour;
test.before(async () => {
  tour = await loadModuleExports(path.join(__dirname, '../..', 'public', 'js', 'admin', 'interactive-tour.js'), {
    window: {},
  });
});

function createStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem(key) {
      return values.has(key) ? values.get(key) : null;
    },
    setItem(key, value) {
      values.set(key, String(value));
    },
  };
}

test('tour auto-opens only once for a fresh installation profile', () => {
  const freshStorage = createStorage();

  assert.equal(tour.claimFirstRunTour(freshStorage), true);
  assert.equal(freshStorage.getItem(TOUR_CONFIG_FIRST_RUN_SHOWN_KEY), '1');
  assert.equal(tour.claimFirstRunTour(freshStorage), false);
});

test('tour version changes do not reopen it for existing installations', () => {
  const legacyCompletion = createStorage({ liraTourCompleted: '' });
  const oldCompletion = createStorage({ liraTourCompleted: '1' });
  const currentCompletion = createStorage({
    liraTourCompleted: String(tour.TOUR_VERSION),
  });

  assert.equal(tour.claimFirstRunTour(legacyCompletion), false);
  assert.equal(tour.claimFirstRunTour(oldCompletion), false);
  assert.equal(tour.claimFirstRunTour(currentCompletion), false);
});

test('manual tour reset reopens the guide without clearing display or completion history', async t => {
  const page = await openTour(t);
  const stored = { liraTourCompleted: '1', liraTourFirstRunShown: '1' };
  await page.evaluate(values => {
    for (const [key, value] of Object.entries(values)) localStorage.setItem(key, value);
    window.tour.reset();
  }, stored);
  assert.equal(await page.locator('.lira-tour').isVisible(), true);
  assert.equal(await page.evaluate(() => window.tour.claimAutoOpen()), false);
  assert.deepEqual(await page.evaluate(() => Object.fromEntries(Object.entries(localStorage))), stored);
});

test('room step reflects an unsaved edit after showing the saved room as completed', async t => {
  const page = await openTour(t, '<input id="roomId" value="101">');
  let savedRoomId = '101';
  await page.route('**/api/state', route => route.fulfill({ json: { ok: true, data: { settings: { roomId: savedRoomId } } } }));
  await page.clock.install();
  await page.evaluate(async roomStep => {
    const { stateService } = await import('/js/admin/state.js');
    await stateService.reloadState();
    window.tour.open();
    for (let i = 0; i < roomStep; i++) window.tour.next();
  }, tour.TOUR_STEPS.findIndex(step => step.id === 'room-id'));
  await page.locator('.lira-tour-status.completed').waitFor();
  const states = [];
  for (const value of ['202', '101']) {
    await page.locator('#roomId').fill(value);
    await page.clock.fastForward(tour.TOUR_COMPLETION_CHECK_INTERVAL_MS + 1);
    states.push(await page.locator('.lira-tour-status').evaluate(status => status.classList.contains('completed')));
  }
  assert.deepEqual(states, [false, true], 'completion for the unsaved edit and for the restored saved value');

  await page.locator('#roomId').fill('202');
  await page.locator('.lira-tour-status.waiting').waitFor();
  savedRoomId = '202';
  await page.evaluate(async () => (await import('/js/admin/state.js')).stateService.reloadState());
  await page.locator('.lira-tour-status.completed').waitFor();
  await page.locator('#roomId').fill('303');
  await page.locator('.lira-tour-next').click();
  await page.getByRole('heading', { name: tour.TOUR_STEPS.find(step => step.id === 'refresh-live').title }).waitFor();
});

test('tour waits for the saved room and an actually connected live status', async () => {
  const window = {};
  const roomInput = { value: '12345' };
  const data = { settings: { roomId: '12345' } };
  const config = await loadModuleExports(
    path.join(__dirname, '../helpers/interactive-tour-graph.js'),
    {
      window,
      document: { getElementById: (id) => id === 'roomId' ? roomInput : null },
      fetch: async () => ({ json: async () => ({ ok: true, data }) }),
    },
  );
  const roomStep = config.TOUR_CONFIG_STEPS.find((step) => step.id === 'room-id');
  const liveStep = config.TOUR_CONFIG_STEPS.find((step) => step.id === 'refresh-live');
  assert.equal(roomStep.checkCompleted(), false);
  await config.stateService.reloadState();
  assert.equal(roomStep.checkCompleted(), true);
  roomInput.value = '67890';
  assert.equal(roomStep.checkCompleted(), false);
  for (const [connected, message, completed] of [
    [false, '正在连接', false],
    [true, '弹幕监听中', true],
    [true, '未开播，历史消息监听中', true],
    [true, '直播弹幕长连失败，历史消息监听中', false],
  ]) {
    data.liveStatus = { connected, message };
    await config.stateService.reloadState();
    assert.equal(liveStep.checkCompleted(), completed, message);
  }
});

test('saving the same room as a URL completes the guide without a settings state change', async t => {
  const { readAdminFragmentHtml } = require('../helpers/admin-html');
  const { normalizeRoomInput } = require('../../src/bilibili/room-input');
  const html = ['song/settings', 'song/request-rules', 'live-components/gift-sprint', 'live-components/danmaku', 'gifts/page']
    .map(name => readAdminFragmentHtml(`pages/admin/${name}.html`)).join('\n');
  const page = await openTour(t);
  let roomId = '123456';
  let writes = 0;
  await page.route('**/api/state', route => route.fulfill({ json: { ok: true, data: { settings: { roomId } } } }));
  await page.route('**/api/settings', route => {
    writes++;
    roomId = normalizeRoomInput(route.request().postDataJSON().roomId);
    return route.fulfill({ json: { ok: true, data: { settings: { roomId } } } });
  });
  await page.evaluate(async ({ html, roomStep }) => {
    const controls = new DOMParser().parseFromString(html, 'text/html');
    document.body.append(controls.getElementById('settingsForm'));
    const [{ createSettingsForm }, { stateService }, { fillSettings }, { eventBus, Events }, { api, value }] = await Promise.all([
      import('/js/admin/settings-form.js'), import('/js/admin/state.js'), import('/js/admin/state-renderer.js'),
      import('/js/shared/event-bus.js'), import('/js/shared/utils.js'),
    ]);
    await createSettingsForm({
      documentRef: { getElementById: id => document.getElementById(id) || controls.getElementById(id) },
      value, api, getState: () => stateService, toast() {},
      blindboxSettings: { init() {} }, initLicenseAccountDevice: async () => {},
    }).init();
    eventBus.on(Events.STATE_LOADED, ({ state, changedKeys }) => {
      if (changedKeys.includes('settings')) fillSettings(state.settings);
    });
    await stateService.reloadState();
    window.settingsChanges = 0;
    window.addEventListener('app:settings-state', () => window.settingsChanges++);
    window.tour.open();
    for (let i = 0; i < roomStep; i++) window.tour.next();
  }, { html, roomStep: tour.TOUR_STEPS.findIndex(step => step.id === 'room-id') });
  await page.locator('.lira-tour-status.completed').waitFor();
  await page.locator('#roomId').fill('https://live.bilibili.com/123456');
  await page.locator('.lira-tour-status.waiting').waitFor();
  await page.locator('#settingsForm button[type="submit"]').click();
  await page.locator('.lira-tour-status.completed').waitFor();
  assert.equal(await page.locator('#roomId').inputValue(), '123456');
  assert.equal(writes, 1);
  assert.equal(roomId, '123456');
  assert.equal(await page.evaluate(() => window.settingsChanges), 0);
});
