import { resolveAdvancedLyricSettings } from '../shared/advanced-lyric-appearance.js';
import { ADVANCED_LYRIC_CATALOG } from '../shared/advanced-lyric-catalog.js';
import { getLyricMotionBudget } from '../shared/lyric-line-index.js';
import { parseHexColor, mixColor as mixColorValues } from '../shared/color-value.js';
import { createAdvancedLyricText, buildAdvancedLyricLayout } from './advanced-lyric-layouts.js';
import { advancedLyricKeyframes, advancedLyricWordAnimation, createAdvancedLyricMotion } from './advanced-lyric-motion.js';
import { buildAdvancedLyricChoreography } from './advanced-lyric-choreography.js';
import { describeAdvancedLyricLine, resolveAdvancedLyricLayout } from './advanced-lyric-variation.js';
import { addAdvancedLyricTreatment, addLyricInkSweep } from './advanced-lyric-treatments.js';
import { createLyricDial, measureLyricDial, mountDialNeighbours } from './advanced-lyric-dial.js';
import { measureAdvancedLyricRail } from './advanced-lyric-word-rail.js';
import { createLyricFontStack } from './desktop-lyric-styles.js';

const HEIGHT_BUDGET = { center: 46, duet: 29, offset: 25, split: 47, corners: 27, staircase: 22,
  diagonal: 22, vertical: 69, 'split-vertical': 69, emphasis: 21, initials: 51, 'outline-echo': 31,
  tiles: 20, ribbons: 20, speech: 27, postcard: 56, arc: 15, wave: 17, fan: 16, orbit: 15, bracket: 28, magazine: 23 };

function element(document, tag, className) {
  const node = document.createElement(tag);
  node.className = className;
  return node;
}

function rotateChoice(settings, enabledKey, sequenceKey, selectedKey, catalog, index) {
  if (!settings[enabledKey]) return settings[selectedKey];
  const selected = settings[sequenceKey].split(',').filter(Boolean);
  const choices = selected.length ? selected : ADVANCED_LYRIC_CATALOG[catalog].map(item => item.id);
  return choices[Math.max(0, index) % choices.length];
}

export function advancedLyricLineWindow(line, nextLine) {
  const startMs = Number(line?.startMs) || 0;
  const wordEnd = (line?.words || []).reduce((end, word) => Math.max(end, Number(word.endMs) || 0), startMs);
  const declaredEnd = Number(line?.endMs) || Number(nextLine?.startMs) || Math.max(startMs + 4000, wordEnd);
  const nextStart = Number(nextLine?.startMs) || declaredEnd;
  const endMs = wordEnd > startMs && nextStart - wordEnd > 2000
    ? Math.min(declaredEnd, wordEnd + 800) : declaredEnd;
  return { startMs, endMs: Math.max(startMs + 1, endMs) };
}

function withOpacity(color, opacity) {
  const { r, g, b, alpha } = parseHexColor(color);
  return `rgba(${r}, ${g}, ${b}, ${alpha * opacity})`;
}

function mixColor(color, base, proportion) {
  const mixed = mixColorValues(parseHexColor(color), parseHexColor(base), proportion);
  const channels = ['r', 'g', 'b'].map(key => Math.round(mixed[key]));
  return `rgba(${channels.join(', ')}, ${mixed.alpha})`;
}

function textShadow(settings) {
  const s = settings, shadows = [], strength = s.advancedLyricEffectStrength;
  if (s.advancedLyricStrokeEnabled && s.advancedLyricStrokeLayers > 1) {
    for (let layer = s.advancedLyricStrokeLayers - 1; layer > 0; layer--) {
      const radius = s.advancedLyricStrokeWidth + layer * 2;
      const color = layer === 1 ? s.advancedLyricAccentColor : s.advancedLyricSecondaryColor;
      for (let point = 0; point < 8; point++) {
        const angle = point * Math.PI / 4;
        shadows.push(`${(Math.cos(angle) * radius).toFixed(2)}px ${(Math.sin(angle) * radius).toFixed(2)}px 0 ${color}`);
      }
    }
  }
  if (s.advancedLyricEmbossEnabled) shadows.push('0 -0.025em 0 #ffffffa8', '0 0.035em 0 #00000090');
  if (s.advancedLyricChromaticEnabled) shadows.push(`${0.035 + strength * 0.055}em 0 0 ${s.advancedLyricAccentColor}`, `${-0.035 - strength * 0.055}em 0 0 ${s.advancedLyricSecondaryColor}`);
  if (s.advancedLyricExtrudeEnabled) {
    const layers = Math.round(3 + strength * 7);
    for (let index = 1; index <= layers; index++) shadows.push(`${index}px ${index}px 0 ${s.advancedLyricStrokeColor}`);
  }
  if (s.advancedLyricEchoEnabled) shadows.push(`0.12em 0.13em 0 ${withOpacity(s.advancedLyricAccentColor, 0.45)}`, `0.24em 0.26em 0 ${withOpacity(s.advancedLyricSecondaryColor, 0.25)}`);
  if (s.advancedLyricGlowEnabled || s.advancedLyricMaterial === 'neon') {
    shadows.push(`0 0 ${(0.12 + strength * 0.2) * s.advancedLyricGlowRadius}em ${withOpacity(s.advancedLyricAccentColor, s.advancedLyricGlowOpacity)}`,
      `0 0 ${(0.22 + strength * 0.3) * s.advancedLyricGlowRadius}em ${withOpacity(s.advancedLyricAccentColor, 0.5 * s.advancedLyricGlowOpacity)}`);
  }
  if (s.advancedLyricShadowEnabled) {
    const angle = s.advancedLyricShadowAngle * Math.PI / 180;
    const distance = 0.055 * s.advancedLyricShadowDistance;
    const x = Number((Math.cos(angle) * distance).toFixed(5));
    const y = Number((Math.sin(angle) * distance).toFixed(5));
    shadows.push(`${x}em ${y}em ${(0.08 + strength * 0.08) * s.advancedLyricShadowBlur}em ${s.advancedLyricShadowColor}`);
  }
  return shadows.join(', ') || 'none';
}

export function createAdvancedLyricRenderer(root) {
  const document = root.ownerDocument || globalThis.document;
  const motion = createAdvancedLyricMotion();
  const position = element(document, 'div', 'advanced-lyric-position');
  const fit = element(document, 'div', 'advanced-lyric-fit');
  const art = element(document, 'div', 'advanced-lyric-art');
  art.setAttribute('aria-hidden', 'true');
  fit.append(art);
  position.append(fit);
  root.replaceChildren(position);
  root.classList.add('advanced-lyric-renderer');
  root.setAttribute('role', 'img');
  let settings = resolveAdvancedLyricSettings();
  let settingsSignature = '';
  let frame = null;
  let line = null;
  let nextLine = null;
  let lineIndex = -1;
  let trackTitle = '';
  let visible = !root.hidden;
  let disposed = false;
  let dirty = true;
  let items = [];
  let rail = null;
  let layout = 'center';
  let reducedMotion = false;
  let lineWindow = { startMs: 0, endMs: 1 };
  let currentUnits = null;
  let keepWordRuns = false;
  let contentVisible = null;
  const media = document.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)');
  reducedMotion = media?.matches === true;

  function applySurface() {
    const s = settings;
    root.style.fontFamily = createLyricFontStack(s.advancedLyricFontFamily);
    root.style.fontWeight = s.advancedLyricFontWeight;
    root.style.fontStyle = s.advancedLyricFontStyle;
    root.style.opacity = String(s.advancedLyricOpacity);
    root.style.setProperty('--advanced-text', s.advancedLyricTextColor);
    root.style.setProperty('--advanced-accent', s.advancedLyricAccentColor);
    root.style.setProperty('--advanced-secondary', s.advancedLyricSecondaryColor);
    for (const [tone, values] of Object.entries({ text: [35, 55, 75], accent: [24, 70, 77], secondary: [28, 45, 72] })) {
      const color = s[`advancedLyric${tone[0].toUpperCase()}${tone.slice(1)}Color`];
      for (const opacity of values) root.style.setProperty(`--advanced-${tone}-${opacity}`, withOpacity(color, opacity / 100));
    }
    root.style.setProperty('--advanced-postcard', mixColor(s.advancedLyricAccentColor, '#201c26', 0.24));
    root.style.setProperty('--advanced-fan', mixColor(s.advancedLyricAccentColor, '#211b28', 0.18));
    root.style.setProperty('--advanced-accent-ribbon', mixColor(s.advancedLyricAccentColor, '#14101b', 0.85));
    root.style.setProperty('--advanced-secondary-ribbon', mixColor(s.advancedLyricSecondaryColor, '#14101b', 0.85));
    root.style.setProperty('--advanced-stroke', s.advancedLyricStrokeColor);
    root.style.setProperty('--advanced-stroke-width', `${s.advancedLyricStrokeEnabled ? s.advancedLyricStrokeWidth : 0}px`);
    root.style.setProperty('--advanced-letter-spacing', `${s.advancedLyricLetterSpacing}em`);
    root.style.setProperty('--advanced-line-height', String(s.advancedLyricLineHeight));
    root.style.setProperty('--advanced-subtitle-gap', String(s.advancedLyricSubtitleGap));
    root.style.setProperty('--advanced-highlight-opacity', String(s.advancedLyricHighlightOpacity));
    root.style.setProperty('--advanced-gradient-angle', `${s.advancedLyricGradientAngle}deg`);
    root.style.setProperty('--advanced-texture-scale', String(s.advancedLyricTextureScale));
    root.style.setProperty('--advanced-text-shadow', textShadow(s));
    root.dataset.material = s.advancedLyricMaterial;
    root.classList.toggle('is-hollow', s.advancedLyricHollowEnabled || s.advancedLyricMaterial === 'outline');
    position.style.left = `${s.advancedLyricPositionX}%`;
    position.style.top = `${s.advancedLyricPositionY}%`;
    position.style.width = `${s.advancedLyricWidth}%`;
    position.style.transform = `translate(-50%, -50%) rotate(${s.advancedLyricRotate}deg) scale(${s.advancedLyricScale})`;
  }

  function measure() {
    if (!visible || disposed || !items.length) return;
    const width = position.clientWidth, height = position.clientHeight;
    if (!width || !height) return;
    art.style.setProperty('--advanced-stage-width', `${width}px`);
    art.style.setProperty('--advanced-stage-height', `${height}px`);
    fit.style.transform = 'none';
    const dial = layout === 'escapement' && measureLyricDial(art, width, height, settings.advancedLyricDialRadius,
      settings.advancedLyricShowTranslation && line.translation);
    // First estimate all sizes, then read them in one batch. No frame-loop
    // measurement and no per-character measurement is needed.
    for (const entry of items) {
      const { item, node, text, units } = entry;
      const dialPhrase = item.choreography === 'escapement';
      const availableWidth = dialPhrase ? dial.labelWidth : width * item.width / 100;
      if (item.choreography === 'word-rail') {
        rail = measureAdvancedLyricRail({ node, text, units, width: availableWidth, height, settings, reducedMotion });
        if (rail) continue;
      }
      const maxHeight = dialPhrase ? dial.maxHeight : height * (item.maxHeight || (item.translation ? 12 : HEIGHT_BUDGET[layout] || 30)) / 100;
      const count = units.reduce((sum, unit) => sum + [...unit.text].reduce((length, ch) => length + (/\s/u.test(ch) ? 0.3 : /[\x20-\x7e]/u.test(ch) ? 0.58 : 1), 0), 0);
      const padding = item.plate ? 0.7 : 0;
      const requestedSize = dialPhrase ? Math.min(settings.advancedLyricFontSize, dial.fontLimit)
        : settings.advancedLyricFontSize * item.size * (item.translation ? settings.advancedLyricTranslationScale : 1);
      const size = Math.max(3, item.vertical
        ? Math.min(requestedSize, maxHeight / Math.max(1, count + padding), availableWidth * 0.7)
        : Math.max(...[1, 2, 3].map(rows => Math.min(requestedSize,
          maxHeight / (rows * settings.advancedLyricLineHeight + padding), availableWidth * rows / Math.max(1, count + padding)))));
      node.style.fontSize = `${size}px`;
      text.style.maxHeight = item.vertical ? `${maxHeight}px` : '';
      entry.size = size;
      entry.maxHeight = maxHeight;
      entry.availableWidth = availableWidth;
    }
    const fittedItems = rail ? items.filter(entry => entry.item.choreography !== 'word-rail') : items;
    const corrections = fittedItems.map(entry => ({ entry, ratio: Math.min(1,
      entry.availableWidth / Math.max(1, entry.text.scrollWidth),
      entry.maxHeight / Math.max(1, entry.node.offsetHeight)) }));
    for (const { entry, ratio } of corrections) if (ratio < 0.99) entry.node.style.fontSize = `${Math.max(3, entry.size * ratio)}px`;
    // The subtitle pair centers itself with flex. The dial is anchored at the left edge.
    if (layout === 'subtitle-pair' || dial) return;
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
    for (const { node, item, poses } of items) {
      const nodeWidth = node.offsetWidth, nodeHeight = node.offsetHeight;
      for (const pose of poses || [{ ...item, scale: item.fitScale || 1 }]) {
        const radians = pose.rotation * Math.PI / 180;
        const w = nodeWidth * pose.scale, h = nodeHeight * pose.scale;
        const halfWidth = (Math.abs(Math.cos(radians)) * w + Math.abs(Math.sin(radians)) * h) / 2;
        const halfHeight = (Math.abs(Math.sin(radians)) * w + Math.abs(Math.cos(radians)) * h) / 2;
        const x = width * pose.x / 100, y = height * pose.y / 100;
        left = Math.min(left, x - halfWidth); right = Math.max(right, x + halfWidth);
        top = Math.min(top, y - halfHeight); bottom = Math.max(bottom, y + halfHeight);
      }
      if (item.choreography) {
        left = Math.min(left, width * 0.05); right = Math.max(right, width * 0.95);
        top = Math.min(top, height * 0.05); bottom = Math.max(bottom, height * 0.9);
      }
    }
    const scale = Math.min(1, width * 0.96 / Math.max(1, right - left), height * 0.94 / Math.max(1, bottom - top));
    const x = (left + right) / 2, y = (top + bottom) / 2;
    fit.style.transformOrigin = `${x}px ${y}px`;
    fit.style.transform = `translate(${width / 2 - x}px, ${height / 2 - y}px) scale(${scale})`;
    // Re-resolve percentage-based spatial tracks after a resize/font change.
    // This only runs for measurement events, never in the playback frame loop.
    if (frame) {
      motion.suspend();
      if (contentVisible) motion.sync({ ...frame, discontinuity: true });
      rail?.sync(frame.currentMs);
    }
  }

  function addDecoration(type) {
    if (type === 'none') return;
    const decoration = element(document, 'div', 'advanced-lyric-decoration');
    decoration.dataset.decoration = type;
    if (['stars', 'dots', 'corners', 'viewfinder'].includes(type)) {
      const count = ['corners', 'viewfinder'].includes(type) ? 4 : 8;
      for (let index = 0; index < count; index++) {
        const mark = element(document, 'i', 'advanced-lyric-mark');
        mark.style.setProperty('--mark-index', String(index));
        mark.style.left = `${[8, 89, 15, 82, 5, 94, 27, 73][index]}%`;
        mark.style.top = `${[16, 20, 73, 69, 45, 47, 9, 80][index]}%`;
        decoration.append(mark);
      }
    }
    art.append(decoration);
  }

  function build() {
    dirty = false;
    motion.clear();
    items = [];
    rail = null;
    art.replaceChildren();
    if (!line?.text) { root.setAttribute('aria-label', '暂无歌词'); return; }
    const s = settings;
    const selectedLayout = rotateChoice(s, 'advancedLyricRotateLayouts', 'advancedLyricLayoutSequence', 'advancedLyricLayout', 'layouts', lineIndex);
    if (!currentUnits || keepWordRuns !== (selectedLayout === 'word-rail')) {
      keepWordRuns = selectedLayout === 'word-rail';
      currentUnits = createAdvancedLyricText({ ...line, endMs: Number(line.endMs) || lineWindow.endMs }, { keepWordRuns });
    }
    const profile = describeAdvancedLyricLine(currentUnits, trackTitle);
    layout = resolveAdvancedLyricLayout(selectedLayout, profile);
    const entrance = rotateChoice(s, 'advancedLyricRotateMotions', 'advancedLyricMotionSequence', 'advancedLyricEnter', 'enters', lineIndex);
    root.dataset.layout = layout;
    root.setAttribute('aria-label', line.text);
    const window = lineWindow;
    const duration = Math.min(s.advancedLyricMotionDuration, (window.endMs - window.startMs) * 0.3);
    const enterStart = frame.displayMs ?? window.startMs;
    const enterDuration = frame.displayMs == null ? duration : Math.min(duration, getLyricMotionBudget(window.startMs, enterStart));
    const units = currentUnits;
    const sungEnd = Math.max(...units.map(unit => unit.startMs + (unit.endMs - unit.startMs) * unit.fillEnd));
    const exitStart = Math.max(window.endMs - duration * 0.55, sungEnd);
    const dialWholeLine = layout === 'escapement' && s.advancedLyricDialAdvance === 'line' && Boolean(frame.lines?.[lineIndex]);
    const plan = buildAdvancedLyricLayout(layout, units, { profile, dialWholeLine });
    const choreographed = Boolean(plan[0]?.choreography);
    const choreography = choreographed && layout !== 'escapement' ? buildAdvancedLyricChoreography(layout, plan, units,
      { ...window, duration, profile, amount: reducedMotion ? 0 : s.advancedLyricMotionAmount, hideUnsung: !reducedMotion && s.advancedLyricHideUnsung }) : [];
    addDecoration(s.advancedLyricDecoration);
    const pendingMotion = [];
    const addTreatmentMotion = (target, frames, timing) => pendingMotion.push(() => motion.add(target, frames, timing));
    const mountOnDial = layout === 'escapement' && createLyricDial(art, plan, {
      startMs: dialWholeLine ? Math.min(enterStart, window.startMs) : window.startMs,
      endMs: window.endMs, duration, amount: reducedMotion ? 0 : s.advancedLyricMotionAmount,
      lineIndex: dialWholeLine ? lineIndex : null,
    }, addTreatmentMotion);
    if (dialWholeLine) items = mountDialNeighbours(art, frame.lines, lineIndex, s.advancedLyricHideUnsung, mountOnDial);
    if (s.advancedLyricShowTranslation && line.translation) {
      const subtitle = layout === 'subtitle-pair';
      plan.push({ start: 0, end: 1, x: 50, y: mountOnDial ? 92 : 97, width: 85, size: subtitle ? 0.52 : 0.38,
        maxHeight: subtitle ? 22 : 12, rotation: 0, source: 'translation', translation: true });
    }
    plan.forEach((item, ordinal) => {
      const itemUnits = item.translation ? createAdvancedLyricText({ text: line.translation,
        startMs: Math.min(...units.map(unit => unit.startMs)), endMs: sungEnd }) : units.slice(item.start, item.end);
      const itemStart = item.startMs ?? Math.min(...itemUnits.map(unit => unit.startMs + (unit.endMs - unit.startMs) * unit.fillStart));
      const node = element(document, 'div', 'advanced-lyric-item');
      node.dataset.source = item.source;
      if (item.plate) node.dataset.plate = item.plate;
      if (item.tone) node.dataset.tone = item.tone;
      if (item.treatment) node.dataset.treatment = item.treatment;
      if (item.vertical) node.classList.add('is-vertical');
      const dialPhrase = mountOnDial && !item.translation;
      if (!dialPhrase) {
        node.style.left = `${item.x}%`; node.style.top = `${item.y}%`; node.style.width = `${item.width}%`;
        if (layout !== 'subtitle-pair') node.style.transform = `translate(-50%, -50%) rotate(${item.rotation}deg)`;
      }
      node.style.textAlign = item.align || 'center';
      if (item.align) node.dataset.align = item.align;
      const enter = element(document, 'div', 'advanced-lyric-enter');
      const stage = element(document, 'div', 'advanced-lyric-stage');
      const hold = element(document, 'div', 'advanced-lyric-hold');
      const exit = element(document, 'div', 'advanced-lyric-exit');
      const text = element(document, 'div', 'advanced-lyric-text');
      let wordRun = null;
      itemUnits.forEach((unit, index) => {
        const reveal = element(document, 'span', 'advanced-lyric-reveal');
        const glyph = element(document, 'span', 'advanced-lyric-glyph');
        glyph.dataset.text = unit.text;
        const ink = element(document, 'span', 'advanced-lyric-ink');
        ink.textContent = unit.text;
        glyph.append(ink);
        reveal.append(glyph);
        if (/^[A-Za-z0-9]+$/u.test(unit.text) && !item.vertical) {
          if (!wordRun) { wordRun = element(document, 'span', 'advanced-lyric-word-run'); text.append(wordRun); }
          wordRun.append(reveal);
        } else {
          wordRun = null;
          text.append(reveal);
        }
        const begin = unit.startMs + (unit.endMs - unit.startMs) * unit.fillStart;
        const end = unit.startMs + (unit.endMs - unit.startMs) * unit.fillEnd;
        if (!item.translation && !item.decorative) addAdvancedLyricTreatment({ layout, reveal, glyph, ink, unit,
          index, ordinal: item.start + index, count: itemUnits.length, startMs: item.phraseReveal ? itemStart : begin,
          endMs: item.phraseReveal ? itemStart + Math.min(450, (item.endMs - itemStart) * 0.25) : end,
          lineEndMs: window.endMs, duration, amount: s.advancedLyricMotionAmount, profile,
          hideUnsung: s.advancedLyricHideUnsung, reducedMotion, add: addTreatmentMotion });
        if (s.advancedLyricHideUnsung && !item.phraseReveal) {
          const revealDuration = Math.min(duration, 280, Math.max(1, (end - begin) * 0.7));
          if (unit.revealAsRun) {
            pendingMotion.push(() => motion.add(reveal,
              [{ clipPath: item.vertical ? 'inset(0 0 100% 0)' : 'inset(0 100% 0 0)' }, { clipPath: 'inset(0 0 0 0)' }],
              { startMs: begin, endMs: end, easing: 'linear' }));
          } else if (reducedMotion) {
            pendingMotion.push(() => motion.add(reveal, [{ opacity: 0 }, { opacity: 1 }],
              { startMs: begin - 1, endMs: begin, easing: 'steps(1, end)' }));
          } else {
            pendingMotion.push(() => motion.add(reveal,
              advancedLyricKeyframes('enter', item.choreography ? 'fade' : entrance, s.advancedLyricMotionAmount, item.start + index),
              { startMs: begin, endMs: begin + revealDuration }));
          }
        }
        if (item.source !== 'current' || item.decorative || item.phraseReveal || s.advancedLyricWordMotion === 'none') return;
        const highlight = element(document, 'span', 'advanced-lyric-highlight');
        highlight.textContent = unit.text;
        glyph.append(highlight);
        const soft = s.advancedLyricWordProgress && ['soft-fill', 'sustain'].includes(s.advancedLyricWordMotion);
        if (soft) highlight.classList.add('is-soft');
        const fillFrames = soft
          ? [{ maskPosition: item.vertical ? '0 100%' : '100% 0', webkitMaskPosition: item.vertical ? '0 100%' : '100% 0' },
            { maskPosition: '0% 0%', webkitMaskPosition: '0% 0%' }]
          : [{ clipPath: item.vertical ? 'inset(0 0 100% 0)' : 'inset(0 100% 0 0)' }, { clipPath: 'inset(0 0 0 0)' }];
        pendingMotion.push(() => motion.add(highlight, fillFrames, s.advancedLyricWordProgress
          ? { startMs: begin, endMs: end, easing: 'linear' }
          : { startMs: begin - 1, endMs: begin, easing: 'steps(1, end)' }));
        if (!reducedMotion) pendingMotion.push(() => {
          const track = advancedLyricWordAnimation(s.advancedLyricWordMotion, { startMs: begin, endMs: end,
            lineEndMs: window.endMs, timed: unit.timed === true && !unit.revealAsRun,
            amount: s.advancedLyricMotionAmount, ordinal: index, color: s.advancedLyricAccentColor });
          if (track) motion.add(glyph, track.frames, track);
        });
      });
      exit.append(text); hold.append(exit); stage.append(hold); enter.append(stage); node.append(enter);
      if (dialPhrase) mountOnDial(node, stage, dialWholeLine ? lineIndex : ordinal);
      else art.append(node);
      items.push({ item, node, text, units: itemUnits, poses: choreography[ordinal]?.poses });
      if (item.plate === 'sweep') {
        const last = itemUnits.at(-1);
        const sweepEnd = item.phraseReveal ? Math.min(item.endMs, itemStart + duration)
          : Math.min(item.endMs, last.startMs + (last.endMs - last.startMs) * last.fillEnd);
        addLyricInkSweep(text, itemStart, sweepEnd, reducedMotion, addTreatmentMotion);
      }
      if (item.choreography && !dialPhrase) pendingMotion.push(() => {
        const track = choreography[ordinal];
        motion.add(stage, track.frames, track);
      });
      // A colour block is laid down from the flow side as its phrase begins.
      if (item.plate === 'block') {
        text.style.backgroundPosition = profile.direction === -1 ? '100% 0' : '0 0';
        if (s.advancedLyricHideUnsung && !reducedMotion) pendingMotion.push(() => motion.add(text,
          [{ backgroundSize: '0% 100%' }, { backgroundSize: '100% 100%' }],
          { startMs: itemStart, endMs: itemStart + Math.max(1, Math.min(duration * 0.6, 260, ((item.endMs ?? window.endMs) - itemStart) * 0.3)) }));
      }
      if (s.advancedLyricHideUnsung) pendingMotion.push(() => motion.add(enter, [{ opacity: 0 }, { opacity: 1 }],
        item.phraseReveal && !reducedMotion
          ? { startMs: itemStart, endMs: itemStart + Math.min(180, duration, (item.endMs - itemStart) * 0.15) }
          : { startMs: itemStart - 1, endMs: itemStart, easing: 'steps(1, end)' }));
      if (!reducedMotion && !item.decorative && !(dialWholeLine && dialPhrase)) {
        const delay = Math.min(enterDuration * 0.3, ordinal * 28);
        pendingMotion.push(() => {
          if (!s.advancedLyricHideUnsung && enterDuration > 0) motion.add(enter,
            advancedLyricKeyframes('enter', item.choreography ? 'fade' : entrance, s.advancedLyricMotionAmount, ordinal),
            { startMs: enterStart + delay, endMs: enterStart + enterDuration });
          if (!item.choreography) motion.add(hold, advancedLyricKeyframes('hold', s.advancedLyricHold, s.advancedLyricMotionAmount, ordinal),
            { startMs: Math.max(window.startMs, itemStart) + duration, endMs: exitStart, duration: 2600 + ordinal * 80, loop: true, easing: 'ease-in-out' });
          if (exitStart < window.endMs) motion.add(exit, advancedLyricKeyframes('exit', item.choreography ? 'rise' : s.advancedLyricExit, s.advancedLyricMotionAmount, ordinal),
            { startMs: exitStart, endMs: window.endMs, easing: 'cubic-bezier(0.7, 0, 0.84, 0)' });
        });
      }
    });
    measure();
    pendingMotion.forEach(add => add());
  }

  function renderFrame(value) {
    if (disposed) return;
    const cueChanged = frame?.displayMs !== value.displayMs;
    const dialLinesChanged = layout === 'escapement' && settings.advancedLyricDialAdvance === 'line' && frame?.lines !== value.lines;
    frame = value;
    if (cueChanged || dialLinesChanged || line !== value.line || nextLine !== value.nextLine || lineIndex !== value.index || trackTitle !== value.trackTitle) {
      line = value.line; nextLine = value.nextLine; lineIndex = value.index; trackTitle = value.trackTitle;
      lineWindow = advancedLyricLineWindow(line, nextLine);
      currentUnits = null;
      dirty = true;
    }
    if (!visible) return;
    if (dirty) build();
    const { startMs, endMs } = lineWindow;
    const visibleStart = settings.advancedLyricHideUnsung ? startMs : value.displayMs ?? startMs;
    const hasContent = Boolean(line?.text) && value.currentMs >= visibleStart && value.currentMs < endMs;
    if (contentVisible !== hasContent) {
      contentVisible = hasContent;
      art.style.visibility = hasContent ? 'visible' : 'hidden';
      if (!hasContent) motion.suspend();
    }
    if (hasContent) {
      motion.sync(value);
      rail?.sync(value.currentMs);
    }
  }

  function applySettings(raw) {
    if (disposed) return;
    const next = resolveAdvancedLyricSettings(raw);
    // Visibility belongs to the host. A disabled output can still be edited in
    // its dedicated preview, and toggling output must not reconstruct glyphs.
    const { desktopLyricEnabled, advancedLyricEnabled, ...appearance } = next;
    const signature = JSON.stringify(appearance);
    if (signature === settingsSignature) return;
    const structural = ['Layout', 'DialAdvance', 'HideUnsung', 'WordProgress', 'ShowTranslation', 'FontFamily', 'FontWeight', 'FontStyle', 'FontSize', 'LetterSpacing', 'LineHeight',
      'Enter', 'Hold', 'Exit', 'WordMotion', 'MotionDuration', 'MotionAmount', 'RotateLayouts', 'LayoutSequence',
      'RotateMotions', 'MotionSequence', 'Decoration'];
    const rebuild = structural.some(key => settings[`advancedLyric${key}`] !== next[`advancedLyric${key}`]);
    const remeasure = settings.advancedLyricWidth !== next.advancedLyricWidth
      || settings.advancedLyricDialRadius !== next.advancedLyricDialRadius
      || settings.advancedLyricTranslationScale !== next.advancedLyricTranslationScale
      || (settings.advancedLyricMaterial === 'marker') !== (next.advancedLyricMaterial === 'marker');
    settings = next; settingsSignature = signature;
    dirty ||= rebuild;
    applySurface();
    if (visible && frame) renderFrame(frame);
    if (visible && remeasure && !rebuild) measure();
  }

  function setVisible(value) {
    if (disposed || visible === Boolean(value)) return;
    visible = Boolean(value);
    root.hidden = !visible;
    if (!visible) {
      motion.suspend();
      resizeObserver?.disconnect();
    } else {
      resizeObserver?.observe(root);
      const rebuilding = frame !== null && dirty;
      if (frame) renderFrame({ ...frame, discontinuity: true });
      if (!rebuilding) measure();
    }
  }

  const onFontLoad = () => { if (visible) measure(); };
  const onMotionPreference = event => {
    reducedMotion = event.matches;
    dirty = true;
    if (visible && frame) renderFrame(frame);
  };
  const resizeObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null;
  if (visible) resizeObserver?.observe(root);
  document.fonts?.addEventListener?.('loadingdone', onFontLoad);
  media?.addEventListener?.('change', onMotionPreference);
  applySurface();

  return { applySettings, renderFrame, setVisible,
    dispose() {
      if (disposed) return;
      disposed = true;
      motion.clear();
      resizeObserver?.disconnect();
      document.fonts?.removeEventListener?.('loadingdone', onFontLoad);
      media?.removeEventListener?.('change', onMotionPreference);
      root.replaceChildren();
      items = []; frame = null; line = null; nextLine = null;
    },
  };
}
