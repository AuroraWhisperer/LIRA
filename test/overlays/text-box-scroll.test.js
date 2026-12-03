'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { chromium } = require('playwright');
const { startComponentPreviewServer } = require('../helpers/component-preview-server');

let fixture;
let browser;
test.before(async () => {
  fixture = await startComponentPreviewServer({ parentHtml: '<!doctype html><link rel="stylesheet" href="/css/overlays/text-box.css"><main id="textBox"></main>' });
  browser = await chromium.launch({ headless: true });
});
test.after(async () => { await browser?.close(); await fixture?.close(); });

function installFrameClock(sceneChild) {
  if (sceneChild && location.pathname !== '/text-box') return;
  window.pendingFrames = new Map();
  let nextFrame = 0;
  window.requestAnimationFrame = callback => { pendingFrames.set(++nextFrame, callback); return nextFrame; };
  window.cancelAnimationFrame = id => pendingFrames.delete(id);
  window.advance = time => {
    const callbacks = [...pendingFrames.values()];
    pendingFrames.clear();
    callbacks.forEach(callback => callback(time));
  };
  if (sceneChild) window.addEventListener('message', event => {
    if (event.source !== parent) return;
    if (event.data?.type === 'component-preview:init') window.deferred = event.data.deferPlayback;
    if (event.data?.type === 'component-preview:activate') window.activated = true;
  });
}

async function mount(t) {
  const page = await browser.newPage({ viewport: { width: 640, height: 180 } });
  t.after(() => page.close());
  const url = `${fixture.origin}/preview-test-host`;
  assert.equal((await fetch(url)).status, 200);
  await page.goto(url);
  await page.evaluate(installFrameClock);
  await page.evaluate(async () => {
    const { createTextBoxDefaults } = await import('/js/shared/text-box-config.js');
    const { createTextBoxPlayback } = await import('/js/overlays/text-box-scroll.js');
    window.host = document.getElementById('textBox');
    window.config = createTextBoxDefaults();
    window.playback = createTextBoxPlayback(host);
    window.playback.update(config);
  });
  return page;
}

for (const waitMs of [0, 1000]) {
  test(`scene activation starts scrolling text at its first position after ${waitMs} ms of staging`, { timeout: 20000 }, async t => {
    const page = await browser.newPage({ viewport: { width: 640, height: 360 } });
    const clock = Promise.withResolvers();
    t.after(async () => { clock.resolve(); await page.close(); });
    page.setDefaultTimeout(5000);
    await page.addInitScript(installFrameClock, true);
    const url = `${fixture.origin}/preview-test-host`;
    for (const route of [url, `${fixture.origin}/text-box?componentPreview=1&sceneComponent=1`, `${fixture.origin}/clock?componentPreview=1&sceneComponent=1`]) {
      assert.equal((await fetch(route)).status, 200);
    }
    await page.route('**/clock?*', async route => { await clock.promise; await route.continue(); });
    await page.goto(url);
    await page.addStyleTag({ url: `${fixture.origin}/css/overlays/scene.css` });
    await page.evaluate(async () => {
      const { createSceneRenderer } = await import('/js/overlays/scene-renderer.js');
      const { createTextBoxDefaults } = await import('/js/shared/text-box-config.js');
      const host = document.createElement('main');
      host.id = 'sceneOutput';
      document.body.replaceChildren(host);
      window.prepared = new Set();
      window.addEventListener('message', event => {
        if (event.data?.type === 'component-preview:prepared') window.prepared.add(event.source);
      });
      const item = (name, type, config) => ({ id: crypto.randomUUID(), type, name, x: 0, y: 0, width: 640, height: 180,
        visible: true, locked: false, appearance: { mode: 'independent', config } });
      const scrolling = { ...createTextBoxDefaults(), scrollMode: 'horizontal', scrollSpeed: 200 };
      const items = [item('公告', 'text-box', { ...scrolling, nodes: [{ type: 'text', text: 'A' }] }),
        item('空', 'text-box', { ...scrolling, nodes: [] }), item('时钟', 'clock', {})];
      createSceneRenderer(host).update({ version: 1, document: { canvas: { width: 640, height: 360 }, items } });
    });
    await page.waitForFunction(() => [...document.querySelectorAll('.is-staging iframe[data-component="text-box"]')]
      .filter(frame => window.prepared.has(frame.contentWindow)).length === 2);
    const frameFor = async title => (await page.locator(`iframe[title="${title}"]`).elementHandle()).contentFrame();
    const announcement = await frameFor('公告');
    const empty = await frameFor('空');
    assert.equal(await announcement.evaluate(() => window.deferred), true);
    const sample = time => announcement.evaluate(time => {
      window.advance(time);
      const host = document.getElementById('textBox');
      return { position: host.scrollLeft, right: host.querySelector('span').getBoundingClientRect().right };
    }, time);
    const start = await sample(0);
    assert.equal(start.position, 640);
    assert.ok(start.right > 0);
    const staged = await sample(waitMs);
    clock.resolve();
    for (const child of [announcement, empty]) await child.waitForFunction(() => window.activated, null, { polling: 20 });
    const first = await sample(waitMs);
    const moving = await sample(waitMs + 100);
    assert.equal(await empty.evaluate(() => window.pendingFrames.size), 0, 'an activated empty layer stays idle');
    assert.equal(moving.position - first.position, 20, 'scrolling starts after activation');
    assert.deepEqual(staged, start, 'waiting for another layer preserves the prepared first frame');
    assert.deepEqual(first, start, 'the first visible frame retains the initial announcement');
  });
}

test('horizontal scrolling keeps one copy of long rich text and loops offscreen without per-frame layout reads', async t => {
  const page = await mount(t);
  const result = await page.evaluate(() => {
    const text = '欢迎来到直播间\n'.repeat(1250);
    config = { ...config, scrollMode: 'horizontal', nodes: [
      { type: 'text', text, bold: true, color: '#ffcc00', stroke: true },
      { type: 'gift', name: '舰长', src: '/img/admin/gifts/bilibili-guard-captain.webp' },
    ] };
    playback.update(config);
    const content = host.querySelector('.text-box-content');
    const maximum = host.scrollWidth - host.clientWidth;
    const start = host.scrollLeft;
    let reads = 0;
    for (const key of ['scrollWidth', 'scrollHeight', 'clientWidth', 'clientHeight']) {
      const { get } = Object.getOwnPropertyDescriptor(Element.prototype, key);
      Object.defineProperty(host, key, { configurable: true, get() { reads++; return get.call(this); } });
    }
    advance(0); advance(1000);
    const moved = host.scrollLeft - start;
    const frameReads = reads;
    playback.update(structuredClone(config));
    const unchanged = content === host.querySelector('.text-box-content') && host.scrollLeft === start + moved;
    // A whole cycle returns to exactly the same position, including the blank wrap.
    advance(maximum / 40 * 1000);
    const looped = host.scrollLeft;
    return { moved, start, looped, frameReads, unchanged, elements: host.querySelectorAll('*').length,
      text: content.textContent, expected: text.replace(/\n/g, ' '), images: host.querySelectorAll('img').length,
      frames: pendingFrames.size };
  });
  assert.equal(result.text, result.expected);
  assert.equal(result.images, 1);
  assert.ok(result.elements < 10, 'ten thousand characters do not become per-character nodes');
  assert.equal(result.moved, 40);
  assert.equal(result.looped, result.start);
  assert.equal(result.frameReads, 0);
  assert.equal(result.unchanged, true);
  assert.equal(result.frames, 1);
});

test('vertical scrolling preserves lines and returns intact to static display', async t => {
  const page = await mount(t);
  await page.evaluate(() => {
    config = { ...config, scrollMode: 'vertical', nodes: [{ type: 'text', text: '第一行\n第二行\n'.repeat(1250) }] };
    playback.update(config);
    advance(0); advance(1000);
  });
  assert.equal(await page.evaluate(() => host.scrollTop), 220);
  assert.equal(await page.locator('.text-box-scroll-track .text-box-content').textContent(), '第一行\n第二行\n'.repeat(1250));
  const off = await page.evaluate(() => {
    playback.update({ ...config, scrollMode: 'none' });
    return { text: host.textContent, frames: pendingFrames.size, x: host.scrollLeft, y: host.scrollTop, spans: host.children.length };
  });
  assert.equal(off.text, '第一行\n第二行\n'.repeat(1250));
  assert.deepEqual([off.frames, off.x, off.y, off.spans], [0, 0, 0, 1]);
});

test('scroll speed updates both directions without rebuilding content, resetting position or duplicating frames', async t => {
  const page = await mount(t);
  for (const mode of ['horizontal', 'vertical']) {
    const result = await page.evaluate(mode => {
      config = { ...config, scrollMode: mode, scrollSpeed: 10, nodes: [{ type: 'text', text: '滚动公告\n'.repeat(100) }] };
      playback.update(config);
      const axis = mode === 'horizontal' ? 'scrollLeft' : 'scrollTop';
      const start = host[axis];
      const content = host.querySelector('.text-box-content');
      advance(0); advance(1000);
      const slow = host[axis];
      config = { ...config, scrollSpeed: 200 };
      playback.update(config);
      const continuous = host[axis] === slow && host.querySelector('.text-box-content') === content;
      advance(2000);
      return { slow: slow - start, fast: host[axis] - slow, continuous, frames: pendingFrames.size };
    }, mode);
    assert.deepEqual(result, { slow: 10, fast: 200, continuous: true, frames: 1 }, mode);
  }
});

test('background updates cover the viewport without rebuilding or restarting scrolling text', async t => {
  const page = await mount(t);
  const result = await page.evaluate(() => {
    config = { ...config, scrollMode: 'horizontal', nodes: [{ type: 'text', text: '滚动公告' }] };
    playback.update(config);
    advance(0); advance(1000);
    const content = host.querySelector('.text-box-content');
    const position = host.scrollLeft;
    playback.update({ ...config, backgroundColor: '#24314dcc' });
    const background = getComputedStyle(host).backgroundColor;
    const continuous = host.querySelector('.text-box-content') === content && host.scrollLeft === position;
    const contentBackground = getComputedStyle(content).backgroundColor;
    playback.update({ ...config, backgroundColor: '#00000000' });
    return { background, contentBackground, continuous, cleared: getComputedStyle(host).backgroundColor, frames: pendingFrames.size };
  });
  assert.equal(result.background, 'rgba(36, 49, 77, 0.8)');
  assert.equal(result.contentBackground, 'rgba(0, 0, 0, 0)');
  assert.equal(result.continuous, true);
  assert.equal(result.cleared, 'rgba(0, 0, 0, 0)');
  assert.equal(result.frames, 1);
});

test('short content moves, hidden playback pauses, and empty or disposed playback schedules no frames', async t => {
  const page = await mount(t);
  const result = await page.evaluate(() => {
    config = { ...config, scrollMode: 'vertical', nodes: [{ type: 'text', text: '短文' }] };
    playback.update(config);
    advance(0); advance(1000);
    const moved = host.scrollTop;
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
    const pausedFrames = pendingFrames.size;
    advance(100000);
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    document.dispatchEvent(new Event('visibilitychange'));
    advance(200000);
    const resumed = host.scrollTop;
    playback.update({ ...config, nodes: [] });
    const emptyFrames = pendingFrames.size;
    playback.update(config);
    playback.dispose();
    window.dispatchEvent(new Event('resize'));
    document.dispatchEvent(new Event('visibilitychange'));
    playback.update(config);
    return { moved, resumed, pausedFrames, emptyFrames, disposedFrames: pendingFrames.size, elements: host.children.length };
  });
  assert.equal(result.moved, 220);
  assert.equal(result.resumed, result.moved, 'resuming does not jump by hidden elapsed time');
  assert.deepEqual([result.pausedFrames, result.emptyFrames, result.disposedFrames, result.elements], [0, 0, 0, 0]);
});
