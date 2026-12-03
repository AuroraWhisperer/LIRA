'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { chromium } = require('playwright');
const { startComponentPreviewServer } = require('../helpers/component-preview-server');
const { DEFAULT_SETTINGS } = require('../../src/storage/settings-defaults');

let browser;
test.before(async () => { browser = await chromium.launch({ headless: true }); });
test.after(async () => { await browser?.close(); });

async function fixture(t, overrides = {}) {
  const fragment = fs.readFileSync(path.resolve('public/pages/admin/song/song-board.html'), 'utf8');
  const server = await startComponentPreviewServer({ parentHtml: `<!doctype html><html><head>
    <link rel="stylesheet" href="/css/styles-base.css"><link rel="stylesheet" href="/css/components/select-menu.css">
    </head><body>${fragment}<div id="toast"></div></body></html>` });
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(async () => { await context.close(); await server.close(); assert.deepEqual(errors, []); });
  const url = `${server.origin}/preview-test-host`;
  assert.equal((await fetch(url)).status, 200);
  await page.goto(url);
  await page.evaluate(async (settings) => {
    const { createAdminStateRenderer } = await import('/js/admin/state-renderer.js');
    const { display } = await import('/js/admin/display.js');
    const { enhanceSelects } = await import('/js/shared/select-menu.js');
    const { loadThemeConfig, theme } = await import('/js/shared/theme.js');
    const { renderPresetCards } = await import('/js/admin/theme-preset-cards.js');
    await loadThemeConfig();
    renderPresetCards('songBoardPresets', theme.songBoardThemePresets, theme.songBoardPresetLabels, theme.songBoardPresetSwatches);
    const render = createAdminStateRenderer({ renderGifts() {}, renderQueueStyle() {}, renderQueue() {} });
    window.emitSettings = settings => render({ state: { settings }, changedKeys: ['settings'] });
    window.savedSettings = settings;
    window.writes = [];
    const originalFetch = window.fetch;
    window.fetch = (url, options) => {
      if (url !== '/api/settings') return originalFetch(url, options);
      return new Promise((resolve) => {
        const body = JSON.parse(options.body);
        window.writes.push({ body, finish(ok = true) {
          if (ok) {
            const { base, ...patch } = body;
            window.savedSettings = { ...window.savedSettings, ...patch };
            window.emitSettings(window.savedSettings);
          }
          resolve(new Response(JSON.stringify(ok ? { ok: true, data: { settings: window.savedSettings } }
            : { ok: false, error: '模拟保存失败' }), { status: ok ? 200 : 500 }));
        }, conflict() {
          resolve(new Response(JSON.stringify({ ok: false, code: 'SETTINGS_CONFLICT', error: '设置冲突',
            data: { settings: window.savedSettings } }), { status: 409 }));
        } });
      });
    };
    window.controller = display.initDisplayForm();
    window.emitSettings(settings);
    enhanceSelects();
  }, { ...DEFAULT_SETTINGS, ...overrides });
  return page;
}

async function choose(page, name, option) {
  await page.getByRole('button', { name, exact: true }).click();
  await page.getByRole('option', { name: option, exact: true }).click();
}

test('song board pauses a pending desktop write on a canvas conflict until discard or explicit save', async t => {
  const page = await fixture(t);
  await page.clock.install();
  const category = page.getByLabel('曲风（留空显示全部）', { exact: true });
  assert.equal(await category.inputValue(), '');
  for (const [local, canvas] of [['流行', '爵士'], ['', '摇滚']]) {
    await category.fill(local);
    await page.evaluate(value => {
      window.savedSettings.songBoardCategory = value;
      window.emitSettings(window.savedSettings);
    }, canvas);
    await page.clock.runFor(300);
    assert.equal(await page.evaluate(() => window.writes.length), 0);
    assert.equal(await category.inputValue(), local);
    if (local) {
      await page.getByRole('button', { name: '放弃修改' }).click();
      assert.equal(await category.inputValue(), canvas);
    }
  }
  await page.getByRole('button', { name: '保存本机修改' }).click();
  assert.equal(await page.evaluate(() => window.writes[0].body.songBoardCategory), '');
  await page.evaluate(() => window.writes[0].finish());
  await page.waitForFunction(() => !window.controller.getState().dirty);

  // The canvas committed, but this desktop never received its settings broadcast.
  await category.fill('民谣');
  await page.clock.runFor(300);
  await page.evaluate(() => {
    window.savedSettings.songBoardCategory = '古风';
    window.writes[1].conflict();
  });
  await page.waitForFunction(() => window.controller.getStatus().conflict);
  assert.equal(await category.inputValue(), '民谣');
  await page.getByRole('button', { name: '放弃修改' }).click();
  assert.equal(await category.inputValue(), '古风');
});

test('song board refills an untouched focused title and saves only the edited font size', async (t) => {
  const page = await fixture(t, { songBoardSyncTheme: 'false', songBoardTitle: 'A' });
  const title = page.locator('#songBoardTitle');
  const size = page.locator('#songBoardFontSizeNumber');
  await title.focus();
  await page.evaluate(() => {
    window.savedSettings.songBoardTitle = 'B';
    window.emitSettings(window.savedSettings);
  });
  assert.equal(await title.inputValue(), 'A');
  await size.focus();
  const titleAfterBlur = await title.inputValue();
  await size.fill('39');
  await page.waitForFunction(() => window.writes.length === 1);
  const patch = await page.evaluate(() => window.writes[0].body);
  assert.equal(patch.songBoardFontSize, '39');
  assert.equal(Object.hasOwn(patch, 'songBoardTitle'), false);
  assert.equal(Object.hasOwn(patch, 'songBoardCategory'), false);
  assert.equal(titleAfterBlur, 'B');
  await page.evaluate(() => window.writes[0].finish());
  await page.waitForFunction(() => !window.controller.getState().dirty);
  assert.equal(await page.evaluate(() => window.savedSettings.songBoardTitle), 'B');
});

test('song board retries the dirty field without collecting a stale focused title', async (t) => {
  const page = await fixture(t, { songBoardSyncTheme: 'false', songBoardTitle: 'A' });
  await page.locator('#songBoardFontSizeNumber').fill('39');
  await page.waitForFunction(() => window.writes.length === 1);
  await page.evaluate(() => window.writes[0].finish(false));
  await page.waitForFunction(() => window.controller.getState().error);
  const title = page.locator('#songBoardTitle');
  await title.focus();
  await page.evaluate(() => {
    window.savedSettings.songBoardTitle = 'B';
    window.emitSettings(window.savedSettings);
  });
  await title.press('Enter');
  await page.waitForFunction(() => window.writes.length === 2);
  const patch = await page.evaluate(() => window.writes[1].body);
  assert.equal(patch.songBoardFontSize, '39');
  assert.equal(Object.hasOwn(patch, 'songBoardTitle'), false);
  await page.evaluate(() => window.writes[1].finish());
  await page.waitForFunction(() => !window.controller.getState().dirty);
  await title.blur();
  assert.equal(await title.inputValue(), 'B');
});

test('song board protects paired fields and enhanced selects through old snapshots and serial autosaves', async (t) => {
  const page = await fixture(t);
  await page.locator('#songBoardFontSizeNumber').fill('40');
  await page.waitForFunction(() => window.writes.length === 1);
  await page.locator('#songBoardFontSizeNumber').fill('52');
  await choose(page, '歌曲排序方式', '按歌手');
  await page.evaluate(() => window.emitSettings(window.savedSettings));
  assert.equal(await page.locator('#songBoardFontSize').inputValue(), '52');
  assert.equal(await page.locator('#songBoardFontSizeNumber').inputValue(), '52');
  assert.equal(await page.locator('#songBoardSortMode').inputValue(), 'artist');
  assert.equal(await page.evaluate(() => window.writes.length), 1);
  await page.evaluate(() => window.writes[0].finish());
  await page.waitForFunction(() => window.writes.length === 2);
  assert.deepEqual(await page.evaluate(() => window.writes.map(({ body }) => body)), [
    { songBoardFontSize: '40', base: { songBoardFontSize: '28' } },
    { songBoardSortMode: 'artist', songBoardFontSize: '52', base: { songBoardSortMode: 'initial', songBoardFontSize: '40' } },
  ]);
  await page.evaluate(() => window.writes[1].finish());
  await page.waitForFunction(() => !window.controller.getState().dirty);
  assert.equal(await page.locator('#songBoardFontSizeNumber').inputValue(), '52');
});

test('standalone theme preserves inheritance, custom black, percentage opacity and failed edits', async (t) => {
  const page = await fixture(t, { songBoardSyncTheme: 'false' });
  await page.locator('#songBoardTitle').fill('测试标题');
  await page.waitForFunction(() => window.writes.length === 1);
  assert.equal(await page.evaluate(() => Object.hasOwn(window.writes[0].body, 'songBoardSongColor')), false);
  await page.evaluate(() => window.writes[0].finish(false));
  await page.waitForFunction(() => window.controller.getState().error);
  await page.evaluate(() => window.emitSettings(window.savedSettings));
  assert.equal(await page.locator('#songBoardTitle').inputValue(), '测试标题');
  await page.getByRole('button', { name: '重试保存', exact: true }).click();
  await page.waitForFunction(() => window.writes.length === 2);
  await page.evaluate(() => window.writes[1].finish());
  await page.waitForFunction(() => !window.controller.getState().dirty);
  await choose(page, '歌名颜色来源', '自定义颜色');
  await page.locator('#songBoardSongColor').fill('#000000');
  await page.waitForFunction(() => window.writes.length === 3);
  assert.equal(await page.evaluate(() => window.writes[2].body.songBoardSongColor), '#000000');
  await page.evaluate(() => window.writes[2].finish());
  await page.waitForFunction(() => !window.controller.getState().dirty);
  await choose(page, '歌名颜色来源', '跟随文字色');
  await page.waitForFunction(() => window.writes.length === 4);
  assert.equal(await page.evaluate(() => window.writes[3].body.songBoardSongColor), '');
  await page.evaluate(() => window.writes[3].finish());
  await page.waitForFunction(() => !window.controller.getState().dirty);
  const opacity = page.locator('#songBoardThemeOpacityNumber');
  await opacity.fill('29');
  await page.waitForFunction(() => window.writes.length === 5);
  assert.equal(await page.evaluate(() => window.writes[4].body.songBoardThemeOpacity), '0.29');
  await page.evaluate(() => window.writes[4].finish());
  await opacity.fill('129');
  assert.equal(await page.locator('#songBoardThemeOpacity').inputValue(), '0.29');
  await opacity.press('Tab');
  assert.equal(await opacity.inputValue(), '100');
  await page.waitForFunction(() => window.writes.length === 6);
  assert.equal(await page.evaluate(() => window.writes[5].body.songBoardThemeOpacity), '1');
});

test('reset and presets save only persisted fields', async (t) => {
  const page = await fixture(t, { songBoardSyncTheme: 'false', songBoardSongColor: '#123456', songBoardBackdropBlur: '20' });
  await page.getByRole('button', { name: '恢复默认', exact: true }).click();
  await page.waitForFunction(() => window.writes.length === 1);
  const patch = await page.evaluate(() => window.writes[0].body);
  assert.equal(patch.songBoardSongColor, '');
  assert.equal(patch.songBoardBackdropBlur, '0');
  assert.equal(Object.keys(patch).some(key => /Number$|Mode$/.test(key)), false);
  await page.evaluate(() => window.writes[0].finish());
  await page.waitForFunction(() => !window.controller.getState().dirty);
  await page.locator('#songBoardPresets [data-theme="pure"]').click();
  await page.waitForFunction(() => window.writes.length === 2);
  assert.equal(Object.keys(await page.evaluate(() => window.writes[1].body)).some(key => /Number$|Mode$/.test(key)), false);
});

test('immediate theme sync saves independent edits, including a cleared title, for the next unsynced view', async (t) => {
  const page = await fixture(t, { songBoardSyncTheme: 'false', songBoardTitle: '旧标题' });
  for (const title of ['新标题', '']) {
    await page.evaluate(title => {
      const input = document.getElementById('songBoardTitle');
      input.value = title;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      const size = document.getElementById('songBoardTitleFontSizeNumber');
      size.value = '30';
      size.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('songBoardSyncTheme').click();
      document.getElementById('displayForm').requestSubmit();
    }, title);
    await page.waitForFunction(() => window.writes.length > 0);
    const patch = await page.evaluate(() => window.writes.at(-1).body);
    assert.equal(patch.songBoardTitle, title);
    assert.equal(patch.songBoardSyncTheme, 'true');
    await page.evaluate(() => window.writes.at(-1).finish());
    await page.waitForFunction(() => !window.controller.getState().dirty);
    await page.locator('#songBoardSyncTheme').uncheck();
    await page.waitForFunction(() => window.writes.at(-1).body.songBoardSyncTheme === 'false');
    await page.evaluate(() => window.writes.at(-1).finish());
    await page.waitForFunction(() => !window.controller.getState().dirty);
    assert.equal(await page.locator('#songBoardTitle').inputValue(), title);
    assert.equal(await page.locator('#songBoardTitleFontSizeNumber').inputValue(), '30');
    await page.evaluate(() => { window.writes.length = 0; });
  }
});
