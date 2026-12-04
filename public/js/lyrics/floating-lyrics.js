import { withMultilingualFallback } from '../shared/font-family.js';
import { colorWithAlpha } from '../shared/color-value.js';
import { getFloatingLyricLayout } from '../shared/floating-lyric-layout.js';
import { LyricWordRenderer } from '../shared/lyric-word-renderer.js';
import { JOINED_TEXT, LyricWordAnimator } from '../shared/lyric-word-animator.js';
import { FLOATING_LYRIC_DEFAULTS, normalizeFloatingLyricAppearance } from './floating-lyric-appearance.js';
import { FloatingLyricPlayback } from './floating-lyric-playback.js';

const bridge = window.floatingLyricView;
const playback = new FloatingLyricPlayback();
const sheet = document.querySelector('.sheet');
const notice = sheet.querySelector('.notice');
const lanes = Array.from(sheet.querySelectorAll('.lane'), element => ({
  element,
  phrase: element.querySelector('.phrase'),
  roma: element.querySelector('.roma > span'),
  translation: element.querySelector('.translation > span'),
  animator: new LyricWordAnimator({ wordClass: 'floating-word', highlightClass: 'floating-word-ink' }),
}));
let appearance = FLOATING_LYRIC_DEFAULTS;
let open = true;
let forceSync = false;

const renderer = new LyricWordRenderer({
  onFrame: ({ currentMs }) => paint(currentMs),
  onVisibilityChange: visible => {
    if (!visible) {
      const position = renderer.getPosition();
      for (const lane of lanes) lane.animator.sync(position, { playing: false });
    }
  },
});

// Preserve punctuation, spacing and any untimed tail alongside the timed words.
function mountWords(lane, text, words, vertical) {
  const gaps = [];
  let offset = 0;
  for (const word of words) {
    const start = text.indexOf(word.text, offset);
    if (start < 0) return false;
    gaps.push(text.slice(offset, start));
    offset = start + word.text.length;
  }
  lane.animator.mount(lane.phrase, words, { vertical });
  const spans = Array.from(lane.phrase.children);
  gaps.forEach((gap, i) => { if (gap) spans[i].before(gap); });
  if (offset < text.length) lane.phrase.append(text.slice(offset));
  return true;
}

function renderLane(lane, line, role) {
  const vertical = appearance.orientation === 'vertical';
  const karaokeMode = appearance.karaokeMode;
  if (lane.line === line && lane.role === role && lane.vertical === vertical && lane.karaokeMode === karaokeMode) return;
  const words = karaokeMode !== 'off' && role === 'current' && line?.words?.length && !JOINED_TEXT.test(line.text) ? line.words : null;
  if (lane.line?.text !== line?.text || lane.words !== words || (words && lane.vertical !== vertical)) {
    lane.animator.clear();
    lane.phrase.replaceChildren();
    const timed = words && mountWords(lane, line.text, words, vertical);
    if (!timed) lane.phrase.textContent = line?.text || '';
    lane.element.dataset.timed = String(Boolean(timed));
  }
  lane.element.dataset.role = role;
  lane.roma.textContent = line?.roma || '';
  lane.translation.textContent = line?.translation || '';
  lane.line = line;
  lane.words = words;
  lane.role = role;
  lane.vertical = vertical;
  lane.karaokeMode = karaokeMode;
}

function paint(ms) {
  const frame = !sheet.hidden && playback.frame(ms);
  const double = appearance.layout === 'double';
  const firstSlot = double && frame ? frame.index % 2 : 0;
  lanes.forEach((lane, i) => {
    const first = i === firstSlot;
    const line = first ? frame?.first : double ? frame?.next : null;
    const role = first ? (frame?.active ? 'current' : 'cue') : 'next';
    renderLane(lane, line, role);
    if (role === 'current' && lane.words) {
      lane.animator.sync({ currentMs: ms }, {
        playing: playback.state.playing && renderer.isVisible(),
        playbackRate: playback.state.playbackRate, force: forceSync,
      });
    }
  });
  forceSync = false;
  const status = playback.awaitingState ? 'loading' : playback.state?.status || 'idle';
  const message = { idle: '等待播放', empty: '暂无歌词', loading: '正在同步歌词' }[status] || '';
  if (notice.textContent !== message) notice.textContent = message;
  notice.hidden = !message;
}

// ResizeObserver sees the untransformed sizes when the text, window or loaded
// typeface changes. A playback tick never measures or reflows either lane.
const fit = new ResizeObserver(() => {
  const vertical = appearance.orientation === 'vertical';
  for (const lane of lanes) {
    const available = vertical ? lane.element.clientHeight : lane.element.clientWidth;
    if (!available) continue;
    for (const text of [lane.phrase, lane.roma, lane.translation]) {
      const length = vertical ? text.offsetHeight : text.offsetWidth;
      text.style.setProperty('--fit', Math.min(1, available / (length || 1)));
    }
  }
});
for (const lane of lanes) {
  fit.observe(lane.element);
  fit.observe(lane.phrase);
  fit.observe(lane.roma);
  fit.observe(lane.translation);
}

function style(value) {
  appearance = normalizeFloatingLyricAppearance(value);
  const a = appearance;
  Object.assign(document.body.dataset, {
    orientation: a.orientation, layout: a.layout, align: a.alignment, dimNext: a.dimNextLine,
    translation: a.showTranslation, roma: a.showRoma, traditional: a.traditionalMode, shadow: a.shadow,
    karaoke: a.karaokeMode,
  });
  const mode = a.karaokeMode === 'discrete' ? 'discrete' : LyricWordAnimator.supported() ? 'waapi' : 'manual';
  for (const lane of lanes) lane.animator.setMode(mode);
  const layout = getFloatingLyricLayout(a);
  const shadow = [
    `${a.shadowOffsetX / 3}px ${a.shadowOffsetY / 3}px ${a.shadowBlur / 3}px ${colorWithAlpha(a.shadowColor, a.shadowIntensity * 217 / 255)}`,
    `${a.shadowOffsetX}px ${a.shadowOffsetY}px ${a.shadowBlur}px ${colorWithAlpha(a.shadowColor, a.shadowIntensity * 168 / 255)}`,
  ].join(', ');
  const properties = {
    '--family': withMultilingualFallback(a.fontFamily === 'system' ? '"Microsoft YaHei UI"' : a.fontFamily),
    '--size': `${a.fontSize}px`, '--weight': a.fontWeight, '--sung': a.sungColor,
    '--letter-spacing': `${a.letterSpacing}em`, '--line-gap': `${a.lineGap}px`,
    '--unsung': a.unsungColor, '--stroke': a.strokeColor, '--stroke-width': `${a.strokeEnabled ? a.strokeWidth : 0}px`,
    '--text-shadow': shadow, '--opacity': a.opacity, '--next-opacity': a.nextLineOpacity,
    '--translation-scale': a.translationScale, '--translation-opacity': a.translationOpacity,
    '--base-length': `${layout.baseLength}px`,
    '--block-padding': `${layout.blockPadding}px`, '--inline-padding': `${layout.inlinePadding}px`,
  };
  for (const [name, value] of Object.entries(properties)) sheet.style.setProperty(name, value);
}

function refresh() {
  const paused = playback.state?.status === 'ready' && !playback.state.playing;
  sheet.hidden = !open || (appearance.hideOnPause && paused);
  renderer.setEnabled(!sheet.hidden && !playback.awaitingState && playback.state?.status === 'ready'
    && Boolean(playback.lines.length || playback.sample));
  paint(renderer.getPosition().currentMs);
}

style(appearance);
refresh();
const unsubscribe = bridge.onUpdate(({ kind, value }) => {
  if (kind === 'state') {
    const previous = playback.state;
    if (!playback.setState(value)) return;
    forceSync = value.discontinuity === true || value.generation !== previous?.generation
      || value.trackTitle !== previous?.trackTitle || previous?.artists?.join('\n') !== value.artists?.join('\n');
    renderer.setState({ ...value, discontinuity: forceSync });
  } else if (kind === 'timeline') playback.setTimeline(value);
  else if (kind === 'appearance') style(value);
  else if (kind === 'status') {
    open = value.open === true;
    document.body.dataset.locked = String(value.locked === true);
  } else return;
  refresh();
});

window.addEventListener('pagehide', () => {
  unsubscribe();
  renderer.dispose();
  fit.disconnect();
  for (const lane of lanes) lane.animator.dispose();
}, { once: true });
