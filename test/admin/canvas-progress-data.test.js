'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { startCanvasOutputFixture, openCanvasDesktop } = require('../helpers/canvas-output-fixture');
const { readAdminFragmentHtml } = require('../helpers/admin-html');
const { useSharedBrowser } = require('../helpers/shared-browser');
const openBrowserSession = useSharedBrowser();

test('replacing the authorized workspace clears the last progress frame on the open canvas', async t => {
  const fixture = await startCanvasOutputFixture();
  const browser = openBrowserSession();
  t.after(async () => { await browser.close(); await fixture.close(); });
  const desktop = await browser.newPage();
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const url = await openCanvasDesktop(desktop, fixture, 'gift-sprint');
  await desktop.evaluate(async () => {
    const { stateService } = await import('/js/admin/state.js');
    stateService.applySnapshot({ giftSprint: { targetRmb: 1000, remainingCrystalBalls: 6 } });
  });
  assert.equal((await fetch(url)).status, 200);
  await page.goto(url);
  const text = page.frameLocator('.scene-editor-item[data-component="gift-sprint"] iframe').locator('#giftSprintText');
  await text.getByText('还差 6 个水晶球', { exact: true }).waitFor();
  fixture.owner.scope = 'second-test-workspace';
  fixture.owner.epoch++;
  assert.equal((await fixture.post({ action: 'resolve' }, new URL(url).hash.slice(1))).status, 410);
  await text.waitFor({ state: 'hidden' });
});

test('visible progress and wheel layers share reads, cancel on detach and reject previous-source replies', async t => {
  const fixture = await startCanvasOutputFixture();
  const browser = openBrowserSession();
  t.after(async () => { await browser.close(); await fixture.close(); });
  const desktop = await browser.newPage();
  await openCanvasDesktop(desktop, fixture);
  await desktop.evaluate(async markup => {
    window.previewHandle.close();
    document.body.insertAdjacentHTML('beforeend', markup);
    const { createHeartBoxCollection } = await import('/js/admin/gifts/heart-box-collection.js');
    window.heartPage = createHeartBoxCollection();
    const { prepareComponentPreviews } = await import('/js/admin/component-preview-registry.js');
    const { stateService } = await import('/js/admin/state.js');
    window.WebSocket = class extends EventTarget {
      constructor() { super(); window.dashboardSocket = this; }
    };
    stateService.connectSocket();
    window.openSocket = () => {
      dashboardSocket.readyState = 1;
      dashboardSocket.dispatchEvent(new Event('open'));
    };
    openSocket();
    const { createInitialPreviewItem, COMPONENT_PREVIEW_DEFINITIONS } = await import('/js/admin/component-preview-definitions.js');
    const canvas = (await prepareComponentPreviews()).find(entry => entry.id === 'canvas');
    const draft = canvas.controller.getState().draft.document;
    const types = ['heart-box-collection', 'wheel', 'gift-sprint'];
    for (const type of [...types, ...types]) {
      const component = COMPONENT_PREVIEW_DEFINITIONS[type].createPreview();
      draft.items.push(createInitialPreviewItem(component, draft, { id: crypto.randomUUID() }));
    }
    canvas.controller.edit({ document: draft });
    window.visible = (value, count = draft.items.length) => {
      for (const item of draft.items.slice(0, count)) item.visible = value;
      canvas.controller.edit({ document: draft });
    };
    const original = window.fetch;
    window.reads = { heart: [], wheel: [] };
    window.fetch = (url, options) => {
      const reads = url === '/api/wheel' ? window.reads.wheel : url === '/api/gifts/heart-box-collection' ? window.reads.heart : null;
      if (!reads) return original(url, options);
      const { promise, resolve } = Promise.withResolvers();
      reads.push({ signal: options.signal, reply: data => resolve(Response.json({ ok: true, data })) });
      return promise;
    };
    window.dashboard = (viewRevision, remainingCrystalBalls, reconnect = false) =>
      stateService.applySnapshot({ gifts: { viewRevision }, giftSprint: { targetRmb: 1000, remainingCrystalBalls } }, Infinity, reconnect);
    window.disconnect = () => dashboardSocket.dispatchEvent(new Event('close'));
    window.endWorkspace = () => stateService.setShuttingDown(true);
    window.dashboard(undefined, 9);
    window.startReaders = () => canvas.startActualData(({ previewData }) => { window.display = previewData; });
    window.dataFeed = startReaders();
    window.counts = () => [window.reads.heart.length, window.reads.wheel.length];
    window.reply = (index, source, count) => {
      window.reads.heart[index].reply({ viewRevision: source, count, target: 80, status: 'collecting', completed: false, stages: [] });
      window.reads.wheel[index].reply({ entries: [{ label: source, weight: 2 }], spin: null, lastResult: null });
    };
  }, readAdminFragmentHtml('pages/admin/live-components/heart-box-collection.html'));
  assert.deepEqual(await desktop.evaluate(() => counts()), [0, 0]);
  assert.deepEqual(await desktop.evaluate(() => {
    void heartPage.open();
    dataFeed.setActive(true);
    dashboard('A', 9, true);
    heartPage.close();
    visible(false, 3);
    visible(true);
    return counts();
  }), [1, 1], 'two visible layers of each type and ordinary edits need just one read per endpoint');
  assert.deepEqual(await desktop.evaluate(() => {
    visible(false);
    return [reads.heart[0].signal.aborted, reads.wheel[0].signal.aborted, display['gift-sprint']];
  }), [true, true, null]);
  await desktop.evaluate(() => {
    visible(true);
    disconnect();
    dataFeed.setActive(false);
    dataFeed.setActive(true);
  });
  assert.deepEqual(await desktop.evaluate(() => [counts(), display['gift-sprint']]), [[2, 2], null]);
  await desktop.waitForFunction(() => dashboardSocket.readyState === undefined);
  assert.deepEqual(await desktop.evaluate(() => {
    openSocket();
    dataFeed();
    window.dataFeed = startReaders();
    dataFeed.setActive(true);
    return [counts(), display['gift-sprint'] ?? null];
  }), [[2, 2], null], 'a newly mounted reader also waits for the reconnect snapshot');
  await desktop.evaluate(() => {
    dashboard('B', 4, true);
    reply(2, 'B', 57);
  });
  await desktop.waitForFunction(() => display['heart-box-collection']?.count === 57 && display.wheel?.entries[0].label === 'B');
  await desktop.evaluate(() => { reply(0, 'A', 12); reply(1, 'A', 13); });
  assert.deepEqual(await desktop.evaluate(() => [display['gift-sprint'].remainingCrystalBalls,
    display['heart-box-collection'].count, display.wheel.entries[0].label]), [4, 57, 'B']);
  await desktop.evaluate(() => { dashboard(null, 4); void heartPage.open(); });
  assert.deepEqual(await desktop.evaluate(() => [display['heart-box-collection'], display['gift-sprint'].remainingCrystalBalls, counts()]),
    [null, 4, [3, 3]], 'an unavailable gift source stops heart reads while a valid local sprint still renders');
  await desktop.evaluate(() => {
    dashboard('C', 1);
    endWorkspace();
    reads.heart[3].reply({ viewRevision: 'C', count: 7 });
    dataFeed.setActive(false);
    dataFeed.setActive(true);
    void heartPage.open();
  });
  assert.deepEqual(await desktop.evaluate(() => [display['heart-box-collection'], display['gift-sprint'], display.wheel, counts()]),
    [null, null, null, [4, 3]], 'workspace shutdown clears all three projections and prevents reattachment');
  await desktop.evaluate(() => dataFeed());
});
