'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { launchElectron } = require('../helpers/shared-electron');
const { createScratchDirectory, removeScratchDirectory } = require('../helpers/scratch-directory');
const { installResourceStyles, mountResourceStylePage } = require('../helpers/resource-style-fixture');
const { readAdminFragmentHtml } = require('../helpers/admin-html');
const { createComponentStyleLibrary } = require('../../src/server/component-style-library');

test('desktop resource styles edit native parameters, retain drafts and save independent defaults', { timeout: 90000 }, async t => {
  const root = path.resolve(__dirname, '../..');
  const directory = createScratchDirectory('resource-settings-electron-');
  let app;
  t.after(async () => { await app?.close(); removeScratchDirectory(directory); });
  const styles = await installResourceStyles(directory);
  app = await launchElectron({ cwd: root, args: ['test/fixtures/danmaku-canvas-editor.cjs', directory], timeout: 15000 });
  const page = await app.firstWindow(); page.setDefaultTimeout(8000);
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  const switches = [];
  await page.route('**/api/settings', route => {
    switches.push(route.request().postDataJSON());
    return route.fulfill({ json: { ok: true } });
  });
  await mountResourceStylePage(page);
  async function open(name, wishes = false) {
    const panel = page.getByRole('region', { name: `${name}设置`, exact: true });
    if (name === '航海旗帜') await panel.getByText('外观设置', { exact: true }).click();
    else await page.getByRole('button', { name: `${wishes ? '预览样式' : '调整样式'}：${name}`, exact: true }).click();
    await panel.waitFor(); return panel;
  }
  const guard = await open('航海旗帜');
  await guard.locator('label').filter({ has: page.getByRole('checkbox', { name: '启用航海旗帜', exact: true }) }).click();
  await guard.getByRole('status').filter({ hasText: '已启用' }).waitFor();
  assert.deepEqual(switches, [{ guardThanksNauticalEnabled: 'true' }]);
  await guard.getByLabel('显示观众头像', { exact: true }).uncheck();
  await guard.getByLabel('昵称字号', { exact: true }).fill('60');
  await guard.getByLabel('昵称字号', { exact: true }).dispatchEvent('change');
  await page.waitForResponse(response => response.url().endsWith('/api/component-styles/config') && response.ok());
  const library = createComponentStyleLibrary(directory);
  const saved = type => library.list().flatMap(pack => pack.styles).find(style => style.type === type).config;
  assert.equal(saved('guard-thanks').showAvatar, false);
  assert.equal(saved('guard-thanks').nameFontSize, 60);

  const clock = await open('配套时钟');
  const seconds = clock.locator('[data-preview-field="clockShowSeconds"]');
  await seconds.uncheck();
  await page.waitForResponse(response => response.url().endsWith('/api/component-styles/config') && response.ok());
  assert.equal(saved('clock').showSeconds, false);
  await page.locator('#otherClockFeature > div [data-clock-style-option="peach"]').first().click();
  await open('配套时钟');
  assert.equal(await seconds.isChecked(), false);

  const wishes = await open('配套许愿', true);
  await wishes.getByLabel('显示条数', { exact: true }).fill('4');
  await wishes.getByLabel('显示条数', { exact: true }).dispatchEvent('change');
  let rejectSave = true;
  await page.route('**/api/component-styles/config', async route => {
    if (rejectSave) return route.fulfill({ status: 503, json: { ok: false, error: '模拟保存失败' } });
    return route.continue();
  });
  await wishes.getByRole('status').filter({ hasText: '修改已保留' }).waitFor();
  assert.equal(await wishes.getByLabel('显示条数', { exact: true }).inputValue(), '4');
  assert.equal(saved('gift-wishes').limit, 1);
  rejectSave = false;
  await Promise.all([
    page.waitForResponse(response => response.url().endsWith('/api/component-styles/config') && response.ok()),
    wishes.getByRole('button', { name: '重试保存', exact: true }).click(),
  ]);
  assert.equal(saved('gift-wishes').limit, 4);

  const queue = await open('配套点歌板');
  const queueSize = queue.locator('[data-preview-field="identityQueueFontSizeNumber"]');
  await queueSize.fill('54'); await queueSize.dispatchEvent('change');
  await page.waitForResponse(response => response.url().endsWith('/api/component-styles/config') && response.ok());
  assert.equal(saved('queue').identityQueueFontSize, '54');
  for (const style of styles) assert.deepEqual(saved(style.type).resourceStyle, style.config.resourceStyle);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await mountResourceStylePage(page, { waitForInitialLoad: false });
  const reopened = await open('航海旗帜');
  assert.equal(await reopened.getByLabel('显示观众头像', { exact: true }).isChecked(), false);
  assert.equal(await reopened.getByLabel('昵称字号', { exact: true }).inputValue(), '60');
  assert.deepEqual(errors, []);
});

test('opening picker selects installed HTML for settings and sends a pasted URL directly to the draft', { timeout: 30000 }, async t => {
  const directory = createScratchDirectory('opening-style-entry-');
  let app;
  t.after(async () => { await app?.close(); removeScratchDirectory(directory); });
  app = await launchElectron({ cwd: path.resolve(__dirname, '../..'),
    args: ['test/fixtures/danmaku-canvas-editor.cjs', directory], timeout: 15000 });
  const page = await app.firstWindow(); page.setDefaultTimeout(8000);
  await page.locator('#danmakuStyleChip').filter({ hasText: '已应用' }).waitFor();
  await page.evaluate(async markup => {
    const feature = new DOMParser().parseFromString(markup, 'text/html').body.firstElementChild;
    feature.hidden = false; feature.style.display = 'block'; document.body.append(feature);
    const { initStartAnimation } = await import('/js/admin/start-animation.js');
    initStartAnimation();
  }, readAdminFragmentHtml('pages/admin/toolbox/start-animation.html'));
  const options = page.locator('#openingStyleOptions');
  async function paste(value) {
    await options.locator('.component-style-add').click();
    const dialog = page.getByRole('dialog', { name: '添加第三方样式' });
    await dialog.getByText('粘贴网址或代码', { exact: true }).click();
    await dialog.locator('textarea').fill(value);
    await dialog.getByRole('button', { name: '添加样式', exact: true }).click();
    await dialog.waitFor({ state: 'detached' });
  }
  await paste('<p>开播画面</p>');
  const library = createComponentStyleLibrary(directory);
  const [installed] = library.list()[0].styles;
  const card = options.getByRole('button', { name: `选择样式：${installed.name}`, exact: true });
  await card.click();
  assert.equal(await card.getAttribute('aria-pressed'), 'true');
  const remote = 'https://example.test/opening';
  await paste(remote);
  const urls = await page.evaluate(async () => {
    const { prepareComponentPreviews } = await import('/js/admin/component-preview-registry.js');
    const canvas = (await prepareComponentPreviews()).find(entry => entry.id === 'canvas');
    return canvas.controller.getState().draft.document.items.map(item => item.appearance.config.url);
  });
  assert.deepEqual(urls, [installed.config.url, remote]);
  assert.equal(library.list().length, 1);
});

test('resource settings stay idle until a hidden page returns and reconcile without losing edits', { timeout: 30000 }, async t => {
  const directory = createScratchDirectory('resource-visibility-electron-');
  let app;
  t.after(async () => { await app?.close(); removeScratchDirectory(directory); });
  const styles = await installResourceStyles(directory);
  app = await launchElectron({ cwd: path.resolve(__dirname, '../..'),
    args: ['test/fixtures/danmaku-canvas-editor.cjs', directory], timeout: 15000 });
  const page = await app.firstWindow();
  await page.locator('#danmakuStyleChip').filter({ hasText: '已应用' }).waitFor();
  const modules = await page.evaluateHandle(async () => {
    const { mountResourceStyleSettings } = await import('/js/admin/component-resource-settings-panel.js');
    const { createResourceStyleSettings } = await import('/js/admin/resource-style-settings.js');
    return { mountResourceStyleSettings, createResourceStyleSettings };
  });
  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 1000));
  for (const embedded of [false, true]) {
    await page.evaluate(({ style, embedded, modules: { mountResourceStyleSettings, createResourceStyleSettings } }) => {
      const ancestor = document.createElement('section'); ancestor.className = 'main-page active';
      const subpage = document.createElement('section');
      const host = document.createElement('div'); host.id = 'resource-polling-test';
      subpage.append(host); ancestor.append(subpage); document.body.append(ancestor);
      const state = window.resourcePollingTest = { ancestor, subpage, reads: 0 };
      const request = async (action, payload) => {
        if (action === 'config') {
          Object.assign(style.config, payload.patch);
          return { config: style.config };
        }
        if (action !== 'list') throw new Error(`Unexpected action: ${action}`);
        state.reads++;
        return [{ styles: [style] }];
      };
      state.panel = embedded ? createResourceStyleSettings(style, { request }).mount(host)
        : mountResourceStyleSettings(host, { style, request });
    }, { style: styles.find(style => style.type === 'lyrics'), embedded, modules });
    const fontSize = page.locator('#resource-polling-test [data-component-parameter="desktopLyricFontSize"]');
    await fontSize.fill('54'); await fontSize.dispatchEvent('change');
    await page.clock.fastForward(1000);
    assert.equal(await page.evaluate(() => window.resourcePollingTest.reads), 0);
    await page.evaluate(() => window.resourcePollingTest.ancestor.classList.remove('active'));
    await page.clock.fastForward(2000);
    assert.equal(await page.evaluate(() => window.resourcePollingTest.reads), 0);
    await page.evaluate(() => {
      window.resourcePollingTest.ancestor.classList.add('active');
      window.resourcePollingTest.subpage.hidden = true;
    });
    await page.clock.fastForward(2000);
    assert.equal(await page.evaluate(() => window.resourcePollingTest.reads), 0);
    await page.evaluate(() => { window.resourcePollingTest.subpage.hidden = false; });
    await page.clock.fastForward(1000);
    assert.equal(await page.evaluate(() => window.resourcePollingTest.reads), 1);
    assert.equal(await fontSize.inputValue(), '54');
    await page.evaluate(() => { window.resourcePollingTest.panel.dispose(); window.resourcePollingTest.ancestor.remove(); });
    await page.clock.fastForward(2000);
    assert.equal(await page.evaluate(() => window.resourcePollingTest.reads), 1);
  }
});
