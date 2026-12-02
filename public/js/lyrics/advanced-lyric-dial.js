import { createLyricDialFace } from './advanced-lyric-dial-face.js';

export function measureLyricDial(art, width, height, radiusPercent, hasTranslation) {
  // Leave a separate baseline for the translation of the whole source line.
  const dialHeight = hasTranslation ? height * 0.84 : height;
  const shortSide = Math.min(width, dialHeight);
  const radius = shortSide * radiusPercent / 100;
  const anchor = radius * 1.14;
  const maxHeight = Math.min(shortSide * 0.16, anchor * 0.4);
  const step = Math.max(12.5, Math.atan2(maxHeight * 0.85 + shortSide * 0.02, anchor) * 180 / Math.PI);
  art.style.setProperty('--dial-height', `${dialHeight}px`);
  art.style.setProperty('--dial-radius', `${radius}px`);
  art.style.setProperty('--dial-anchor', `${anchor}px`);
  art.style.setProperty('--dial-step', `${step}deg`);
  const labelWidth = Math.min(width - anchor - shortSide * 0.025, dialHeight * 1.35);
  art.style.setProperty('--dial-label-width', `${labelWidth}px`);
  return { labelWidth, maxHeight, fontLimit: shortSide * 0.078 };
}

const rotation = steps => `rotate(calc(var(--dial-step) * ${steps}))`;

export function createLyricDial(art, phrases, { startMs, endMs, duration, amount, lineIndex }, add) {
  const document = art.ownerDocument;
  const dial = document.createElement('div');
  dial.className = 'advanced-lyric-dial';
  const wheel = document.createElement('div');
  wheel.className = 'advanced-lyric-dial-wheel';
  const face = createLyricDialFace(document);
  face.classList.add('advanced-lyric-dial-face');
  wheel.append(face);
  dial.append(wheel);
  art.append(dial);

  // One angular track turns the face and every lyric anchor. Paused playback
  // samples that same track. Reduced motion cuts directly to the next stop.
  const stops = [{ phase: lineIndex == null ? 0 : Math.max(0, lineIndex - 1), ms: startMs }];
  const changes = lineIndex == null
    ? phrases.slice(1).map((phrase, index) => ({ phase: index + 1, ms: phrase.startMs }))
    : lineIndex > 0 ? [{ phase: lineIndex, ms: startMs }] : [];
  for (const [index, { phase, ms }] of changes.entries()) {
    const begin = Math.min(endMs, Math.max(startMs, ms));
    const next = Math.min(endMs, changes[index + 1]?.ms ?? endMs);
    const travel = Math.max(0, Math.min(420, duration * amount, (next - begin) * 0.32));
    stops.push({ phase: phase - 1, ms: begin, easing: 'cubic-bezier(0.28, 0.72, 0.22, 1)' },
      { phase, ms: begin + travel });
  }
  stops.push({ phase: stops.at(-1).phase, ms: endMs });
  function animate(target, pose) {
    if (stops.length === 2) {
      Object.assign(target.style, pose(stops[0].phase));
      return;
    }
    const frames = stops.map(({ phase, ms, easing }) => ({
      ...pose(phase), offset: (ms - startMs) / (endMs - startMs), easing: easing || 'linear',
    }));
    add(target, frames, { startMs, endMs, easing: 'linear' });
  }
  animate(wheel, phase => ({ transform: rotation(-phase) }));
  // The small gears are mounted on fixed axles inside the turning rim.
  animate(face.querySelector('.advanced-lyric-dial-train'), phase => ({ transform: rotation(phase) }));
  return function mount(node, stage, index) {
    wheel.append(node);
    node.style.transform = `${rotation(index)} translateX(var(--dial-anchor)) translateY(-50%)`;
    animate(stage, phase => {
      const distance = Math.abs(index - phase);
      // Tilt the baseline more gently than the orbit so the outer words remain readable.
      const scale = [1, 0.66, 0.54, 0.48][distance] ?? 0.44;
      return { transform: `${rotation((phase - index) * 0.64)} scale(${scale})`,
        opacity: [1, 0.55, 0.32, 0.20][distance] ?? 0 };
    });
  };
}

// Neighbours use one plain text node each. Only the focal line needs timed glyphs.
export function mountDialNeighbours(art, lines, index, hideUnsung, mount) {
  const entries = [];
  const first = Math.max(0, index - 4);
  const last = Math.min(lines.length - 1, hideUnsung ? index : index + 3);
  for (let i = first; i <= last; i++) {
    if (i === index || !lines[i].text) continue;
    const node = art.ownerDocument.createElement('div');
    node.className = 'advanced-lyric-item';
    node.dataset.source = i < index ? 'previous' : 'next';
    const text = art.ownerDocument.createElement('div');
    text.className = 'advanced-lyric-stage advanced-lyric-text';
    text.textContent = lines[i].text;
    node.append(text);
    mount(node, text, i);
    entries.push({ item: { choreography: 'escapement', size: 1 }, node, text, units: [{ text: lines[i].text }] });
  }
  return entries;
}
