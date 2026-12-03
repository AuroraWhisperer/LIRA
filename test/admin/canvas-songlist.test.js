'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { chromium } = require('playwright');
const { startCanvasOutputFixture, openCanvasDesktop } = require('../helpers/canvas-output-fixture');

test('song board parameters reach the canvas renderer and persist into the live source', { timeout: 30000 }, async t => {
  const songs = [
    { id: 1, name: '真实歌曲', artist: '真实歌手', category_name: '流行', name_initial: 'Z', language: '国语', notes: '合成的后台备注' },
    { id: 2, name: '跨曲风歌曲', artist: '歌手', category_name: '摇滚 / 流行', name_initial: 'K', language: '国语' },
    { id: 3, name: '其他曲风', artist: '歌手', category_name: '爵士', name_initial: 'Q', language: '国语' },
  ];
  const fixture = await startCanvasOutputFixture({ notifications: true,
    extraContext: { songs: { list: () => songs, getChangeToken: () => songs.length } } });
  Object.assign(fixture.runtime.settings, { overlayTitle: '队列专用标题', overlaySongColor: '#ee0033' });
  const browser = await chromium.launch({ headless: true });
  const desktop = await browser.newPage();
  const page = await browser.newPage();
  desktop.setDefaultTimeout(5000);
  page.setDefaultTimeout(5000);
  const errors = [];
  for (const target of [page, desktop]) target.on('pageerror', error => errors.push(error.message));
  t.after(async () => { await browser.close(); await fixture.close(); assert.deepEqual(errors, []); });
  const url = await openCanvasDesktop(desktop, fixture);
  await desktop.evaluate(async token => {
    window.__API_TOKEN__ = token;
    (await import('/js/admin/state.js')).stateService.connectSocket();
  }, fixture.token);
  assert.equal((await fetch(url)).status, 200);
  await page.goto(url);
  await page.getByRole('button', { name: '添加组件', exact: true }).click();
  await page.locator('[data-category="songlist"]').click();
  const libraryResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/component-preview'
    && response.request().postDataJSON()?.action === 'songlist');
  await page.locator('[data-picker-style="default"]').click();
  const frame = await page.locator('.scene-editor-item.is-selected iframe').elementHandle().then(handle => handle.contentFrame());
  await frame.getByText('真实歌曲', { exact: true }).first().waitFor();
  const library = await libraryResponse;
  assert.equal(Object.hasOwn((await library.json()).data[0], 'notes'), false);
  const command = library.request().postDataJSON();
  assert.equal((await fixture.post(command, '0'.repeat(64))).status, 403);
  const capability = (await library.request().allHeaders()).authorization.slice(7);
  assert.equal((await fixture.post({ ...command, attachmentId: 'different-editor' }, capability)).status, 409);
  const edit = async (key, value) => {
    const field = page.locator(`[data-component-parameter="${key}"]`);
    const kind = await field.evaluate(input => input.tagName === 'SELECT' ? 'select' : input.type);
    const settingKey = key === 'category' ? 'songBoardCategory' : key;
    const shared = Object.hasOwn(fixture.runtime.settings, settingKey);
    const saved = shared ? page.waitForResponse(response => response.url().includes('/api/component-preview/appearance?')
      && response.request().postDataJSON()?.patch?.[key] === value).catch(error => ({ error })) : null;
    if (kind === 'select') {
      const title = await field.evaluate((select, value) => Array.from(select.options).find(option => option.value === value).textContent, value);
      const trigger = field.locator('..').getByRole('button').first();
      if (await trigger.count()) {
        await trigger.click();
        await page.getByRole('option', { name: title, exact: true }).click();
      } else await field.selectOption(value);
    }
    else if (kind === 'checkbox') await field.setChecked(value === 'true');
    else if (kind === 'color') {
      const inherit = field.locator('..').locator('input[type="checkbox"]');
      if (await inherit.count()) await inherit.uncheck();
      await field.evaluate((input, value) => {
        input.value = value;
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }, value);
    }
    else { await field.fill(value); await field.press('Tab'); }
    if (shared) {
      const response = await saved;
      if (response.error) throw new Error(`Shared save failed: ${key}=${value}, saved=${fixture.runtime.settings[settingKey]}, input=${await field.inputValue()}`, { cause: response.error });
      assert.equal(response.status(), 200, JSON.stringify(await response.json()));
      assert.equal(fixture.runtime.settings[settingKey], value);
    } else await desktop.waitForFunction(({ key, value }) =>
      window.controllers.canvas.getState().draft.document.items[0]?.appearance.config[key] === value, { key, value });
  };
  const presets = page.locator('select[aria-label="展示板预设"]');
  assert.equal(await presets.isVisible(), false);
  await edit('songBoardSyncTheme', 'false');
  const presetSaved = page.waitForResponse(response => response.url().includes('/api/component-preview/appearance?')
    && response.request().postDataJSON()?.patch?.scrollSeconds === '34');
  await presets.selectOption('pure');
  assert.equal((await presetSaved).status(), 200);
  await frame.waitForFunction(() => getComputedStyle(document.documentElement).getPropertyValue('--overlay-opacity') === '0');
  assert.equal(fixture.runtime.settings.songBoardThemeText, '#1a1a1a');
  await edit('category', '流行');
  const resetSaved = page.waitForResponse(response => response.url().includes('/api/component-preview/appearance?')
    && response.request().postDataJSON()?.patch?.songBoardTitle === '');
  await presets.selectOption('reset');
  assert.equal((await resetSaved).status(), 200);
  await frame.getByText('可点歌单 · 流行', { exact: true }).waitFor();
  assert.equal(fixture.runtime.settings.scrollSeconds, '34', 'reset changes the theme only');
  await edit('songBoardTitle', '我的展示板');
  await frame.getByText('我的展示板', { exact: true }).waitFor();
  await edit('songBoardSortMode', 'category');
  await frame.locator('.song-group-title').filter({ hasText: '流行' }).first().waitFor();
  await edit('scrollSeconds', '15');
  await edit('songBoardFontWeight', '400');
  await edit('songBoardSongFontSize', '36');
  await edit('songBoardSongColor', '#123456');
  await page.getByRole('button', { name: '保存并应用', exact: true }).click();
  await page.locator('.preview-canvas-status').filter({ hasText: '已保存并应用' }).waitFor();
  const saved = fixture.service.list()[0];
  assert.equal(fixture.runtime.settings.songBoardCategory, '流行');
  assert.equal(fixture.runtime.settings.scrollSeconds, '15');
  assert.equal(fixture.runtime.settings.songBoardFontWeight, '400');
  const source = fixture.service.getSource(saved.document.id);
  const outputUrl = `${fixture.origin}/scene?id=${source.id}#token=${source.token}`;
  assert.equal((await fetch(outputUrl)).status, 200);
  const output = await browser.newPage();
  output.on('pageerror', error => errors.push(error.message));
  await output.goto(outputUrl);
  const rendered = output.frameLocator('.scene-version:not(.is-staging) iframe');
  await rendered.getByText('我的展示板', { exact: true }).waitFor();
  await rendered.getByText('真实歌曲', { exact: true }).waitFor();
  await rendered.getByText('跨曲风歌曲', { exact: true }).waitFor();
  assert.equal(await rendered.getByText('其他曲风', { exact: true }).count(), 0);
  // Resolve and read in one browser task; font relayout can replace the title node.
  assert.deepEqual(await rendered.locator('.song-card strong').evaluateAll(([node]) => {
    const style = getComputedStyle(node);
    return { size: style.fontSize, weight: style.fontWeight, color: style.color };
  }), { size: '36px', weight: '400', color: 'rgb(18, 52, 86)' });

  const standalone = await browser.newPage();
  standalone.on('pageerror', error => errors.push(error.message));
  const standaloneUrl = `${fixture.origin}/songlist`;
  assert.equal((await fetch(standaloneUrl)).status, 200);
  Object.assign(fixture.runtime.settings, { songBoardTitle: '', songBoardSongColor: '', songBoardThemeText: '#123abc' });
  await standalone.goto(standaloneUrl);
  await standalone.getByText('跨曲风歌曲', { exact: true }).first().waitFor();
  assert.equal(await standalone.getByText('其他曲风', { exact: true }).count(), 0);

  await edit('category', '爵士');
  await Promise.all([frame, rendered, standalone].map(board => board.getByText('其他曲风', { exact: true }).first().waitFor()));
  for (const board of [frame, rendered, standalone]) assert.equal(await board.getByText('跨曲风歌曲', { exact: true }).count(), 0);

  const allUrl = `${standaloneUrl}?category=`;
  assert.equal((await fetch(allUrl)).status, 200);
  await standalone.goto(allUrl);
  await standalone.getByText('可点歌单', { exact: true }).waitFor();
  await standalone.getByText('跨曲风歌曲', { exact: true }).first().waitFor();
  const categoryUrl = `${standaloneUrl}?category=${encodeURIComponent('流行')}`;
  assert.equal((await fetch(categoryUrl)).status, 200);
  await standalone.goto(categoryUrl);
  await standalone.getByText('可点歌单 · 流行', { exact: true }).waitFor();
  await standalone.getByText('跨曲风歌曲', { exact: true }).first().waitFor();
  assert.equal(await standalone.getByText('其他曲风', { exact: true }).count(), 0);
  await edit('category', '');
  await rendered.getByText('跨曲风歌曲', { exact: true }).first().waitFor();
  await rendered.getByText('其他曲风', { exact: true }).first().waitFor();
  assert.equal(await standalone.locator('.song-card strong').first().evaluate(node => getComputedStyle(node).color),
    'rgb(18, 58, 188)');
  songs.push({ id: 4, name: '刚启用的歌曲', artist: '新歌手', category_name: '流行', name_initial: 'G', language: '国语' });
  fixture.notify({ types: ['songlist'] });
  fixture.broadcast({ type: 'snapshot', reason: 'songs:update', state: fixture.runtime });
  await Promise.all([frame, rendered, standalone].map(board => board.getByText('刚启用的歌曲', { exact: true }).first().waitFor()));
  for (const [size, songSize, sync, expected, checkBoardSize] of [
    ['16', '20', 'false', '20px'], ['16', '60', 'false', '60px'],
    ['28', '36', 'false', '63px'], ['28', '60', 'true', '28px'],
    ['4', '60', 'true', '10px', true], ['99', '60', 'true', '80px', true],
  ]) {
    Object.assign(fixture.runtime.settings, { songBoardFontSize: size,
      songBoardSongFontSize: songSize, songBoardSyncTheme: sync });
    await standalone.goto(standaloneUrl);
    await standalone.locator('.song-card strong').first().waitFor();
    assert.equal(await standalone.locator('.song-card strong').first().evaluate(node => getComputedStyle(node).fontSize),
      expected, `standalone song size ${songSize}, board size ${size}, theme sync ${sync}`);
    if (checkBoardSize) {
      assert.equal(await standalone.locator('.song-board').evaluate(node => getComputedStyle(node).fontSize),
        expected, `standalone board size ${size}`);
    }
  }
});
