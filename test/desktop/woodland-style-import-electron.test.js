'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const { launchElectron } = require('../helpers/shared-electron');
const { createScratchDirectory, removeScratchDirectory } = require('../helpers/scratch-directory');
const { createWoodlandGiftZip } = require('../../scripts/package-woodland-gift-frame');

test('woodland import opens the draft, duplicate import preserves it and the card recovers its layer', { timeout: 90000 }, async t => {
  const root = path.resolve(__dirname, '../..');
  const directory = createScratchDirectory('woodland-import-electron-');
  const archive = path.join(directory, '林间花信-1.0.0.zip');
  fs.writeFileSync(archive, createWoodlandGiftZip());
  let app; let browser;
  t.after(async () => { await browser?.close(); await app?.close(); removeScratchDirectory(directory); });
  app = await launchElectron({ cwd: root, args: ['test/fixtures/danmaku-canvas-editor.cjs', directory], timeout: 20000 });
  const page = await app.firstWindow(); page.setDefaultTimeout(10000);
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  let canvasFocuses = 0;
  page.on('request', request => {
    if (request.url().endsWith('/api/component-preview') && request.postDataJSON()?.action === 'focus') canvasFocuses++;
  });
  await page.locator('#danmakuStyleChip').filter({ hasText: '已应用' }).waitFor();
  await page.addStyleTag({ url: '/css/admin/toolbox/gift-effects.css' });
  await page.evaluate(async ({ gift, components }) => {
    const source = new DOMParser().parseFromString(gift, 'text/html');
    document.body.append(Object.assign(document.createElement('div'), { id: 'toast', className: 'toast-stack' }));
    document.body.prepend(new DOMParser().parseFromString(components, 'text/html').querySelector('.live-components-help'));
    const feature = source.getElementById('otherGiftFeature');
    feature.hidden = false; feature.style.display = 'block'; document.getElementById('liveComponentsPage').append(feature);
    await import('/js/admin/contextual-help.js');
    const { initGiftFrame, renderGiftFrame } = await import('/js/admin/gift-frame.js');
    initGiftFrame(); renderGiftFrame({ giftFrameEnabled: 'false', giftFrameThresholdRmb: '20' });
    const { initComponentStyleLibraries } = await import('/js/admin/component-style-client.js');
    initComponentStyleLibraries();
  }, { gift: fs.readFileSync(path.join(root, 'public/pages/admin/toolbox/gift.html'), 'utf8'),
    components: fs.readFileSync(path.join(root, 'public/pages/admin/live-components/page.html'), 'utf8') });
  const panel = page.locator('#giftFramePanel');
  await page.evaluate(async () => {
    const { mountComponentStyleLibrary } = await import('/js/admin/component-style-library.js');
    const host = document.createElement('section'); host.id = 'importTargetCheck'; document.body.prepend(host);
    window.importTargetCheck = mountComponentStyleLibrary(host, { type: 'background' });
  });
  const wrongLibrary = page.locator('#importTargetCheck');
  await wrongLibrary.getByRole('button', { name: '＋ 添加样式', exact: true }).click();
  await page.getByRole('dialog', { name: '添加第三方样式', exact: true }).locator('input[type="file"]').first().setInputFiles(archive);
  await wrongLibrary.getByRole('status').filter({ hasText: '添加组件 → 全屏礼物感谢 → 添加样式' }).waitFor();
  assert.equal(await page.getByRole('dialog', { name: '确认添加样式', exact: true }).count(), 0);
  const { createComponentStyleStore } = require('../../src/storage/component-style-store');
  const store = createComponentStyleStore(directory);
  assert.deepEqual(store.list(), []);
  assert.equal(fs.readdirSync(store.root).some(name => name.startsWith('.pending-')), false);
  await page.evaluate(() => {
    window.importTargetCheck.dispose(); delete window.importTargetCheck;
    document.getElementById('importTargetCheck').remove();
  });
  const addRow = panel.locator('#giftFrameAddStyle');
  async function importArchive() {
    await addRow.click({ position: { x: 6, y: 6 } });
    await app.evaluate(({ dialog }, selected) => {
      const original = dialog.showOpenDialog;
      dialog.showOpenDialog = async () => {
        dialog.showOpenDialog = original;
        return { canceled: false, filePaths: [selected] };
      };
    }, archive);
    await page.getByRole('button', { name: '选择文件', exact: true }).click();
    const confirm = page.getByRole('dialog', { name: '确认添加样式', exact: true });
    await confirm.getByRole('button', { name: '添加样式', exact: true }).click();
    await confirm.waitFor({ state: 'detached' });
  }
  await addRow.locator('.gift-effect-add-hint').waitFor();
  await importArchive();
  await panel.getByRole('button', { name: '移除样式：林间花信', exact: true }).waitFor();
  assert.equal(await addRow.locator('.gift-effect-add-hint').isVisible(), false);
  assert.equal(await addRow.getByRole('status').count(), 0);
  assert.equal(await page.locator('#giftFrameThresholdRmb').inputValue(), '20');
  assert.equal(await page.locator('#giftFrameEnabled').isChecked(), false);
  const effectSaved = page.waitForResponse(response => new URL(response.url()).pathname === '/api/settings'
    && response.request().postDataJSON()?.giftFrameEnabled === 'true' && response.ok());
  await page.locator('#giftFrameThresholdRmb').fill('35');
  await page.locator('label').filter({ has: page.locator('#giftFrameEnabled') }).click();
  await effectSaved;
  let canvasUrl;
  await assert.doesNotReject(async () => {
    for (let attempt = 0; attempt < 50; attempt++) {
      canvasUrl = (await app.evaluate(() => global.canvasTest.externalUrls)).at(-1);
      if (canvasUrl) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error('The desktop did not open the canvas.');
  });
  assert.equal((await fetch(canvasUrl)).status, 200);
  browser = await chromium.launch({ headless: true });
  const canvas = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
  canvas.setDefaultTimeout(10000); canvas.on('pageerror', error => errors.push(error.message));
  await canvas.goto(canvasUrl);
  const frame = canvas.frameLocator('.scene-editor-item[data-component="gift-frame"] iframe');
  const selectedLayer = canvas.locator('.preview-canvas-layer-select[aria-pressed="true"]');
  const placedId = await selectedLayer.getAttribute('data-item-id');
  await frame.locator('#giftFrame').waitFor({ state: 'attached' });
  assert.equal(await frame.locator('#giftFrame.is-playing').count(), 0);
  assert.equal(await app.evaluate(() => global.canvasTest.scene().publishedVersion), 0);
  assert.equal(await canvas.getByRole('spinbutton', { name: '宽度', exact: true }).inputValue(), '1920');
  assert.equal(await canvas.getByRole('spinbutton', { name: '高度', exact: true }).inputValue(), '1080');
  await canvas.getByRole('spinbutton', { name: '宽度', exact: true }).fill('960');
  await canvas.getByRole('spinbutton', { name: '宽度', exact: true }).press('Tab');
  await canvas.getByRole('spinbutton', { name: '高度', exact: true }).fill('540');
  await canvas.getByRole('spinbutton', { name: '高度', exact: true }).press('Tab');
  const focusesBeforeDuplicate = canvasFocuses;
  await importArchive();
  await page.locator('#toast .toast-message').filter({ hasText: '已经导入' }).waitFor();
  assert.equal(canvasFocuses, focusesBeforeDuplicate);
  assert.equal(await selectedLayer.getAttribute('data-item-id'), placedId);
  assert.equal(Number(await page.locator('#giftFrameThresholdRmb').inputValue()), 35);
  assert.equal(await page.locator('#giftFrameEnabled').isChecked(), true);
  assert.deepEqual(await app.evaluate(() => [global.canvasTest.openingSettings.giftFrameThresholdRmb,
    global.canvasTest.openingSettings.giftFrameEnabled]), ['35', 'true']);
  assert.equal(await panel.locator('[data-custom-style-id]').count(), 1);
  await canvas.getByRole('button', { name: '保存并应用', exact: true }).click();
  await canvas.locator('.preview-canvas-status').filter({ hasText: '已保存并应用' }).waitFor();
  const saved = await app.evaluate(() => global.canvasTest.scene().document.items);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].id, placedId);
  assert.deepEqual([saved[0].width, saved[0].height], [960, 540]);
  assert.equal(saved[0].appearance.config.resourceStyle.preset, 'woodland-gift-frame');
  await page.locator('#giftFramePreviewGift').fill('导入后礼物');
  await page.locator('#giftFramePreviewNum').fill('9');
  await page.locator('#giftFramePreviewBtn').click();
  await frame.locator('#giftInfoName').filter({ hasText: '导入后礼物' }).waitFor({ state: 'visible' });
  assert.equal(await frame.locator('#giftFrame video').evaluate(video => new URL(video.currentSrc).pathname.startsWith('/component-media/')), true);
  assert.equal(await canvas.locator('.scene-editor-item[data-component="gift-frame"]').count(), 1);
  assert.equal(await canvas.getByRole('spinbutton', { name: '宽度', exact: true }).inputValue(), '960');
  await canvas.reload();
  await frame.locator('#giftFrame.is-playing').waitFor({ state: 'visible' });
  assert.equal(await canvas.getByRole('spinbutton', { name: '高度', exact: true }).inputValue(), '540');
  await canvas.getByRole('button', { name: '移除组件', exact: true }).click();
  await selectedLayer.waitFor({ state: 'detached' });
  await page.locator('#giftFramePreviewBtn').click();
  await frame.locator('#giftInfoName').filter({ hasText: '导入后礼物' }).waitFor({ state: 'visible' });
  const recovered = await page.evaluate(async () => {
    const { prepareComponentPreviews } = await import('/js/admin/component-preview-registry.js');
    return (await prepareComponentPreviews()).find(entry => entry.id === 'canvas').controller.getState().draft.document.items;
  });
  assert.equal(recovered.length, 1);
  assert.notEqual(recovered[0].id, placedId);
  assert.deepEqual(recovered[0].appearance.config.resourceStyle, store.list()[0].styles[0].config.resourceStyle);
  await page.getByRole('button', { name: '素材管理', exact: true }).click();
  const manager = page.getByRole('dialog', { name: '素材管理', exact: true });
  await manager.getByRole('button', { name: '移除整包', exact: true }).click();
  await manager.getByRole('button', { name: '确认', exact: true }).click();
  await manager.getByRole('status').filter({ hasText: '已移除' }).waitFor();
  assert.equal(await manager.getByRole('button', { name: '清理未使用文件', exact: true }).isDisabled(), true,
    'The saved, published and currently edited canvas protects the removed package.');
  const backupFile = path.join(directory, 'desktop-style-backup.zip');
  await app.evaluate(({ session }, destination) => {
    session.defaultSession.once('will-download', (_event, download) => {
      download.setSavePath(destination);
      download.once('done', (_done, state) => { global.canvasTest.backupDownload = state; });
    });
  }, backupFile);
  await manager.getByRole('button', { name: '导出素材与场景备份', exact: true }).click();
  await manager.getByRole('status').filter({ hasText: '备份已导出' }).waitFor();
  for (let attempt = 0; attempt < 100 && await app.evaluate(() => global.canvasTest.backupDownload) !== 'completed'; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(await app.evaluate(() => global.canvasTest.backupDownload), 'completed');
  const chooser = page.waitForEvent('filechooser');
  await manager.getByRole('button', { name: '从备份恢复为副本', exact: true }).click();
  await (await chooser).setFiles(backupFile);
  await manager.getByRole('button', { name: '确认', exact: true }).click();
  await manager.getByRole('status').filter({ hasText: '已恢复 2 份布局' }).waitFor();
  assert.equal((await page.evaluate(async () => {
    const { prepareComponentPreviews } = await import('/js/admin/component-preview-registry.js');
    return (await prepareComponentPreviews()).find(entry => entry.id === 'canvas').controller.getState().presets;
  })).length, 3);
  await manager.getByRole('button', { name: '关闭', exact: true }).click();
  assert.deepEqual(errors, []);
});
