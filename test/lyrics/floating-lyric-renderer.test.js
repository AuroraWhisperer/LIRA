'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { loadModuleExports } = require('../helpers/frontend-modules');
const { FakeNode } = require('../helpers/fake-dom');
const { normalizeLyricState } = require('../../src/music/lyric-state');
const { normalizeLyricTimeline } = require('../../src/music/lyric-timeline');

const modules = path.resolve(__dirname, '../../public/js/lyrics');
const track = { trackTitle: '海潮', artists: ['乐队'], status: 'ready' };
const word = (text, startMs, endMs) => ({ text, startMs, endMs });
const state = (currentMs, sequence, other) => normalizeLyricState({
  ...track, playing: true, durationMs: 30000, generation: 1, currentMs, sequence, ...other,
});
const timeline = (lines, other) => normalizeLyricTimeline({ ...track, lines, ...other });

async function playback() {
  const { FloatingLyricPlayback } = await loadModuleExports(path.join(modules, 'floating-lyric-playback.js'));
  return new FloatingLyricPlayback();
}

async function floatingWindow(t) {
  function element() {
    const node = new FakeNode();
    node.appendChild = child => node.append(child);
    node.classList.toggle = (name, force = !node.classList.contains(name)) => {
      node.classList[force ? 'add' : 'remove'](name);
      return force;
    };
    return node;
  }
  const lanes = Array.from({ length: 2 }, () => {
    const lane = element();
    lane.phrase = element();
    lane.roma = element();
    lane.translation = element();
    lane.querySelector = selector => ({ '.phrase': lane.phrase, '.roma > span': lane.roma,
      '.translation > span': lane.translation })[selector];
    return lane;
  });
  const sheet = element();
  const notice = element();
  sheet.querySelector = () => notice;
  sheet.querySelectorAll = () => lanes;
  let now = 1000;
  let frame;
  let update;
  await loadModuleExports(path.join(modules, 'floating-lyrics.js'), {
    document: { body: element(), querySelector: () => sheet, createElement: element },
    window: {
      floatingLyricView: { onUpdate(fn) { update = fn; return () => {}; } },
      addEventListener(event, fn) { if (event === 'pagehide') t.after(fn); },
    },
    ResizeObserver: class { observe() {} disconnect() {} },
    performance: { now: () => now },
    requestAnimationFrame(fn) { frame = fn; return 1; },
    cancelAnimationFrame() { frame = null; },
  });
  return { lanes, update, advance(ms) { now += ms; frame(now); }, hasFrame: () => Boolean(frame) };
}

test('the local clock fills the lower lane on cue while the upper lane shows the following phrase', async t => {
  const { lanes, update, advance, hasFrame } = await floatingWindow(t);
  update({ kind: 'timeline', value: timeline([
    { startMs: 0, endMs: 1000, text: '上句' },
    { startMs: 1000, endMs: 2500, text: '下句', translation: 'Second line', roma: 'xia ju', words: [word('下句', 1200, 2000)] },
    { startMs: 3000, text: '再回上行' },
  ]) });
  update({ kind: 'state', value: state(950, 1, { lineText: '上句' }) });
  assert.equal(lanes[1].phrase.textContent, '下句');
  advance(650);
  assert.equal(lanes[0].phrase.textContent, '再回上行');
  assert.equal(lanes[1].translation.textContent, 'Second line');
  assert.equal(lanes[1].roma.textContent, 'xia ju');
  assert.equal(lanes[1].phrase.children[0].children[1].style.clipPath, 'inset(0 50% 0 0)');
  update({ kind: 'state', value: state(1600, 2, { lineText: '下句', playing: false }) });
  assert.equal(hasFrame(), false);
  update({ kind: 'appearance', value: { karaokeMode: 'discrete' } });
  assert.equal(lanes[1].phrase.children[0].dataset.wordState, 'complete', 'discrete mode lights the word at its onset');
  update({ kind: 'appearance', value: { karaokeMode: 'off' } });
  assert.equal(lanes[1].phrase.children.length, 0);
  assert.equal(lanes[1].phrase.textContent, '下句');
  update({ kind: 'appearance', value: { orientation: 'vertical' } });
  assert.equal(lanes[1].phrase.children[0].children[1].style.clipPath, 'inset(0 0 50% 0)');
  update({ kind: 'state', value: state(3100, 3, { lineText: '再回上行', playing: false }) });
  assert.equal(lanes[1].roma.textContent, '', 'the cleared lane must not retain the previous romanization');
});

test('the floating window keeps joining scripts and combining marks in one text run', async t => {
  const { lanes, update } = await floatingWindow(t);
  let sequence = 0;
  for (const text of ['أحبك', 'Cafe\u0301']) {
    const words = Array.from(text, (letter, i) => word(letter, i * 100, (i + 1) * 100));
    update({ kind: 'timeline', value: timeline([{ startMs: 0, text, words }]) });
    update({ kind: 'state', value: state(120, ++sequence, { lineText: text, words }) });
    assert.equal(lanes[0].phrase.textContent, text);
    assert.equal(lanes[0].phrase.children.length, 0);
    assert.equal(lanes[0].dataset.timed, 'false');
  }
});

test('line parity survives the intro, instrumental gaps and a seek into an earlier phrase', async () => {
  const lyrics = await playback();
  lyrics.setTimeline(timeline([
    { startMs: 1000, endMs: 2200, text: '朝汐', words: [word('朝', 1100, 1400), word('汐', 1600, 2200)] },
    { startMs: 5000, endMs: 7000, text: '晚潮', translation: 'Evening tide' },
    { startMs: 8000, text: '回声' },
  ]));
  lyrics.setState(state(0, 1));
  assert.equal(lyrics.frame(500).active, false);
  const first = lyrics.frame(1800);
  assert.equal(first.index, 0);
  assert.equal(first.first.words[1].startMs, 1600);
  assert.equal(first.next.text, '晚潮');
  const gap = lyrics.frame(3600);
  assert.equal(gap.index, 1);
  assert.equal(gap.active, false);
  assert.equal(gap.first.translation, 'Evening tide');
  assert.equal(gap.next.text, '回声');
  assert.equal(lyrics.frame(5000).active, true);
  lyrics.setState(state(1150, 1, { generation: 2, playing: false }));
  assert.equal(lyrics.frame(1150).first, first.first);
});

test('live timings enrich the matching occurrence without filling a repeated upcoming line', async () => {
  const lyrics = await playback();
  lyrics.setTimeline(timeline([
    { startMs: 1000, text: '还在' }, { startMs: 4200, text: '还在' },
  ]));
  const words = [word('还', 1000, 1250), word('在', 1750, 2400)];
  lyrics.setState(state(1800, 1, { lineText: '还在', words, translation: 'Still here' }));
  const current = lyrics.frame(1800).first;
  assert.deepEqual(current.words, words);
  assert.equal(current.translation, 'Still here');
  assert.equal(lyrics.frame(3800).first.words, undefined);
  lyrics.setState(state(1800, 2, { lineText: '还在', words, translation: 'Still here' }));
  assert.equal(lyrics.frame(1800).first, current, 'another clock sample must keep the running word animation');
});

test('a bounded timeline yields to the timed live line and recovers its lanes after a backward seek', async () => {
  const lyrics = await playback();
  const prefix = { startMs: 0, text: '已预载' };
  lyrics.setTimeline(timeline([prefix], { truncatedAtMs: 3000 }));
  lyrics.setState(state(2900, 1, { lineText: prefix.text }));
  assert.equal(lyrics.frame(3100), null, 'the last preloaded phrase has expired');
  const words = [word('夜', 3200, 4200), word('航', 4700, 5600)];
  lyrics.setState(state(3300, 2, { lineText: '夜航', translation: 'Night crossing', words }));
  const tail = lyrics.frame(3400);
  assert.equal(tail.index, 1);
  assert.deepEqual(tail.first.words, words);
  assert.equal(tail.first.translation, 'Night crossing');
  assert.equal(lyrics.frame(6000), null);
  lyrics.setState(state(500, 1, { generation: 2, lineText: prefix.text }));
  assert.equal(lyrics.frame(500).index, 0);
  assert.equal(lyrics.frame(500).first.text, prefix.text);
});

test('track handoffs in either IPC order never combine different artists or revive an old generation', async () => {
  const lyrics = await playback();
  lyrics.setState(state(850, 1, { lineText: '独唱', words: [word('独唱', 200, 1000)] }));
  assert.equal(lyrics.frame(850).first.words[0].startMs, 200);
  lyrics.setTimeline(timeline([{ startMs: 0, text: '独唱' }]));
  lyrics.setTimeline(timeline([{ startMs: 0, text: '合唱' }], { artists: ['合唱团'] }));
  assert.equal(lyrics.frame(850), null, 'the new timeline waits for its own clock');
  lyrics.setState(state(100, 1, { generation: 2, artists: ['合唱团'], lineText: '合唱' }));
  assert.equal(lyrics.setState(state(900, 9, { lineText: '独唱' })), false);
  assert.equal(lyrics.frame(100).first.text, '合唱');
  lyrics.setState(state(50, 1, { generation: 3, trackTitle: '新曲', lineText: '前奏' }));
  assert.equal(lyrics.frame(50).first.text, '前奏');
  assert.equal(lyrics.frame(50).next, undefined);
  lyrics.setState(state(0, 2, { generation: 3, status: 'idle' }));
  assert.equal(lyrics.frame(0), null);
});

test('same-title recordings pair only their own words and translation in either delivery order, even when paused', async () => {
  const words = [word('回', 0, 600), word('声', 600, 1200)];
  const phrase = { startMs: 0, text: '回声' };
  const oldTimeline = { ...timeline([phrase]), timelineGeneration: 1 };
  const newTimeline = { ...timeline([phrase, { startMs: 2500, text: '下一句' }]), timelineGeneration: 2 };
  const oldState = { ...state(500, 1, { lineText: phrase.text, words, translation: '旧译文' }), timelineGeneration: 1 };
  const newState = { ...state(500, 1, { generation: 2, playing: false, lineText: phrase.text }), timelineGeneration: 2 };
  const opening = await playback();
  opening.setTimeline({ ...oldTimeline, lines: [{ ...phrase, words }] });
  opening.setState(newState);
  assert.equal(opening.frame(500).first.words.length, 0, 'opening during a handoff cannot pair an older preload with the first sample');
  for (const stateFirst of [false, true]) {
    const lyrics = await playback();
    lyrics.setTimeline(oldTimeline);
    lyrics.setState(oldState);
    assert.deepEqual(lyrics.frame(500).first.words, words);
    if (stateFirst) {
      lyrics.setState(newState);
      assert.equal(lyrics.frame(500).first.words?.length || 0, 0);
      lyrics.setTimeline(newTimeline);
    } else {
      lyrics.setTimeline(newTimeline);
      assert.equal(lyrics.frame(500), null);
      assert.equal(lyrics.setState({ ...oldState, sequence: 2 }), false);
      lyrics.setState(newState);
    }
    const frame = lyrics.frame(500);
    assert.equal(frame.first.text, phrase.text);
    assert.equal(frame.first.words?.length || 0, 0);
    assert.equal(frame.first.translation, '');
    assert.equal(frame.next.text, '下一句');
    lyrics.setTimeline(oldTimeline);
    assert.equal(lyrics.frame(500).next.text, '下一句');
    // Seeking changes the clock generation while keeping the recording's timeline.
    lyrics.setState({ ...newState, generation: 3, currentMs: 2700, lineText: '下一句' });
    assert.equal(lyrics.frame(2700).index, 1);
  }
});

test('editor values normalize to usable sizes, actual library faces and explicit pause behavior', async () => {
  const { normalizeFloatingLyricAppearance } = await loadModuleExports(path.join(modules, 'floating-lyric-appearance.js'));
  const values = normalizeFloatingLyricAppearance({
    fontFamily: 'maiyuan', width: '1800', fontSize: '16', opacity: '.7', hideOnPause: 'false', sungColor: '#fc8',
  });
  assert.equal(values.fontFamily, '"Lira Maiyuan"');
  assert.equal(values.width, 1600);
  assert.equal(values.fontSize, 24);
  assert.equal(values.opacity, .7);
  assert.equal(values.hideOnPause, false);
  assert.equal(values.sungColor, '#ffcc88');
  assert.equal(values.karaokeMode, 'continuous', 'saved appearances without a mode retain continuous fill');
});
