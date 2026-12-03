'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createInteractionClient } = require('../../public/js/shared/interaction-client.js');
const { createInteractionSessionService } = require('../../src/games/interaction-session-service');
const { readAdminFragmentHtml } = require('../helpers/admin-html');
const { startComponentPreviewServer } = require('../helpers/component-preview-server');
const { startCanvasOutputFixture, openCanvasDesktop } = require('../helpers/canvas-output-fixture');
const { useSharedBrowser } = require('../helpers/shared-browser');
const { loadModuleExports } = require('../helpers/frontend-modules');

const openBrowserSession = useSharedBrowser();

async function interactionPreviewFixture(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const window = new EventTarget();
  const reads = [];
  const [{ subscribeInteractionPreview }, { eventBus }] = await loadModuleExports([
    path.resolve(__dirname, '../../public/js/admin/interaction-canvas-data.js'),
    path.resolve(__dirname, '../../public/js/shared/event-bus.js'),
  ], { window, AbortController, setTimeout, clearTimeout, fetch(_url, { signal }) {
    const pending = Promise.withResolvers();
    reads.push({ ...pending, signal });
    return pending.promise;
  } });
  const state = (revision, average) => ({ runtimeId: 'preview-runtime', revision,
    session: { sessionId: 'rating', kind: 'rating', phase: 'finished', average, participants: 2 } });
  return { reads, state, eventBus, subscribeInteractionPreview,
    update: value => window.dispatchEvent(new CustomEvent('app:interaction-update', { detail: value })),
    async reply(index, status, data) {
      assert.ok(reads[index], `expected interaction read ${index + 1}`);
      reads[index].resolve({ status, ok: status === 200, json: async () => ({ ok: status === 200, data }) });
      await new Promise(setImmediate);
    },
    async advance(ms = 10000) { t.mock.timers.tick(ms); await new Promise(setImmediate); },
  };
}

test('interaction preview retries a temporary read without another event and stops after recovery', async t => {
  const f = await interactionPreviewFixture(t);
  let current;
  const stop = f.subscribeInteractionPreview(value => { current = value; });
  t.after(stop);
  await f.reply(0, 503);
  await f.advance();
  assert.equal(f.reads.length, 2);
  await f.reply(1, 200, f.state(1, 7.5));
  assert.equal(current.session.average, 7.5);
  await f.advance();
  assert.equal(f.reads.length, 2);
});

test('interaction preview bounds transient retries and waits for a new connection after a source error', async t => {
  const f = await interactionPreviewFixture(t);
  const stop = f.subscribeInteractionPreview(() => {});
  t.after(stop);
  for (const [index, status] of [503, 408, 429].entries()) {
    await f.reply(index, status);
    if (index < 2) {
      f.update(f.state(index + 1, 8));
      assert.equal(f.reads.length, index + 1, 'socket events cannot bypass retry backoff');
    }
    await f.advance();
  }
  assert.equal(f.reads.length, 3);
  f.update(f.state(3, 8));
  assert.equal(f.reads.length, 4, 'a later business update still reconciles the missing baseline');
  await f.reply(3, 409);
  f.update(f.state(4, 8));
  await f.advance();
  assert.equal(f.reads.length, 4, 'a business event cannot retry the rejected source');
  f.eventBus.emit('ws:connected');
  assert.equal(f.reads.length, 5);
  stop();
  await f.advance();
  assert.equal(f.reads[4].signal.aborted, true);
  assert.equal(f.reads.length, 5);
});

test('interaction preview cancels old retry work and preserves a newer socket result during resubscription', async t => {
  const f = await interactionPreviewFixture(t);
  const stopOld = f.subscribeInteractionPreview(() => {});
  f.reads[0].reject(new TypeError('Network unavailable'));
  await new Promise(setImmediate);
  stopOld();
  let current;
  const stop = f.subscribeInteractionPreview(value => { current = value; });
  t.after(stop);
  await f.advance();
  assert.equal(f.reads.length, 2, 'the stopped subscription cannot issue its retry');
  f.eventBus.emit('ws:connected');
  assert.equal(f.reads[1].signal.aborted, true);
  await f.reply(1, 200, f.state(99, 1));
  f.update(f.state(2, 9));
  await f.reply(2, 200, f.state(1, 7.5));
  assert.equal(current.session.average, 9, 'late HTTP cannot replace the newer socket revision');
  await f.advance();
  assert.equal(f.reads.length, 3);
});

test('HTTP/WS revisions preserve newest result and clear across session changes', async () => {
  const pending = [];
  const states = [];
  const hosts = [];
  const client = createInteractionClient({
    onState(state, host) { states.push(state); if (host) hosts.push(host); },
    fetchState: () => new Promise((resolve) => pending.push(resolve)),
  });
  const initial = client.load(true);
  client.receive({ runtimeId: 'one', revision: 2, session: { sessionId: 'new' } });
  client.receive({ runtimeId: 'one', revision: 1, session: { sessionId: 'old' } });
  pending.shift()({ runtimeId: 'one', revision: 1, session: { sessionId: 'old' } });
  await initial;
  assert.equal(states.at(-1).session.sessionId, 'new');
  assert.equal(states.length, 1);
  assert.equal(hosts.length, 0, 'a queued newer public state cannot acquire older host fields');
  client.receive({ runtimeId: 'one', revision: 3, session: null });
  client.receive({ runtimeId: 'one', revision: 2, session: { sessionId: 'new' } });
  assert.equal(states.at(-1).session, null);
  const old = client.load();
  client.reset();
  const fresh = client.load();
  pending.pop()({ runtimeId: 'two', revision: 0, session: null });
  await fresh;
  pending.shift()({ runtimeId: 'one', revision: 99, session: { sessionId: 'old' } });
  await old;
  client.receive({ runtimeId: 'one', revision: 100, session: { sessionId: 'old' } });
  assert.equal(states.at(-1).runtimeId, 'two');
  assert.equal(states.at(-1).session, null);
});

async function hostPage(t) {
  const fixture = await startComponentPreviewServer({ parentHtml: '<!doctype html><html><body><main id="liveComponentsPage" class="active">'
    + readAdminFragmentHtml('pages/admin/live-components/interactions.html') + '</main></body></html>' });
  const browser = openBrowserSession();
  t.after(async () => { await browser.close(); await fixture.close(); });
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const url = `${fixture.origin}/preview-test-host`;
  assert.equal((await fetch(url)).status, 200);
  return { page, url };
}

test('a rating layer edits shared score colors and publishes them with the real rating', async t => {
  let session = { sessionId: 'song-rating', kind: 'rating', phase: 'finished', average: 7.25, participants: 4 };
  const fixture = await startCanvasOutputFixture({ notifications: true, extraContext: {
    interactions: { getState: () => ({ runtimeId: 'live', revision: session ? 1 : 2, session }) },
  } });
  fixture.runtime.settings.interactionTrackColor = '#12345680';
  const browser = openBrowserSession();
  t.after(async () => { await browser.close(); await fixture.close(); });
  const desktop = await browser.newPage();
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const url = await openCanvasDesktop(desktop, fixture);
  assert.equal((await fetch(url)).status, 200);
  await page.goto(url);
  await page.getByRole('button', { name: '添加组件', exact: true }).click();
  await page.locator('[data-category="interactions-rating"]').click();
  await page.locator('[data-picker-style="rating"]').click();
  const editorScore = page.frameLocator('.scene-editor-item.is-selected iframe').locator('#interactionAverage');
  await editorScore.waitFor();
  assert.equal(await editorScore.textContent(), '7.25');
  const bar = page.locator('[data-component-parameter="interactionBarColor"]');
  const track = page.locator('[data-component-parameter="interactionTrackColor"]');
  await track.waitFor();
  await page.waitForFunction(() => document.querySelector('[data-component-parameter="interactionTrackColor"]').value === '#12345680');
  await bar.click();
  const saved = page.waitForResponse(response => new URL(response.url()).pathname === '/api/component-preview/appearance'
    && response.request().postDataJSON()?.patch?.interactionBarColor === '#456789');
  await page.getByRole('textbox', { name: '十六进制颜色' }).fill('#456789');
  assert.equal((await saved).status(), 200);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '保存并应用', exact: true }).click();
  await page.locator('.preview-canvas-status').filter({ hasText: '已保存并应用' }).waitFor();
  const scene = fixture.service.list()[0];
  assert.equal(scene.document.items[0].appearance.config.kind, 'rating');
  const source = fixture.service.getSource(scene.document.id);
  const output = `${fixture.origin}/scene?id=${source.id}#token=${source.token}`;
  assert.equal((await fetch(output)).status, 200);
  await page.goto(output);
  const rating = page.frameLocator('.scene-version:not(.is-staging) iframe');
  await rating.getByText('7.25', { exact: true }).waitFor();
  assert.equal(await rating.locator('#interactionScore').evaluate(node => getComputedStyle(node).backgroundColor),
    'rgb(69, 103, 137)');
  assert.equal(fixture.runtime.settings.interactionTrackColor, '#12345680');
  session = null;
  fixture.notify({ types: ['interactions'] });
  await rating.locator('#interactionStage').waitFor({ state: 'hidden' });
  assert.equal(await rating.locator('#interactionPreviewNotice').isHidden(), true);
});

test('visible canvas layers follow host voting, reveal and clear over the desktop socket', { timeout: 35000 }, async t => {
  const source = { ready: true, accountUid: '1', roomId: '2', ownerUid: '3', connectionKey: 'local' };
  let accept, reads = 0;
  const interactions = createInteractionSessionService({
    getSourceState: () => source,
    subscribe(listener) { accept = listener; return () => { accept = null; }; },
    broadcast(event) {
      const session = event.state.session;
      if (session) {
        session.rawParticipants = [{ uid: 'private-viewer' }];
        if (session.kind === 'rating' && session.phase === 'collecting') Object.assign(session, { average: 9.9, participants: 99 });
      }
      fixture.broadcast(event);
    },
  });
  const vote = (uid, message) => accept({ ...source, source: 'danmaku', receivedAt: performance.now(), uid, message });
  const fixture = await startCanvasOutputFixture({ extraContext: {
    interactions: { ...interactions, getState() { reads++; return interactions.getState(); } },
    songs: { list: () => [] },
  } });
  const browser = openBrowserSession();
  t.after(async () => { interactions.dispose(); await browser.close(); await fixture.close(); });
  const desktop = await browser.newPage();
  const editor = await browser.newPage();
  editor.setDefaultTimeout(5000);
  const url = await openCanvasDesktop(desktop, fixture);
  await desktop.evaluate(async ({ html, token }) => {
    document.body.innerHTML = `<main id="liveComponentsPage" class="active">${html}</main>`;
    document.getElementById('livePollFeature').hidden = false;
    const { stateService } = await import('/js/admin/state.js');
    const { eventBus, Events } = await import('/js/shared/event-bus.js');
    const connected = new Promise(resolve => eventBus.once(Events.STATE_LOADED, resolve));
    window.__API_TOKEN__ = token;
    stateService.connectSocket();
    await connected;
    (await import('/js/admin/interactions.js')).initInteractions();
  }, { html: readAdminFragmentHtml('pages/admin/live-components/interactions.html'), token: fixture.token });
  let collectingRating;
  desktop.on('request', request => {
    if (request.method() !== 'POST' || new URL(request.url()).pathname !== '/api/component-preview') return;
    const command = request.postDataJSON();
    for (const entry of command.entries || [command]) {
      const display = entry.display?.previewData?.interactions;
      if (display?.session?.kind === 'rating' && display.session.phase === 'collecting') collectingRating = display;
    }
  });
  assert.equal((await fetch(url)).status, 200);
  await editor.goto(url);
  assert.equal(reads, 0);
  for (const kind of ['poll', 'rating']) {
    await editor.getByRole('button', { name: '添加组件', exact: true }).click();
    await editor.locator(`[data-category="interactions-${kind}"]`).click();
    await editor.locator(`[data-picker-style="${kind}"]`).click();
  }
  const frames = editor.locator('.scene-editor-item[data-component="interactions"] iframe');
  const poll = frames.first().contentFrame(), rating = frames.last().contentFrame();
  await rating.getByText('暂无评分场次').waitFor();
  await desktop.locator('#pollStart').click();
  await poll.getByText('0 人参与').waitFor();
  assert.equal(await poll.getByText('0 票', { exact: true }).count(), 2);
  vote('5', '1'); vote('6', '2'); vote('7', '1');
  await poll.getByText('66.7%').waitFor();
  await desktop.locator('#interactionFinish').click();
  await poll.getByText('投票已结束').waitFor();
  assert.equal(await poll.getByText('2 票', { exact: true }).isVisible(), true);
  await desktop.locator('#interactionClear').click();
  await poll.getByText('暂无投票场次').waitFor();
  await desktop.evaluate(() => {
    document.getElementById('livePollFeature').hidden = true;
    document.getElementById('liveRatingFeature').hidden = false;
  });
  await desktop.locator('#ratingStart').click();
  await rating.getByText('正在收集评分').waitFor();
  assert.ok(collectingRating.session.average == null);
  assert.equal(collectingRating.session.participants, undefined);
  assert.doesNotMatch(JSON.stringify(collectingRating), /private-viewer/);
  vote('8', '6'); vote('9', '9');
  await desktop.locator('#interactionFinish').click();
  await rating.getByText('7.50', { exact: true }).waitFor();
  assert.equal(await poll.locator('#interactionStage').isHidden(), true);
  assert.equal(reads, 1, 'both layers share one initial read across session changes');
  await desktop.evaluate(async () => (await import('/js/admin/state.js')).stateService.ws.close());
  await rating.getByText('等待客户端同步互动场次').waitFor();
  await rating.getByText('7.50', { exact: true }).waitFor();
  assert.equal(reads, 2, 'reconnection takes a fresh snapshot of the retained result');
  await desktop.locator('#interactionClear').click();
  await rating.getByText('暂无评分场次').waitFor();
  async function toggleLayers(action) {
    for (const row of await editor.locator('.preview-canvas-layer').all()) {
      await row.locator('.preview-canvas-layer-action').click();
      await row.getByRole('menuitem', { name: action }).click();
    }
  }
  await toggleLayers('隐藏组件');
  await desktop.waitForFunction(() => window.controllers.canvas.getState().draft.document.items.every(item => !item.visible));
  await desktop.locator('#ratingStart').click();
  await desktop.locator('#interactionFinish').click();
  assert.equal(reads, 2);
  await toggleLayers('显示组件');
  const revealed = editor.frameLocator('.scene-editor-item[aria-label^="观众评分"] iframe');
  await revealed.getByText('暂无评分', { exact: true }).waitFor();
  assert.equal(await revealed.locator('#interactionStage').isVisible(), true);
  assert.equal(reads, 3, 'showing both layers again reads the session that ended while hidden');
});

test('visible host polls apply session and host fields in one render and resume on return', async t => {
  const { page, url } = await hostPage(t);
  await page.clock.install({ time: new Date('2026-11-24T12:00:00Z') });
  await page.clock.pauseAt(new Date('2026-11-24T12:00:01Z'));
  await page.goto(url);
  await page.evaluate(async () => {
    const session = { sessionId: 's', phase: 'collecting', kind: 'poll', connected: true, endsAt: Date.now() + 60000,
      options: [{ text: 'A', votes: 1, percentage: 100 }, { text: 'B', votes: 0, percentage: 0 }] };
    window.counts = { reads: 0, renders: 0 };
    window.fetch = async path => {
      const data = path === '/api/interactions/host-state'
        ? { runtimeId: 'r', revision: 1, participants: ++counts.reads, session }
        : { settings: {} };
      return { ok: true, json: async () => ({ ok: true, data }) };
    };
    const status = document.getElementById('interactionHostStatus');
    const observer = new MutationObserver(records => { counts.renders += records.length; });
    observer.observe(status, { childList: true });
    document.getElementById('livePollFeature').hidden = false;
    (await import('/js/admin/interactions.js')).initInteractions();
  });
  const counts = () => page.evaluate(() => ({ ...window.counts }));
  const initial = await counts();
  for (let i = 0; i < 10; i++) await page.clock.fastForward(1000);
  const after = await counts();
  assert.deepEqual([after.reads - initial.reads, after.renders - initial.renders], [10, 10]);
  assert.match(await page.locator('#interactionHostStatus').textContent(), /11 人/);
  await page.evaluate(() => {
    document.getElementById('liveComponentsPage').classList.remove('active');
    window.dispatchEvent(new CustomEvent('app:interaction-update', { detail: { runtimeId: 'r', revision: 1, session: null } }));
  });
  await page.clock.fastForward(5000);
  assert.deepEqual(await counts(), after, 'a hidden panel neither polls nor renders socket updates');
  await page.evaluate(() => document.getElementById('liveComponentsPage').classList.add('active'));
  assert.equal((await counts()).reads, after.reads + 1);
  await page.clock.fastForward(900);
  await page.evaluate(() => window.dispatchEvent(new Event('app:game-update')));
  await page.clock.fastForward(100);
  assert.equal((await counts()).reads, after.reads + 2, 'the game refresh replaces the imminent timer read');
});

test('cancel clears the same session despite interruption and never clears a replacement session', { timeout: 20000 }, async t => {
  const { page, url } = await hostPage(t);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  let state = { runtimeId: 'synthetic', revision: 1, ready: true, participants: 2,
    session: { sessionId: 'interrupted', kind: 'poll', phase: 'interrupted', participants: 2,
      options: [{ text: '1', votes: 2, percentage: 100 }, { text: '2', votes: 0, percentage: 0 }] } };
  const clears = [];
  let hostReads = 0;
  await page.route('**/api/interactions/**', route => {
    if (route.request().url().endsWith('/host-state')) hostReads++;
    if (route.request().url().endsWith('/clear')) {
      clears.push(route.request().postDataJSON());
      state = { ...state, revision: state.revision + 1, session: null, participants: 0 };
    }
    return route.fulfill({ json: { ok: true, data: state } });
  });
  await page.route('**/api/state', route => route.fulfill({ json: { ok: true, data: { settings: {} } } }));
  await page.goto(url);
  await page.evaluate(async () => {
    document.getElementById('livePollFeature').hidden = false;
    const { initInteractions } = await import('/js/admin/interactions.js'); initInteractions();
  });
  await page.locator('#interactionHostStatus').filter({ hasText: '接收已中断' }).waitFor();
  await page.getByRole('button', { name: '取消本场', exact: true }).click();
  await page.getByRole('dialog', { name: '取消本场互动？' }).getByRole('button', { name: '取消本场', exact: true }).click();
  await page.locator('#interactionResults').waitFor({ state: 'hidden' });
  assert.deepEqual(clears, [{ sessionId: 'interrupted' }]);

  state = { ...state, revision: 3, participants: 1, session: { sessionId: 'changing', kind: 'poll', phase: 'collecting',
    participants: 1, connected: true, endsAt: Date.now() + 60000,
    options: [{ text: '1', votes: 1, percentage: 100 }, { text: '2', votes: 0, percentage: 0 }] } };
  await page.evaluate(state => window.dispatchEvent(new CustomEvent('app:interaction-update', { detail: state })), state);
  await page.getByRole('button', { name: '取消本场', exact: true }).click();
  await page.getByRole('dialog', { name: '取消本场互动？' }).waitFor();
  state = { ...state, revision: 4, session: { ...state.session, phase: 'interrupted' } };
  await page.evaluate(state => window.dispatchEvent(new CustomEvent('app:interaction-update', { detail: state })), state);
  await page.getByRole('dialog', { name: '取消本场互动？' }).getByRole('button', { name: '取消本场', exact: true }).click();
  await page.locator('.lira-confirm-backdrop').waitFor({ state: 'detached' });
  await page.locator('#interactionResults').waitFor({ state: 'hidden' });
  assert.deepEqual(clears, [{ sessionId: 'interrupted' }, { sessionId: 'changing' }],
    'an interruption does not invalidate cancellation of the same session');

  state = { ...state, revision: 6, participants: 1, session: { sessionId: 'old', kind: 'rating', phase: 'collecting', participants: 1 } };
  await page.evaluate(state => {
    document.getElementById('livePollFeature').hidden = true;
    document.getElementById('liveRatingFeature').hidden = false;
    window.dispatchEvent(new CustomEvent('app:interaction-update', { detail: state }));
  }, state);
  await page.getByRole('button', { name: '取消本场', exact: true }).click();
  await page.getByRole('dialog', { name: '取消本场互动？' }).waitFor();
  state = { ...state, revision: 7, session: { ...state.session, sessionId: 'replacement' } };
  await page.evaluate(state => window.dispatchEvent(new CustomEvent('app:interaction-update', { detail: state })), state);
  await page.getByRole('dialog', { name: '取消本场互动？' }).getByRole('button', { name: '取消本场', exact: true }).click();
  await page.locator('.lira-confirm-backdrop').waitFor({ state: 'detached' });
  assert.equal(clears.length, 2, 'confirmation for the old session does not clear its replacement');
  assert.equal(await page.locator('#interactionResults').isVisible(), true);
  await page.clock.install();
  await page.evaluate(async () => {
    const { eventBus } = await import('/js/shared/event-bus.js');
    eventBus.emit('app:shutdown');
    eventBus.emit('ws:connected');
  });
  const stopped = hostReads;
  assert.ok(stopped > 0);
  await page.clock.runFor(2000);
  assert.equal(hostReads, stopped);
  assert.deepEqual(errors, []);
});
