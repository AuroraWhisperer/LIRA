const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { useSharedBrowser } = require('../helpers/shared-browser');
const { launchElectron } = require('../helpers/shared-electron');
const { SCRATCH_ROOT, createScratchDirectory, removeScratchDirectory } = require('../helpers/scratch-directory');

const openBrowserSession = useSharedBrowser();

async function setFontSize(input, value) {
  await input.focus();
  await input.evaluate((node, value) => {
    node.value = String(value);
    node.dispatchEvent(new Event('input', { bubbles: true }));
    node.dispatchEvent(new Event('change', { bubbles: true }));
  }, value);
}

async function openCanvasEditor(t) {
  const directory = createScratchDirectory('lira-canvas-electron-');
  const browser = openBrowserSession();
  let app;
  t.after(() => browser.close());
  t.after(() => app?.close());
  t.after(async () => {
    assert.equal(path.dirname(await fs.realpath(directory)), await fs.realpath(SCRATCH_ROOT));
    removeScratchDirectory(directory);
  });
  app = await launchElectron({ cwd: path.resolve(__dirname, '../..'),
    args: ['test/fixtures/danmaku-canvas-editor.cjs', directory], timeout: 15000 });
  const desktop = await app.firstWindow();
  await desktop.waitForURL('**/admin', { waitUntil: 'load', timeout: 15000 });
  desktop.setDefaultTimeout(5000);
  const errors = [];
  desktop.on('pageerror', error => errors.push(error.message));
  await desktop.locator('#danmakuFontSize:enabled').waitFor({ state: 'attached' });
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  async function openPreview(count) {
    await desktop.locator('#danmakuPreviewOverlayBtn').click();
    const deadline = Date.now() + 5000;
    let urls;
    do {
      urls = await app.evaluate(() => global.canvasTest.externalUrls);
      if (urls.length >= count) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    } while (Date.now() < deadline);
    assert.equal(urls.length, count, 'Desktop must hand the editor URL to the external browser.');
    const url = urls.at(-1);
    assert.equal(new URL(url).pathname, '/c');
    assert.equal(new URL(url).search, '');
    assert.equal((await fetch(url)).status, 200);
    const page = await context.newPage();
    page.setDefaultTimeout(7000);
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(url);
    await page.locator('.component-preview-frame').waitFor();
    await page.waitForFunction(() => document.querySelector('.component-preview-load-state')?.hidden);
    return page;
  }
  return { app, desktop, page: await openPreview(1), openPreview, errors };
}

test('danmaku favorites synchronize between the desktop and external canvas without saving appearance', { timeout: 45000 }, async (t) => {
  const { app, desktop, page } = await openCanvasEditor(t);
  const appearanceWrites = await app.evaluate(() => global.canvasTest.attempts);
  await desktop.locator('#danmakuAllStylesBtn').click();
  const neonGlass = desktop.locator('#danmakuStyleLibrary [data-danmaku-style="neon-glass"]');
  await desktop.locator('#danmakuFixedStyleTab').click();
  assert.equal(await neonGlass.isVisible(), true);
  await desktop.locator('#danmakuHorizontalStyleTab').click();
  assert.equal(await neonGlass.isVisible(), false);
  assert.equal(await desktop.locator('#danmakuStyleLibrary [data-danmaku-style="celestial-horizontal"]').isVisible(), true);
  await desktop.locator('#danmakuAllStyleTab').click();
  assert.equal(await neonGlass.isVisible(), true);
  await desktop.locator('#danmakuStyleLibrary [data-danmaku-favorite="cream"]').click();
  await page.getByRole('button', { name: '添加组件', exact: true }).click();
  const picker = page.locator('.preview-component-picker');
  const canvasOrder = () => picker.locator('[data-picker-component="danmaku"]').evaluateAll(cards => cards.map(card => card.dataset.pickerStyle));
  await picker.locator('[data-danmaku-favorite="cream"][aria-pressed="true"]').waitFor();
  assert.equal((await canvasOrder())[0], 'cream', 'The external browser reads desktop favorites.');
  await picker.locator('[data-danmaku-favorite="signal"]').click();
  await desktop.locator('#danmakuStyleLibrary [data-danmaku-favorite="signal"][aria-pressed="true"]').waitFor();
  await picker.locator('[data-danmaku-favorite="signal"][aria-pressed="true"]').waitFor();
  assert.deepEqual((await canvasOrder()).slice(0, 2), ['signal', 'cream']);
  await picker.locator('[data-danmaku-favorite="signal"]').click();
  await desktop.locator('#danmakuStyleLibrary [data-danmaku-favorite="signal"][aria-pressed="false"]').waitFor();
  await picker.locator('[data-danmaku-favorite="signal"][aria-pressed="false"]').waitFor();
  assert.equal((await canvasOrder())[0], 'signal', 'Unfavoriting in the canvas holds its current slot.');
  await picker.getByRole('button', { name: '关闭', exact: true }).click();
  await page.getByRole('button', { name: '添加组件', exact: true }).click();
  assert.equal((await canvasOrder())[0], 'cream', 'Reopening rebuilds the canvas order.');
  await desktop.locator('#danmakuStyleLibrary [data-danmaku-favorite="cream"]').click();
  await picker.locator('[data-danmaku-favorite="cream"][aria-pressed="false"]').waitFor();
  assert.equal(await app.evaluate(() => global.canvasTest.attempts), appearanceWrites, 'Favorites do not save the appearance.');
});

test('browser canvas keeps sandbox isolation and saves through the real desktop bridge', { timeout: 90000 }, async (t) => {
  const { app, desktop, page, openPreview, errors } = await openCanvasEditor(t);
  await desktop.waitForFunction(() => document.getElementById('liveCanvasUrl').textContent.includes('保存并应用'));
  assert.equal(await desktop.locator('#copyLiveCanvasUrl').isDisabled(), true);
  assert.equal(app.windows().length, 1);
  assert.equal(await page.evaluate(() => Boolean(window.liraLicense || window.__API_TOKEN__)), false);
  const iframe = page.locator('.component-preview-frame');
  const frame = iframe.contentFrame();
  const source = new URL(await iframe.getAttribute('src'));
  assert.equal(source.pathname, '/danmaku');
  assert.deepEqual([...source.searchParams], [['preview', '1'], ['componentPreview', '1'], ['componentLayer', '1']]);
  assert.equal(source.hash, '');
  assert.equal(await iframe.getAttribute('sandbox'), 'allow-scripts');
  assert.equal(await frame.locator('body').evaluate(() => window.origin), 'null');
  assert.equal(await frame.locator('body').evaluate(() => {
    try { void parent.document.body; return false; } catch (error) { return error.name === 'SecurityError'; }
  }), true);
  assert.equal(await frame.locator('body').evaluate(() => typeof window.liraLicense), 'undefined');
  const childHtml = await frame.locator('html').evaluate((node) => node.outerHTML);
  assert.equal(childHtml.includes('synthetic-canvas-parent-secret'), false);
  assert.equal(childHtml.includes('syntheticKey_123'), false);
  const previewRequests = await app.evaluate(() => global.canvasTest.requests.filter((request) =>
    request.url.startsWith('/danmaku?')));
  assert.ok(previewRequests.length >= 2);
  assert.ok(previewRequests.every((request) => request.authorization === ''));
  const number = async (label) => Number(await page.getByRole('spinbutton', { name: label, exact: true }).inputValue());
  const change = async (label, value) => {
    const input = page.getByRole('spinbutton', { name: label, exact: true });
    await input.fill(String(value));
    await input.press('Tab');
  };
  const previousX = await number('X');
  const box = await page.locator('.scene-editor-item').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 40, box.y + box.height / 2, { steps: 4 });
  await page.mouse.up();
  assert.ok(await number('X') > previousX);
  await change('宽度', 740);
  const fontSize = page.locator('[data-preview-field="danmakuFontSize"]');
  await setFontSize(fontSize, 36);
  await fontSize.press('Tab');
  await page.getByRole('button', { name: '画布设置', exact: true }).click();
  await page.getByRole('button', { name: '公共画布分辨率', exact: true }).click();
  await page.getByRole('option', { name: '2560 × 1440', exact: true }).click();
  await page.locator('.preview-canvas-layer-select').click();
  assert.equal(await number('宽度'), 987);
  assert.equal(await fontSize.inputValue(), '36');
  assert.equal(await app.evaluate(() => global.canvasTest.attempts), 0);
  assert.equal(await app.evaluate(() => global.canvasTest.scene().publishedVersion), 0);
  const authorization = await app.evaluate(() => global.canvasTest.authorization());
  await app.evaluate(() => global.canvasTest.renewAuthorization());
  await app.evaluate(() => global.canvasTest.renewAuthorization());
  assert.deepEqual(await app.evaluate(() => global.canvasTest.authorization()), {
    epoch: authorization.epoch + 2, generation: authorization.generation,
  });
  await page.reload();
  await fontSize.waitFor();
  assert.equal(await number('宽度'), 987);
  assert.equal(await fontSize.inputValue(), '36');
  await setFontSize(fontSize, 38);
  await fontSize.press('Tab');
  await setFontSize(fontSize, 36);
  await fontSize.press('Tab');
  assert.equal(await app.evaluate(() => global.canvasTest.attempts), 0, 'Refresh must retain an unsaved draft.');
  await app.evaluate(() => { global.canvasTest.failNext = true; });
  const save = page.getByRole('button', { name: '保存并应用', exact: true });
  await save.click();
  await page.locator('.preview-canvas-status.has-error').waitFor();
  assert.equal(await number('宽度'), 987);
  assert.equal(await app.evaluate(() => global.canvasTest.writes.length), 0);
  assert.equal(await app.evaluate(() => global.canvasTest.scene().publishedVersion), 0);
  await save.click({ trial: true });
  assert.equal(await app.evaluate(() => global.canvasTest.componentSize()), null);
  assert.equal(await desktop.locator('#copyLiveCanvasUrl').isDisabled(), true);
  await save.click();
  await save.click({ trial: true });
  assert.equal(await app.evaluate(() => global.canvasTest.saved().styleOptions.signal.fontSize), 36);
  const savedScene = await app.evaluate(() => global.canvasTest.scene());
  assert.equal(savedScene.document.canvas.width, 2560);
  assert.equal(savedScene.document.items[0].width, 987);
  assert.deepEqual(await app.evaluate(() => global.canvasTest.componentSize()), {
    width: savedScene.document.items[0].width, height: savedScene.document.items[0].height,
  });
  assert.equal(savedScene.publishedVersion, 1);
  // The desktop remains in the background: publication itself refreshes the address.
  await desktop.waitForFunction(() => !document.getElementById('copyLiveCanvasUrl').disabled);
  const liveSource = new URL(await desktop.locator('#liveCanvasUrl').textContent());
  assert.equal(liveSource.pathname, '/scene');
  assert.equal(liveSource.searchParams.get('id'), savedScene.document.id);
  assert.match(liveSource.hash, /^#token=/);
  await desktop.locator('#copyLiveCanvasUrl').click();
  await desktop.locator('#liveCanvasSourceStatus').filter({ hasText: '2560 × 1440' }).waitFor();
  assert.equal(await app.evaluate(() => global.canvasTest.requests.filter(request =>
    request.url.startsWith('/api/scenes/source?')).length), 1, 'Publication refreshes the source once.');
  assert.equal(await app.evaluate(() => global.canvasTest.writes.length), 1);
  assert.equal(await app.evaluate(() => global.canvasTest.attempts), 2);
  await page.close();
  const reopened = await openPreview(2);
  const urls = await app.evaluate(() => global.canvasTest.externalUrls);
  assert.equal(urls[0], urls[1], 'Reopening from Electron must preserve the editor capability.');
  assert.equal(await reopened.getByRole('spinbutton', { name: '宽度', exact: true }).inputValue(), '987');
  assert.equal(await reopened.locator('[data-preview-field="danmakuFontSize"]').inputValue(), '36');
  const style = 'floating';
  await reopened.getByRole('button', { name: '添加组件', exact: true }).click();
  await reopened.locator('[data-category="danmaku"]').click();
  await reopened.getByRole('button', { name: '飘窗弹幕', exact: true }).click();
  await reopened.locator(`[data-picker-style="${style}"]`).click();
  assert.equal(await reopened.getByRole('spinbutton', { name: '宽度', exact: true }).inputValue(), '2560');
  assert.equal(await reopened.getByRole('spinbutton', { name: '高度', exact: true }).inputValue(), '1440');
  await reopened.locator('[data-preview-field="danmakuMotionOptions"] > summary').click();
  const speed = reopened.locator('[data-preview-field="danmakuFloatingSpeed"]');
  const dispersion = reopened.locator('[data-preview-field="danmakuFloatingDispersion"]');
  await speed.press('End');
  await dispersion.press('End');
  const reopenedSave = reopened.getByRole('button', { name: '保存并应用', exact: true });
  await reopenedSave.click();
  await reopenedSave.click({ trial: true });
  assert.equal(await app.evaluate(() => global.canvasTest.scene().publishedVersion), 2);
  const floating = await app.evaluate((_, style) => global.canvasTest.scene().document.items.find(item => item.appearance.config?.style === style), style);
  assert.deepEqual([floating.x, floating.y, floating.width, floating.height], [0, 0, 2560, 1440]);
  assert.equal(await app.evaluate((_, style) => global.canvasTest.saved().styleOptions[style].speedPixelsPerSecond, style), 360);
  assert.equal(await app.evaluate((_, style) => global.canvasTest.saved().styleOptions[style].floatingDispersion, style), 100);
  await reopened.reload();
  await reopened.waitForFunction(() => document.querySelector('.component-preview-load-state')?.hidden);
  await reopened.locator('.preview-canvas-layer-select').first().click();
  assert.equal(await reopened.locator('[data-preview-field="danmakuFloatingSpeed"]').inputValue(), '100');
  assert.equal(await reopened.locator('[data-preview-field="danmakuFloatingDispersion"]').inputValue(), '100');
  assert.deepEqual(errors, []);
});

test('effect controls retain each component style, save through desktop IPC, publish, reopen and reset', { timeout: 45000 }, async (t) => {
  const { app, page, errors } = await openCanvasEditor(t);
  const nicknameSize = page.locator('[data-preview-field="danmakuNicknameFontSize"]');
  await setFontSize(nicknameSize, 24);
  await nicknameSize.press('Tab');
  await setFontSize(page.locator('[data-preview-field="danmakuAmountFontSize"]'), 18);
  await page.locator('[data-preview-field="danmakuAmountFontSize"]').press('Tab');
  const previewElement = await page.locator('.component-preview-frame').elementHandle();
  const previewDocument = await previewElement.contentFrame();
  await previewDocument.waitForFunction(() => {
    const nicknames = document.querySelectorAll('.draw-danmaku-identity > strong, .sc-name');
    return nicknames.length > 0 && Array.from(nicknames).every(node => getComputedStyle(node).fontSize === '24px');
  }, null, { timeout: 7000 });
  await previewElement.dispose();
  const shadow = page.locator('[data-effect-enabled="shadow"]');
  await page.locator('[data-preview-field="danmakuTextOptions"] > summary').click();
  await page.locator('[data-preview-field="danmakuTextOptions"] > summary').click();
  assert.equal(await nicknameSize.inputValue(), '24', 'Collapsing text settings retains the draft.');
  const advanced = page.locator('[data-preview-field="danmakuAdvancedOptions"] > summary');
  await advanced.click();
  await page.locator('[data-effect-group="shadow"] > summary').click();
  await shadow.check();
  await page.locator('[data-effect-field="shadow.blur"]').fill('24');
  await page.locator('[data-effect-field="shadow.blur"]').press('Tab');
  await page.locator('[data-preview-field="danmakuMotionOptions"] > summary').click();
  assert.equal(await page.getByLabel('显示机器人欢迎弹幕', { exact: true }).isChecked(), true);
  await page.getByLabel('显示机器人欢迎弹幕', { exact: true }).uncheck();
  await advanced.click();
  assert.equal(await page.locator('[data-effect-field="shadow.blur"]').inputValue(), '24');
  assert.equal(await page.locator('[data-show-entry-messages]').isChecked(), false);
  assert.equal(await app.evaluate(() => global.canvasTest.writes.length), 0);
  await page.getByRole('button', { name: '添加组件', exact: true }).click();
  await page.locator('[data-category="danmaku"]').click();
  await page.locator('[data-picker-style="bubble"]').click();
  await advanced.click();
  await page.locator('[data-effect-group="shadow"] > summary').click();
  assert.equal(await shadow.isChecked(), false);
  assert.equal(await page.locator('[data-show-entry-messages]').isChecked(), true);
  assert.equal(await nicknameSize.inputValue(), '30', 'Another style displays its own numeric nickname size.');
  await page.locator('.preview-canvas-layer-select').last().click();
  await advanced.click();
  await page.locator('[data-effect-group="shadow"] > summary').click();
  assert.equal(await shadow.isChecked(), true);
  assert.equal(await page.locator('[data-effect-field="shadow.blur"]').inputValue(), '24');
  assert.equal(await nicknameSize.inputValue(), '24');
  const save = page.getByRole('button', { name: '保存并应用', exact: true });
  await save.click();
  await save.click({ trial: true });
  const saved = await app.evaluate(() => global.canvasTest.saved().styleParameters);
  assert.equal(saved.signal.shadow.blur, 24);
  assert.equal(saved.signal.showEntryMessages, false);
  assert.equal(await app.evaluate(() => global.canvasTest.saved().styleOptions.signal.nicknameFontSize), 24);
  assert.equal(await app.evaluate(() => global.canvasTest.saved().styleOptions.signal.amountFontSize), 18);
  assert.equal(await app.evaluate(() => global.canvasTest.saved().styleOptions.signal.amountSuperchatFontSize), 16.8);
  assert.equal(await app.evaluate(() => global.canvasTest.scene().publishedVersion), 1);
  await page.reload();
  await page.locator('.preview-canvas-layer-select').last().click();
  await shadow.waitFor({ state: 'attached' });
  assert.equal(await shadow.isChecked(), true);
  assert.equal(await page.locator('[data-show-entry-messages]').isChecked(), false);
  assert.equal(await page.locator('[data-effect-field="shadow.blur"]').inputValue(), '24');
  assert.equal(await nicknameSize.inputValue(), '24', 'Reopening retains the saved non-body group.');
  assert.equal(await page.locator('[data-preview-field="danmakuAmountFontSize"]').inputValue(), '18');
  assert.equal(await page.locator('[data-preview-field="danmakuAmountSuperchatFontSize"]').inputValue(), '16.8');
  await advanced.click();
  await page.getByRole('button', { name: '恢复当前样式效果', exact: true }).click();
  assert.equal(await shadow.isChecked(), false);
  assert.equal(await page.locator('[data-show-entry-messages]').isChecked(), true);
  await save.click();
  await save.click({ trial: true });
  assert.equal(await app.evaluate(() => global.canvasTest.scene().publishedVersion), 2);
  assert.deepEqual(await app.evaluate(() => global.canvasTest.saved().styleParameters.signal), {});
  assert.deepEqual(errors, []);
});
