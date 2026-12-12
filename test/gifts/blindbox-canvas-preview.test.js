'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { startCanvasOutputFixture, openCanvasDesktop } = require('../helpers/canvas-output-fixture');
const { loadModuleExports } = require('../helpers/frontend-modules');
const { useSharedBrowser } = require('../helpers/shared-browser');

const openBrowserSession = useSharedBrowser();
const adminPage = name => fs.readFileSync(path.join(__dirname, '../../public/pages/admin', name), 'utf8');

async function blindboxReaderFixture(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { createBlindboxStatsReader } = await loadModuleExports(
    path.join(__dirname, '../../public/js/admin/blindbox-preview-data.js'), { AbortController, setTimeout, clearTimeout },
  );
  const reads = [];
  const reader = createBlindboxStatsReader((heartOnly, signal, epoch) => {
    const pending = Promise.withResolvers();
    reads.push({ ...pending, heartOnly, signal, epoch });
    return pending.promise;
  });
  t.after(() => reader.update(null));
  return { reader, reads,
    async fail(index, status) { reads[index].reject(Object.assign(new Error('Read failed'), { status })); await new Promise(setImmediate); },
    async reply(index, boxCount) { reads[index].resolve({ summary: { boxCount } }); await new Promise(setImmediate); },
    async advance(ms = 10000) { t.mock.timers.tick(ms); await new Promise(setImmediate); },
  };
}

test('blindbox preview shares bounded retries by filter and recovers without another gift', async t => {
  const f = await blindboxReaderFixture(t);
  let first, second;
  f.reader.update({ epoch: 1, revision: 0 });
  const stopFirst = f.reader.subscribe(false, value => { first = value; });
  const stopSecond = f.reader.subscribe(false, value => { second = value; });
  t.after(() => { stopFirst(); stopSecond(); });
  await f.fail(0, 503);
  await f.advance();
  assert.equal(f.reads.length, 2, 'both consumers share one retry');
  await f.reply(1, 8);
  assert.equal(first.summary.boxCount, 8);
  assert.equal(second.summary.boxCount, 8);
  await f.advance();
  assert.equal(f.reads.length, 2);
  f.reader.update({ epoch: 1, revision: 1 });
  for (const [index, status] of [408, 429, 503].entries()) {
    await f.fail(index + 2, status);
    await f.advance();
  }
  assert.equal(f.reads.length, 5, 'each revision has only two automatic retries');
});

test('blindbox preview drops old revisions and waits for a new source after a source error', async t => {
  const f = await blindboxReaderFixture(t);
  const values = [];
  f.reader.update({ epoch: 1, revision: 0 });
  const stop = f.reader.subscribe(false, value => values.push(value));
  t.after(stop);
  f.reader.update({ epoch: 1, revision: 1 });
  f.reader.update({ epoch: 1, revision: 2 });
  assert.equal(f.reads.length, 1, 'in-flight invalidations share one follow-up read');
  await f.reply(0, 99);
  assert.equal(values.some(value => value?.summary.boxCount === 99), false);
  assert.equal(f.reads.length, 2);
  await f.fail(1, 409);
  f.reader.update({ epoch: 1, revision: 3 });
  await f.advance();
  assert.equal(f.reads.length, 2, 'a gift revision does not renew a rejected source');
  f.reader.update({ epoch: 2, revision: 0 });
  assert.equal(f.reads.length, 3);
  f.reader.update({ epoch: 2, revision: 1 });
  await f.fail(2, 409);
  assert.equal(f.reads.length, 4, 'an obsolete error cannot block the new revision');
  await f.reply(3, 7);
  assert.equal(values.at(-1).summary.boxCount, 7);
});

test('blindbox refresh failures retain only the same source statistics and accept a successful zero', async t => {
  const f = await blindboxReaderFixture(t);
  let current, failed;
  f.reader.update({ epoch: 1, revision: 0 });
  const stop = f.reader.subscribe(false, (value, _loading, error) => { current = value; failed = error; });
  t.after(stop);
  await f.reply(0, 8);
  f.reader.update({ epoch: 1, revision: 1 });
  await f.fail(1, 503);
  assert.equal(current?.summary.boxCount, 8, 'a temporary refresh failure must retain the last successful count');
  assert.equal(failed, true);
  await f.advance();
  await f.reply(2, 0);
  assert.equal(current.summary.boxCount, 0, 'a successful zero replaces an older nonzero count');
  assert.equal(failed, false);
  f.reader.update({ epoch: 2, revision: 0 });
  assert.equal(current, null, 'a different source cannot reuse previous statistics');
  await f.fail(3, 503);
  assert.equal(current, null);
  assert.equal(failed, true);
  await f.advance();
  await f.reply(4, 5);
  f.reader.update({ epoch: 2, revision: 1 });
  await f.fail(5, 409);
  assert.equal(current, null, 'an invalidated source cannot keep displaying its former statistics');
});

test('blindbox preview cancels obsolete retries without deleting a newer subscription for the same filter', async t => {
  const f = await blindboxReaderFixture(t);
  f.reader.update({ epoch: 1, revision: 0 });
  const stopOld = f.reader.subscribe(false, () => {});
  await f.fail(0, 503);
  stopOld();
  let current;
  const stop = f.reader.subscribe(false, value => { current = value; });
  t.after(stop);
  stopOld();
  await f.reply(1, 5);
  f.reader.update({ epoch: 1, revision: 1 });
  assert.equal(f.reads.length, 3, 'an old cleanup cannot remove the new entry');
  await f.fail(2, 503);
  f.reader.update(null);
  await f.advance();
  assert.equal(f.reads.length, 3, 'hiding or switching to sample mode cancels retry work');
  assert.equal(current, null);
  f.reader.update({ epoch: 2, revision: 0 });
  stop();
  await f.reply(3, 99);
  await f.advance();
  assert.equal(f.reads.length, 4);
  assert.notEqual(current?.summary.boxCount, 99);
});

test('visible blindbox layers share each filter and drop pending reads on hide or source change', async () => {
  const document = new EventTarget();
  const { createBlindboxCanvasData } = await loadModuleExports(
    path.join(__dirname, '../../public/js/admin/blindbox-preview-data.js'), { document, AbortController, setTimeout, clearTimeout },
  );
  let display;
  const reads = [];
  const preview = createBlindboxCanvasData(receive => { display = receive; return () => { display = null; }; },
    (heartOnly, signal) => {
      const { promise, resolve } = Promise.withResolvers();
      reads.push({ heartOnly, signal, resolve });
      return promise;
    });
  function layer(heartBoxOnly, blindboxStyle = 'classic') {
    const state = {};
    state.stop = preview.startData({ emit: value => { state.value = value; },
      controller: { subscribe(receive) { receive({ draft: { heartBoxOnly, blindboxStyle } }); return () => {}; } } });
    return state;
  }
  const first = layer(false);
  const second = layer(false);
  const hearts = layer(true);
  const castle = layer(false, 'castle');
  const publish = epoch => display({ previewData: { blindbox: { epoch, revision: 0, mode: 'live' } } });
  assert.equal(reads.length, 0);
  publish(1);
  assert.deepEqual(reads.map(read => read.heartOnly), [false, true]);
  first.stop();
  assert.equal(reads[0].signal.aborted, false);
  hearts.stop();
  assert.equal(reads[1].signal.aborted, false, 'the castle card shares the heart-only read');
  castle.stop();
  assert.equal(reads[1].signal.aborted, true);
  publish(2);
  assert.equal(reads[0].signal.aborted, true);
  reads[2].resolve({ summary: { boxCount: 17 } });
  reads[0].resolve({ summary: { boxCount: 91 } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(second.value.summary.boxCount, 17);
  document.hidden = true;
  document.dispatchEvent(new Event('visibilitychange'));
  publish(3);
  assert.equal(second.value, null);
  assert.equal(reads.length, 3);
  document.hidden = false;
  document.dispatchEvent(new Event('visibilitychange'));
  second.stop();
  assert.equal(reads[3].signal.aborted, true);
  assert.equal(display, null);
});

test('blindbox desktop and attached canvas share preview selection and filters while the published layer stays live', { timeout: 35000 }, async t => {
  let viewer = '今日观众';
  let boxCount = 8;
  const fixture = await startCanvasOutputFixture({ notifications: true, extraContext: { gifts: {
    getBlindBoxStats({ boxName, includeRecords }) {
      assert.ok(includeRecords === false || includeRecords === '0');
      const name = boxName === '心动盲盒' ? '心动观众' : viewer;
      return { summary: { boxCount, totalCost: boxCount * 3, totalValue: boxCount * 4, totalProfit: boxCount },
        perUser: Array.from({ length: boxCount }, (_, i) => ({ userName: `${name}${i}`, boxCount: 1,
          totalProfit: 5 - i, uid: 'private-uid', totalCost: 3 })),
        records: [{ privateDetail: 'record' }], heartBoxProgress: boxName === '心动盲盒'
          ? { totalDraws: 182, openedSinceCastle: 13, lastCastleDraws: 81, previousCastleDraws: 46, lastCastleAt: 'private' } : null };
    },
  } } });
  Object.assign(fixture.runtime.settings, { blindboxOverlayTop: '-1', blindboxWinnersOnly: 'false', blindboxHeartBoxOnly: 'false' });
  const browser = openBrowserSession();
  t.after(async () => { await browser.close(); await fixture.close(); });
  const desktop = await browser.newPage();
  const page = await browser.newPage();
  for (const target of [desktop, page]) target.setDefaultTimeout(6000);
  const errors = [];
  for (const target of [desktop, page]) target.on('pageerror', error => errors.push(error.message));
  await openCanvasDesktop(desktop, fixture);
  let failDesktop = true;
  let desktopReads = 0;
  await desktop.route('**/api/gifts/blind-box-stats?**', route => {
    desktopReads++;
    if (!failDesktop) return route.fallback();
    failDesktop = false;
    return route.fulfill({ status: 503, json: { ok: false, error: 'synthetic unavailable' } });
  });
  await desktop.evaluate(async ({ markup, settings }) => {
    document.body.insertAdjacentHTML('beforeend', markup);
    const { stateService } = await import('/js/admin/state.js');
    const { eventBus, Events } = await import('/js/shared/event-bus.js');
    const { createBlindboxSettings } = await import('/js/admin/settings-blindbox.js');
    window.dashboard = (gifts, reconnect = false) => stateService.applySnapshot({ settings, gifts }, Infinity, reconnect);
    window.gift = () => eventBus.emit(Events.GIFT_RECEIVED, { reason: 'bilibili:gift' });
    window.disconnect = () => eventBus.emit('ws:disconnected');
    dashboard({ viewRevision: 'A' }, true);
    document.querySelector('#giftBlindboxFeature').hidden = false;
    createBlindboxSettings({ documentRef: document, locationRef: location, toast() {}, value: id => document.getElementById(id).value,
      getGifts: () => null, getState: () => stateService, localOverlayOrigin: () => location.origin }).init();
    window.externalPreviewUrl = '';
  }, { markup: `<div id="liveComponentsPage" class="active">${adminPage('live-components/blindbox.html')}</div>${adminPage('gifts/page.html')}`,
    settings: fixture.runtime.settings });
  const deskCard = desktop.locator('#blindboxPreviewCanvas');
  await deskCard.getByRole('status').waitFor();
  assert.equal(await desktop.locator('#blindboxMetricBoxes').innerText(), '—');
  await deskCard.getByText('今日观众7', { exact: true }).waitFor();
  assert.equal(desktopReads, 2, 'desktop retries the first 503 without a new gift');
  await desktop.locator('[data-blindbox-preview-mode="sample"]').click();
  await deskCard.getByText('心动测试', { exact: true }).waitFor();
  assert.equal(await desktop.locator('#blindboxMetricBoxes').innerText(), '8 盒');
  await desktop.locator('#blindboxPreviewBtn').click();
  await desktop.waitForFunction(() => window.externalPreviewUrl);
  const url = await desktop.evaluate(() => window.externalPreviewUrl);
  assert.equal((await fetch(url)).status, 200);
  const reads = [];
  const statsResponse = res => new URL(res.url()).pathname === '/api/component-preview'
    && res.request().postDataJSON()?.action === 'blindbox-stats';
  page.on('response', res => { if (statsResponse(res)) reads.push(res); });
  let failCanvas = true;
  await page.route('**/api/component-preview', route => {
    if (route.request().postDataJSON()?.action !== 'blindbox-stats' || !failCanvas) return route.fallback();
    failCanvas = false;
    return route.fulfill({ status: 503, json: { ok: false, error: 'synthetic unavailable' } });
  });
  await page.goto(url);
  const card = page.frameLocator('.scene-editor-item[data-component="blindbox"] iframe');
  const mode = page.locator('[data-preview-parameter="previewMode"]');
  await card.getByText('心动测试', { exact: true }).waitFor();
  assert.equal(await mode.inputValue(), 'sample');
  assert.equal(reads.length, 0);

  const firstRead = page.waitForResponse(statsResponse);
  await mode.selectOption('live');
  assert.equal((await firstRead).status(), 503);
  await card.getByRole('status').waitFor();
  assert.equal(await card.locator('#blindboxSummary .stat-value').count(), 0, 'an unavailable first read has no numeric summary');
  await Promise.all([deskCard, card].map(board => board.getByText('今日观众7', { exact: true }).waitFor()));
  const response = reads.at(-1);
  assert.equal(reads.length, 2, 'canvas retries the first 503 without a new gift');
  const projected = (await response.json()).data;
  assert.equal(Object.hasOwn(projected, 'records'), false);
  assert.deepEqual(Object.keys(projected.perUser[0]).sort(), ['boxCount', 'totalProfit', 'userName']);
  assert.equal(projected.heartBoxProgress, null);
  const command = response.request().postDataJSON();
  const token = (await response.request().allHeaders()).authorization.slice(7);
  assert.equal((await fixture.post(command, '0'.repeat(64))).status, 403);
  assert.equal((await fixture.post({ ...command, attachmentId: 'other-editor' }, token)).status, 409);

  viewer = '新开盒';
  failDesktop = failCanvas = true;
  const failedRefresh = page.waitForResponse(res => statsResponse(res) && res.status() === 503);
  await desktop.evaluate(() => { gift(); gift(); });
  await failedRefresh;
  for (const board of [deskCard, card]) {
    await board.getByRole('status').waitFor();
    await board.getByText('今日观众7', { exact: true }).waitFor();
  }
  assert.equal(await desktop.locator('#blindboxMetricBoxes').innerText(), '8 盒');
  await Promise.all([deskCard, card].map(board => board.getByText('新开盒7', { exact: true }).waitFor()));
  assert.equal(reads.length, 4);
  const field = key => page.locator(`[data-component-parameter="${key}"]`);
  await field('top').fill('0'); await field('top').press('Enter');
  boxCount = 0;
  await desktop.evaluate(() => gift());
  await desktop.waitForFunction(() => document.getElementById('blindboxMetricBoxes').textContent === '0 盒');
  await card.locator('.summary-boxes .stat-value').filter({ hasText: /^0$/ }).waitFor();
  assert.equal(await card.getByRole('status').count(), 0, 'a successful zero is not a read error');
  boxCount = 8;
  await field('top').fill('-1'); await field('top').press('Enter');
  await desktop.evaluate(() => gift());
  await card.getByText('新开盒7', { exact: true }).waitFor();
  await desktop.evaluate(() => disconnect());
  await Promise.all([deskCard, card].map(board => board.getByRole('status').waitFor()));
  assert.equal(await desktop.locator('#blindboxMetricBoxes').innerText(), '—');
  assert.equal(await card.locator('.user-name').count(), 0, 'disconnect clears the old source');
  assert.equal((await fixture.post(command, token)).status, 409);
  viewer = '重连观众';
  await desktop.evaluate(() => dashboard({ viewRevision: 'B' }, true));
  await card.getByText('重连观众7', { exact: true }).waitFor();
  assert.equal((await fixture.post(command, token)).status, 409);

  await page.locator('[data-blindbox-style-option="castle"]').click();
  await card.locator('.bb-castle-round:not(.is-complete) strong').filter({ hasText: /^13$/ }).waitFor();
  assert.deepEqual(await card.locator('.bb-castle-round strong').allTextContents(), ['46', '81', '13']);
  await page.locator('[data-blindbox-style-option="classic"]').click();
  await card.getByText('重连观众7', { exact: true }).waitFor();

  await field('heartBoxOnly').check();
  await card.getByText('心动观众7', { exact: true }).waitFor();
  await field('blindboxShowOpenedSinceCastle').check();
  await card.locator('#blindboxHeartProgress').getByText('13', { exact: true }).waitFor();
  await field('winnersOnly').check();
  await card.getByText('心动观众5', { exact: true }).waitFor({ state: 'hidden' });
  assert.equal(await card.locator('.user-name').count(), 5);
  await field('top').fill('0');
  await field('top').press('Enter');
  await card.locator('.blindbox-panel.summary-only').waitFor();
  assert.equal(await card.locator('.user-name').count(), 0);
  await field('top').fill('2');
  await field('top').press('Enter');
  await card.getByText('心动观众1', { exact: true }).waitFor();
  await mode.selectOption('sample');
  await deskCard.getByText('心动测试', { exact: true }).waitFor();
  await page.getByRole('button', { name: '保存并应用', exact: true }).click();
  await page.locator('.preview-canvas-status').filter({ hasText: '已保存并应用' }).waitFor();
  const saved = fixture.service.list()[0].document;
  assert.equal(Object.hasOwn(saved.items[0].appearance.config, 'previewMode'), false);
  const source = fixture.service.getSource(saved.id);
  const outputUrl = `${fixture.origin}/scene?id=${source.id}#token=${source.token}`;
  assert.equal((await fetch(outputUrl)).status, 200);
  const output = await browser.newPage();
  await output.goto(outputUrl);
  const published = output.frameLocator('.scene-version:not(.is-staging) iframe');
  await published.getByText('心动观众1', { exact: true }).waitFor();
  assert.deepEqual(await published.locator('.user-name').allTextContents(), ['心动观众0', '心动观众1']);
  await page.locator('[data-blindbox-style-option="castle"]').click();
  await page.locator('details[data-parameter-group="castle-completed"] summary').click();
  await field('blindboxCastleDoneLabel').fill('上轮 <已出堡>');
  await field('blindboxCastleDoneLabel').press('Tab');
  await published.getByText('上轮 <已出堡>', { exact: true }).nth(1).waitFor();
  await published.locator('.bb-castle-details span').filter({ hasText: /182/ }).waitFor();
  await published.locator('.bb-castle-round.is-complete strong').filter({ hasText: /^81$/ }).waitFor();
  await card.locator('.bb-castle-round.is-complete strong').filter({ hasText: /^4$/ }).waitFor();
  await page.locator('[data-blindbox-style-option="classic"]').click();
  await mode.selectOption('live');
  await card.getByText('心动观众1', { exact: true }).waitFor();
  fixture.owner.epoch++;
  assert.equal((await fixture.post(command, token)).status, 410);
  await card.getByRole('status').waitFor();
  await mode.selectOption('sample');
  await card.getByText('心动测试', { exact: true }).waitFor();
  assert.deepEqual(errors, []);
});
