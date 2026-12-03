'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { expect } = require('playwright/test');
const { readAdminFragmentHtml } = require('../helpers/admin-html');
const { createScratchDirectory, removeScratchDirectory } = require('../helpers/scratch-directory');
const { useSharedBrowser } = require('../helpers/shared-browser');
const { launchElectron } = require('../helpers/shared-electron');

const openBrowser = useSharedBrowser();

test('song information follows the desktop preview choice on an open canvas and publishes only the live track', { timeout: 45000 }, async t => {
  const directory = createScratchDirectory('now-playing-preview-');
  const browser = openBrowser();
  let app;
  t.after(async () => { await browser.close(); await app?.close(); removeScratchDirectory(directory); });
  app = await launchElectron({ cwd: path.resolve(__dirname, '../..'), args: ['test/fixtures/danmaku-canvas-editor.cjs', directory] });
  const desktop = await app.firstWindow();
  desktop.setDefaultTimeout(5000);
  await desktop.locator('#danmakuParameterFields > .danmaku-parameter-section').first().waitFor({ state: 'attached' });
  await desktop.evaluate(async () => {
    const { stateService } = await import('/js/admin/state.js');
    const { eventBus, Events } = await import('/js/shared/event-bus.js');
    const connected = new Promise(resolve => eventBus.once(Events.STATE_LOADED, resolve));
    stateService.connectSocket();
    await connected;
    (await import('/js/admin/component-preview-dialog.js')).openComponentPreview();
  });
  async function setTrack(title) {
    await app.evaluate((_electron, title) => {
      global.canvasTest.nowPlaying = title === null ? null : { source: 'internal', trackTitle: title, artists: ['合成歌手'], playing: Boolean(title) };
    }, title);
    await desktop.evaluate(async () => { await (await import('/js/admin/state.js')).stateService.reloadState(); });
  }
  async function openPage(url) {
    assert.equal((await fetch(url)).status, 200);
    const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
    page.setDefaultTimeout(5000);
    await page.goto(url);
    return page;
  }

  const editorUrl = () => app.evaluate(() => global.canvasTest.externalUrls.at(-1));
  await expect.poll(editorUrl).toBeTruthy();
  const canvas = await openPage(await editorUrl());
  await canvas.getByRole('button', { name: '添加组件', exact: true }).click();
  await canvas.locator('[data-category="now-playing"]').click();
  await canvas.getByRole('button', { name: '添加歌名 / 歌手', exact: true }).click();
  const item = canvas.locator('.scene-editor-item[data-component="now-playing"]').filter({ has: canvas.locator('.scene-editor-item-label', { hasText: '歌名 / 歌手' }) });
  const canvasMode = canvas.getByRole('button', { name: '预览内容', exact: true });
  const canvasCard = item.frameLocator('iframe').locator('.now-playing');
  await expect(canvasMode).toBeEnabled();
  await canvasCard.locator('.now-playing-title').waitFor({ state: 'attached' });
  await expect(canvasCard).toBeHidden();
  await canvasMode.click();
  await canvas.getByRole('option', { name: '示例歌曲', exact: true }).click();
  await expect(canvasCard).toBeVisible();
  const sample = await canvasCard.locator('.now-playing-title').innerText();

  await desktop.evaluate(async html => {
    document.body.insertAdjacentHTML('beforeend', html);
    const page = document.getElementById('nowPlayingPage');
    page.hidden = false;
    page.style.display = 'block';
    (await import('/js/admin/now-playing.js')).initNowPlaying();
    (await import('/js/shared/select-menu.js')).enhanceSelects(page);
  }, readAdminFragmentHtml('pages/admin/live-components/now-playing.html'));
  const desktopCard = desktop.locator('#nowPlayingTextPreview .now-playing');
  const mode = desktop.getByRole('button', { name: '预览内容', exact: true });
  await expect(mode).toHaveText('示例歌曲');
  await desktopCard.getByText(sample, { exact: true }).waitFor();
  await mode.click();
  await desktop.getByRole('option', { name: '当前歌曲', exact: true }).click();
  await expect(canvasMode).toHaveText('当前歌曲');
  await expect(canvasCard).toBeHidden();

  await setTrack('正在播放的第一首');
  await canvasCard.getByText('正在播放的第一首', { exact: true }).waitFor();
  await desktopCard.getByText('正在播放的第一首', { exact: true }).waitFor();

  await setTrack('');
  await expect(desktopCard).toBeHidden();
  await expect(canvasCard).toBeHidden();
  await mode.click();
  await desktop.getByRole('option', { name: '示例歌曲', exact: true }).click();
  await expect(canvasMode).toHaveText('示例歌曲');
  await desktopCard.getByText(sample, { exact: true }).waitFor();
  await canvasCard.getByText(sample, { exact: true }).waitFor();
  await desktop.locator('[data-now-playing-canvas="record"]').click();
  await canvas.getByRole('heading', { name: '唱片参数', exact: true }).waitFor();
  await expect(canvasMode).toHaveText('示例歌曲');
  await setTrack('调试示例时换的歌');

  await canvas.getByRole('button', { name: '保存并应用', exact: true }).click();
  await canvas.getByRole('button', { name: '复制场景地址', exact: true }).click();
  const source = canvas.locator('#previewCanvasSource');
  await source.waitFor();
  const output = await openPage(await source.textContent());
  const standalone = await openPage(new URL('/now-playing?part=text', desktop.url()).href);
  await output.frameLocator('.scene-version:not(.is-staging) iframe[title*="歌名 / 歌手"]').getByText('调试示例时换的歌', { exact: true }).waitFor();
  await standalone.getByText('调试示例时换的歌', { exact: true }).waitFor();
  await canvasCard.getByText(sample, { exact: true }).waitFor();

  await canvasMode.click();
  await canvas.getByRole('option', { name: '当前歌曲', exact: true }).click();
  await expect(mode).toHaveText('当前歌曲');
  await desktopCard.getByText('调试示例时换的歌', { exact: true }).waitFor();
  await canvasCard.getByText('调试示例时换的歌', { exact: true }).waitFor();
  const layer = canvas.locator(`.preview-canvas-layer[data-item-id="${await item.getAttribute('data-item-id')}"]`);
  await layer.locator('.preview-canvas-layer-action').click();
  await layer.locator('.preview-canvas-layer-visible').click();
  await expect(item).toHaveCount(0);
  await setTrack('图层隐藏后换的歌');
  await layer.locator('.preview-canvas-layer-action').click();
  await layer.locator('.preview-canvas-layer-visible').click();
  await canvasCard.getByText('图层隐藏后换的歌', { exact: true }).waitFor();

  await desktop.evaluate(async () => { (await import('/js/admin/state.js')).stateService.ws.close(); });
  await expect(desktopCard).toBeHidden();
  await expect(canvasCard).toBeHidden();
  await canvasCard.getByText('图层隐藏后换的歌', { exact: true }).waitFor();
  await desktopCard.getByText('图层隐藏后换的歌', { exact: true }).waitFor();
  await setTrack(null);
  await expect(desktopCard).toBeHidden();
  await expect(canvasCard).toBeHidden();
});
