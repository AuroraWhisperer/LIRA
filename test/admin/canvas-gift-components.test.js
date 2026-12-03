'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const { startCanvasOutputFixture, openCanvasDesktop } = require('../helpers/canvas-output-fixture');
const { useSharedBrowser } = require('../helpers/shared-browser');
const { createScratchDirectory } = require('../helpers/scratch-directory');
const { createComponentStyleLibrary } = require('../../src/server/component-style-library');
const { createWoodlandGiftZip } = require('../../scripts/package-woodland-gift-frame');
const { Readable } = require('node:stream');

const openBrowserSession = useSharedBrowser();

test('heart-box collection opens in the canvas and publishes either style with live source-scoped progress', { timeout: 40000 }, async t => {
  let unavailable = false;
  const progress = { viewRevision: 'collection-source', count: 53, target: 80, remaining: 27, completed: false, status: 'collecting',
    startsAt: '2026-11-28T00:00:00+08:00', endsAt: '2026-12-04T00:00:00+08:00',
    stages: [
      { target: 20, multiplier: 4, castles: 1, unlocked: true },
      { target: 40, multiplier: 4, castles: 2, unlocked: true },
      { target: 80, multiplier: 5, castles: 1, unlocked: false },
      { target: 120, multiplier: 5, castles: 2, unlocked: false },
    ] };
  const fixture = await startCanvasOutputFixture({ notifications: true, extraContext: {
    gifts: { getViewRevision: () => 'collection-source' },
    heartBoxCollection: { getSnapshot() {
      if (unavailable) throw Object.assign(new Error('source unavailable'), { code: 'GIFT_SOURCE_UNAVAILABLE' });
      return structuredClone(progress);
    } },
  } });
  const browser = openBrowserSession();
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  const errors = [];
  const childRequests = [];
  context.on('page', page => { page.setDefaultTimeout(6000); page.on('pageerror', error => errors.push(error.message)); });
  context.on('request', request => {
    if (new URL(request.url()).pathname.startsWith('/api/') && request.frame().parentFrame()) childRequests.push(request.url());
  });
  t.after(async () => { await browser.close(); await fixture.close();
    assert.deepEqual(errors, []); assert.deepEqual(childRequests, []); });
  const desktop = await context.newPage();
  const canvas = await context.newPage();
  await openCanvasDesktop(desktop, fixture, 'heart-box-collection');
  await desktop.waitForFunction(() => window.externalPreviewUrl);
  const url = await desktop.evaluate(() => window.externalPreviewUrl);
  assert.equal((await fetch(url)).status, 200);
  await canvas.goto(url);
  const layers = canvas.locator('.scene-editor-item[data-component="heart-box-collection"]');
  const preview = layers.first().frameLocator('iframe');
  await preview.getByText('53', { exact: true }).waitFor();
  assert.equal(await preview.locator('.heart-collection-stage.is-unlocked').count(), 2);
  await preview.locator('.heart-collection-image').evaluate(image => image.decode());
  const castles = await preview.locator('.heart-collection-castle').evaluateAll(async images => {
    await Promise.all(images.map(image => image.decode()));
    return images.map(image => ({ source: new URL(image.currentSrc).pathname, width: image.naturalWidth }));
  });
  assert.equal(castles.length, 4);
  assert.ok(castles.every(image => image.source === '/img/heart-box-collection/castle.webp' && image.width > 0));
  const backgroundSaved = canvas.waitForResponse(response =>
    new URL(response.url()).pathname === '/api/component-preview/appearance'
      && response.request().postDataJSON()?.patch?.backgroundStyle === 'midnight' && response.status() === 200);
  await canvas.locator('[data-component-parameter="backgroundStyle"]').selectOption('midnight');
  await backgroundSaved;
  await preview.locator('.heart-collection[data-background="midnight"]').waitFor();
  const rewards = canvas.locator('[data-component-parameter="showRewards"]');
  const rewardSaved = value => canvas.waitForResponse(response =>
    new URL(response.url()).pathname === '/api/component-preview/appearance'
      && response.request().postDataJSON()?.patch?.showRewards === value && response.status() === 200);
  const hiddenSaved = rewardSaved(false);
  await rewards.uncheck();
  await hiddenSaved;
  await preview.locator('.heart-collection-reward').first().waitFor({ state: 'hidden' });
  const style = canvas.locator('[data-component-parameter="displayStyle"]');
  await style.selectOption('compact');
  await preview.locator('.heart-collection.is-compact').waitFor();
  const visibleSaved = rewardSaved(true);
  await rewards.check();
  await visibleSaved;
  await preview.locator('.heart-collection-reward').first().waitFor();
  const appearanceStarted = Promise.withResolvers();
  const finishAppearance = Promise.withResolvers();
  t.after(() => finishAppearance.resolve());
  await canvas.route(url => url.pathname === '/api/component-preview/appearance', async route => {
    if (route.request().postDataJSON()?.action !== 'patch') return route.continue();
    appearanceStarted.resolve();
    await finishAppearance.promise;
    await route.continue();
  });
  await rewards.uncheck();
  await preview.locator('.heart-collection-reward').first().waitFor({ state: 'hidden' });
  await canvas.getByRole('button', { name: '保存并应用', exact: true }).hover();
  await canvas.mouse.down();
  await appearanceStarted.promise;
  await canvas.mouse.up();
  finishAppearance.resolve();
  await canvas.locator('.preview-canvas-status').filter({ hasText: '已保存并应用' }).waitFor();
  const saved = fixture.service.list()[0];
  assert.equal(fixture.runtime.settings.heartBoxCollectionShowRewards, 'false');
  assert.equal(fixture.runtime.settings.heartBoxCollectionBackgroundStyle, 'midnight');
  const source = fixture.service.getSource(saved.document.id);
  const outputUrl = `${fixture.origin}/scene?id=${source.id}#token=${source.token}`;
  assert.equal((await fetch(outputUrl)).status, 200);
  const output = await context.newPage();
  await output.goto(outputUrl);
  const live = output.frameLocator('.scene-version:not(.is-staging) iframe');
  await live.locator('.heart-collection.is-compact .heart-collection-count').filter({ hasText: '53' }).waitFor();
  assert.equal(await live.locator('.heart-collection-reward:visible').count(), 0);
  const standaloneUrl = `${fixture.origin}/heart-box-collection?showRewards=false`;
  assert.equal((await fetch(standaloneUrl)).status, 200);
  const standalone = await context.newPage();
  await standalone.goto(standaloneUrl);
  await standalone.getByText('53', { exact: true }).waitFor();
  await standalone.locator('.heart-collection[data-background="midnight"]').waitFor();
  assert.equal(await standalone.locator('.heart-collection-reward:visible').count(), 0);
  await desktop.evaluate(async html => {
    document.body.innerHTML = html;
    document.getElementById('heartBoxCollectionFeature').hidden = false;
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async url => { window.copiedUrl = url; } } });
    const { createHeartBoxCollection } = await import('/js/admin/gifts/heart-box-collection.js');
    await createHeartBoxCollection().open();
  }, fs.readFileSync('public/pages/admin/live-components/heart-box-collection.html', 'utf8'));
  const picker = desktop.locator('#heartBoxCollectionDisplayStyle');
  await desktop.locator('#heartBoxCollectionPreviewCard').getByText('53', { exact: true }).waitFor();
  const selected = canvas.frameLocator('.scene-editor-item.is-selected iframe');
  for (const variant of ['task', 'compact']) {
    await picker.selectOption(variant);
    await desktop.locator('#heartBoxCollectionUrl').click();
    assert.equal(await desktop.evaluate(() => new URL(window.copiedUrl).search), variant === 'task' ? '' : '?displayStyle=compact');
    await desktop.locator('#heartBoxCollectionPreview').click();
    await selected.locator(variant === 'task' ? '.heart-collection:not(.is-compact)' : '.heart-collection.is-compact').waitFor();
    assert.equal(await layers.count(), 2);
  }
  assert.deepEqual(await desktop.evaluate(() => window.controllers.canvas.getState().draft.document.items
    .map(item => item.appearance.config.displayStyle)), ['compact', 'task']);
  progress.status = 'ended';
  progress.count = 56;
  fixture.notify({ types: ['heart-box-collection'], invalidateTypes: ['heart-box-collection'] });
  for (const frame of [preview, live]) {
    await frame.locator('.heart-collection.is-ended .heart-collection-count').filter({ hasText: '56' }).waitFor();
  }
  unavailable = true;
  fixture.notify({ types: ['heart-box-collection'], invalidateTypes: ['heart-box-collection'] });
  await live.locator('#heartBoxCollectionStage').waitFor({ state: 'hidden' });
  await preview.locator('#heartBoxCollectionStage').waitFor({ state: 'hidden' });
});

test('sprint opens from its component tab, saves a canvas layer and follows live goals without child requests', { timeout: 40000 }, async t => {
  const fixture = await startCanvasOutputFixture({ extraContext: {}, notifications: true });
  fixture.runtime.giftSprint = { targetRmb: 1000, remainingCrystalBalls: 7 };
  const browser = openBrowserSession();
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  const errors = [];
  const childRequests = [];
  const sockets = [];
  context.on('page', target => {
    target.setDefaultTimeout(6000);
    target.on('pageerror', error => errors.push(error.message));
    target.on('websocket', socket => sockets.push(socket.url()));
  });
  context.on('request', request => {
    if (new URL(request.url()).pathname.startsWith('/api/') && request.frame().parentFrame()) childRequests.push(request.url());
  });
  t.after(async () => { await browser.close(); await fixture.close();
    assert.deepEqual(errors, []); assert.deepEqual(childRequests, []); assert.deepEqual(sockets, []); });
  const desktop = await context.newPage();
  const page = await context.newPage();
  await openCanvasDesktop(desktop, fixture);
  await desktop.evaluate(async html => {
    document.body.innerHTML = html;
    document.getElementById('giftSprintFeature').hidden = false;
    const { initGiftSprintOverlay } = await import('/js/admin/gifts/sprint.js');
    initGiftSprintOverlay();
    window.externalPreviewUrl = '';
  }, fs.readFileSync('public/pages/admin/live-components/gift-sprint.html', 'utf8'));
  async function applyDashboard(sprint) {
    await desktop.evaluate(async giftSprint => {
      const { stateService } = await import('/js/admin/state.js');
      stateService.applySnapshot({ giftSprint, gifts: { viewRevision: null } });
      const { renderGiftSprintOverlay } = await import('/js/admin/gifts/sprint.js');
      renderGiftSprintOverlay(stateService.getAppState().giftSprint);
    }, sprint);
  }
  await applyDashboard(fixture.runtime.giftSprint);
  await desktop.locator('#giftSprintPreview').click();
  await desktop.waitForFunction(() => window.externalPreviewUrl);
  const url = await desktop.evaluate(() => window.externalPreviewUrl);
  assert.equal(new URL(url).pathname, '/c');
  assert.equal((await fetch(url)).status, 200);
  await page.goto(url);
  const preview = page.frameLocator('.scene-editor-item[data-component="gift-sprint"] iframe');
  await preview.getByText('还差 7 个水晶球', { exact: true }).waitFor();
  assert.equal(await page.locator('.scene-editor-item[data-component="gift-sprint"]').count(), 1);
  await page.getByRole('button', { name: '保存并应用', exact: true }).click();
  await page.locator('.preview-canvas-status').filter({ hasText: '已保存并应用' }).waitFor();
  const saved = fixture.service.list()[0];
  assert.deepEqual(saved.document.items.map(item => [item.type, item.appearance.mode]), [['gift-sprint', 'independent']]);
  const source = fixture.service.getSource(saved.document.id);
  const outputUrl = `${fixture.origin}/scene?id=${source.id}#token=${source.token}`;
  assert.equal((await fetch(outputUrl)).status, 200);
  const output = await context.newPage();
  await output.goto(outputUrl);
  const live = output.frameLocator('.scene-version:not(.is-staging) iframe');
  for (const remainingCrystalBalls of [7, 0]) {
    fixture.runtime.giftSprint.remainingCrystalBalls = remainingCrystalBalls;
    await applyDashboard(fixture.runtime.giftSprint);
    fixture.notify({ types: ['gift-sprint'] });
    await live.getByText(`还差 ${remainingCrystalBalls} 个水晶球`, { exact: true }).waitFor();
    await preview.getByText(`还差 ${remainingCrystalBalls} 个水晶球`, { exact: true }).waitFor();
  }
  fixture.runtime.giftSprint = { targetRmb: 0, remainingCrystalBalls: 0 };
  await applyDashboard(fixture.runtime.giftSprint);
  fixture.notify({ types: ['gift-sprint'] });
  await live.locator('#giftSprintText').waitFor({ state: 'hidden' });
  await preview.locator('#giftSprintText').waitFor({ state: 'hidden' });
  fixture.runtime.giftSprint = { targetRmb: 1000, remainingCrystalBalls: 2 };
  await applyDashboard(fixture.runtime.giftSprint);
  fixture.notify({ types: ['gift-sprint'] });
  await live.getByText('还差 2 个水晶球', { exact: true }).waitFor();
  await output.route('**/api/scene/output*', route => route.fulfill({ status: 503, json: { ok: false } }));
  fixture.notify({ types: ['gift-sprint'] });
  await live.locator('#giftSprintText').waitFor({ state: 'hidden' });
  await output.unroute('**/api/scene/output*');
  await live.getByText('还差 2 个水晶球', { exact: true }).waitFor();
  await desktop.evaluate(() => { window.externalPreviewUrl = ''; });
  const focused = desktop.waitForResponse(response => new URL(response.url()).pathname === '/api/component-preview'
    && response.request().postDataJSON()?.action === 'focus' && response.status() === 200);
  await desktop.locator('#giftSprintPreview').click();
  assert.equal((await (await focused).json()).data.focused, true);
  assert.equal(await desktop.evaluate(() => window.externalPreviewUrl), '');
  assert.equal(page.url(), url);
  await page.reload();
  await preview.getByText('还差 2 个水晶球', { exact: true }).waitFor();
  assert.equal(await page.locator('.scene-editor-item[data-component="gift-sprint"]').count(), 1);
});

test('gift settings open separate canvas layers that save, preview and receive only their live effects', { timeout: 60000 }, async t => {
  const dataDir = createScratchDirectory('canvas-gift-styles-', t);
  const library = createComponentStyleLibrary(dataDir);
  const pack = await library.inspect(Readable.from(createWoodlandGiftZip()), () => {});
  await library.install(pack.id);
  const fixture = await startCanvasOutputFixture({ dataDir });
  const browser = openBrowserSession();
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  const desktop = await context.newPage();
  const page = await context.newPage();
  const errors = [];
  const childRequests = [];
  const sockets = [];
  t.after(async () => { await browser.close(); await fixture.close();
    assert.deepEqual(errors, []); assert.deepEqual(childRequests, []); assert.deepEqual(sockets, []); });
  context.on('page', target => {
    target.on('pageerror', error => errors.push(error.message));
    target.on('websocket', socket => sockets.push(socket.url()));
  });
  for (const target of [desktop, page]) {
    target.setDefaultTimeout(7000);
    target.on('pageerror', error => errors.push(error.message));
    target.on('websocket', socket => sockets.push(socket.url()));
  }
  context.on('request', request => {
    if (new URL(request.url()).pathname.startsWith('/api/') && request.frame().parentFrame()) childRequests.push(request.url());
  });
  await context.addInitScript(() => {
    window.receivedGiftEvents = [];
    window.addEventListener('message', event => {
      if (event.data?.type === 'component-preview:data') window.receivedGiftEvents.push(...event.data.data?.events || []);
    });
  });
  await openCanvasDesktop(desktop, fixture);
  await desktop.evaluate(async html => {
    document.body.append(...new DOMParser().parseFromString(html, 'text/html').body.children);
    for (const node of document.querySelectorAll('[hidden]')) node.hidden = false;
    const { initGiftFrame } = await import('/js/admin/gift-frame.js');
    const { initGuardThanks } = await import('/js/admin/gift-guard-thanks.js');
    initGiftFrame(); initGuardThanks();
  }, fs.readFileSync('public/pages/admin/toolbox/gift.html', 'utf8'));
  const open = async id => {
    await desktop.evaluate(() => { window.externalPreviewUrl = ''; });
    const focus = desktop.waitForResponse(response => new URL(response.url()).pathname === '/api/component-preview'
      && response.request().postDataJSON()?.action === 'focus' && response.status() === 200);
    await desktop.locator(id).click();
    const { data } = await (await focus).json();
    if (!data.focused) {
      await desktop.waitForFunction(() => window.externalPreviewUrl);
      const url = await desktop.evaluate(() => window.externalPreviewUrl);
      assert.equal((await fetch(url)).status, 200);
      await page.goto(url);
    }
    await page.locator(`.scene-editor-item.is-selected[data-component="${id.startsWith('#giftFrame') ? 'gift-frame' : 'guard-thanks'}"]`).waitFor();
    await page.waitForFunction(() => document.querySelector('.scene-editor-item.is-selected .component-preview-load-state')?.hidden);
  };
  await desktop.locator('#giftFramePreviewUser').fill('林间听风');
  await desktop.locator('#giftFramePreviewGift').fill('小花花');
  await desktop.locator('#giftFramePreviewNum').fill('8');
  await open('#giftFramePreviewBtn');
  assert.equal(await page.locator('.scene-editor-item').count(), 1);
  const framePreview = page.frameLocator('.scene-editor-item.is-selected iframe');
  await framePreview.locator('#giftFrame.is-playing').waitFor({ state: 'visible' });
  assert.equal((await framePreview.locator('body').evaluate(() => window.receivedGiftEvents.at(-1))).num, 8);
  await page.getByRole('spinbutton', { name: '宽度', exact: true }).fill('960');
  await page.getByRole('spinbutton', { name: '宽度', exact: true }).press('Tab');
  await page.getByRole('spinbutton', { name: '高度', exact: true }).fill('540');
  await page.getByRole('spinbutton', { name: '高度', exact: true }).press('Tab');
  await desktop.waitForFunction(() => window.controllers.canvas.getState().draft.document.items[0]?.height === 540);
  await desktop.locator('#giftFramePreviewUser').fill('新的观众');
  await desktop.locator('#giftFramePreviewGift').fill('打call');
  await desktop.locator('#giftFramePreviewNum').fill('3');
  await open('#giftFramePreviewBtn');
  assert.equal(await page.locator('.scene-editor-item').count(), 1, 'changing the sample reuses the frame component');
  await framePreview.locator('#giftInfoAvatar[alt="新的观众的头像"]').waitFor({ state: 'visible' });
  assert.equal((await framePreview.locator('body').evaluate(() => window.receivedGiftEvents.at(-1))).num, 3);
  await desktop.locator('#guardThanksClassicPreviewTier').selectOption('admiral');
  await desktop.locator('#guardThanksClassicPreviewUser').fill('上舰观众');
  await desktop.locator('#guardThanksClassicPreviewMonths').fill('6');
  const classicSaved = desktop.waitForResponse(response => new URL(response.url()).pathname === '/api/settings'
    && response.request().postDataJSON()?.guardThanksClassicTextMode === 'zh' && response.ok());
  await desktop.locator('#guardThanksClassicTextMode').selectOption('zh');
  await classicSaved;
  await open('#guardThanksClassicPlayBtn');
  assert.equal(await page.locator('.scene-editor-item').count(), 2);
  const guardPreview = page.frameLocator('.scene-editor-item.is-selected iframe');
  await guardPreview.locator('.gt-card[data-tier="admiral"].is-live').waitFor({ state: 'visible' });
  const followTextMode = page.locator('[data-component-parameter="textMode"] option[value="follow"]');
  assert.equal(await followTextMode.evaluate(option => option.disabled), true, 'classic must not submit scene inheritance to desktop settings');
  const auroraSaved = desktop.waitForResponse(response => new URL(response.url()).pathname === '/api/settings'
    && response.request().postDataJSON()?.guardThanksAuroraTextMode === 'en' && response.ok());
  await desktop.locator('#guardThanksAuroraTextMode').selectOption('en');
  await auroraSaved;
  await desktop.locator('#guardThanksAuroraPreviewTier').selectOption('governor');
  await desktop.locator('#guardThanksAuroraPreviewMonths').fill('9');
  await open('#guardThanksAuroraPlayBtn');
  await guardPreview.locator('.gta-card[data-tier="governor"][data-lang="en"]').waitFor();
  assert.equal(await page.getByRole('textbox', { name: '预览观众', exact: true }).isVisible(), false);
  assert.equal(await followTextMode.evaluate(option => option.disabled), true, 'aurora must not submit scene inheritance to desktop settings');
  const auroraTextModeSaved = page.waitForResponse(response => new URL(response.url()).pathname === '/api/component-preview/appearance'
    && response.request().postDataJSON()?.patch?.textMode === 'bilingual' && response.status() === 200);
  await page.locator('[data-component-parameter="textMode"]').selectOption('bilingual');
  await auroraTextModeSaved;
  await guardPreview.locator('.gta-card[data-tier="governor"][data-lang="zh"] .gta-eyebrow[data-lang="en"]').waitFor();
  assert.equal(await page.locator('.scene-editor-item').count(), 3, 'each style preview owns a separate guard component');
  await open('#guardThanksClassicPlayBtn');
  await guardPreview.locator('.gt-card[data-tier="admiral"][data-lang="zh"]').waitFor();
  const beforeGuardPreview = await desktop.evaluate(() => window.controllers.canvas.getState().draft.document);
  await page.getByRole('textbox', { name: '预览观众', exact: true }).fill('星河旅人');
  const previewMonths = page.getByRole('spinbutton', { name: '预览月数', exact: true });
  await previewMonths.fill('12');
  await previewMonths.press('Tab');
  await page.getByRole('button', { name: '预览等级', exact: true }).click();
  await page.getByRole('option', { name: '总督', exact: true }).click();
  await guardPreview.locator('.gt-card[data-tier="governor"].is-live').waitFor({ state: 'visible' });
  assert.equal(await guardPreview.locator('.gt-name').textContent(), '星河旅人');
  assert.deepEqual(await desktop.evaluate(() => window.controllers.canvas.getState().draft.document), beforeGuardPreview,
    'previewing a guard tier, viewer and month count does not edit the scene');
  const textModeSaved = page.waitForResponse(response => new URL(response.url()).pathname === '/api/component-preview/appearance'
    && response.request().postDataJSON()?.patch?.textMode === 'en' && response.status() === 200);
  await page.locator('[data-component-parameter="textMode"]').selectOption('en');
  await textModeSaved;
  await guardPreview.locator('.gt-card[data-tier="governor"][data-lang="en"]').waitFor();
  await desktop.evaluate(async () => { const { stateService } = await import('/js/admin/state.js'); await stateService.reloadState(); });
  assert.equal(await desktop.locator('#guardThanksClassicTextMode').inputValue(), 'en');
  assert.equal(await desktop.locator('#guardThanksAuroraTextMode').inputValue(), 'bilingual');
  await page.getByRole('spinbutton', { name: '宽度', exact: true }).fill('640');
  await page.getByRole('spinbutton', { name: '宽度', exact: true }).press('Tab');
  await page.getByRole('spinbutton', { name: '高度', exact: true }).fill('540');
  await page.getByRole('spinbutton', { name: '高度', exact: true }).press('Tab');
  await page.getByRole('button', { name: '保存并应用', exact: true }).click();
  await page.locator('.preview-canvas-status').filter({ hasText: '已保存并应用' }).waitFor().catch(async error => {
    error.message += `\nCanvas status: ${await page.locator('.preview-canvas-status').innerText()}`;
    throw error;
  });
  const saved = fixture.service.list()[0];
  assert.doesNotMatch(JSON.stringify(saved), /林间听风|新的观众|上舰观众|星河旅人|previewData/, 'simulated input is not saved into the scene');
  assert.deepEqual(saved.document.items.map(item => [item.type, item.width, item.height]),
    [['gift-frame', 960, 540], ['guard-thanks', 640, 540], ['guard-thanks', 1920, 1080]]);
  assert.equal(saved.document.items[1].appearance.config.style, 'classic');
  assert.equal(fixture.runtime.settings.guardThanksClassicTextMode, 'en');
  assert.equal(saved.document.items[2].appearance.config.style, 'aurora');
  assert.equal(fixture.runtime.settings.guardThanksAuroraTextMode, 'bilingual');
  await desktop.locator('#guardThanksClassicPreviewTier').selectOption('captain');
  await desktop.locator('#guardThanksClassicPreviewUser').fill('新的上舰观众');
  await desktop.locator('#guardThanksClassicPreviewMonths').fill('24');
  await open('#guardThanksClassicPlayBtn');
  assert.equal(await page.locator('.scene-editor-item').count(), 3, 'reopening selects the existing style component');
  await guardPreview.locator('.gt-card[data-tier="captain"].is-live').waitFor({ state: 'visible' });
  const source = fixture.service.getSource(saved.document.id);
  const outputUrl = `${fixture.origin}/scene?id=${source.id}#token=${source.token}`;
  assert.equal((await fetch(outputUrl)).status, 200);
  const output = await context.newPage();
  await output.goto(outputUrl);
  await output.locator('.scene-version:not(.is-staging) iframe').first().waitFor();
  const frameOutput = output.frames().find(frame => frame.url().includes('giftComponent=frame'));
  const guardOutput = output.frames().find(frame => frame.url().includes('giftComponent=guard'));
  const auroraOutput = output.frames().filter(frame => frame.url().includes('giftComponent=guard'))[1];
  assert.equal(await frameOutput.locator('#giftFrame.is-playing').count(), 0);
  assert.equal(await guardOutput.locator('.gt-card, .gta-card').count(), 0, 'published output never plays samples');
  fixture.receiveGift({ type: 'gift:frame', eventId: 'live-frame-1', userName: '边框观众', giftName: '真实礼物',
    num: 2, totalPriceCents: 2000, themeId: 'woodland-bloom' });
  fixture.receiveGift({ type: 'gift:guard-thanks', eventId: 'live-guard-1', userName: '感谢观众', tier: 'admiral', months: 2,
    textMode: 'zh', style: 'classic' });
  await frameOutput.locator('#giftInfoAvatar[alt="边框观众的头像"]').waitFor({ state: 'visible' });
  await guardOutput.locator('.gt-card[data-tier="admiral"][data-lang="en"]').waitFor({ state: 'visible' });
  await auroraOutput.waitForFunction(() => window.receivedGiftEvents.some(event => event.eventId === 'live-guard-1'));
  assert.equal(await auroraOutput.locator('.gt-card, .gta-card').count(), 0, 'aurora does not play classic events');
  fixture.receiveGift({ type: 'gift:guard-thanks', eventId: 'live-guard-2', userName: '辉光观众', tier: 'captain', months: 1,
    textMode: 'zh', style: 'aurora' });
  await auroraOutput.locator('.gta-card[data-tier="captain"][data-lang="zh"] .gta-eyebrow[data-lang="en"]').waitFor({ state: 'visible' });
  assert.equal(await guardOutput.locator('.gta-card').count(), 0, 'classic does not play aurora events');
  assert.deepEqual(await frameOutput.evaluate(() => window.receivedGiftEvents.map(event => event.eventId)), ['live-frame-1']);
  assert.deepEqual(await guardOutput.evaluate(() => window.receivedGiftEvents.map(event => event.eventId)), ['live-guard-1', 'live-guard-2']);
  const liveLanguageSaved = desktop.waitForResponse(response => new URL(response.url()).pathname === '/api/settings'
    && response.request().postDataJSON()?.guardThanksClassicTextMode === 'zh' && response.ok());
  await desktop.locator('#guardThanksClassicTextMode').selectOption('zh');
  await liveLanguageSaved;
  await guardPreview.locator('.gt-card[data-tier="captain"][data-lang="zh"]').waitFor();
  await guardOutput.locator('.gt-card').waitFor({ state: 'hidden' });
  fixture.receiveGift({ type: 'gift:guard-thanks', eventId: 'live-guard-3', userName: '更新后观众', tier: 'captain', months: 1,
    textMode: 'en', style: 'classic' });
  await guardOutput.locator('.gt-card[data-tier="captain"][data-lang="zh"]').waitFor({ state: 'visible' });
  await output.reload();
  await output.locator('.scene-version:not(.is-staging) iframe').first().waitFor();
  await output.waitForTimeout(1000);
  for (const child of output.frames().filter(frame => frame.parentFrame())) {
    assert.deepEqual(await child.evaluate(() => window.receivedGiftEvents), [], 'refresh starts at current events');
    assert.equal(await child.evaluate(() => window.__API_TOKEN__), undefined);
  }
});
