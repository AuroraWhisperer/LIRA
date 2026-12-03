'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { chromium } = require('playwright');
const { startComponentPreviewServer } = require('../helpers/component-preview-server');

// Real layout is required: fractional scroll offsets are rounded by the browser.
test('song scrolling keeps pixels per second independent of height and refresh rate', async t => {
  const fixture = await startComponentPreviewServer({ parentHtml: '<!doctype html><html><body></body></html>' });
  const browser = await chromium.launch({ headless: true });
  t.after(async () => { await browser.close(); await fixture.close(); });
  const page = await browser.newPage();
  const url = `${fixture.origin}/preview-test-host`;
  assert.equal((await fetch(url)).status, 200);
  await page.goto(url);
  const measurements = await page.evaluate(async () => {
    const { SongVirtualScroller } = await import('/js/overlays/song-virtual-scroller.js');
    const { scrollSpeedToPixelsPerSecond } = await import('/js/overlays/songs.js');
    const viewport = document.createElement('div');
    viewport.style.cssText = 'width:400px;overflow:hidden;overflow-anchor:none';
    const content = document.createElement('div');
    content.style.overflowAnchor = 'none';
    viewport.append(content);
    document.body.append(viewport);
    const results = [];
    const height = 450;
    viewport.style.height = `${height}px`;
    for (const [fps, speeds] of [[60, [1, 100]], [240, [1, 100]], [20, [100]], [10, [100]], [5, [100]]]) {
      for (const speed of speeds) {
        const scroller = new SongVirtualScroller({ viewport, content,
          createNode(record) {
            const node = document.createElement('div');
            node.textContent = record.key;
            node.style.height = '53.5px';
            return node;
          }, requestFrame: () => 1, cancelFrame() {} });
        scroller.setRecords(Array.from({ length: 100 }, (_, index) => ({ key: String(index) })), { key: '50', offset: 5 });
        scroller.setPixelsPerSecond(scrollSpeedToPixelsPerSecond(speed));
        const expected = 1 + ((speed - 1) / 99) * 249;
        const position = () => {
          const anchor = scroller.captureAnchor();
          return anchor.index * 53.5 + anchor.offset;
        };
        const start = position();
        scroller.start();
        for (let frame = 0; frame <= fps; frame++) scroller.tick(frame * 1000 / fps);
        results.push({ height, fps, speed, actual: position() - start, expected });
        scroller.pause();
        const paused = position();
        scroller.tick(30000);
        results.push({ height, fps, speed, phase: 'paused', actual: position() - paused, expected: 0 });
        scroller.start();
        scroller.tick(60000);
        results.push({ height, fps, speed, phase: 'first resumed frame', actual: position() - paused, expected: 0 });
        for (let frame = 1; frame <= fps; frame++) scroller.tick(60000 + frame * 1000 / fps);
        results.push({ height, fps, speed, phase: 'resumed', actual: position() - paused, expected });
        viewport.style.height = `${height + 200}px`;
        scroller.relayout();
        scroller.tick(61000);
        const beforeGap = position();
        scroller.tick(121000);
        const afterGap = position();
        results.push({ height: viewport.clientHeight, fps, speed, phase: '60s without visibilitychange', actual: afterGap - beforeGap,
          max: expected / 10 }); // Allow up to one visible 10 FPS frame of motion.
        for (let frame = 1; frame <= fps; frame++) scroller.tick(121000 + frame * 1000 / fps);
        results.push({ height: viewport.clientHeight, fps, speed, phase: 'resized-and-resumed', actual: position() - afterGap, expected });
        scroller.destroy();
        viewport.style.height = `${height}px`;
      }
    }
    viewport.remove();
    return results;
  });
  for (const result of measurements) {
    if (result.max !== undefined) {
      assert.ok(result.actual >= 0 && result.actual <= result.max + 1, JSON.stringify(result));
      continue;
    }
    if (result.expected === 0) assert.equal(result.actual, 0, JSON.stringify(result));
    else assert.ok(result.actual > 0 && Math.abs(result.actual - result.expected) <= 1, JSON.stringify(result));
  }
});
