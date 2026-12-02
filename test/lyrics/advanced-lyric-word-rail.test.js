'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { chromium } = require('playwright');
const { startComponentPreviewServer } = require('../helpers/component-preview-server');

let browser, fixture;
test.before(async () => {
  fixture = await startComponentPreviewServer({ parentHtml: `<!doctype html><meta charset="utf-8">
    <link rel="stylesheet" href="/css/lyrics/advanced-lyric.css">
    <div id="stage" style="width:580px;height:260px;transform:scale(.75);transform-origin:top left"></div>` });
  browser = await chromium.launch();
});
test.after(async () => { await browser?.close(); await fixture?.close(); });

async function openRail(t, reducedMotion = 'no-preference', appearance = {}) {
  const page = await browser.newPage({ reducedMotion });
  t.after(() => page.close());
  const url = `${fixture.origin}/preview-test-host`;
  assert.equal((await fetch(url)).status, 200);
  await page.goto(url);
  await page.evaluate(async appearance => {
    const { createAdvancedLyricRenderer } = await import('/js/lyrics/advanced-lyric-renderer.js');
    const renderer = createAdvancedLyricRenderer(document.getElementById('stage'));
    renderer.applySettings({ advancedLyricLayout: 'word-rail', advancedLyricHideUnsung: false,
      advancedLyricWordMotion: 'none', advancedLyricFontFamily: 'Arial', ...appearance });
    window.showLine = (line, currentMs) => renderer.renderFrame({ line, index: 0, currentMs, playing: false });
  }, appearance);
  return page;
}

function timedLine(tokens) {
  const words = tokens.map((text, i) => ({ text, startMs: 500 + i * 600, endMs: 1100 + i * 600 }));
  return { text: tokens.join('  '), startMs: 0, endMs: words.at(-1).endMs + 500, words };
}

test('the whole active word stays in the clipped track, including after backward seeks', async t => {
  const page = await openRail(t);
  const line = timedLine(['First', 'cross', 'the', 'WWWindingWay', 'under', 'moonlight', 'then', 'follow',
    'the', 'river', 'past', 'the', 'sleeping', 'city', 'until', 'the', 'morning', 'light', 'brings', 'us', 'home']);
  const result = await page.evaluate(line => {
    showLine(line, 0);
    const row = document.querySelector('[data-source="current"] .advanced-lyric-text');
    const bounds = row.parentElement.getBoundingClientRect();
    const runs = row.querySelectorAll('.advanced-lyric-word-run');
    const positions = [];
    const clipped = [];
    for (const [index, word] of line.words.entries()) {
      for (const ms of [word.startMs, (word.startMs + word.endMs) / 2, word.endMs - 1]) {
        showLine(line, ms);
        const rect = runs[index].getBoundingClientRect();
        if (rect.left < bounds.left - 1 || rect.right > bounds.right + 1) clipped.push({ word: word.text, ms });
      }
      positions.push(row.getBoundingClientRect().left);
    }
    showLine(line, line.words[3].endMs - 1);
    return { clipped, positions, seek: row.getBoundingClientRect().left, text: row.textContent };
  }, line);
  assert.equal(result.text, line.text);
  assert.deepEqual(result.clipped, []);
  assert.ok(result.positions[0] > result.positions[3] && result.positions[3] > result.positions.at(-1));
  assert.equal(result.seek, result.positions[3]);
});

test('97 independently timed words share the DOM budget and hold their actual position and fill through rests', async t => {
  const page = await openRail(t, 'no-preference', { advancedLyricWordMotion: 'fill', advancedLyricWordProgress: true });
  const words = Array.from({ length: 97 }, (_, i) => ({
    text: i === 48 ? 'Wi' : '唱', startMs: i * 1000, endMs: i * 1000 + (i % 2 ? 720 : 100),
  }));
  const line = { text: words.map(word => word.text).join(''), words, startMs: 0, endMs: 97000 };
  const result = await page.evaluate(line => {
    showLine(line, 0);
    const row = document.querySelector('[data-source="current"] .advanced-lyric-text');
    const inks = Array.from(row.querySelectorAll('.advanced-lyric-ink'));
    const viewport = row.parentElement.getBoundingClientRect();
    // Locate the source word in the painted text, independently of how the renderer batched it.
    const index = 48, word = line.words[index];
    let offset = line.words.slice(0, index).map(w => w.text).join('').length;
    const ink = inks.find(el => {
      if (offset < el.textContent.length) return true;
      offset -= el.textContent.length;
      return false;
    });
    const range = document.createRange();
    range.setStart(ink.firstChild, offset);
    range.setEnd(ink.firstChild, offset + word.text.length);
    function pose(ms) {
      showLine(line, ms);
      const rect = range.getBoundingClientRect();
      const highlight = ink.parentElement.querySelector('.advanced-lyric-highlight');
      const box = highlight.getBoundingClientRect();
      const inset = getComputedStyle(highlight).clipPath.slice(6, -1).split(/\s+/);
      return { x: row.getBoundingClientRect().left, left: rect.left, right: rect.right,
        filledTo: box.right - box.width * parseFloat(inset[1] || '0') / 100 };
    }
    const middle = pose((word.startMs + word.endMs) / 2);
    const rest = pose(word.endMs + 10), lateRest = pose(line.words[index + 1].startMs - 10);
    const later = pose(line.words[80].startMs), back = pose(word.endMs + 10);
    return { count: inks.length, text: inks.map(el => el.textContent).join(''), middle, rest, lateRest, later, back,
      center: (viewport.left + viewport.right) / 2 };
  }, line);
  assert.equal(result.text, line.text);
  assert.ok(result.count <= 96);
  assert.ok(result.later.x < result.rest.x, 'the long line must move to the later word');
  assert.ok(Math.abs((result.middle.left + result.middle.right) / 2 - result.center) < 2);
  assert.ok(Math.abs(result.middle.filledTo - result.center) < 2, 'fill follows the short source interval');
  for (const pose of [result.rest, result.lateRest, result.back]) {
    assert.equal(pose.x, result.rest.x, 'a rest or seek must not interpolate towards the next word');
    assert.ok(Math.abs(pose.filledTo - pose.right) < 2, 'the fill stays at the sung word boundary');
  }
});

test('remeasuring a line that now fits clears its old offset and keeps it centered on seek', async t => {
  const page = await openRail(t);
  const line = timedLine(['Walk', 'with', 'me', 'until', 'we', 'get', 'home']);
  const overflow = await page.evaluate(line => {
    window.seekSameLine = ms => showLine(line, ms);
    seekSameLine(line.words.at(-1).startMs);
    const row = document.querySelector('[data-source="current"] .advanced-lyric-text');
    const overflow = row.offsetWidth - row.parentElement.clientWidth;
    document.getElementById('stage').style.height = '64px';
    return overflow;
  }, line);
  assert.ok(overflow > 0);
  await page.waitForFunction(() => {
    const row = document.querySelector('[data-source="current"] .advanced-lyric-text');
    return row.offsetWidth < row.parentElement.clientWidth;
  });
  const offsets = await page.evaluate(times => times.map(ms => {
    seekSameLine(ms);
    const row = document.querySelector('[data-source="current"] .advanced-lyric-text');
    const text = row.getBoundingClientRect(), viewport = row.parentElement.getBoundingClientRect();
    return (text.left + text.right - viewport.left - viewport.right) / 2;
  }), [line.words.at(-1).startMs, line.words[0].startMs]);
  assert.ok(offsets.every(offset => Math.abs(offset) < 1), `center offsets: ${offsets}`);
});

test('reduced motion, incomplete timing and shaped lines keep all words in a static wrapped viewport', async t => {
  const page = await openRail(t);
  const reduced = await openRail(t, 'reduce');
  const line = timedLine(['Follow', 'these', 'words', 'all', 'the', 'way', 'through', 'the', 'chorus']);
  const long = timedLine(Array(97).fill('唱'));
  const partial = { ...long, words: long.words.slice(1) };
  const overlap = { ...long, words: long.words.map((word, i) => i === 49 ? { ...word, startMs: word.startMs - 200 } : word) };
  const arabic = timedLine(['أغنية', 'في', 'هذا', 'المساء', 'ترافقنا', 'طوال', 'الطريق', 'إلى', 'البيت']);
  const wideWord = timedLine(['Sing', 'W'.repeat(18), 'home']);
  for (const [sample, surface] of [[partial, page], [overlap, page], [{ ...line, words: [] }, page],
    [arabic, page], [wideWord, page], [long, reduced]]) {
    const result = await surface.evaluate(line => {
      showLine(line, line.startMs);
      const row = document.querySelector('[data-source="current"] .advanced-lyric-text');
      const bounds = row.parentElement.getBoundingClientRect();
      const first = row.getBoundingClientRect().left;
      showLine(line, line.endMs - 1);
      const range = document.createRange();
      const rows = new Set();
      const outside = [];
      for (const ink of row.querySelectorAll('.advanced-lyric-ink')) {
        range.selectNodeContents(ink);
        for (const rect of range.getClientRects()) {
          rows.add(Math.round(rect.top));
          if (rect.left < bounds.left - 1 || rect.right > bounds.right + 1) {
            outside.push([rect.left - bounds.left, rect.right - bounds.right]);
          }
        }
      }
      return { text: row.textContent, outside, wrapped: rows.size > 1, stationary: first === row.getBoundingClientRect().left };
    }, sample);
    assert.equal(result.text, sample.text);
    assert.deepEqual(result.outside, [], sample.text);
    assert.ok(result.wrapped && result.stationary, JSON.stringify(result));
  }
});
