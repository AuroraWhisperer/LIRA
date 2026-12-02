'use strict';

const assert = require('node:assert/strict');

const path = require('node:path');
const test = require('node:test');
const { readAdminFragmentHtml } = require('../helpers/admin-html');
const { loadModuleExports } = require('../helpers/frontend-modules');
const { createParameterDocument } = require('../helpers/parameter-dom');
const { createDom, createClock } = require('../helpers/toast-dom');
const { startComponentPreviewServer } = require('../helpers/component-preview-server');
const { useSharedBrowser } = require('../helpers/shared-browser');

const openBrowserSession = useSharedBrowser();

async function createFixture() {
  const { documentRef, windowRef } = createDom();
  const toasts = documentRef.createElement('div');
  documentRef.body.append(toasts);
  const statusDocument = createParameterDocument();
  const nodes = new Map(['Aurora', 'Classic'].map(style => [`guardThanks${style}SaveState`, statusDocument.createElement('p')]));
  function node(id) {
    if (!nodes.has(id)) nodes.set(id, { id, value: '', checked: false, disabled: false, dataset: {},
      closest: () => null, querySelectorAll: () => [],
      handlers: new Map(), addEventListener(name, fn) { this.handlers.set(name, fn); } });
    return nodes.get(id);
  }
  const handlers = new Map();
  const requests = [];
  const clock = createClock();
  let settings = {};
  const module = await loadModuleExports(path.resolve('public/js/admin/gift-guard-thanks.js'), {
    document: Object.assign(documentRef, { getElementById: id => id === 'toast' ? toasts : node(id) }),
    window: Object.assign(windowRef, { addEventListener: (name, fn) => handlers.set(name, fn) }),
    ...clock, location: { protocol: 'http:', port: '3000' },
    fetch: (url, options) => {
      if (url === '/api/state') return Promise.resolve({ ok: true, json: async () => ({ ok: true, data: { settings } }) });
      const body = JSON.parse(options.body);
      const deliver = () => {
        settings = { ...settings, ...body };
        return settings;
      };
      return new Promise((resolve, reject) => requests.push({ url, body, reject, deliver,
        resolve: (acknowledged = deliver()) => resolve({ ok: true, text: async () => JSON.stringify({ ok: true, data: { settings: acknowledged } }) }) }));
    },
  });
  module.initGuardThanks();
  const render = next => { settings = next; handlers.get('app:settings-state')({ detail: settings }); };
  const edit = (id, value) => {
    node(id)[id.endsWith('Enabled') ? 'checked' : 'value'] = value;
    node('guardThanksPanel').handlers.get('input')({ target: node(id) });
  };
  const click = id => node(id).handlers.get('click')();
  return { node, requests, render, edit, click, clock, getSettings: () => settings };
}

test('each style saves only its edited fields and leaves the other draft intact', async () => {
  const { node, requests, render, edit, click, getSettings } = await createFixture();
  render({ guardThanksEnabled: 'true', guardThanksStyle: 'classic', guardThanksTextMode: 'en' });
  assert.equal(node('guardThanksAuroraEnabled').checked, false);
  assert.equal(node('guardThanksClassicEnabled').checked, true);
  edit('guardThanksAuroraEnabled', true);
  edit('guardThanksAuroraTextMode', 'zh');
  edit('guardThanksClassicTextMode', 'bilingual');
  const save = click('guardThanksAuroraSaveBtn');
  assert.equal(requests[0].url, '/api/settings');
  assert.deepEqual(requests[0].body, { guardThanksAuroraEnabled: 'true', guardThanksAuroraTextMode: 'zh' });
  assert.equal(node('guardThanksAuroraSaveBtn').disabled, true);
  assert.equal(node('guardThanksClassicSaveBtn').disabled, false);
  requests[0].resolve();
  await save;
  assert.equal(node('guardThanksClassicTextMode').value, 'bilingual');
  assert.equal(node('guardThanksClassicTextMode').dataset.dirty, 'true');
  assert.equal(node('guardThanksAuroraTextMode').dataset.dirty, 'false');
  const classic = click('guardThanksClassicSaveBtn');
  assert.deepEqual(requests[1].body, { guardThanksClassicTextMode: 'bilingual' });
  requests[1].resolve(); await classic;
  render({ ...getSettings(), guardThanksEnabled: 'false' });
  assert.equal(node('guardThanksClassicEnabled').checked, false);
});

test('a delayed classic enable autosave preserves the language already saved by the canvas', async () => {
  const { node, requests, render, edit, clock, getSettings } = await createFixture();
  render({ guardThanksClassicEnabled: 'false', guardThanksClassicTextMode: 'bilingual' });
  edit('guardThanksClassicEnabled', true);
  clock.tick(600);
  assert.equal(requests.length, 1);
  render({ ...getSettings(), guardThanksClassicTextMode: 'en' });
  assert.equal(node('guardThanksClassicTextMode').value, 'en');
  requests[0].resolve();
  await new Promise(setImmediate);
  assert.equal(getSettings().guardThanksClassicEnabled, 'true');
  assert.equal(getSettings().guardThanksClassicTextMode, 'en', `desktop POST ${JSON.stringify(requests[0].body)}`);
  assert.equal(node('guardThanksClassicTextMode').value, 'en');
  assert.deepEqual(requests[0].body, { guardThanksClassicEnabled: 'true' });
});

test('settings pushes and pending saves preserve later edits and reconcile newer canvas values', async () => {
  const { node, requests, render, edit, click } = await createFixture();
  edit('guardThanksAuroraTextMode', 'zh');
  const save = click('guardThanksAuroraSaveBtn');
  await click('guardThanksAuroraSaveBtn');
  assert.equal(requests.length, 1);
  const firstReceipt = requests[0].deliver();
  edit('guardThanksAuroraTextMode', 'en');
  render({ guardThanksAuroraTextMode: 'zh', guardThanksClassicEnabled: 'true' });
  requests[0].resolve(firstReceipt); await save;
  assert.equal(node('guardThanksAuroraTextMode').value, 'en');
  assert.equal(node('guardThanksClassicEnabled').checked, true);
  assert.equal(node('guardThanksAuroraSaveBtn').disabled, false);
  const retry = click('guardThanksAuroraSaveBtn');
  const secondReceipt = requests[1].deliver();
  render({ guardThanksAuroraTextMode: 'en', guardThanksClassicEnabled: 'true' });
  render({ guardThanksAuroraTextMode: 'bilingual', guardThanksClassicEnabled: 'true' });
  requests[1].resolve(secondReceipt); await retry;
  assert.equal(node('guardThanksAuroraTextMode').value, 'bilingual');
  assert.equal(node('guardThanksAuroraTextMode').dataset.dirty, 'false');
});

test('a failed enable save keeps the draft and retries without pinning the inherited language', async () => {
  const { node, requests, render, edit, click, getSettings } = await createFixture();
  render({ guardThanksTextMode: 'zh', guardThanksClassicTextMode: '' });
  edit('guardThanksClassicEnabled', true);
  const save = click('guardThanksClassicSaveBtn');
  requests[0].reject(new Error('Synthetic offline failure'));
  await save;
  assert.equal(node('guardThanksClassicEnabled').dataset.dirty, 'true');
  assert.equal(node('guardThanksClassicSaveBtn').disabled, false);
  render({ ...getSettings(), guardThanksTextMode: 'en' });
  const retry = click('guardThanksClassicSaveBtn');
  assert.deepEqual(requests[1].body, { guardThanksClassicEnabled: 'true' });
  requests[1].resolve(); await retry;
  assert.equal(getSettings().guardThanksClassicEnabled, 'true');
  assert.equal(getSettings().guardThanksClassicTextMode, '');
  assert.equal(node('guardThanksClassicTextMode').value, 'en');
  assert.equal(node('guardThanksClassicEnabled').dataset.dirty, 'false');
});

test('previews never save the settings draft and restored values are no longer dirty', { timeout: 20000 }, async t => {
  const fixture = await startComponentPreviewServer({ parentHtml: '<!doctype html><html><body></body></html>' });
  const browser = openBrowserSession();
  t.after(async () => { await browser.close(); await fixture.close(); });
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  let settingsWrites = 0;
  await page.route('**/api/component-styles/list', route => route.fulfill({ json: { ok: true, data:
    [{ packageId: 'lira.woodland-gift-frame', styles: [{ type: 'gift-frame', name: '林间花信', config: {
      resourceStyle: { id: '22222222-2222-4222-8222-222222222222', preset: 'woodland-gift-frame', width: 1920, height: 1080 } } }] }] } }));
  await page.route('**/api/settings', route => { settingsWrites += 1; return route.fulfill({ json: { ok: true } }); });
  const url = `${fixture.origin}/preview-test-host`;
  assert.equal((await fetch(url)).status, 200);
  await page.goto(url);
  await page.evaluate(async markup => {
    const html = new DOMParser().parseFromString(markup, 'text/html');
    for (const id of ['guardThanksPanel', 'otherGiftFeature']) {
      const node = html.getElementById(id); node.hidden = false; document.body.append(node);
    }
    const { setComponentPreviewPreparation } = await import('/js/admin/component-preview-registry.js');
    const { setActiveComponentPreview } = await import('/js/admin/component-preview-session.js');
    const draft = { document: { schemaVersion: 1, id: '11111111-1111-4111-8111-111111111111', title: '预览场景', canvas: { width: 1920, height: 1080 }, items: [] } };
    setComponentPreviewPreparation(() => ({ id: 'canvas', controller: { getState: () => ({ loaded: true, draft }),
      edit(next) { Object.assign(draft, next); } } }));
    window.previewRequests = [];
    setActiveComponentPreview({ id: 'browser-preview', canReuse: () => true,
      focus: request => window.previewRequests.push(request), syncCanvas: async () => {} });
    const guard = await import('/js/admin/gift-guard-thanks.js');
    const frame = await import('/js/admin/gift-frame.js');
    guard.initGuardThanks(); frame.initGiftFrame();
    guard.renderGuardThanks({ guardThanksClassicEnabled: 'false', guardThanksClassicTextMode: 'bilingual' });
    frame.renderGiftFrame({ giftFrameEnabled: 'false', giftFrameThresholdRmb: '20' });
    // 林间花信's card appears once the style library reports the imported package.
    const { requestComponentStyles } = await import('/js/admin/component-style-api.js');
    frame.renderGiftFrameStyleState(await requestComponentStyles('list'));
  }, readAdminFragmentHtml('pages/admin/toolbox/gift.html'));
  for (const [prefix, button, quantity] of [
    ['guardThanksClassic', 'PlayBtn', 'PreviewMonths'], ['giftFrame', 'PreviewBtn', 'PreviewNum'],
  ]) {
    await page.locator(`#${prefix}Enabled`).check();
    await page.locator(`#${prefix}${quantity}`).fill('1');
    await page.locator(`#${prefix}${button}`).click();
    await page.waitForFunction(expected => previewRequests.some(request => request.id === expected),
      prefix === 'giftFrame' ? 'gift-frame' : 'guard-thanks');
    await page.locator(`#${prefix}Enabled`).uncheck();
    assert.equal(await page.locator(`#${prefix}Enabled`).getAttribute('data-dirty'), 'false');
  }
  assert.equal(settingsWrites, 0, 'preview never saves the settings draft');
});
