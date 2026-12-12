'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const test = require('node:test');
const { launchElectron } = require('../helpers/shared-electron');
const { createScratchDirectory, removeScratchDirectory } = require('../helpers/scratch-directory');

const ROOT = path.resolve(__dirname, '../..');
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128"><defs><path id="shape" d="M64 16a48 48 0 1 0 0 96a48 48 0 1 0 0-96Z"/></defs><use href="#shape" fill="#d34261"/></svg>';

async function fixture(t) {
  const directory = createScratchDirectory('weekly-schedule-electron-');
  let app;
  t.after(async () => {
    try { await app?.close(); }
    finally { removeScratchDirectory(directory); }
  });
  app = await launchElectron({ cwd: ROOT, args: ['test/fixtures/weekly-schedule-editor.cjs', directory], timeout: 15000 });
  const page = await app.firstWindow();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.waitForURL('**/admin');
  await page.locator('[data-weekly-action="export"]:enabled').waitFor();
  assert.equal((await fetch(page.url())).status, 401);
  const assets = await app.evaluate(() => global.weeklyScheduleTest.assets);
  await app.evaluate(({ app }) => {
    global.weeklyScheduleTest.renderDiagnostics = [];
    app.on('browser-window-created', (_event, window) => {
      for (const [target, name] of [[window, 'loadURL'], [window.webContents, 'executeJavaScript'], [window.webContents, 'capturePage']]) {
        const original = target[name].bind(target);
        target[name] = async (...args) => {
          try { return await original(...args); }
          catch (error) { global.weeklyScheduleTest.renderDiagnostics.push(`${name}: ${error.stack}`); throw error; }
        };
      }
    });
  });
  return { app, page, assets, directory, errors };
}

async function openGroup(page, text) {
  const group = page.locator('.weekly-editor-group').filter({ has: page.getByText(text, { exact: true }) });
  const category = await group.evaluate(node => node.closest('[data-weekly-panel]').dataset.weeklyPanel);
  await page.locator(`[data-weekly-tab="${category}"]`).click();
  if (await group.evaluate(node => node.tagName === 'DETAILS' && !node.open)) await group.locator(':scope > summary').click();
}

async function saved(page) {
  await page.locator('[data-weekly-save-state][data-state="saved"]').waitFor();
}

async function uploadAsset(page, key, file) {
  const uploads = page.locator('.weekly-upload-details');
  if (!await uploads.evaluate(node => node.open)) await uploads.locator('summary').click();
  const input = page.locator(`[data-weekly-asset="${key}"]`);
  await input.setInputFiles(file);
  await page.waitForFunction(key => !document.querySelector(`[data-weekly-asset="${key}"]`).disabled, key);
  const image = page.locator(`[data-weekly-upload-slot="${key}"] img`);
  assert.ok(await image.getAttribute('src'), await page.locator('[data-weekly-error]').textContent());
}

async function chooseImage(page, name) {
  await page.getByRole('button', { name: '正在调整', exact: true }).click();
  await page.getByRole('option', { name, exact: true }).click();
}

async function chooseTemplate(page, name) {
  await page.getByRole('button', { name: '我的周表模板', exact: true }).click();
  await page.getByRole('option', { name, exact: true }).click();
}

async function exportPng(app, page) {
  const before = await app.evaluate(() => global.weeklyScheduleTest.exports.length);
  await page.locator('[data-weekly-action="export"]').click();
  await page.locator('[data-weekly-action="export"]:enabled').waitFor();
  const results = await app.evaluate(() => global.weeklyScheduleTest.exports);
  assert.equal(results.length, before + 1);
  const result = results.at(-1);
  assert.equal(result.ok, true, `${result.error || ''}\n${(await app.evaluate(() => global.weeklyScheduleTest.renderDiagnostics)).join('\n')}`);
  assert.equal(result.saved, true);
  const bytes = await fs.readFile(result.filePath);
  assert.equal(bytes.readUInt32BE(16), 1920);
  assert.equal(bytes.readUInt32BE(20), 1080);
  assert.ok(bytes.length > 5000, 'The PNG contains the rendered artwork.');
  return result;
}

test('weekly templates retain real uploaded assets and independent edits across copy, reload and desktop PNG export', { timeout: 90000 }, async t => {
  const { app, page, assets, errors } = await fixture(t);
  await page.locator('[data-weekly-template-name]').fill('周表主模板');
  await page.locator('[data-weekly-action="rename"]').click();
  await openGroup(page, '一周安排');
  const preview = page.locator('[data-weekly-preview]');
  await preview.evaluate(node => {
    const fits = new WeakMap();
    const observer = new MutationObserver(records => {
      for (const { target } of records) fits.set(target, (fits.get(target) || 0) + 1);
    });
    observer.observe(node, { subtree: true, attributes: true, attributeFilter: ['data-overflow'] });
    window.finishFitCount = () => { observer.disconnect(); return fits.get(node.firstElementChild); };
  });
  await page.locator('[data-weekly-field="days.0.theme"]').fill('第一周歌回');
  await preview.locator('[data-overflow]').filter({ hasText: '第一周歌回' }).waitFor();
  const fits = await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return window.finishFitCount();
  });
  assert.equal(fits, 1, 'a settled text edit is fitted once');
  await page.locator('[data-weekly-field="days.0.time1"]').fill('20:00–22:00');
  await page.locator('[data-weekly-field="days.0.time2"]').fill('23:00');
  await openGroup(page, '图片素材');
  await uploadAsset(page, 'portrait', assets.png);
  await uploadAsset(page, 'icon', { name: 'static-icon.svg', mimeType: 'image/svg+xml', buffer: Buffer.from(SVG) });
  const iconData = await page.locator('[data-weekly-upload-slot="icon"] img').getAttribute('src');
  assert.match(iconData, /^data:image\/png;base64,/);
  await openGroup(page, '人设图标');
  await page.locator('[data-weekly-icon="star"]').click();
  await page.waitForFunction(() => !document.querySelector('[data-weekly-preview] .wsa-custom-icon'));
  assert.equal(await page.locator('[data-weekly-upload-slot="icon"] img').getAttribute('src'), iconData);
  await page.locator('[data-weekly-icon="custom"]').click();
  await page.locator('[data-weekly-preview] .wsa-custom-icon').first().waitFor();
  await openGroup(page, '信息模块');
  await page.locator('[data-weekly-field="modules.message.text"]').fill('周五生日会\n欢迎一起听歌');
  await page.locator('[data-weekly-field="modules.rank.names.0"]').fill('合成观众');
  await page.locator('[data-weekly-field="modules.benefits.enabled"]').check();
  await page.locator('[data-weekly-field="modules.benefits.text"]').fill('专属点歌\n月度壁纸');
  await openGroup(page, '排版与配色');
  await page.locator('[data-weekly-layout="letterpress"]').click();
  await page.getByRole('button', { name: '日程字体', exact: true }).click();
  await page.getByRole('option', { name: '站酷小薇', exact: true }).click();
  await saved(page);
  await page.locator('[data-weekly-action="copy"]').click();
  await page.getByRole('button', { name: '日程字体', exact: true }).click();
  await page.getByRole('option', { name: '思源黑体', exact: true }).click();
  await openGroup(page, '一周安排');
  await page.locator('[data-weekly-field="days.0.theme"]').fill('副本独立主题');
  await saved(page);
  await chooseTemplate(page, '周表主模板');
  assert.equal(await page.locator('[data-weekly-field="days.0.theme"]').inputValue(), '第一周歌回');
  await saved(page);
  await page.reload();
  await page.locator('[data-weekly-action="export"]:enabled').waitFor();
  assert.equal(await page.locator('.weekly-schedule-art').getAttribute('data-layout'), 'letterpress');
  assert.equal(await page.locator('[data-weekly-field="days.0.theme"]').inputValue(), '第一周歌回');
  assert.equal(await page.locator('[data-weekly-field="days.0.time2"]').inputValue(), '23:00');
  assert.equal(await page.locator('[data-weekly-field="modules.message.text"]').inputValue(), '周五生日会\n欢迎一起听歌');
  assert.equal(await page.locator('[data-weekly-upload-slot="icon"] img').getAttribute('src'), iconData);
  assert.match(await page.locator('[data-weekly-upload-slot="portrait"] img').getAttribute('src'), /^data:image\/png;base64,/);
  await exportPng(app, page);
  await chooseTemplate(page, '周表主模板 副本');
  assert.equal(await page.locator('[data-weekly-field="days.0.theme"]').inputValue(), '副本独立主题');
  assert.deepEqual(errors, []);
});

test('expanded appearance and schedule controls persist and reach the real PNG renderer', { timeout: 90000 }, async t => {
  const { app, page, assets, errors } = await fixture(t);
  await page.getByRole('tab', { name: '外观', exact: true }).focus();
  await page.keyboard.press('ArrowRight');
  assert.equal(await page.getByRole('tab', { name: '排期', exact: true }).getAttribute('aria-selected'), 'true');
  await page.locator('[data-weekly-field="days.0.theme"]').fill('新年歌回');
  const date = page.locator('[data-weekly-field="monday"]');
  await date.fill('2026-12-02');
  assert.equal(await date.inputValue(), '2026-12-02', 'the date field keeps the entered day while focused');
  await date.fill('2026-12-29');
  await date.blur();
  assert.equal(await date.inputValue(), '2026-12-28');
  await page.locator('[data-weekly-action="next-week"]').click();
  assert.equal(await page.locator('[data-weekly-field="monday"]').inputValue(), '2027-01-04');
  assert.equal(await page.locator('[data-weekly-field="days.0.theme"]').inputValue(), '新年歌回');
  await page.locator('[data-weekly-field="days.0.time1"]').fill('19:30');
  await page.locator('[data-weekly-day="1"] > summary').click();
  await page.locator('[data-weekly-field="days.1.rest"]').check();
  await page.locator('[data-weekly-action="apply-times"]').click();
  await page.getByRole('button', { name: '应用时间', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('[data-weekly-field="days.6.time1"]').value === '19:30');
  assert.equal(await page.locator('[data-weekly-field="days.1.rest"]').isChecked(), true);

  await openGroup(page, '排版与配色');
  await page.locator('[data-weekly-layout="celestial"]').click();
  await page.locator('[data-weekly-panel="appearance"] .weekly-parameter-details > summary').click();
  await page.locator('[data-weekly-number="typography.theme"]').fill('135');
  await openGroup(page, '图片素材');
  await uploadAsset(page, 'portrait', assets.png);
  await page.locator('[data-weekly-number="portrait.outlineWidth"]').fill('12');
  await uploadAsset(page, 'logo', assets.png);
  await uploadAsset(page, 'background', assets.png);
  await chooseImage(page, '主播 Logo');
  const scale = page.locator('[data-weekly-number="logo.scale"]');
  await scale.fill('350');
  assert.equal(await page.locator('[data-weekly-field="logo.scale"]').inputValue(), '350');
  await scale.fill('');
  await scale.press('Tab');
  assert.equal(await scale.inputValue(), '350');
  const x = page.locator('[data-weekly-number="logo.x"]');
  await x.fill('9000');
  await x.press('Tab');
  assert.equal(await x.inputValue(), '1920');
  await page.locator('[data-weekly-reset="logo"]').click();
  assert.equal(await scale.inputValue(), '100');
  for (const [key, value] of [['logo.scale', '350'], ['logo.rotation', '-25'], ['logo.opacity', '55']]) {
    await page.locator(`[data-weekly-number="${key}"]`).fill(value);
  }
  await page.locator('[data-weekly-field="logo.flip"]').check();
  await page.locator('[data-weekly-transform="logo"] .weekly-parameter-details > summary').click();
  await page.locator('[data-weekly-number="logo.brightness"]').fill('125');
  await page.locator('[data-weekly-number="logo.shadow"]').fill('40');
  await chooseImage(page, '背景图片');
  await page.locator('[data-weekly-number="background.x"]').fill('75');
  await page.locator('[data-weekly-number="background.blur"]').fill('8');
  await page.getByRole('button', { name: '图片适配', exact: true }).click();
  await page.getByRole('option', { name: '完整显示（保留留白）', exact: true }).click();
  await saved(page);
  await page.reload();
  await page.locator('[data-weekly-action="export"]:enabled').waitFor();
  assert.equal(await page.locator('[data-weekly-number="logo.scale"]').inputValue(), '350');
  assert.equal(await page.locator('[data-weekly-number="portrait.outlineWidth"]').inputValue(), '12');
  assert.equal(await page.locator('[data-weekly-number="typography.theme"]').inputValue(), '135');
  assert.equal(await page.locator('[data-weekly-field="days.6.time1"]').inputValue(), '19:30');
  await app.evaluate(({ app }) => {
    app.once('browser-window-created', (_event, window) => {
      const execute = window.webContents.executeJavaScript.bind(window.webContents);
      window.webContents.executeJavaScript = async (...args) => {
        const result = await execute(...args);
        if (args[0].startsWith('window.renderWeeklyScheduleExport(')) {
          global.weeklyScheduleTest.appearance = await execute(`(() => {
            const root = document.querySelector('.weekly-schedule-art');
            const logo = root.querySelector('.wsa-logo');
            const background = getComputedStyle(root.querySelector('.wsa-background-image'));
            return { opacity: getComputedStyle(logo).opacity, rotation: logo.style.getPropertyValue('--wsa-asset-rotation'),
              scale: logo.style.getPropertyValue('--wsa-asset-scale'), imageFilter: getComputedStyle(logo).filter,
              outline: getComputedStyle(root.querySelector('.wsa-portrait > img')).filter,
              theme: root.style.getPropertyValue('--wsa-theme-scale'),
              fit: background.objectFit, position: background.objectPosition, filter: background.filter };
          })()`);
        }
        return result;
      };
    });
  });
  await exportPng(app, page);
  const appearance = await app.evaluate(() => global.weeklyScheduleTest.appearance);
  assert.equal(appearance.opacity, '0.55');
  assert.equal(appearance.rotation, '-25deg');
  assert.equal(appearance.scale, '3.5');
  assert.match(appearance.imageFilter, /brightness\(1\.25\)/);
  assert.match(appearance.imageFilter, /drop-shadow/);
  assert.match(appearance.outline, /drop-shadow\(rgb\(255, 255, 255\) 12px 0px 0px\)/);
  assert.equal(appearance.theme, '1.35');
  assert.equal(appearance.fit, 'contain');
  assert.equal(appearance.position, '75% 50%');
  assert.equal(appearance.filter, 'blur(8px)');
  assert.deepEqual(errors, []);
});

test('the first calendar or checkbox click after an inline task rename takes effect', async t => {
  const { app, page } = await fixture(t);
  await app.evaluate(({ ipcMain }) => {
    ipcMain.handle('planner-cloud:get-account', () => ({ owner: 'isolated-planner', accountName: 'test' }));
    ipcMain.handle('planner-cloud:read', () => ({ ok: false, error: 'CLOUD_SYNC_FAILED' }));
  });
  await page.evaluate(async () => {
    const { other } = await import('/js/admin/toolbox-navigation.js');
    other.selectFeatureById('otherDailyTodoFeature');
    (await import('/js/admin/streamer-planner.js')).todo.init();
  });
  await page.locator('#streamerPlanner:not([inert])').waitFor();
  await page.locator('#plannerTaskTitle').fill('original');
  await page.locator('#plannerTaskTitle').press('Enter');
  const edit = page.locator('[data-task-title]').first();
  await edit.fill('renamed');
  const day = page.locator('[data-calendar-date][aria-pressed="false"]:not(.is-outside)').first();
  const date = await day.getAttribute('data-calendar-date');
  await day.click();
  assert.equal(await page.locator(`[data-calendar-date="${date}"]`).getAttribute('aria-pressed'), 'true');
  await edit.fill('completed task');
  await page.locator('[data-task-complete]').first().click();
  await page.locator('[data-task-filter="done"]').click();
  assert.equal(await edit.inputValue(), 'completed task');
  assert.equal(await page.locator('[data-task-complete]').first().isChecked(), true);
});

async function checkScrapbookHours(app, page, directory) {
  await page.locator('[data-weekly-layout="scrapbook"]').click();
  await openGroup(page, '一周安排');
  const field = key => page.locator(`[data-weekly-field="days.0.${key}"]`);
  await field('time1').fill('20:00');
  await field('time2').fill('23:00');
  await field('highlight').check();
  await field('highlightLabel').fill('联动');
  const { filePath } = await exportPng(app, page);
  const before = path.join(directory, 'short-label.png');
  await fs.copyFile(filePath, before);
  await field('highlightLabel').fill('周年纪念·全员特别联动直播');
  await exportPng(app, page);
  const regions = await page.locator('.weekly-schedule-art .wsa-day').first().evaluate(row => {
    const canvas = row.closest('.weekly-schedule-art').getBoundingClientRect();
    const scale = 1920 / canvas.width;
    const badge = row.querySelector('.wsa-event-label').getBoundingClientRect();
    return [...row.querySelectorAll('.wsa-times span')].map(span => {
      const rect = span.getBoundingClientRect();
      if (badge.left < rect.right && badge.right > rect.left && badge.top < rect.bottom && badge.bottom > rect.top) {
        throw new Error(`Label covers ${span.textContent}`);
      }
      return { x: Math.round((rect.left - canvas.left) * scale), y: Math.round((rect.top - canvas.top) * scale),
        width: Math.round(rect.width * scale), height: Math.round(rect.height * scale) };
    });
  });
  assert.equal(regions.length, 2);
  const visible = await app.evaluate(({ nativeImage }, { before, filePath, regions }) => {
    const [short, long] = [before, filePath].map(file => nativeImage.createFromPath(file));
    return regions.every(region => {
      const pixels = long.crop(region).toBitmap();
      return pixels.equals(short.crop(region).toBitmap()) && new Set(pixels).size > 12;
    });
  }, { before, filePath, regions });
  assert.ok(visible, 'scrapbook: glyph pixels in each exported time slot survive the longer label');
}

test('prepare-shutdown waits for a selected image and the weekly IndexedDB transaction before a single acknowledgement', async t => {
  const { app, page, assets } = await fixture(t);
  await app.evaluate(({ ipcMain }) => {
    global.weeklyScheduleTest.playbackWrites = 0;
    ipcMain.handle('playback:save-state', () => {
      ++global.weeklyScheduleTest.playbackWrites;
      return { saved: true };
    });
  });
  let releaseRestore;
  const restoreGate = new Promise(resolve => { releaseRestore = resolve; });
  await page.route('**/api/playback/queue-state?*', async route => {
    await restoreGate;
    await route.fulfill({ json: { ok: true, data: { payload: null } } });
  });
  await page.evaluate(async () => {
    const { createPlaybackController } = await import('/js/playback/controller.js');
    const { flushWeeklySchedule } = await import('/js/admin/weekly-schedule.js');
    window.__PLAYBACK_SNAPSHOT_WRITER__ = { writerId: 'weekly-shutdown-fixture', generation: 1 };
    window.playbackInit = createPlaybackController({
      flushWeeklySchedule() {
        window.startedWeeklyFlush = true;
        return flushWeeklySchedule();
      },
    }).init();
  });
  assert.equal((await app.evaluate(() => global.weeklyScheduleTest.flushRenderer(true))).status, 'ack');

  await page.evaluate(async () => {
    window.startedWeeklyFlush = false;
    const db = await new Promise(resolve => {
      const open = indexedDB.open('lira.weeklySchedule');
      open.onsuccess = () => resolve(open.result);
    });
    const blocker = db.transaction('state', 'readwrite');
    let hold = true;
    function next() {
      if (hold) blocker.objectStore('state').get('current').onsuccess = next;
    }
    next();
    window.releaseWeeklyWrite = () => { hold = false; db.close(); };
    const read = FileReader.prototype.readAsDataURL;
    FileReader.prototype.readAsDataURL = function (file) {
      window.releaseImageRead = () => read.call(this, file);
    };
  });
  const portrait = page.locator('[data-weekly-asset="portrait"]');
  await portrait.setInputFiles(assets.png);
  await page.waitForFunction(() => typeof window.releaseImageRead === 'function');
  await app.evaluate(() => { global.weeklyScheduleTest.finalFlush = global.weeklyScheduleTest.flushRenderer(); });
  try {
    await page.waitForFunction(() => window.startedWeeklyFlush);
  } finally {
    releaseRestore();
  }
  assert.equal(await app.evaluate(() => global.weeklyScheduleTest.acks), 1);
  await page.evaluate(() => {
    const title = document.querySelector('[data-weekly-field="title"]');
    title.value = 'final edit';
    title.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await page.evaluate(() => window.releaseImageRead());
  await page.waitForFunction(() => !document.querySelector('[data-weekly-asset="portrait"]').disabled);
  assert.equal(await app.evaluate(() => global.weeklyScheduleTest.acks), 1);
  await page.evaluate(() => window.releaseWeeklyWrite());
  assert.equal((await app.evaluate(() => global.weeklyScheduleTest.finalFlush)).status, 'ack');
  assert.equal(await app.evaluate(() => global.weeklyScheduleTest.acks), 2);
  await page.evaluate(() => window.playbackInit);
  await saved(page);
  assert.equal(await app.evaluate(() => global.weeklyScheduleTest.playbackWrites), 0);
  await page.reload();
  await page.locator('[data-weekly-action="export"]:enabled').waitFor();
  assert.equal(await page.locator('[data-weekly-field="title"]').inputValue(), 'final edit');
  const restored = await page.locator('[data-weekly-upload-slot="portrait"] img').getAttribute('src');
  assert.equal(restored, 'data:image/png;base64,' + await fs.readFile(assets.png, 'base64'));
});

test('scrapbook and magazine PNGs keep both starting hours visible beside a wrapped event label', { timeout: 90000 }, async t => {
  const { app, page, assets, directory } = await fixture(t);
  await checkScrapbookHours(app, page, directory);
  await openGroup(page, '排版与配色');
  await page.locator('[data-weekly-layout="magazine"]').click();
  await openGroup(page, '一周安排');
  const field = key => page.locator(`[data-weekly-field="days.0.${key}"]`);
  await field('highlight').check();
  await field('highlightLabel').fill('周年纪念·全员特别联动直播');
  await field('theme').fill('周年纪念歌会与嘉宾合唱');
  await field('note').fill('上半场点歌，下半场合唱');
  await field('time1').fill('14:00–16:00');
  await field('time2').fill('20:00–23:00');
  async function checkVisibleHour(key, value) {
    const { filePath } = await exportPng(app, page);
    const before = path.join(directory, `${key}-before.png`);
    await fs.copyFile(filePath, before);
    await field(key).fill(value);
    await exportPng(app, page);
    assert.ok(await app.evaluate(({ nativeImage }, files) => {
      const [a, b] = files.map(file => nativeImage.createFromPath(file).toBitmap());
      return !a.equals(b);
    }, [before, filePath]), `magazine: ${key} must change the exported pixels`);
  }
  await checkVisibleHour('time1', '15:00–16:00');
  await openGroup(page, '图片素材');
  await uploadAsset(page, 'portrait', assets.png);
  await openGroup(page, '一周安排');
  await checkVisibleHour('time2', '21:00–23:00');
});

test('expanded schedule confirmation stays visible and restores editing after cancel, Escape or approval', { timeout: 45000 }, async t => {
  const { page, errors } = await fixture(t);
  await openGroup(page, '一周安排');
  await page.locator('[data-weekly-field="days.0.time1"]').fill('19:30');
  await page.locator('[data-weekly-day="1"] > summary').click();
  const tuesday = page.locator('[data-weekly-field="days.1.time1"]');
  await tuesday.fill('21:00');
  await page.locator('[data-weekly-action="expand"]').click();
  const apply = page.locator('[data-weekly-action="apply-times"]');
  const backdrop = page.locator('.lira-confirm-backdrop');
  async function openConfirmation() {
    await apply.click();
    const dialog = page.getByRole('dialog');
    await dialog.waitFor();
    const unobscured = await dialog.evaluate(node => {
      // Inert elements still paint; include them in hit-testing to catch a covering top-layer surface.
      const inert = [...document.querySelectorAll('[inert]')];
      inert.forEach(element => { element.inert = false; });
      try {
        const rect = node.getBoundingClientRect();
        return node.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
      } finally {
        inert.forEach(element => { element.inert = true; });
      }
    });
    assert.equal(unobscured, true, 'The confirmation must be painted above the editor.');
  }
  for (const dismiss of ['cancel', 'escape']) {
    await openConfirmation();
    if (dismiss === 'cancel') await page.locator('.lira-confirm-cancel').click();
    else await page.keyboard.press('Escape');
    await backdrop.waitFor({ state: 'detached' });
    assert.equal(await tuesday.inputValue(), '21:00');
    assert.equal(await apply.evaluate(node => document.activeElement === node), true);
    assert.equal(await page.locator('#weeklyScheduleEditor').evaluate(node => node.matches(':popover-open')), true);
  }
  await openConfirmation();
  await page.locator('.lira-confirm-confirm').click();
  await backdrop.waitFor({ state: 'detached' });
  assert.equal(await tuesday.inputValue(), '19:30');
  assert.equal(await apply.evaluate(node => document.activeElement === node), true);
  await tuesday.fill('22:00');
  await page.locator('[data-weekly-action="exit-expanded"]').click();
  await saved(page);
  assert.equal(await tuesday.inputValue(), '22:00');
  assert.deepEqual(errors, []);
});

test('direct image gestures use canvas coordinates and autosave independent adjustments after leaving the expanded editor', { timeout: 90000 }, async t => {
  const { page, assets, errors } = await fixture(t);
  await page.locator('[data-weekly-layout="celestial"]').click();
  await openGroup(page, '图片素材');
  await uploadAsset(page, 'portrait', assets.png);
  await uploadAsset(page, 'rank1', assets.png);
  await uploadAsset(page, 'rank2', assets.png);
  await chooseImage(page, '主播立绘');
  await page.locator('[data-weekly-action="expand"]').click();
  const viewport = page.locator('[data-weekly-preview-viewport]');
  const canvas = await viewport.boundingBox();
  const picture = await page.locator('[data-weekly-image="portrait"]').boundingBox();
  const start = { x: picture.x + picture.width * 0.65, y: picture.y + picture.height * 0.65 };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 60, start.y - 30, { steps: 8 });
  await page.mouse.up();
  const x = Number(await page.locator('[data-weekly-number="portrait.x"]').inputValue());
  const y = Number(await page.locator('[data-weekly-number="portrait.y"]').inputValue());
  assert.equal(x, Math.round(60 * 1920 / canvas.width));
  assert.equal(y, Math.round(-30 * 1920 / canvas.width));
  await viewport.focus();
  await page.keyboard.press('Shift+ArrowRight');
  assert.equal(Number(await page.locator('[data-weekly-number="portrait.x"]').inputValue()), x + 10);

  const resize = await page.locator('[data-weekly-handle="scale"]').boundingBox();
  await page.mouse.move(resize.x + 9, resize.y + 9);
  await page.mouse.down();
  await page.mouse.move(resize.x + 50, resize.y + 9, { steps: 8 });
  await page.mouse.up();
  const scale = await page.locator('[data-weekly-number="portrait.scale"]').inputValue();
  assert.ok(Number(scale) > 100);
  const rotate = await page.locator('[data-weekly-handle="rotate"]').boundingBox();
  await page.mouse.move(rotate.x + 9, rotate.y + 9);
  await page.mouse.down();
  await page.mouse.move(rotate.x + 70, rotate.y + 30, { steps: 8 });
  await page.mouse.up();
  const rotation = await page.locator('[data-weekly-number="portrait.rotation"]').inputValue();
  assert.notEqual(Number(rotation), 0);

  await chooseImage(page, '榜一头像');
  await page.locator('[data-weekly-transform="rank1"] .weekly-parameter-details > summary').click();
  await page.locator('[data-weekly-number="rank1.glow"]').fill('65');
  await page.locator('.weekly-upload-details > summary').click();
  await page.locator('[data-weekly-remove-asset="rank2"]').click();
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('[data-weekly-action="expand"]').isVisible(), true);
  await saved(page);
  await page.reload();
  await page.locator('[data-weekly-action="export"]:enabled').waitFor();
  assert.equal(await page.locator('[data-weekly-number="portrait.x"]').inputValue(), String(x + 10));
  assert.equal(await page.locator('[data-weekly-number="portrait.y"]').inputValue(), String(y));
  assert.equal(await page.locator('[data-weekly-number="portrait.scale"]').inputValue(), scale);
  assert.equal(await page.locator('[data-weekly-number="portrait.rotation"]').inputValue(), rotation);
  assert.equal(await page.locator('[data-weekly-number="rank1.glow"]').inputValue(), '65');
  assert.equal(await page.locator('[data-weekly-number="rank2.glow"]').inputValue(), '0');
  assert.deepEqual(errors, []);
});

test('export captures the clicked template while an unfinished save allows further editing', { timeout: 30000 }, async t => {
  const { page } = await fixture(t);
  await page.evaluate(async () => {
    const { createWeeklyScheduleEditor } = await import('/js/admin/weekly-schedule/editor.js');
    const { createWeeklyScheduleTemplate } = await import('/js/admin/weekly-schedule/model.js');
    const previous = document.getElementById('weeklyScheduleEditor');
    const root = previous.cloneNode(true);
    previous.replaceWith(root);
    const template = createWeeklyScheduleTemplate({ id: 'snapshot-check' });
    template.fontId = '"M+ 1p"';
    const state = { version: 1, activeId: template.id, templates: [template] };
    window.weeklySnapshotEditor = await createWeeklyScheduleEditor(root, {
      storage: { load: async () => state, save: () => new Promise(resolve => { window.releaseWeeklySave = resolve; }), close() {} },
      bridge: { async exportPng(value) { window.weeklyExportSnapshot = value; return { ok: true, cancelled: true }; } },
    });
  });
  await page.locator('[data-weekly-field="title"]').fill('点击时的标题');
  await page.locator('[data-weekly-action="export"]').click();
  await page.waitForFunction(() => typeof window.releaseWeeklySave === 'function');
  await page.locator('[data-weekly-field="title"]').fill('下一张图片的标题');
  await page.evaluate(() => window.releaseWeeklySave());
  await page.waitForFunction(() => Boolean(window.weeklyExportSnapshot));
  assert.equal(await page.evaluate(() => window.weeklyExportSnapshot.title), '点击时的标题');
  assert.equal(await page.evaluate(() => window.weeklyExportSnapshot.fontId), '"M+ 1p"');
  assert.equal(await page.locator('[data-weekly-field="title"]').inputValue(), '下一张图片的标题');
  await page.evaluate(() => { window.weeklySnapshotEditor.dispose(); window.releaseWeeklySave(); });
});

test('WebP assets export through the real bridge and rejected SVG replacements preserve the saved icon', { timeout: 90000 }, async t => {
  const { app, page, assets, errors } = await fixture(t);
  await openGroup(page, '图片素材');
  await uploadAsset(page, 'portrait', assets.webp);
  await uploadAsset(page, 'icon', { name: 'good.svg', mimeType: 'image/svg+xml', buffer: Buffer.from(SVG) });
  const original = await page.locator('[data-weekly-upload-slot="icon"] img').getAttribute('src');
  await page.locator('.weekly-upload-details > summary').click();
  await page.evaluate(async () => {
    const { flushWeeklySchedule } = await import('/js/admin/weekly-schedule.js');
    document.addEventListener('change', event => {
      if (event.target.matches('[data-weekly-asset="icon"]')) window.iconFlush = flushWeeklySchedule();
    });
  });
  for (const source of [
    '<svg xmlns="http://www.w3.org/2000/svg"><script>window.svgAttack=1</script></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><use href="https://invalid-weekly-asset.test/icon.svg#shape"/></svg>',
  ]) {
    const input = page.locator('[data-weekly-asset="icon"]');
    await input.setInputFiles({ name: 'unsafe.svg', mimeType: 'image/svg+xml', buffer: Buffer.from(source) });
    await input.locator(':scope:enabled').waitFor();
    await page.locator('[data-weekly-error]:not([hidden])').waitFor();
    assert.equal(await page.evaluate(() => window.iconFlush), false);
    assert.equal(await page.locator('[data-weekly-upload-slot="icon"] img').getAttribute('src'), original);
  }
  assert.equal(await page.evaluate(() => window.svgAttack), undefined);
  await saved(page);
  await page.reload();
  await page.locator('[data-weekly-action="export"]:enabled').waitFor();
  assert.equal(await page.locator('[data-weekly-upload-slot="icon"] img').getAttribute('src'), original);
  await exportPng(app, page);
  assert.deepEqual(errors, []);
});

test('desktop PNG export retains all four canvas corners from 960px and 1920px initial windows', { timeout: 90000 }, async t => {
  const { app, page, errors } = await fixture(t);
  for (const initialWidth of [960, 1920]) {
    try {
      await app.evaluate(({ app }, initialWidth) => {
        app.once('browser-window-created', (_event, window) => {
          const load = window.loadURL.bind(window);
          window.loadURL = async (...args) => {
            await load(...args);
            // Reproduce a display constraining the initial hidden window on any monitor.
            window.setContentSize(initialWidth, initialWidth * 9 / 16);
            await execute('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
          };
          const execute = window.webContents.executeJavaScript.bind(window.webContents);
          window.webContents.executeJavaScript = async (...args) => {
            const result = await execute(...args);
            if (args[0].startsWith('window.renderWeeklyScheduleExport(')) {
              await execute(`new Promise(resolve => {
                const root = document.querySelector('.weekly-schedule-art');
                for (const [x, y] of [[8, 8], [1888, 8], [8, 1048], [1888, 1048]]) {
                  const marker = document.createElement('div');
                  marker.style.cssText = 'position:absolute;width:24px;height:24px;background:#ff00ff;z-index:99999;left:' + x + 'px;top:' + y + 'px';
                  root.append(marker);
                }
                requestAnimationFrame(() => requestAnimationFrame(resolve));
              })`);
            }
            return result;
          };
        });
      }, initialWidth);
      const result = await exportPng(app, page);
      const corners = await app.evaluate(({ nativeImage }, filePath) => {
        const image = nativeImage.createFromPath(filePath);
        const bitmap = image.toBitmap();
        return [[16, 16], [1904, 16], [16, 1064], [1904, 1064]].map(([x, y]) => {
          const offset = (y * 1920 + x) * 4;
          return { x, y, pixel: Array.from(bitmap.subarray(offset, offset + 4)) };
        });
      }, result.filePath);
      for (const { x, y, pixel } of corners) {
        assert.deepEqual(pixel, [255, 0, 255, 255], `Canvas corner at ${x},${y} was lost or rescaled.`);
      }
      assert.deepEqual(errors, []);
    } catch (error) {
      throw new Error(`Initial ${initialWidth}px window: ${error.message}`, { cause: error });
    }
  }
});
