// The moving rail needs measurable words in left-to-right reading order.
// Other scripts keep the renderer's shaped, wrapped line.
const OTHER_SCRIPT = /[^\p{sc=Latin}\p{sc=Greek}\p{sc=Cyrillic}\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}\p{sc=Bopomofo}\p{sc=Common}\p{sc=Inherited}]/u;
const LINE_OR_DIRECTION_BREAK = /[\r\n\v\f\u0085\u2028\u2029\p{Bidi_Control}\p{Join_Control}]/u;

function timedWords(units) {
  if (!units.some(unit => /[\p{L}\p{N}\p{S}]/u.test(unit.text))) return null;
  const words = [];
  for (const [index, unit] of units.entries()) {
    if ((unit.revealAsRun && !unit.railParts) || OTHER_SCRIPT.test(unit.text) || LINE_OR_DIRECTION_BREAK.test(unit.text)) return null;
    for (const part of unit.railParts || [unit]) {
      const { text, token, startMs, endMs } = part;
      // Separators occupy space without supplying a sung interval.
      if (token == null || !text.trim()) {
        if (/[^\s\p{P}]/u.test(text)) return null;
        continue;
      }
      if (!part.timed || !Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return null;
      const previous = words.at(-1);
      if (previous?.token === token) {
        if (previous.startMs !== startMs || previous.endMs !== endMs) return null;
        previous.last = index;
      } else {
        if (previous && startMs < previous.endMs) return null;
        const start = part.offset - unit.offset;
        words.push({ token, startMs, endMs, first: index, last: index, start, end: start + text.length });
      }
    }
  }
  return words.length ? words : null;
}

function wrappedLine(node, text) {
  if (node.classList.contains('is-word-rail')) {
    node.classList.remove('is-word-rail', 'rail-before', 'rail-after');
    node.style.fontSize = '';
    text.style.translate = '';
  }
  return null;
}

function wordAt(words, ms) {
  let low = 0, high = words.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (words[mid].startMs <= ms) low = mid + 1;
    else high = mid;
  }
  return words[Math.max(0, low - 1)];
}

function measureRun(reveal, unit, settings) {
  const ink = reveal.querySelector('.advanced-lyric-ink').firstChild;
  const range = reveal.ownerDocument.createRange();
  function caret(offset) {
    range.setStart(ink, offset);
    range.collapse(true);
    return range.getBoundingClientRect().left;
  }
  // Carets in the same text node share the stage transform, including preview
  // zoom. Their fractions map back to the rail's untransformed layout width.
  const left = caret(0), span = caret(ink.length) - left;
  if (!span) return null;
  const fraction = offset => Math.min(1, Math.max(0, (caret(offset) - left) / span));
  const { startMs, endMs } = unit;
  const timeFraction = ms => (ms - startMs) / (endMs - startMs);
  const x = reveal.offsetLeft, width = reveal.offsetWidth;
  const highlight = reveal.querySelector('.advanced-lyric-highlight');
  const masks = [settings.advancedLyricHideUnsung && reveal, settings.advancedLyricWordProgress && highlight]
    .filter(Boolean).map(element => ({ element, animation: null }));
  const stops = [];
  let lastEnd;
  return {
    startMs, endMs, steppedHighlight: !settings.advancedLyricWordProgress && highlight,
    wordBounds(word) {
      const start = fraction(word.start), end = fraction(word.end);
      if (masks.length) {
        const at = timeFraction(word.startMs);
        if (stops.length) stops.push([at, lastEnd]); // Hold until this source word starts.
        stops.push([at, start], [timeFraction(word.endMs), end]);
      }
      lastEnd = word.endFraction = end;
      return [x + width * start, x + width * end];
    },
    syncMasks() {
      // Reuse the renderer's play/pause/seek tracks. A seek or suspension can
      // replace a mask animation; each new effect needs its source timing once.
      for (const mask of masks) {
        if (mask.animation && mask.animation.playState !== 'idle') continue;
        mask.animation = mask.element.getAnimations()[0];
        if (mask.animation) {
          const soft = mask.element.classList.contains('is-soft');
          mask.frames ??= stops.map(([offset, sung]) => {
            const remaining = `${(1 - sung) * 100}%`;
            return soft ? { offset, maskPosition: `${remaining} 0`, webkitMaskPosition: `${remaining} 0` }
              : { offset, clipPath: `inset(0 ${remaining} 0 0)` };
          });
          mask.animation.effect.setKeyframes(mask.frames);
        }
      }
    },
  };
}

/**
 * Measure one mounted current-line item. Width is its viewport width in layout
 * pixels and height is the stage height. Remeasure on line, font or size changes.
 * A null result hands the item back to the renderer's ordinary wrapped sizing.
 */
export function measureAdvancedLyricRail({ node, text, units, width, height, settings, reducedMotion }) {
  if (reducedMotion || width <= 0 || height <= 0) return wrappedLine(node, text);
  const words = timedWords(units);
  if (!words) return wrappedLine(node, text);

  const reveals = text.querySelectorAll('.advanced-lyric-reveal');
  if (reveals.length !== units.length) return wrappedLine(node, text);
  // Scale down from the configured size on narrow or shallow stages. At the
  // nominal 72px setting, budget twelve em across and five em of stage height.
  const size = settings.advancedLyricFontSize * Math.min(1, width / (12 * 72), height / (5 * 72));
  node.classList.add('is-word-rail');
  node.style.fontSize = `${size}px`;

  // Read untransformed boxes together. The positioned text is the offset
  // parent of each reveal, also inside the renderer's static ASCII word runs.
  const lineWidth = text.offsetWidth;
  if (!lineWidth || text.ownerDocument.defaultView.getComputedStyle(text).direction === 'rtl') return wrappedLine(node, text);
  const overflow = lineWidth - width;
  const runs = units.map((unit, index) => unit.railParts && measureRun(reveals[index], unit, settings));
  if (overflow <= 0 && !runs.some(Boolean)) {
    node.classList.remove('rail-before', 'rail-after');
    text.style.translate = '';
    return { sync() {} }; // CSS auto margins center the whole line.
  }

  const gutter = size * 0.25;
  for (const word of words) {
    let left, right;
    const run = runs[word.first];
    if (units[word.first].railParts) {
      if (!run) return wrappedLine(node, text);
      [left, right] = run.wordBounds(word);
    } else {
      left = reveals[word.first].offsetLeft;
      const last = reveals[word.last];
      right = last.offsetLeft + last.offsetWidth;
    }
    if (overflow <= 0) { word.from = word.to = 0; continue; }
    const min = Math.max(0, right + gutter - width);
    const max = Math.min(overflow, left - gutter);
    if (min > max) return wrappedLine(node, text); // The whole word must fit.
    // Follow the word across its sung interval within those two visibility
    // limits. Release the viewport to the line edges at the first and last word.
    word.from = word === words[0] ? min : Math.max(min, Math.min(max, left - width / 2));
    word.to = word === words.at(-1) ? max : Math.max(min, Math.min(max, right - width / 2));
  }

  let lastOffset, steppedRun;
  function sync(currentMs) {
    const word = wordAt(words, currentMs);
    const progress = Math.max(0, Math.min(1, (currentMs - word.startMs) / (word.endMs - word.startMs)));
    const run = runs[word.first];
    if (steppedRun && steppedRun !== run) {
      steppedRun.steppedHighlight.style.clipPath = currentMs < steppedRun.startMs ? 'inset(0 100% 0 0)' : 'inset(0)';
      steppedRun = null;
    }
    if (run?.steppedHighlight) {
      const fraction = currentMs < word.startMs ? 0 : currentMs >= run.endMs ? 1 : word.endFraction;
      run.steppedHighlight.style.clipPath = `inset(0 ${(1 - fraction) * 100}% 0 0)`;
      steppedRun = run;
    }
    if (run && currentMs >= run.startMs && currentMs < run.endMs) run.syncMasks();
    const offset = word.from + (word.to - word.from) * progress;
    if (lastOffset === offset) return;
    node.classList.toggle('rail-before', offset > 0.5);
    node.classList.toggle('rail-after', offset < overflow - 0.5);
    lastOffset = offset;
    text.style.translate = overflow > 0 ? `${-offset}px` : '';
  }
  sync(words[0].startMs);
  return { sync };
}
