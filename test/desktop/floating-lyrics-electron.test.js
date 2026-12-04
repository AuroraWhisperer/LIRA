'use strict';

const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const path = require('node:path');
const test = require('node:test');
const { promisify } = require('node:util');
const { launchElectron } = require('../helpers/shared-electron');
const { createScratchDirectory, removeScratchDirectory } = require('../helpers/scratch-directory');

const windows = { skip: process.platform !== 'win32', timeout: 45000 };
const closed = { open: false, locked: false };

async function mousePassesThrough(window) {
  const handle = await window.evaluate(win => win.getNativeWindowHandle().readBigUInt64LE().toString());
  const script = `Add-Type -Namespace Lyrics -Name TestWindow -MemberDefinition '
    [DllImport("user32.dll", EntryPoint="GetWindowLongW")] public static extern int GetStyle(IntPtr hwnd, int index);'
    [bool]([Lyrics.TestWindow]::GetStyle([IntPtr]${handle}L, -20) -band 0x20)`;
  const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
    { windowsHide: true, timeout: 10000 });
  return stdout.trim() === 'True'; // WS_EX_TRANSPARENT on the actual lyric HWND.
}

async function fixture(t, args = []) {
  const directory = createScratchDirectory('floating-lyrics-');
  const app = await launchElectron({ args: [path.resolve(__dirname, '../fixtures/floating-lyrics.cjs'), directory, ...args] });
  t.after(async () => {
    try { await app.close(); } finally { removeScratchDirectory(directory); }
  });
  const page = await app.firstWindow();
  await page.waitForURL('**/admin');
  return { app, page };
}

test('one native lyric window receives the ready snapshot, bounds, and click-through transitions', windows, async t => {
  const { app, page } = await fixture(t);
  const opened = app.waitForEvent('window');
  const statuses = await page.evaluate(async () => {
    window.statuses = [];
    window.unsubscribe = floatingLyrics.onStatus(status => {
      window.statuses.push(status);
      if (window.statuses.length === 1) floatingLyrics.publish('appearance', { layout: 'single' });
    });
    return Promise.all([floatingLyrics.open(), floatingLyrics.open()]);
  });
  assert.ok(statuses.every(value => value.open && !value.locked));
  const view = await opened;
  await page.waitForFunction(() => window.statuses.length > 0);
  assert.equal(await page.evaluate(() => window.statuses.length), 1);
  assert.equal(app.windows().length, 2);
  await view.waitForFunction(() => document.body.dataset.layout === 'single');
  assert.deepEqual(await view.evaluate(() => Object.keys(floatingLyricView)), ['onUpdate']);
  assert.equal(await view.evaluate(() => typeof window.floatingLyrics === 'undefined'
    && typeof window.liraLicense === 'undefined' && typeof window.require === 'undefined'), true);
  const native = await app.browserWindow(view);
  const initial = await native.evaluate(win => win.isVisible() && win.isMovable() && win.isAlwaysOnTop()
    && !win.getParentWindow() && !win.webContents.session.isPersistent());
  assert.equal(initial, true);
  await view.evaluate(() => { window.updates = []; floatingLyricView.onUpdate(value => window.updates.push(value)); });
  await page.evaluate(() => {
    floatingLyrics.publish('appearance', { width: 80, layout: 'single', fontSize: 24, showTranslation: false, alwaysOnTop: false });
    floatingLyrics.publish('state', { marker: 'state' });
    floatingLyrics.publish('timeline', { marker: 'timeline' });
  });
  await view.waitForFunction(() => window.updates.some(update => update.value?.marker === 'timeline'));
  assert.equal(await view.evaluate(() => window.updates.some(update => update.kind === 'state' && update.value.marker === 'state')), true);
  assert.equal(await native.evaluate(win => win.getBounds().width), 480);
  assert.equal(await native.evaluate(win => win.isAlwaysOnTop()), false);
  await page.evaluate(() => floatingLyrics.publish('appearance', { width: 1e9, fontSize: 1e9, alwaysOnTop: 'yes' }));
  await view.waitForFunction(() => window.updates.filter(update => update.kind === 'appearance').length === 2);
  const { bounds, area, top } = await app.evaluate(({ BrowserWindow, screen }) => {
    const win = BrowserWindow.getAllWindows().find(win => win !== global.lyricFixture.owner);
    const bounds = win.getBounds();
    return { bounds, area: screen.getDisplayMatching(bounds).workArea, top: win.isAlwaysOnTop() };
  });
  assert.equal(bounds.width, Math.min(1600, area.width));
  assert.ok(bounds.height <= 300 && bounds.x >= area.x && bounds.y >= area.y);
  assert.ok(bounds.x + bounds.width <= area.x + area.width && bounds.y + bounds.height <= area.y + area.height);
  assert.equal(top, false);
  await page.evaluate(() => floatingLyrics.publish('appearance', { orientation: 'vertical', height: 1e9, layout: 'single' }));
  await view.waitForFunction(() => document.body.dataset.orientation === 'vertical');
  const vertical = await native.evaluate(win => win.getBounds());
  assert.equal(vertical.height, Math.min(1600, area.height));
  assert.ok(vertical.width < vertical.height && vertical.y >= area.y && vertical.y + vertical.height <= area.y + area.height);
  await page.evaluate(() => floatingLyrics.publish('appearance', {
    orientation: 'vertical', height: 1600, layout: 'single', coverTaskbar: true, alwaysOnTop: true,
  }));
  await view.waitForFunction(() => window.updates.at(-1)?.value?.coverTaskbar === true);
  const covered = await app.evaluate(({ BrowserWindow, screen }) => {
    const win = BrowserWindow.getAllWindows().find(win => win !== global.lyricFixture.owner);
    return { bounds: win.getBounds(), display: screen.getDisplayMatching(win.getBounds()).bounds, top: win.isAlwaysOnTop() };
  });
  assert.equal(covered.bounds.height, Math.min(1600, covered.display.height));
  assert.equal(covered.top, true);
  await page.evaluate(() => floatingLyrics.publish('appearance', {
    orientation: 'vertical', height: 1600, layout: 'single', coverTaskbar: false, alwaysOnTop: false,
  }));
  await view.waitForFunction(() => window.updates.at(-1)?.value?.coverTaskbar === false);
  assert.equal((await native.evaluate(win => win.getBounds())).height, vertical.height);
  assert.equal(await native.evaluate(win => win.isAlwaysOnTop()), false);
  await page.evaluate(() => floatingLyrics.setLocked(true));
  await page.waitForFunction(() => window.statuses.at(-1).locked);
  assert.equal(await mousePassesThrough(native), true);
  assert.equal((await page.evaluate(() => floatingLyrics.setLocked(false))).locked, false);
  assert.equal(await mousePassesThrough(native), false);
  await page.evaluate(() => window.unsubscribe());
  const ending = view.waitForEvent('close');
  assert.deepEqual(await page.evaluate(() => floatingLyrics.close()), closed);
  await ending;
  assert.deepEqual(await page.evaluate(() => floatingLyrics.getStatus()), closed);
  assert.equal(await page.evaluate(() => window.statuses.length), 3);
  assert.equal((await page.evaluate(() => floatingLyrics.open())).open, true);
  assert.deepEqual(await page.evaluate(() => floatingLyrics.close()), closed);
});

test('large auxiliary text and spaced lyrics fit independently in both native directions', windows, async t => {
  const { app, page } = await fixture(t);
  const opened = app.waitForEvent('window');
  await page.evaluate(() => floatingLyrics.open());
  const view = await opened;
  await page.evaluate(() => {
    const track = { trackTitle: '测试曲目', artists: ['测试歌手'], status: 'ready' };
    floatingLyrics.publish('timeline', { ...track, lines: [
      { startMs: 0, text: '波の音を聴いて', roma: 'nami no oto wo kiite', translation: '听着海浪的声音' },
      { startMs: 5000, text: '下一句没有音译', translation: 'The next line' },
    ] });
    floatingLyrics.publish('state', { ...track, generation: 1, sequence: 1, currentMs: 1000, playing: false });
  });
  for (const orientation of ['horizontal', 'vertical']) {
    await page.evaluate(orientation => floatingLyrics.publish('appearance', {
      orientation, width: 480, height: 320, showRoma: true, showTranslation: true,
      fontSize: 48, translationScale: 1, lineGap: 60, letterSpacing: 0.5,
      strokeWidth: 5, shadowBlur: 30, shadowOffsetX: -20, shadowOffsetY: 20,
    }), orientation);
    await view.waitForFunction(orientation => document.body.dataset.orientation === orientation
      && document.body.dataset.roma === 'true', orientation);
    await view.locator('.roma > span').first().waitFor({ state: 'visible' });
    // Native resizing and ResizeObserver fitting finish after the appearance IPC.
    await view.waitForFunction(() => {
      const lane = document.querySelector('.lane');
      const bounds = lane.getBoundingClientRect();
      return ['.phrase', '.roma > span', '.translation > span'].every(selector => {
        const rect = lane.querySelector(selector).getBoundingClientRect();
        return rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1
          && rect.top >= bounds.top - 1 && rect.bottom <= bounds.bottom + 1;
      });
    });
    assert.equal(await view.locator('.roma').nth(1).isVisible(), false, 'no romanization is invented for missing source data');
  }
  await page.evaluate(() => floatingLyrics.publish('appearance', { showRoma: true, showTranslation: false }));
  await view.locator('.translation').first().waitFor({ state: 'hidden' });
  assert.equal(await view.locator('.roma').first().isVisible(), true);
  await page.evaluate(() => floatingLyrics.publish('appearance', { showRoma: false, showTranslation: true }));
  await view.locator('.roma').first().waitFor({ state: 'hidden' });
  assert.equal(await view.locator('.translation').first().isVisible(), true);
});

test('the empty hit surface moves the window and a corner scales its contents about the opposite corner', windows, async t => {
  const { app, page } = await fixture(t, ['--force-device-scale-factor=1.25']);
  const opened = app.waitForEvent('window');
  await page.evaluate(() => floatingLyrics.open());
  const view = await opened;
  const native = await app.browserWindow(view);
  await page.evaluate(() => {
    window.scales = [];
    floatingLyrics.onScaleChanged(value => window.scales.push(value));
    floatingLyrics.publish('appearance', { width: 640 });
  });
  await view.waitForFunction(() => innerWidth === 640);
  const bounds = () => native.evaluate(win => win.getBounds());
  const textWidth = () => view.locator('.notice').evaluate(node => {
    const range = document.createRange();
    range.selectNodeContents(node);
    return range.getBoundingClientRect().width;
  });
  const start = await bounds();
  const text = await textWidth();
  await view.mouse.move(56, 32);
  await view.mouse.down();
  for (let step = 0; step < 21; step++) {
    const current = await bounds();
    const offset = step % 2 ? { x: 56, y: 32 } : { x: 80, y: 20 };
    await view.mouse.move(start.x + offset.x - current.x, start.y + offset.y - current.y);
    const dragging = await bounds();
    assert.ok(Math.abs(dragging.width - start.width) <= 1 && Math.abs(dragging.height - start.height) <= 1,
      `Moving must preserve size before release: ${start.width}x${start.height} -> ${dragging.width}x${dragging.height}`);
  }
  await view.mouse.up();
  const moved = await bounds();
  assert.ok(Math.abs(moved.x - start.x - 24) <= 1 && Math.abs(moved.y - start.y + 12) <= 1);
  await view.mouse.move(6, 6);
  await view.mouse.down();
  await view.mouse.move(134, 6 + Math.round(moved.height * .2));
  await view.waitForFunction(() => innerWidth < 530);
  assert.equal(await page.evaluate(() => window.scales.length), 0);
  await view.mouse.up();
  await page.waitForFunction(() => window.scales.length === 1);
  const resized = await bounds();
  assert.ok(Math.abs(resized.x + resized.width - moved.x - moved.width) <= 1);
  assert.ok(Math.abs(resized.y + resized.height - moved.y - moved.height) <= 1);
  assert.ok(Math.abs(await textWidth() / text - resized.width / moved.width) < .03);
  assert.ok(Math.abs(await page.evaluate(() => window.scales[0]) - 80) <= 1);
});

test('the lyric view loads only public font resources and rejects misrouted IPC', windows, async t => {
  const { app, page } = await fixture(t);
  const opened = app.waitForEvent('window');
  await page.evaluate(() => floatingLyrics.open());
  const view = await opened;
  await view.waitForFunction(() => [...document.fonts].some(face => face.family === 'Fixture'));
  const origin = new URL(page.url()).origin;
  assert.equal(await view.evaluate(async origin => {
    const faces = await document.fonts.load('18px Fixture');
    const unrelated = new FontFace('Unrelated', `url(${origin}/private)`);
    const denied = await unrelated.load().then(() => false, () => true);
    return denied && faces.some(face => face.status === 'loaded');
  }, origin), true);
  const requests = await app.evaluate(() => global.lyricFixture.requests);
  for (const resource of ['/css/shared/display-fonts.css', '/font-library/quicksand']) {
    assert.deepEqual(requests.filter(request => request.path === resource), [{ path: resource, credential: false }]);
  }
  assert.ok(!requests.some(request => request.path === '/private' || request.path === '/font-library/status'));
  await view.evaluate(() => { window.received = []; floatingLyricView.onUpdate(update => window.received.push(update)); });
  await app.evaluate(({ ipcMain, BrowserWindow }) => {
    const owner = global.lyricFixture.owner.webContents;
    const view = BrowserWindow.getAllWindows().find(win => win.webContents !== owner).webContents;
    const fromAdmin = { sender: owner, senderFrame: owner.mainFrame };
    const fromView = { sender: view, senderFrame: view.mainFrame };
    const fromSubframe = { sender: owner, senderFrame: owner.mainFrame.frames[0] };
    for (const source of [fromView, fromSubframe]) ipcMain.emit('floating-lyrics:publish', source, 'state', { invalid: true });
    ipcMain.emit('floating-lyrics:publish', fromAdmin, 'status', { invalid: true });
  });
  await page.evaluate(() => floatingLyrics.publish('state', { marker: 'end' }));
  await view.waitForFunction(() => window.received.some(update => update.value?.marker === 'end'));
  assert.ok(!await view.evaluate(() => window.received.some(update => update.value?.invalid)));
  assert.deepEqual(await page.evaluate(() => floatingLyrics.getStatus()), { open: true, locked: false });
  await assert.rejects(page.evaluate(() => floatingLyrics.setLocked('true')), /IPC_ARGUMENTS_INVALID/);
});

test('a crashed lyric renderer sends its owner one closed status and can be reopened', windows, async t => {
  const { app, page } = await fixture(t);
  const opened = app.waitForEvent('window');
  await page.evaluate(() => {
    window.statuses = [];
    floatingLyrics.onStatus(status => window.statuses.push(status));
    return floatingLyrics.open();
  });
  const native = await app.browserWindow(await opened);
  await native.evaluate(win => win.webContents.forcefullyCrashRenderer());
  await page.waitForFunction(() => window.statuses.at(-1)?.open === false);
  assert.deepEqual(await page.evaluate(() => window.statuses.filter(status => !status.open)), [closed]);
  assert.deepEqual(await page.evaluate(() => floatingLyrics.getStatus()), closed);
  assert.equal((await page.evaluate(() => floatingLyrics.open())).open, true);
});

test('owner reload, logout, replacement authorization and close retire the lyric window', windows, async t => {
  const { app, page } = await fixture(t);
  const [opening, closing] = await page.evaluate(() => Promise.all([floatingLyrics.open(), floatingLyrics.close()]));
  assert.deepEqual(opening, closed);
  assert.deepEqual(closing, closed);

  async function retire(action) {
    const opened = app.waitForEvent('window');
    await page.evaluate(() => floatingLyrics.open());
    const view = await opened;
    const ended = view.waitForEvent('close');
    await action();
    await ended;
  }
  await retire(async () => {
    await page.evaluate(() => { location.hash = 'music'; });
    assert.equal((await page.evaluate(() => floatingLyrics.getStatus())).open, true);
    await page.reload();
  });
  await retire(() => app.evaluate(() => global.lyricFixture.changeOwner(null)));
  await assert.rejects(page.evaluate(() => floatingLyrics.open()), /LICENSE_NOT_AUTHORIZED/);
  await app.evaluate(() => global.lyricFixture.changeOwner({ streamerId: 2, generation: 1 }));
  await retire(() => app.evaluate(() => global.lyricFixture.changeOwner({ streamerId: 2, generation: 2 })));
  await retire(() => page.goto(new URL('/license', page.url()).href));
  await assert.rejects(page.evaluate(() => floatingLyrics.open()), /IPC_SOURCE_INVALID/);
  await page.goto(new URL('/admin', page.url()).href);
  await retire(() => app.evaluate(() => global.lyricFixture.owner.close()));
});
