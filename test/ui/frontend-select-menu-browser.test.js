'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { useSharedBrowser } = require('../helpers/shared-browser');
const { startComponentPreviewServer } = require('../helpers/component-preview-server');

const openBrowserSession = useSharedBrowser();

test('keyboard selection of a subscription account survives an intervening status poll', async t => {
  const fragment = fs.readFileSync(path.resolve(__dirname, '../../public/pages/admin/toolbox/danmaku-ai.html'), 'utf8');
  const fixture = await startComponentPreviewServer({ parentHtml: fragment });
  const session = openBrowserSession();
  t.after(async () => { await session.close(); await fixture.close(); });
  const page = await session.newPage();
  const url = `${fixture.origin}/preview-test-host`;
  assert.equal((await fetch(url)).status, 200);
  await page.goto(url);
  await page.evaluate(async () => {
    const { enhanceSelects } = await import('/js/shared/select-menu.js');
    const { createSubscriptionControls } = await import('/js/admin/ai-assistant-subscription.js');
    document.getElementById('xiaomiAiModelProvider').value = 'openai';
    document.getElementById('xiaomiAiModelAuthMode').value = 'subscription';
    const status = { available: true, ready: true, activeId: 'first',
      profiles: ['first', 'second'].map(id => ({ id, label: id, loggedIn: true })) };
    const controls = createSubscriptionControls({ flushPendingSave: () => true, onAccountChange() {},
      readApi(endpoint, options) {
        if (endpoint.endsWith('/select')) status.activeId = JSON.parse(options.body).profileId;
        return structuredClone(status);
      } });
    window.pollAccounts = controls.refresh;
    await controls.refresh();
    enhanceSelects(document.getElementById('xiaomiAiChatGptAccount'));
  });
  await page.locator('#xiaomiAiChatGptProfiles-trigger').press('Enter');
  await page.keyboard.press('ArrowDown');
  await page.evaluate(() => window.pollAccounts());
  await page.keyboard.press('Enter');
  assert.equal(await page.locator('#xiaomiAiChatGptProfiles').inputValue(), 'second');
});

test('the license picker shows the saved account image in the menu and trigger and clears it for another account', async t => {
  const fixture = await startComponentPreviewServer();
  const session = openBrowserSession();
  t.after(async () => { await session.close(); await fixture.close(); });
  const page = await session.newPage();
  await page.addInitScript(() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 128;
    window.testThumbnail = canvas.toDataURL('image/webp');
    // The gallery's unreadable-thumbnail fixture has a 128px VP8L header but no decodable frame.
    const broken = 'data:image/webp;base64,UklGRhIAAABXRUJQVlA4TAYAAAAvf8AfIAA=';
    window.brokenAvatarErrors = 0;
    document.addEventListener('error', ({ target }) => {
      if (target instanceof HTMLImageElement && target.getAttribute('src') === broken) window.brokenAvatarErrors++;
    }, true);
    window.liraLicense = {
      getState: async () => ({ state: 'authorized' }),
      listAccounts: async () => ({ switching: true, accounts: [
        { accountName: 'first', current: true, accountAvatar: broken },
        { accountName: 'second', accountAvatar: window.testThumbnail },
        { accountName: 'preset', accountAvatar: 'otter' },
        { accountName: 'legacy' },
      ] }),
    };
  });
  const url = `${fixture.origin}/license`;
  assert.equal((await fetch(url)).status, 200);
  await page.goto(url);
  const trigger = page.locator('.lira-select-trigger');
  const source = row => row.locator('img').getAttribute('src');
  const fox = 'img[src="/img/account-avatars/fox.webp"]';
  await trigger.locator(fox).evaluate(img => img.decode());
  await trigger.click();
  const first = page.getByRole('option', { name: /first/ });
  await first.locator(fox).evaluate(img => img.decode());
  const initialErrors = await page.evaluate(() => window.brokenAvatarErrors);
  assert.ok(initialErrors > 0, 'the unreadable thumbnail must reach the browser decoder');
  await page.getByRole('option', { name: 'preset' }).click();
  assert.equal(await source(trigger), '/img/account-avatars/otter.webp');
  await trigger.click();
  const uploaded = page.getByRole('option', { name: 'second', exact: true });
  assert.equal(await source(page.getByRole('option', { name: 'legacy' })), '/img/account-avatars/fox.webp');
  const thumbnail = await page.evaluate(() => window.testThumbnail);
  assert.equal(await source(uploaded), thumbnail);
  await uploaded.click();
  assert.equal(await source(trigger), thumbnail);
  assert.equal(await trigger.locator('img').evaluate(async img => { await img.decode(); return img.naturalWidth; }), 128);
  await trigger.click();
  await first.click();
  await trigger.locator(fox).evaluate(img => img.decode());
  assert.equal(await page.evaluate(() => window.brokenAvatarErrors), initialErrors, 'reselecting must not retry the broken image');
  await trigger.click();
  const other = page.getByRole('option', { name: '使用其他账号' });
  assert.equal(await other.locator('img').count(), 0);
  await other.click();
  assert.equal(await trigger.locator('img').count(), 0);
  assert.equal(await page.locator('#licenseAccountName').isVisible(), true);
});

test('a labeled account select follows focus, replacement choices and its native form boundary', async t => {
  const fixture = await startComponentPreviewServer({ parentHtml: `<!doctype html>
    <link rel="stylesheet" href="/css/components/select-menu.css">
    <form><fieldset><div id="field"><label for="account">Account</label><select id="account">
      <option value="current">Current</option><option value="saved">Saved</option></select></div></fieldset>
      <button type="button">Cancel</button></form>
    <script type="module">
      import { enhanceSelects } from '/js/shared/select-menu.js';
      enhanceSelects();
      document.querySelector('select').addEventListener('change', () => window.changes = (window.changes || 0) + 1);
    </script>` });
  const session = openBrowserSession();
  t.after(async () => { await session.close(); await fixture.close(); });
  const page = await session.newPage();
  page.setDefaultTimeout(3000);
  const url = `${fixture.origin}/preview-test-host`;
  assert.equal((await fetch(url)).status, 200);
  await page.goto(url);
  const trigger = page.getByRole('button', { name: 'Account', exact: true });
  const select = page.locator('#account');
  const menu = page.getByRole('listbox');
  const focused = locator => locator.evaluate(node => document.activeElement === node);
  await trigger.waitFor();
  await page.locator('label').click();
  assert.ok(await focused(trigger), 'clicking the label must focus the visible control');
  await page.keyboard.press('Space');
  await select.evaluate(node => {
    const stale = node.parentElement.querySelectorAll('[role=option]')[1];
    node.replaceChildren(new Option('Current', 'current'), new Option('Replacement', 'replacement'));
    stale.click();
  });
  assert.equal(await select.inputValue(), 'current', 'a pending click must not choose the account now at the same index');
  await page.keyboard.press('End');
  assert.ok(await focused(page.getByRole('option', { name: 'Replacement' })));
  await page.keyboard.press('Escape');
  assert.ok(await focused(trigger));
  assert.equal(await page.evaluate(() => window.changes || 0), 0);

  await select.evaluate(node => node.focus());
  assert.ok(await focused(trigger), 'the form can focus the account picker through the native select');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  assert.ok(await focused(page.getByRole('button', { name: 'Cancel' })));
  await trigger.click();
  await select.evaluate(node => {
    node.closest('fieldset').disabled = true;
    node.parentElement.querySelectorAll('[role=option]')[1].click();
  });
  await menu.waitFor({ state: 'hidden' });
  assert.ok(await trigger.isDisabled());
  assert.equal(await select.inputValue(), 'current');
  await page.locator('fieldset').evaluate(node => { node.disabled = false; });
  await trigger.click();
  await page.locator('#field').evaluate(node => { node.hidden = true; });
  await menu.waitFor({ state: 'hidden' });
  await select.evaluate(node => {
    node.hidden = true;
    node.closest('#field').hidden = false;
  });
  assert.equal(await trigger.isVisible(), false, 'a hidden select must not leave a trigger');
  await select.evaluate(node => { node.hidden = false; });
  await trigger.click();
  await page.getByRole('option', { name: 'Replacement' }).click();
  assert.equal(await select.inputValue(), 'replacement');
  assert.equal(await page.evaluate(() => window.changes), 1);
});

test('hidden native choices stay out of search and keyboard selection while their saved value is retained', async t => {
  const fixture = await startComponentPreviewServer({ parentHtml: `<!doctype html>
    <select id="style" aria-label="Style" data-select-search>
      <option value="old" selected hidden>Old style</option>
      <optgroup label="Imported"><option value="extra">Imported style</option></optgroup>
      <option value="basic">Basic style</option>
    </select>
    <script type="module">import { enhanceSelects } from '/js/shared/select-menu.js'; enhanceSelects();</script>` });
  const session = openBrowserSession();
  t.after(async () => { await session.close(); await fixture.close(); });
  const page = await session.newPage();
  const url = `${fixture.origin}/preview-test-host`;
  assert.equal((await fetch(url)).status, 200);
  await page.goto(url);
  const trigger = page.getByRole('button', { name: 'Style', exact: true });
  await trigger.click();
  assert.equal(await trigger.textContent(), 'Old style');
  await page.locator('#style optgroup').evaluate(group => { group.hidden = true; });
  await page.getByRole('searchbox').fill('style');
  assert.deepEqual(await page.getByRole('option').allTextContents(), ['Basic style']);
  assert.equal(await page.locator('#style').inputValue(), 'old');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  assert.equal(await page.locator('#style').inputValue(), 'basic');
  await page.locator('#style optgroup').evaluate(group => { group.hidden = false; });
  await trigger.click();
  await page.getByRole('option', { name: 'Imported style' }).click();
  assert.equal(await page.locator('#style').inputValue(), 'extra');
});

test('select options remain reachable across clipping, stacking contexts and dialog edges', async t => {
  const fixture = await startComponentPreviewServer({ parentHtml: `<!doctype html>
    <link rel="stylesheet" href="/css/components/select-menu.css">
    <style>
      * { box-sizing: border-box; }
      body { margin: 0; font: 14px sans-serif; }
      #scroller { position: absolute; top: 220px; right: 8px; width: 180px; height: 100px; overflow: auto; }
      .control { position: relative; z-index: 1; padding-top: 20px; }
      .cover { position: relative; z-index: 2; height: 200px; background: white; }
      dialog { width: 260px; margin: 12px 12px 12px auto; }
      .font-host .lira-select-menu { width: 320px; }
    </style>
    <div id="scroller">
      <div class="control"><select id="duration" aria-label="Duration">
        ${Array.from({ length: 30 }, (_, i) => `<option value="${i}">Duration ${i}</option>`).join('')}
      </select></div>
      <div class="cover"></div>
    </div>
    <dialog><div class="font-host"><select id="font" aria-label="Font" data-select-search>
      <option value="default">Default</option><option value="long">A long font name to find and select</option>
    </select></div><button id="done">Done</button></dialog>
    <script type="module">
      import { enhanceSelects } from '/js/shared/select-menu.js';
      enhanceSelects();
    </script>` });
  const session = openBrowserSession();
  t.after(async () => { await session.close(); await fixture.close(); });
  const page = await session.newPage({ viewport: { width: 640, height: 480 } });
  page.setDefaultTimeout(5000);
  const url = `${fixture.origin}/preview-test-host`;
  assert.equal((await fetch(url)).status, 200);
  await page.goto(url);
  await page.getByRole('button', { name: 'Duration', exact: true }).click();
  const menu = page.getByRole('listbox', { name: 'Duration', exact: true });
  const bounds = await menu.boundingBox();
  assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= 480, 'options must stay inside the viewport');
  await page.getByRole('option', { name: 'Duration 29', exact: true }).click();
  assert.equal(await page.locator('#duration').inputValue(), '29', 'clipped and covered options must be selectable');

  // Scrolling into view can queue its event until after the menu has opened.
  await page.locator('#scroller').evaluate(root => {
    root.scrollTop = 10;
    root.querySelector('.lira-select-trigger').click();
  });
  await page.getByRole('option', { name: 'Duration 0', exact: true }).click();
  assert.equal(await page.locator('#duration').inputValue(), '0');

  await page.evaluate(() => document.querySelector('dialog').showModal());
  await page.getByRole('button', { name: 'Font', exact: true }).click();
  await page.getByRole('searchbox', { name: 'Font：搜索', exact: true }).fill('long');
  const fontBounds = await page.locator('.lira-select-searchable').boundingBox();
  assert.ok(fontBounds.x >= 0 && fontBounds.x + fontBounds.width <= 640, 'wide menus must stay reachable at the right edge');
  await page.getByRole('option', { name: 'A long font name to find and select', exact: true }).click();
  assert.equal(await page.locator('#font').inputValue(), 'long', 'dialog menus must remain inside the active focus scope');
});

test('multiselect filters keep the last choice and clear action reachable in a clipped panel', async t => {
  const fixture = await startComponentPreviewServer({ parentHtml: `<!doctype html>
    <link rel="stylesheet" href="/css/components/select-menu.css">
    <style>
      * { box-sizing: border-box; }
      body { margin: 0; font: 14px sans-serif; }
      #panel { position: absolute; top: 260px; right: 8px; width: 220px; height: 120px; overflow: hidden; }
      details { position: relative; z-index: 1; }
      .cover { position: relative; z-index: 2; height: 200px; background: white; }
    </style>
    <div id="panel"><details class="lira-multiselect">
      <summary class="lira-select-trigger">Categories</summary>
      <div class="lira-multiselect-menu">
        <div class="lira-multiselect-options">
          ${Array.from({ length: 30 }, (_, i) => `<label class="lira-multiselect-option"><input type="checkbox">Choice ${i}</label>`).join('')}
        </div>
        <button class="lira-multiselect-clear" disabled>Clear selection</button>
      </div>
    </details><div class="cover"></div></div>
    <script type="module">
      import { bindFilterMenuPopovers } from '/js/admin/song-library-filters.js';
      const filters = document.querySelectorAll('details');
      const menu = document.querySelector('.lira-multiselect-menu');
      const clear = menu.querySelector('button');
      menu.addEventListener('change', () => { clear.disabled = !menu.querySelector('input:checked'); });
      bindFilterMenuPopovers(filters);
    </script>` });
  const session = openBrowserSession();
  t.after(async () => { await session.close(); await fixture.close(); });
  const page = await session.newPage({ viewport: { width: 640, height: 480 } });
  page.setDefaultTimeout(5000);
  const url = `${fixture.origin}/preview-test-host`;
  assert.equal((await fetch(url)).status, 200);
  await page.goto(url);
  await page.locator('summary').click();
  const last = page.getByRole('checkbox', { name: 'Choice 29', exact: true });
  await last.check();
  assert.equal(await last.isChecked(), true);
  const clear = page.getByRole('button', { name: 'Clear selection', exact: true });
  const bounds = await clear.boundingBox();
  assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= 480, 'selection must not push the clear action out of view');
  await clear.click();
  assert.equal(await last.isChecked(), false);
});

test('song statistics multiselects submit repeated values and clear one field with one change', async t => {
  const fragment = fs.readFileSync(path.resolve(__dirname, '../../public/pages/admin/toolbox/song-statistics.html'), 'utf8');
  const fixture = await startComponentPreviewServer({ parentHtml: fragment });
  const session = openBrowserSession();
  t.after(async () => { await session.close(); await fixture.close(); });
  const page = await session.newPage();
  page.setDefaultTimeout(5000);
  const url = `${fixture.origin}/preview-test-host`;
  assert.equal((await fetch(url)).status, 200);
  await page.goto(url);
  await page.evaluate(async () => {
    const { initSongStatisticsFilterMenus } = await import('/js/admin/song-statistics-filter-menus.js');
    document.getElementById('otherSongStatisticsFeature').hidden = false;
    const form = document.getElementById('songStatsFilters');
    const sync = initSongStatisticsFilterMenus(form);
    window.updateTags = tags => sync({ categories: [], tags });
    window.resetFilters = () => { form.reset(); sync(); };
    window.changes = [];
    form.addEventListener('change', ({ target }) => {
      const data = new FormData(form);
      window.changes.push([target.name, data.getAll('method'), data.getAll('library')]);
    });
  });

  const method = page.locator('#songStatsMethod');
  const library = page.locator('#songStatsLibrary');
  const more = page.locator('#songStatsMore');
  await more.click();
  await method.locator('summary').press('Enter');
  await method.getByRole('checkbox', { name: '指定' }).waitFor();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Space');
  await method.getByRole('checkbox', { name: '随机' }).check();
  await library.locator('summary').click();
  await library.getByRole('checkbox', { name: '歌库内' }).check();
  await library.getByRole('checkbox', { name: '未记录' }).check();
  await library.getByRole('button', { name: '清除歌库归属' }).click();

  const changes = await page.evaluate(() => window.changes);
  assert.equal(changes.length, 5);
  assert.deepEqual(changes.slice(-2), [
    ['library', ['named', 'random'], ['in', 'unknown']],
    ['library', ['named', 'random'], []],
  ]);
  await page.keyboard.press('Escape');
  assert.equal(await library.locator('summary').evaluate(trigger => document.activeElement === trigger), true);
  const tag = page.locator('#songStatsTag');
  const submitted = name => page.locator('#songStatsFilters').evaluate((form, key) => new FormData(form).getAll(key), name);
  await page.evaluate(() => window.updateTags(['故事']));
  await tag.selectOption('故事');
  await more.click();
  assert.equal(await page.locator('#songStatsApplied').isVisible(), true);
  assert.deepEqual(await submitted('method'), ['named', 'random']);
  await page.evaluate(() => window.updateTags([]));
  assert.deepEqual(await submitted('tag'), ['故事']);
  await page.evaluate(() => window.resetFilters());
  assert.deepEqual(await submitted('method'), []);
  assert.deepEqual(await submitted('tag'), ['']);
  assert.equal(await tag.locator('option[value="故事"]:not([hidden])').count(), 0);
  assert.equal(await page.locator('#songStatsApplied').isVisible(), false);
});
