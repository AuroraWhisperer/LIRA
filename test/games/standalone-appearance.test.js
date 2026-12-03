'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { startCanvasOutputFixture, openCanvasDesktop } = require('../helpers/canvas-output-fixture');
const { readAdminFragmentHtml } = require('../helpers/admin-html');
const { useSharedBrowser } = require('../helpers/shared-browser');
const { createWheelSessionService } = require('../../src/games/wheel-session-service');
const { sceneExtraPreviewData } = require('../../public/js/admin/scene-extra-preview-data.js');
const openBrowserSession = useSharedBrowser();

test('desktop game and wheel controls update existing standalone sources through settings snapshots', { timeout: 35000 }, async t => {
  const { sessions } = sceneExtraPreviewData('games');
  let session = sessions['number-bomb'];
  const wheel = createWheelSessionService();
  wheel.configure([{ label: '钢琴', weight: 3 }, { label: '返场', weight: 2 }]);
  const fixture = await startCanvasOutputFixture({ extraContext: { wheel,
    games: { getSession: () => session, getHostState: () => null, listDrawGuessCategories: () => [],
      refreshViewers() {}, listViewers: () => [{ uid: '1', name: '合成观众' }] },
    interactions: { getState: () => ({ session: null }) },
  } });
  const browser = openBrowserSession();
  const errors = [];
  t.after(async () => { wheel.dispose(); await browser.close(); await fixture.close(); assert.deepEqual(errors, []); });
  const desktop = await browser.newPage();
  const canvasUrl = await openCanvasDesktop(desktop, fixture, 'wheel');
  const canvas = await browser.newPage();
  const childConnections = [];
  canvas.on('request', request => {
    if (new URL(request.url()).pathname.startsWith('/api/') && request.frame().parentFrame()) childConnections.push(request.url());
  });
  canvas.on('websocket', socket => childConnections.push(socket.url()));
  assert.equal((await fetch(canvasUrl)).status, 200);
  await canvas.goto(canvasUrl);
  const labels = canvas.frameLocator('.scene-editor-item[data-component="wheel"] iframe').locator('.wheel-label');
  await labels.first().waitFor();
  assert.deepEqual(await labels.allTextContents(), ['钢琴', '返场']);
  assert.deepEqual(childConnections, []);
  await canvas.close();
  await desktop.evaluate(async ({ html, settings }) => {
    window.previewHandle.close();
    document.body.innerHTML = html;
    document.getElementById('otherGamesFeature').hidden = false;
    const { receiveComponentSettings } = await import('/js/admin/component-settings-sync.js');
    receiveComponentSettings(settings);
    const { initGames } = await import('/js/admin/games.js');
    initGames({});
  }, { html: readAdminFragmentHtml('pages/admin/toolbox/games.html'), settings: fixture.runtime.settings });
  const game = await browser.newPage({ viewport: { width: 800, height: 360 } });
  const dial = await browser.newPage();
  let reads = 0;
  for (const [page, path] of [[game, '/games'], [dial, '/wheel']]) {
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => { if (['/api/games/session', '/api/wheel'].includes(new URL(request.url()).pathname)) reads++; });
    const url = fixture.origin + path;
    assert.equal((await fetch(url)).status, 200);
    await page.goto(url);
  }
  await game.locator('#bombNumbers button').last().waitFor();
  await dial.locator('.wheel-label').first().waitFor();
  const initialReads = reads;
  assert.equal(initialReads, 2, 'each standalone source reads its business snapshot once on startup');
  const control = (type, key) => desktop.locator(`[data-games-appearance="${type}"] [data-component-parameter="${key}"]`);
  assert.equal(await control('games', 'showTitle').isChecked(), false);
  assert.equal(await game.locator('.bomb-title').isHidden(), true);
  assert.equal(await control('games', 'showDanmaku').isChecked(), true);
  assert.equal(await control('wheel', 'textColor').inputValue(), '#ffffff');
  assert.equal(await control('wheel', 'showResult').isChecked(), true);
  assert.equal(await dial.locator('.wheel-label').first().evaluate(node => getComputedStyle(node).fill), 'rgb(255, 255, 255)');
  await control('games', 'opacity').fill('0.75');
  await control('games', 'opacity').press('Tab');
  await game.waitForFunction(() => getComputedStyle(document.body).opacity === '0.75');
  assert.equal(fixture.runtime.settings.gameShowTitle, 'null', 'editing opacity preserves an unset title');
  const oldScene = fixture.service.create({ title: '已有标题的游戏', canvas: { width: 800, height: 360 } });
  const { id } = oldScene.document;
  const item = { id: crypto.randomUUID(), type: 'games', name: '数字炸弹', x: 0, y: 0, width: 800, height: 360,
    visible: true, locked: false, appearance: { mode: 'independent', config: { game: 'number-bomb', showTitle: true } } };
  const stored = fixture.service.save({ id, expectedRevision: oldScene.revision, document: { ...oldScene.document, items: [item] } });
  fixture.service.publish({ id, expectedRevision: stored.revision });
  const source = fixture.service.getSource(id);
  const oldUrl = `${fixture.origin}/scene?id=${id}#token=${source.token}`;
  assert.equal((await fetch(oldUrl)).status, 200);
  const oldOutput = await browser.newPage();
  await oldOutput.goto(oldUrl);
  await oldOutput.frameLocator('.scene-version:not(.is-staging) iframe').locator('.bomb-title').waitFor();
  await oldOutput.close();
  await control('games', 'showTitle').check();
  await game.locator('.bomb-title').waitFor();
  async function boardFits(selector) {
    return game.locator(selector).last().evaluate(cell => cell.getBoundingClientRect().bottom <= innerHeight);
  }
  assert.ok(await boardFits('#bombNumbers button'), 'all 100 numbers fit with the title');
  await game.setViewportSize({ width: 600, height: 600 });
  session = sessions.gomoku;
  fixture.broadcast({ type: 'game:update', session });
  await game.locator('.gomoku-title').waitFor();
  assert.ok(await boardFits('#gomokuBoard button'), 'the last gomoku row fits with the title');
  await game.setViewportSize({ width: 1280, height: 720 });
  session = sessions['draw-guess'];
  fixture.broadcast({ type: 'game:update', session });
  await game.locator('.draw-danmaku-panel').waitFor();
  await control('games', 'showDanmaku').uncheck();
  await game.locator('.draw-danmaku-panel').waitFor({ state: 'hidden' });
  session.danmaku.push({ id: 'hidden-chat', name: '合成观众', message: '这一局猜水晶球' });
  session.eventRevision++;
  fixture.broadcast({ type: 'game:update', session });
  await control('games', 'showDanmaku').check();
  await game.locator('#drawDanmakuFeed').getByText('这一局猜水晶球', { exact: true }).waitFor();
  await control('wheel', 'textColor').fill('#27aacc');
  await control('wheel', 'labelFontSize').fill('28');
  await control('wheel', 'labelFontSize').press('Tab');
  await control('wheel', 'showResult').uncheck();
  await dial.waitForFunction(() => document.getElementById('wheelMessage').hidden
    && document.querySelector('.wheel-label').style.fontSize === '28px'
    && getComputedStyle(document.querySelector('.wheel-label')).fill === 'rgb(39, 170, 204)');
  await dial.locator('#wheelCenterButton').click();
  await dial.waitForFunction(() => document.getElementById('wheelCenterButton').getAttribute('aria-busy') === 'true');
  await control('wheel', 'opacity').fill('0');
  await control('wheel', 'opacity').press('Tab');
  await dial.waitForFunction(() => getComputedStyle(document.body).opacity === '0');
  await control('games', 'opacity').fill('0');
  await control('games', 'opacity').press('Tab');
  await game.waitForFunction(() => getComputedStyle(document.body).opacity === '0');
  assert.equal(reads, initialReads, 'appearance updates use existing sockets without reloading sessions');
});
