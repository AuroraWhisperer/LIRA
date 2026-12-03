'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { expect } = require('playwright/test');
const { useSharedBrowser } = require('../helpers/shared-browser');
const { launchElectron } = require('../helpers/shared-electron');
const { createScratchDirectory, removeScratchDirectory } = require('../helpers/scratch-directory');
const { installResourceStyles, mountResourceStylePage } = require('../helpers/resource-style-fixture');
const { readAdminFragmentHtml, readAdminHtml } = require('../helpers/admin-html');

const openBrowserSession = useSharedBrowser();

test('overtime canvas changes the real desktop countdown and saved output in both directions', { timeout: 60000 }, async t => {
  const root = path.resolve(__dirname, '../..');
  const directory = createScratchDirectory('overtime-canvas-electron-');
  const browser = openBrowserSession();
  let app;
  t.after(async () => { await browser.close(); await app?.close(); removeScratchDirectory(directory); });
  app = await launchElectron({ cwd: root, args: ['test/fixtures/danmaku-canvas-editor.cjs', directory, '--overtime'], timeout: 15000 });
  const desktop = await app.firstWindow(); desktop.setDefaultTimeout(8000);
  await desktop.locator('#liveComponentsPage #danmakuParameterFields > .danmaku-parameter-section').first().waitFor({ state: 'attached' });
  const errors = []; desktop.on('pageerror', error => errors.push(error.message));
  const initial = await app.evaluate(() => {
    const overtime = global.canvasTest.overtime;
    overtime.setTime({ initialSeconds: 900, remainingSeconds: 900 });
    return overtime.act('enable');
  });
  await desktop.evaluate(async ({ markup, initial }) => {
    const source = new DOMParser().parseFromString(markup, 'text/html');
    for (const section of [...source.body.children]) {
      section.hidden = false; section.style.display = 'block'; document.body.append(section);
    }
    const { initOvertime } = await import('/js/admin/overtime.js');
    initOvertime({ overtime: initial });
    const { enhanceSelects } = await import('/js/shared/select-menu.js');
    enhanceSelects(document.getElementById('overtimePanel'));
    const { stateService } = await import('/js/admin/state.js');
    stateService.connectSocket();
    const { openComponentPreview } = await import('/js/admin/component-preview-dialog.js');
    openComponentPreview();
  }, { markup: fs.readFileSync(path.join(root, 'public/pages/admin/toolbox/overtime.html'), 'utf8'), initial });
  let url;
  for (let i = 0; i < 100 && !url; i++) {
    url = await app.evaluate(() => global.canvasTest.externalUrls.at(-1));
    if (!url) await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal((await fetch(url)).status, 200);
  const canvas = await browser.newPage({ viewport: { width: 1600, height: 1000 } }); canvas.setDefaultTimeout(8000);
  canvas.on('pageerror', error => errors.push(error.message));
  await canvas.goto(url);
  await canvas.getByRole('button', { name: '添加组件', exact: true }).click();
  await canvas.locator('[data-category="overtime"]').click();
  await canvas.locator('.preview-picker-style').first().click();
  const minutes = canvas.getByRole('spinbutton', { name: '初始时长（分钟）', exact: true });
  await minutes.waitFor();
  await canvas.waitForFunction(() => document.querySelector('[aria-label="初始时长（分钟）"]').value === '15');
  await minutes.fill('32');
  await canvas.getByRole('spinbutton', { name: '初始时长（秒）', exact: true }).fill('4');
  await canvas.getByRole('button', { name: '设置并重置倒计时', exact: true }).click();
  await canvas.getByRole('dialog').getByRole('button', { name: '取消', exact: true }).click();
  assert.equal(await app.evaluate(() => global.canvasTest.overtime.getSnapshot().initialSeconds), 900);
  assert.equal(await minutes.inputValue(), '32');
  await canvas.getByRole('button', { name: '设置并重置倒计时', exact: true }).click();
  await canvas.getByRole('dialog').getByRole('button', { name: '设置并重置', exact: true }).click();
  await desktop.waitForFunction(() => document.getElementById('overtimeInitialMinutes').value === '32'
    && document.getElementById('overtimeClockValue').textContent.includes('32:04'));
  assert.equal(await app.evaluate(() => global.canvasTest.overtime.getSnapshot().initialSeconds), 1924);
  await canvas.getByRole('button', { name: '开始倒计时', exact: true }).click();
  await desktop.waitForFunction(() => document.getElementById('overtimeStartBtn').textContent.includes('暂停'));
  await desktop.locator('#overtimeStartBtn').click();
  await canvas.getByRole('button', { name: '开始倒计时', exact: true }).waitFor();
  await desktop.locator('#overtimeInitialHours').fill('1');
  await desktop.locator('#overtimeInitialMinutes').fill('7');
  await desktop.locator('#overtimeApplyTimeBtn').click();
  await desktop.getByRole('dialog').getByRole('button', { name: '设置并重置', exact: true }).click();
  await canvas.waitForFunction(() => document.querySelector('[aria-label="初始时长（小时）"]').value === '1'
    && document.querySelector('[aria-label="初始时长（分钟）"]').value === '7');
  const frame = canvas.frameLocator('.scene-editor-item[data-component="overtime"] iframe');
  await frame.locator('#overtimeClock').filter({ hasText: '01:07:00' }).waitFor();
  await canvas.getByRole('button', { name: '背景', exact: true }).click();
  await canvas.getByRole('option', { name: '深夜票券', exact: true }).click();
  await canvas.getByRole('button', { name: '适配', exact: true }).click();
  await canvas.getByRole('option', { name: '拉伸', exact: true }).click();
  const save = canvas.getByRole('button', { name: '保存并应用', exact: true });
  await save.click();
  await save.click({ trial: true });
  assert.equal(await app.evaluate(() => global.canvasTest.scene().publishedVersion), 1);
  assert.equal(await desktop.locator('#overtimeBackgroundFit').inputValue(), 'fill');
  await desktop.getByRole('button', { name: '适配', exact: true }).click();
  await desktop.getByRole('option', { name: '完整显示', exact: true }).click();
  await desktop.waitForResponse(response => response.url().endsWith('/api/overtime/config') && response.ok());
  await canvas.waitForFunction(() => document.querySelector('[data-preview-field="overtimeBackgroundFit"]').value === 'contain');
  const output = await app.evaluate(() => global.canvasTest.output());
  const item = output.document.items.find(item => item.type === 'overtime');
  assert.equal(output.data.overtime.effectiveRemainingMs, 4020000);
  assert.equal(output.appearances[item.id].fit, 'contain');
  await canvas.reload();
  await canvas.locator('.preview-canvas-layer-select').filter({ hasText: '加班机' }).click();
  await canvas.waitForFunction(() => document.querySelector('[aria-label="初始时长（分钟）"]').value === '7');
  assert.equal(await canvas.locator('[data-preview-field="overtimeBackgroundPath"]').inputValue(), '/img/overtime-machine/midnight-grid.svg');
  assert.deepEqual(errors, []);
});

test('desktop and canvas share local settings and imported resources across instances and reopening', { timeout: 90000 }, async t => {
  const root = path.resolve(__dirname, '../..');
  const directory = createScratchDirectory('shared-canvas-electron-');
  const browser = openBrowserSession();
  let app;
  t.after(async () => { await browser.close(); await app?.close(); removeScratchDirectory(directory); });
  await installResourceStyles(directory);
  app = await launchElectron({ cwd: root, args: ['test/fixtures/danmaku-canvas-editor.cjs', directory], timeout: 15000 });
  const desktop = await app.firstWindow(); desktop.setDefaultTimeout(8000);
  const errors = []; desktop.on('pageerror', error => errors.push(error.message));
  await app.evaluate(() => Object.assign(global.canvasTest.openingSettings, { songBoardSyncTheme: 'false', songBoardTitle: '客户端已保存',
    nowPlayingAppearance: JSON.stringify({ style: 'vinyl', nowPlayingTitleFontSize: 44 }) }));
  await app.evaluate(() => { global.canvasTest.nowPlaying = { trackTitle: '双组件实播歌曲', artists: ['合成歌手'], playing: true }; });
  await mountResourceStylePage(desktop);
  await desktop.evaluate(async markup => {
    const source = new DOMParser().parseFromString(markup, 'text/html');
    const queue = source.getElementById('queueList').closest('section');
    queue.hidden = true;
    document.body.append(queue);
    for (const id of ['displayPage', 'nowPlayingPage']) {
      const section = source.getElementById(id);
      section.hidden = false; section.style.display = 'block'; document.body.append(section);
    }
    const status = document.createElement('span'); status.id = 'wsStatus'; document.body.append(status);
    const { display } = await import('/js/admin/display.js');
    display.initDisplayForm();
    const { createAdminStateRenderer } = await import('/js/admin/state-renderer.js');
    const { eventBus, Events } = await import('/js/shared/event-bus.js');
    eventBus.on(Events.STATE_LOADED, createAdminStateRenderer({ renderGifts() {}, renderQueueStyle() {} }));
    const { stateService } = await import('/js/admin/state.js');
    stateService.connectSocket();
    const { initNowPlaying } = await import('/js/admin/now-playing.js');
    initNowPlaying();
    const { openComponentPreview } = await import('/js/admin/component-preview-dialog.js');
    openComponentPreview();
  }, readAdminHtml());
  await desktop.waitForFunction(() => document.getElementById('songBoardTitle').value === '客户端已保存');
  let url;
  for (let i = 0; i < 100 && !url; i++) {
    url = await app.evaluate(() => global.canvasTest.externalUrls.at(-1));
    if (!url) await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal((await fetch(url)).status, 200);
  const canvas = await browser.newPage({ viewport: { width: 1600, height: 1000 } }); canvas.setDefaultTimeout(8000);
  canvas.on('pageerror', error => errors.push(error.message));
  await canvas.goto(url);
  async function add(type, name) {
    await canvas.getByRole('button', { name: '添加组件', exact: true }).click();
    await canvas.locator(`[data-category="${type}"]`).click();
    await canvas.getByRole('button', { name: `添加${name}`, exact: true }).click();
  }
  await add('songlist', '展示板');
  const title = canvas.locator('[data-component-parameter="songBoardTitle"]');
  await canvas.waitForFunction(() => document.querySelector('[data-component-parameter="songBoardTitle"]').value === '客户端已保存');
  const canvasTitle = '画布填写的长标题'.repeat(12);
  await title.fill(canvasTitle);
  await desktop.waitForFunction(value => document.getElementById('songBoardTitle').value === value, canvasTitle);
  await add('songlist', '展示板');
  await canvas.waitForFunction(value => document.querySelector('[data-component-parameter="songBoardTitle"]').value === value, canvasTitle);
  await desktop.locator('#songBoardTitle').fill('客户端修改');
  await desktop.locator('#songBoardFontSizeNumber').fill('38');
  await canvas.waitForFunction(() => document.querySelector('[data-component-parameter="songBoardTitle"]').value === '客户端修改'
    && document.querySelector('[data-component-parameter="songBoardFontSize"]').value === '38');
  for (const layer of await canvas.locator('.scene-editor-item[data-component="songlist"]').all()) {
    await layer.frameLocator('iframe').locator('#songBoardTitle').filter({ hasText: '客户端修改' }).waitFor();
  }
  await add('now-playing', '圆形封面');
  const geometry = canvas.locator('.scene-editor-geometry');
  for (const [label, value] of [['X', 180], ['Y', 230], ['宽度', 240], ['高度', 240]]) {
    await geometry.getByLabel(label, { exact: true }).fill(String(value));
    await geometry.getByLabel(label, { exact: true }).dispatchEvent('change');
  }
  await add('now-playing', '歌名 / 歌手');
  for (const [label, value] of [['X', 520], ['Y', 240], ['宽度', 460], ['高度', 220]]) {
    await geometry.getByLabel(label, { exact: true }).fill(String(value));
    await geometry.getByLabel(label, { exact: true }).dispatchEvent('change');
  }
  const canvasTitleSize = canvas.locator('[data-component-parameter="nowPlayingTitleFontSize"]');
  await canvas.waitForFunction(() => document.querySelector('[data-component-parameter="nowPlayingTitleFontSize"]').value === '44');
  await canvasTitleSize.fill('58'); await canvasTitleSize.dispatchEvent('change'); await canvasTitleSize.blur();
  await desktop.waitForFunction(() => document.querySelector('#nowPlayingParameters [data-component-parameter="nowPlayingTitleFontSize"]').value === '58');
  const desktopTitleSize = desktop.locator('#nowPlayingParameters [data-component-parameter="nowPlayingTitleFontSize"]');
  const desktopPost = Promise.withResolvers();
  await desktop.route('**/api/now-playing/config', route => desktopPost.resolve(route), { times: 1 });
  await desktopTitleSize.fill('64'); await desktopTitleSize.dispatchEvent('change');
  const delayed = await desktopPost.promise;
  assert.deepEqual(delayed.request().postDataJSON(), { patch: { nowPlayingTitleFontSize: 64 } });
  await canvas.getByRole('checkbox', { name: '显示歌手', exact: true }).uncheck();
  await desktop.waitForFunction(() => !document.querySelector('#nowPlayingParameters [data-component-parameter="nowPlayingShowArtist"]').checked);
  await delayed.continue();
  await canvas.waitForFunction(() => document.querySelector('[data-component-parameter="nowPlayingTitleFontSize"]').value === '64');
  const savedSong = await app.evaluate(() => JSON.parse(global.canvasTest.openingSettings.nowPlayingAppearance));
  assert.equal(savedSong.nowPlayingTitleFontSize, 64);
  assert.equal(savedSong.nowPlayingShowArtist, false);
  assert.equal(await canvas.locator('[data-component-parameter="style"]').isVisible(), false);
  assert.equal(await desktop.locator('[data-now-playing-style="vinyl"]').getAttribute('aria-pressed'), 'true');
  const resource = desktop.getByRole('region', { name: '航海旗帜设置', exact: true });
  await resource.getByText('外观设置', { exact: true }).click();
  const desktopSize = resource.locator('[data-component-parameter="nameFontSize"]');
  await desktopSize.fill('54'); await desktopSize.dispatchEvent('change');
  await desktop.waitForResponse(response => response.url().endsWith('/api/component-styles/config') && response.ok());
  await canvas.getByRole('button', { name: '添加组件', exact: true }).click();
  await canvas.locator('[data-category="guard-thanks"]').click();
  await canvas.getByRole('button', { name: '添加到画布：航海旗帜', exact: true }).click();
  const canvasSize = canvas.locator('[data-component-parameter="nameFontSize"]');
  await canvas.waitForFunction(() => document.querySelector('[data-component-parameter="nameFontSize"]').value === '54');
  await canvasSize.fill('62'); await canvasSize.dispatchEvent('change');
  await canvasSize.blur();
  await desktop.waitForFunction(() => document.querySelector('[data-resource-style-settings]:not([hidden]) [data-component-parameter="nameFontSize"]').value === '62');
  await desktopSize.fill('70'); await desktopSize.dispatchEvent('change');
  await canvas.waitForFunction(() => document.querySelector('[data-component-parameter="nameFontSize"]').value === '70');
  const save = canvas.getByRole('button', { name: '保存并应用', exact: true });
  await save.click();
  await save.click({ trial: true });
  assert.equal(await app.evaluate(() => global.canvasTest.scene().publishedVersion), 1);
  const songWidgets = await app.evaluate(() => global.canvasTest.output().document.items.filter(item => item.type === 'now-playing'));
  const recordWidget = songWidgets.find(item => item.appearance.config.nowPlayingPart === 'record');
  const textWidget = songWidgets.find(item => item.appearance.config.nowPlayingPart === 'text');
  assert.deepEqual([recordWidget.x, recordWidget.y, recordWidget.width, recordWidget.height], [180, 230, 240, 240]);
  assert.deepEqual([textWidget.x, textWidget.y, textWidget.width, textWidget.height], [520, 240, 460, 220]);
  assert.equal(recordWidget.appearance.config.style, 'cover');
  await canvas.getByRole('button', { name: '复制场景地址', exact: true }).click();
  await canvas.locator('#previewCanvasSource').waitFor({ state: 'visible' });
  const sourceUrl = await canvas.locator('#previewCanvasSource').textContent();
  assert.equal((await fetch(sourceUrl)).status, 200);
  const liveContext = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  const live = await liveContext.newPage();
  await live.goto(sourceUrl);
  const liveRecord = live.frameLocator('iframe[title*="圆形封面"]');
  const liveText = live.frameLocator('iframe[title*="歌名 / 歌手"]');
  await liveRecord.locator('.now-playing-visual').waitFor({ state: 'visible' });
  await liveText.getByText('双组件实播歌曲', { exact: true }).waitFor();
  assert.equal(await liveRecord.locator('.now-playing-copy').isVisible(), false);
  assert.equal(await liveText.locator('.now-playing-visual').isVisible(), false);
  assert.equal(Math.round((await liveRecord.locator('.now-playing-visual').boundingBox()).width), 240);
  await liveContext.close();
  await canvas.reload();
  await canvas.locator('.preview-canvas-layer-select').filter({ hasText: '航海旗帜' }).click();
  await canvas.waitForFunction(() => document.querySelector('[data-component-parameter="nameFontSize"]').value === '70');
  await canvas.locator('.preview-canvas-layer-select').filter({ hasText: '歌名 / 歌手' }).click();
  await canvas.waitForFunction(() => document.querySelector('[data-component-parameter="nowPlayingTitleFontSize"]').value === '64'
    && !document.querySelector('[data-component-parameter="nowPlayingShowArtist"]').checked);
  assert.deepEqual(errors, []);
});

test('heart box backgrounds save from desktop and canvas into the published appearance', { timeout: 40000 }, async t => {
  const root = path.resolve(__dirname, '../..');
  const directory = createScratchDirectory('heart-backgrounds-electron-');
  const browser = openBrowserSession();
  let app;
  t.after(async () => { await browser.close(); await app?.close(); removeScratchDirectory(directory); });
  app = await launchElectron({ cwd: root, args: ['test/fixtures/danmaku-canvas-editor.cjs', directory], timeout: 15000 });
  const desktop = await app.firstWindow(); desktop.setDefaultTimeout(8000);
  await desktop.locator('#liveComponentsPage #danmakuParameterFields > .danmaku-parameter-section').first().waitFor({ state: 'attached' });
  const errors = []; desktop.on('pageerror', error => errors.push(error.message));
  await desktop.evaluate(async markup => {
    const source = new DOMParser().parseFromString(markup, 'text/html');
    const panel = source.body.firstElementChild;
    panel.hidden = false; panel.style.display = 'block'; document.body.prepend(panel);
    const status = document.createElement('span'); status.id = 'wsStatus'; document.body.append(status);
    const { createAdminStateRenderer } = await import('/js/admin/state-renderer.js');
    const { eventBus, Events } = await import('/js/shared/event-bus.js');
    eventBus.on(Events.STATE_LOADED, createAdminStateRenderer({ renderGifts() {}, renderQueueStyle() {}, renderQueue() {} }));
    const { createHeartBoxCollection } = await import('/js/admin/gifts/heart-box-collection.js'); createHeartBoxCollection();
    const { stateService } = await import('/js/admin/state.js'); stateService.connectSocket();
  }, readAdminFragmentHtml('pages/admin/live-components/heart-box-collection.html'));
  await Promise.all([
    desktop.waitForResponse(response => new URL(response.url()).pathname === '/api/settings'
      && response.request().postDataJSON()?.heartBoxCollectionBackgroundStyle === 'sakura' && response.status() === 200),
    desktop.getByLabel('背景样式', { exact: true }).selectOption('sakura'),
  ]);
  await desktop.getByRole('button', { name: '在画布中调整', exact: true }).click();
  let url;
  for (let i = 0; i < 100 && !url; i++) {
    url = await app.evaluate(() => global.canvasTest.externalUrls.at(-1));
    if (!url) await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal((await fetch(url)).status, 200);
  const canvas = await browser.newPage({ viewport: { width: 1600, height: 1000 } }); canvas.setDefaultTimeout(8000);
  canvas.on('pageerror', error => errors.push(error.message));
  await canvas.goto(url);
  await canvas.waitForFunction(() => document.querySelector('[data-component-parameter="backgroundStyle"]')?.value === 'sakura');
  const preview = canvas.frameLocator('.scene-editor-item[data-component="heart-box-collection"] iframe');
  await preview.locator('.heart-collection[data-background="sakura"]').waitFor();
  const canvasSaved = canvas.waitForResponse(response => new URL(response.url()).pathname === '/api/component-preview/appearance'
    && response.request().postDataJSON()?.patch?.backgroundStyle === 'midnight' && response.status() === 200);
  await canvas.locator('[data-component-parameter="backgroundStyle"]').selectOption('midnight');
  await canvasSaved;
  await desktop.waitForFunction(() => document.getElementById('heartBoxCollectionBackgroundStyle').value === 'midnight');
  await preview.locator('.heart-collection[data-background="midnight"]').waitFor();
  const save = canvas.getByRole('button', { name: '保存并应用', exact: true });
  await save.click();
  await save.click({ trial: true });
  assert.equal(await app.evaluate(() => global.canvasTest.scene().publishedVersion), 1);
  const output = await app.evaluate(() => global.canvasTest.output());
  const item = output.document.items.find(item => item.type === 'heart-box-collection');
  assert.equal(output.appearances[item.id].backgroundStyle, 'midnight');
  await canvas.reload();
  await canvas.waitForFunction(() => document.querySelector('[data-component-parameter="backgroundStyle"]')?.value === 'midnight');
  assert.deepEqual(errors, []);
});

test('motion, advanced lyrics and shared viewing controls save through desktop and canvas without replacing layers', { timeout: 90000 }, async t => {
  const root = path.resolve(__dirname, '../..');
  const directory = createScratchDirectory('aligned-parameters-electron-');
  const browser = openBrowserSession();
  let app;
  t.after(async () => { await browser.close(); await app?.close(); removeScratchDirectory(directory); });
  app = await launchElectron({ cwd: root, args: ['test/fixtures/danmaku-canvas-editor.cjs', directory], timeout: 15000 });
  const desktop = await app.firstWindow(); desktop.setDefaultTimeout(8000);
  await desktop.locator('#liveComponentsPage #danmakuParameterFields > .danmaku-parameter-section').first().waitFor({ state: 'attached' });
  const errors = []; desktop.on('pageerror', error => errors.push(error.message));
  const rows = Array.from({ length: 50 }, (_, index) => ({ rank: index + 1, roomId: String(index + 1), name: `主播 ${index + 1}`, score: 10000 - index }));
  await desktop.route('**/api/bilibili/live-rankings*', route => route.fulfill({ json: {
    ok: true, data: { status: 'ready', room: { roomId: '15' }, boards: [{ id: 'hot', title: '热门全站', unit: '热度值', limit: 100,
      status: 'ready', rows, current: { ...rows[14], distance: 1 }, endsAt: Date.now() + 600000, updatedAt: Date.now() }] },
  } }));
  const markup = ['toolbox/gift', 'song/desktop-lyric', 'live-components/heart-box-collection', 'live-components/live-rankings']
    .map(name => readAdminFragmentHtml(`pages/admin/${name}.html`)).join('\n');
  await desktop.evaluate(async markup => {
    const source = new DOMParser().parseFromString(markup, 'text/html');
    const wrapper = document.createElement('div'); wrapper.id = 'liveComponentsPage'; wrapper.className = 'live-components-page';
    document.body.append(wrapper);
    for (const section of [...source.body.children]) {
      section.hidden = false; section.style.display = 'block'; wrapper.append(section);
      if (section.id === 'desktopLyricPage') {
        section.style.display = 'flex';
        section.style.height = 'calc(100vh - 48px)';
      }
    }
    const toast = document.createElement('div'); toast.id = 'toast'; toast.className = 'toast-stack';
    document.body.append(toast);
    const status = document.createElement('span'); status.id = 'wsStatus'; document.body.append(status);
    const { createAdminStateRenderer } = await import('/js/admin/state-renderer.js');
    const { eventBus, Events } = await import('/js/shared/event-bus.js');
    eventBus.on(Events.STATE_LOADED, createAdminStateRenderer({ renderGifts() {}, renderQueueStyle() {}, renderQueue() {} }));
    const { initGiftMotionSettings } = await import('/js/admin/gift-motion-settings.js'); initGiftMotionSettings();
    const { desktopLyric } = await import('/js/admin/desktop-lyric.js'); desktopLyric.initDesktopLyricForm();
    const { createHeartBoxCollection } = await import('/js/admin/gifts/heart-box-collection.js'); createHeartBoxCollection();
    const { initLiveRankings } = await import('/js/admin/live-rankings.js'); initLiveRankings();
    const { stateService } = await import('/js/admin/state.js'); stateService.connectSocket();
    const { openComponentPreview } = await import('/js/admin/component-preview-dialog.js'); openComponentPreview();
  }, markup);
  let url;
  for (let i = 0; i < 100 && !url; i++) {
    url = await app.evaluate(() => global.canvasTest.externalUrls.at(-1));
    if (!url) await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal((await fetch(url)).status, 200);
  const canvas = await browser.newPage({ viewport: { width: 1600, height: 1000 } }); canvas.setDefaultTimeout(8000);
  canvas.on('pageerror', error => errors.push(error.message));
  await canvas.goto(url);
  async function add(type, name) {
    await canvas.getByRole('button', { name: '添加组件', exact: true }).click();
    await canvas.locator(`[data-category="${type}"]`).click();
    if (name) await canvas.getByRole('button', { name: `添加${name}`, exact: true }).click();
    else await canvas.locator('.preview-picker-style').first().click();
  }
  await add('gift-frame', '礼物掉落');
  const count = canvas.locator('[data-component-parameter="giftDropCount"]');
  await count.fill('34'); await count.dispatchEvent('input');
  await desktop.waitForFunction(() => document.getElementById('giftDropCount').value === '34');
  const refresh = canvas.waitForResponse(async response => response.url().includes('/api/component-preview/appearance')
    && response.ok() && (await response.text()).includes('"giftDropCount":"52"'));
  const submitted = desktop.waitForRequest(request => request.url().endsWith('/api/settings')
    && request.method() === 'POST' && request.postDataJSON()?.giftDropCount === '52');
  await desktop.locator('#giftDropCount').fill('52');
  const bounce = canvas.locator('[data-component-parameter="giftDropBounce"]');
  await bounce.fill('60'); await bounce.dispatchEvent('input'); await bounce.blur();
  await desktop.waitForFunction(() => document.getElementById('giftDropBounce').value === '60');
  await count.focus();
  assert.deepEqual((await submitted).postDataJSON(), { giftDropCount: '52' }, 'saving a desktop draft preserves other canvas changes');
  await refresh;
  await count.blur();
  await canvas.waitForFunction(() => document.querySelector('[data-component-parameter="giftDropCount"]').value === '52');
  await desktop.route('**/api/settings', route => route.fulfill({ status: 500,
    json: { ok: false, error: 'Synthetic local write failure' } }), { times: 1 });
  const failedWrite = desktop.waitForResponse(response => response.url().endsWith('/api/settings') && response.status() === 500);
  await desktop.locator('#giftDropCount').fill('60');
  await failedWrite;
  await desktop.locator('.toast-error').last().waitFor();
  assert.equal(await desktop.locator('#giftDropCount').inputValue(), '60');
  assert.equal(await count.inputValue(), '52');
  await desktop.locator('#giftDropCount').dispatchEvent('change');
  await canvas.waitForFunction(() => document.querySelector('[data-component-parameter="giftDropCount"]').value === '60');
  await add('gift-frame', '礼物摇摇乐');
  await canvas.locator('.gift-motion-canvas-settings:not([hidden])').getByRole('checkbox', { name: '礼物名', exact: true }).uncheck();
  await desktop.waitForFunction(() => document.getElementById('giftSwingTextMode').value === 'name-quantity');
  await add('lyrics', '直播歌词');
  const advanced = canvas.locator('.advanced-lyric-canvas-settings');
  await advanced.getByRole('tab', { name: '外观', exact: true }).click();
  await advanced.locator('[data-advanced-lyric-parameter="advancedLyricFontWeight"]').selectOption('900');
  await advanced.locator('[data-advanced-lyric-parameter="advancedLyricFontStyle"]').selectOption('italic');
  const lineHeight = advanced.getByRole('spinbutton', { name: '换行行距（倍）数值', exact: true });
  await lineHeight.fill('1.6'); await lineHeight.dispatchEvent('change');
  await desktop.locator('#desktopLyricAdvancedTab').click();
  await desktop.waitForFunction(() => document.getElementById('advancedLyricFontWeight')?.value === '900'
    && document.getElementById('advancedLyricFontStyle').value === 'italic'
    && document.getElementById('advancedLyricLineHeight').value === '1.6');
  await desktop.locator('#advancedLyricEditor').getByRole('tab', { name: '外观', exact: true }).click();
  await desktop.locator('#advancedLyricEditor summary').filter({ hasText: /^文字材质/ }).click();
  await desktop.locator('#advancedLyricEditor [data-lyric-field="advancedLyricMaterial"][data-lyric-choice="chalk"]').click();
  await advanced.locator('summary').filter({ hasText: /^文字材质/ }).click();
  await canvas.waitForFunction(() => document.querySelector('.advanced-lyric-canvas-settings [data-lyric-field="advancedLyricMaterial"][data-lyric-choice="chalk"]').getAttribute('aria-pressed') === 'true');
  const texture = desktop.locator('#advancedLyricEditor').getByRole('spinbutton', { name: '纹理大小（倍）数值', exact: true });
  await texture.fill('2.2'); await texture.dispatchEvent('change');
  await canvas.waitForFunction(() => document.querySelector('.advanced-lyric-canvas-settings [data-advanced-lyric-parameter="advancedLyricTextureScale"]').value === '2.2');
  await advanced.getByRole('tab', { name: '编排', exact: true }).click();
  await advanced.locator('[data-lyric-field="advancedLyricLayout"][data-lyric-choice="paper-fold"]').click();
  await desktop.waitForFunction(() => document.querySelector('#advancedLyricEditor [data-lyric-field="advancedLyricLayout"][data-lyric-choice="paper-fold"]').getAttribute('aria-pressed') === 'true');
  await advanced.locator('summary').filter({ hasText: /^位置与尺寸/ }).click();
  const horizontal = advanced.getByRole('spinbutton', { name: '水平位置（%）数值', exact: true });
  const vertical = advanced.getByRole('spinbutton', { name: '垂直位置（%）数值', exact: true });
  await horizontal.fill('24'); await horizontal.dispatchEvent('change');
  await vertical.fill('72'); await vertical.dispatchEvent('change');
  await desktop.waitForFunction(() => document.getElementById('advancedLyricPositionX').value === '24'
    && document.getElementById('advancedLyricPositionY').value === '72');
  await desktop.locator('#advancedLyricEditor').getByRole('tab', { name: '编排', exact: true }).click();
  await desktop.locator('#advancedLyricEditor summary').filter({ hasText: /^位置与尺寸/ }).click();
  await desktop.locator('#advancedLyricEditor').getByRole('button', { name: '水平居中', exact: true }).click();
  await canvas.waitForFunction(() => document.querySelector('.advanced-lyric-canvas-settings [data-advanced-lyric-parameter="advancedLyricPositionX"]').value === '50'
    && document.querySelector('.advanced-lyric-canvas-settings [data-advanced-lyric-parameter="advancedLyricPositionY"]').value === '72');
  await desktop.locator('#advancedLyricEditor [data-lyric-field="advancedLyricLayout"][data-lyric-choice="adaptive"]').click();
  await canvas.waitForFunction(() => document.querySelector('.advanced-lyric-canvas-settings [data-lyric-field="advancedLyricLayout"][data-lyric-choice="adaptive"]').getAttribute('aria-pressed') === 'true');
  await add('heart-box-collection');
  await canvas.locator('[data-component-parameter="showRewards"]').uncheck();
  await desktop.waitForFunction(() => !document.getElementById('heartBoxCollectionShowRewards').checked);
  assert.equal(new URL(await desktop.locator('#heartBoxCollectionUrl').textContent()).search, '', 'new addresses follow the saved visibility');
  await desktop.locator('.heart-box-rewards-toggle').click();
  await canvas.waitForFunction(() => document.querySelector('[data-component-parameter="showRewards"]').checked);
  await add('live-rankings');
  const rankingList = desktop.locator('[data-rankings="boards"] .ranking-card').first().locator('.ranking-list');
  await desktop.waitForFunction(count => document.querySelector('[data-rankings="boards"] .ranking-list').children.length === count, rows.length);
  await canvas.getByRole('button', { name: '展示方式', exact: true }).click();
  await canvas.getByRole('option', { name: '跟随本房间名次', exact: true }).click();
  await canvas.waitForFunction(() => document.querySelector('[data-component-parameter="range"]').value === 'nearby');
  await rankingList.locator('.is-current .ranking-place').filter({ hasText: /^15$/ }).waitFor();
  assert.equal(await rankingList.locator('.ranking-place').first().textContent(), '1', 'desktop keeps the complete list when canvas follows the current room');
  assert.equal(await rankingList.locator('.ranking-place').last().textContent(), String(rows.length));
  assert.equal(await rankingList.locator('.is-current').count(), 1);
  const save = canvas.getByRole('button', { name: '保存并应用', exact: true });
  await save.click();
  await save.click({ trial: true });
  assert.equal(await app.evaluate(() => global.canvasTest.scene().publishedVersion), 1);
  const output = await app.evaluate(() => global.canvasTest.output());
  const appearance = type => output.appearances[output.document.items.find(item => item.type === type).id];
  assert.equal(appearance('lyrics').advancedLyricLayout, 'adaptive');
  assert.equal(appearance('lyrics').advancedLyricMaterial, 'chalk');
  assert.equal(appearance('lyrics').advancedLyricFontStyle, 'italic');
  assert.equal(appearance('lyrics').advancedLyricLineHeight, '1.6');
  assert.equal(appearance('lyrics').advancedLyricTextureScale, '2.2');
  assert.equal(appearance('lyrics').advancedLyricPositionX, '50');
  assert.equal(appearance('lyrics').advancedLyricPositionY, '72', 'horizontal centering preserves the other position axis');
  assert.equal(Object.hasOwn(appearance('lyrics'), 'advancedLyricSavedPresets'), false);
  assert.equal(appearance('heart-box-collection').showRewards, true);
  assert.equal(appearance('live-rankings').range, 'nearby');
  const motionLayer = output.document.items.find(item => item.type === 'gift-frame');
  assert.equal(Object.hasOwn(motionLayer.appearance.config, 'giftDropCount'), false);
  await canvas.reload();
  await canvas.locator('.preview-canvas-layer-select').filter({ hasText: '礼物掉落' }).click();
  await canvas.waitForFunction(() => document.querySelector('[data-component-parameter="giftDropCount"]').value === '60');
  assert.deepEqual(errors, []);
});

test('gift wish ribbon survives concurrent desktop and canvas edits, publishing and reopening', { timeout: 90000 }, async t => {
  const root = path.resolve(__dirname, '../..');
  const directory = createScratchDirectory('gift-wish-canvas-electron-');
  const browser = openBrowserSession();
  let app;
  t.after(async () => { await browser.close(); await app?.close(); removeScratchDirectory(directory); });

  async function enterWishes() {
    app = await launchElectron({ cwd: root, args: ['test/fixtures/danmaku-canvas-editor.cjs', directory, '--gift-wishes'], timeout: 15000 });
    const desktop = await app.firstWindow();
    desktop.setDefaultTimeout(8000);
    await desktop.locator('#danmakuParameterFields > .danmaku-parameter-section').first().waitFor({ state: 'attached' });
    assert.deepEqual(await app.evaluate(({ app }) => [app.getPath('userData'), app.getPath('sessionData')]), [directory, directory]);
    t.diagnostic(`Electron ${new URL(desktop.url()).origin}, userData/sessionData ${path.basename(directory)}`);
    await desktop.evaluate(async () => {
      const { createFeatureNavigation } = await import('/js/admin/toolbox-navigation.js');
      const { initGiftAssistant } = await import('/js/admin/gift-assistant.js');
      const { stateService } = await import('/js/admin/state.js');
      const { receiveComponentSettings } = await import('/js/admin/component-settings-sync.js');
      const { eventBus, Events } = await import('/js/shared/event-bus.js');
      // This fixture mounts only the gift tab. Use the same settings receiver as the full admin page.
      eventBus.on(Events.STATE_LOADED, ({ state }) => receiveComponentSettings(state.settings));
      document.getElementById('liveComponentsPage').classList.add('active');
      createFeatureNavigation({ pageId: 'liveComponentsPage', storagePrefix: 'admin.liveComponents' }).initOtherPage({
        onFeatureSelected(id) { if (id === 'giftWishesFeature') initGiftAssistant(); },
      });
      stateService.connectSocket();
    });
    await desktop.getByRole('tab', { name: '礼物许愿', exact: true }).click();
    await desktop.locator('#giftWishCards').getByRole('button', { name: '编辑' }).click();
    return desktop;
  }
  async function openSource(url) {
    assert.equal((await fetch(url)).status, 200);
    const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
    page.setDefaultTimeout(8000);
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    return page;
  }
  async function openCanvas(desktop) {
    await desktop.locator('#liveComponentsCanvas').click();
    const address = () => app.evaluate(() => global.canvasTest.externalUrls.at(-1));
    await expect.poll(address).toBeTruthy();
    return openSource(await address());
  }
  async function editNumber(input, value) {
    await input.fill(value);
    await input.press('Tab');
  }
  async function expectRibbon(surface, decoration, stopped = false) {
    const card = surface.locator('.wish-card--ribbon');
    await expect(card.getByRole('progressbar', { name: '合成小花收集进度' })).toHaveAttribute('aria-valuenow', '3');
    await expect(card.locator('.wish-ribbon-target')).toHaveText('/18');
    await expect(card).toHaveCSS('--wish-ribbon-height', '81px');
    const sticker = card.locator(`.wish-ribbon-sticker[src="/img/shared/gift-wish-ribbon/${decoration}.webp"]`);
    await expect(sticker).toBeVisible();
    await expect.poll(() => sticker.evaluate(image => image.naturalWidth)).toBeGreaterThan(0);
    if (stopped) await expect(card.locator('.wish-ribbon-flow')).toHaveCSS('animation-name', 'none');
  }

  const desktop = await enterWishes();
  await desktop.getByRole('radio', { name: '流光彩带' }).check();
  await desktop.locator('#giftWishTarget').fill('18');
  const panel = desktop.locator('#giftWishesPanel');
  await panel.locator('summary').filter({ hasText: '浏览器源与画布显示设置' }).click();
  await expect(panel.getByRole('spinbutton', { name: '显示条数' })).toHaveValue('30');
  await panel.getByLabel('右下角装饰', { exact: true }).selectOption('sakura');
  await editNumber(panel.getByRole('spinbutton', { name: '彩带条高', exact: true }), '81');
  await expectRibbon(desktop.locator('#giftWishDraftPreview'), 'sakura');
  await desktop.locator('#giftWishSave').click();
  await expectRibbon(desktop.locator('#giftWishCards'), 'sakura');

  const standalone = await openSource(await desktop.locator('#giftWishUrl').textContent());
  await expectRibbon(standalone, 'sakura');
  const canvas = await openCanvas(desktop);
  await canvas.getByRole('button', { name: '添加组件', exact: true }).click();
  await canvas.locator('[data-category="gift-wishes"]').click();
  await canvas.getByRole('button', { name: '添加流光彩带' }).click();
  await expect(canvas.locator('[data-component-parameter="ribbonDecorationStyle"]')).toHaveValue('sakura');
  await expect(canvas.getByRole('spinbutton', { name: '彩带条高', exact: true })).toHaveValue('81');
  const preview = canvas.frameLocator('.scene-editor-item[data-component="gift-wishes"] iframe');
  await expectRibbon(preview, 'sakura');
  await desktop.locator('#giftWishCards').getByRole('button', { name: '编辑' }).click();

  // Hold the canvas request until the desktop has committed a different field from the same starting state.
  const changesCorner = req => new URL(req.url()).pathname === '/api/component-preview/appearance'
    && req.postDataJSON()?.patch?.ribbonDecorationStyle === 'star';
  const gate = Promise.withResolvers();
  await canvas.route(url => url.pathname === '/api/component-preview/appearance', async route => {
    if (changesCorner(route.request())) await gate.promise;
    await route.continue();
  });
  try {
    await canvas.getByRole('button', { name: '右下角装饰', exact: true }).click();
    const [canvasWrite] = await Promise.all([
      canvas.waitForRequest(changesCorner),
      canvas.getByRole('option', { name: '流星', exact: true }).click(),
    ]);
    assert.equal(Object.hasOwn(canvasWrite.postDataJSON().patch, 'ribbonSpeed'), false);
    const [desktopResponse] = await Promise.all([
      desktop.waitForResponse(res => res.ok() && new URL(res.url()).pathname === '/api/settings'
        && res.request().postDataJSON()?.giftWishRibbonSpeed === '0'),
      editNumber(panel.getByRole('spinbutton', { name: /彩带流动周期/ }), '0'),
    ]);
    assert.equal(Object.hasOwn(desktopResponse.request().postDataJSON(), 'giftWishRibbonDecorationStyle'), false);
  } finally {
    gate.resolve();
  }
  await expect(panel.locator('[data-component-parameter="ribbonDecorationStyle"]')).toHaveValue('star');
  await expect(canvas.getByRole('spinbutton', { name: /彩带流动周期/ })).toHaveValue('0');
  await expectRibbon(desktop.locator('#giftWishDraftPreview'), 'star', true);
  await expectRibbon(preview, 'star', true);
  await expectRibbon(standalone, 'star', true);

  const save = canvas.getByRole('button', { name: '保存并应用', exact: true });
  await save.click();
  await save.click({ trial: true });
  assert.equal(await app.evaluate(() => global.canvasTest.scene().publishedVersion), 1);
  await canvas.getByRole('button', { name: '复制场景地址', exact: true }).click();
  const sceneAddress = canvas.locator('#previewCanvasSource');
  await expect(sceneAddress).toBeVisible();
  const published = await openSource(await sceneAddress.textContent());
  await expectRibbon(published.frameLocator('iframe[title*="流光彩带"]'), 'star', true);

  await browser.close();
  await app.close();
  const reopened = await enterWishes();
  await expect(reopened.getByRole('radio', { name: '流光彩带' })).toBeChecked();
  await expectRibbon(reopened.locator('#giftWishDraftPreview'), 'star', true);
  const reopenedCanvas = await openCanvas(reopened);
  await reopenedCanvas.locator('.preview-canvas-layer-select').filter({ hasText: '流光彩带' }).click();
  await expect(reopenedCanvas.locator('[data-component-parameter="ribbonDecorationStyle"]')).toHaveValue('star');
  await expect(reopenedCanvas.getByRole('spinbutton', { name: '彩带条高', exact: true })).toHaveValue('81');
  await expect(reopenedCanvas.getByRole('spinbutton', { name: /彩带流动周期/ })).toHaveValue('0');

  const reopenedPanel = reopened.locator('#giftWishesPanel');
  await reopenedPanel.locator('summary').filter({ hasText: '浏览器源与画布显示设置' }).click();
  const canvasHeight = reopenedCanvas.getByRole('spinbutton', { name: '彩带条高', exact: true });
  const releaseHeight = Promise.withResolvers();
  await reopenedCanvas.route(url => url.pathname === '/api/component-preview/appearance', async route => {
    if (route.request().postDataJSON()?.patch?.ribbonHeight === 78) {
      await releaseHeight.promise;
    }
    await route.continue();
  });
  const conflict = reopenedCanvas.waitForResponse(response => response.url().includes('/api/component-preview/appearance?')
    && response.request().postDataJSON()?.patch?.ribbonHeight === 78);
  try {
    await Promise.all([reopenedCanvas.waitForRequest(request => new URL(request.url()).pathname === '/api/component-preview/appearance'
      && request.postDataJSON()?.patch?.ribbonHeight === 78), editNumber(canvasHeight, '78')]);
    const written = reopened.waitForResponse(response => new URL(response.url()).pathname === '/api/settings'
      && response.request().postDataJSON()?.giftWishRibbonHeight === '92');
    await editNumber(reopenedPanel.getByRole('spinbutton', { name: '彩带条高', exact: true }), '92');
    assert.equal((await written).status(), 200);
  } finally {
    releaseHeight.resolve();
  }
  assert.equal((await conflict).status(), 409);
  await expect(canvasHeight).toHaveValue('78');
  await reopenedCanvas.getByRole('button', { name: '使用已保存的参数', exact: true }).click();
  await expect(canvasHeight).toHaveValue('92');
  await expect(reopenedPanel.getByRole('spinbutton', { name: '彩带条高', exact: true })).toHaveValue('92');
});
