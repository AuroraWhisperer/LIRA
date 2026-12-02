import {
  BUTTERFLY, CRYSTAL_INK, CRYSTAL_SCALES, GLYPHS, INKS, RIBBON_SEAM, RIBBONS, STITCHES,
} from './opening-bunny-stage-art.js';
import {
  ARROWS, BOW_FLIPS, BUTTERFLIES, CRYSTALS, DISCS, DOT_GROUPS, DRIFTING_STARS, FLASHES,
  HARES, LETTERS, TUCKED_DISC, WAVES, ZIGZAGS,
} from './opening-bunny-stage-motion.js';

// The print and its sampled motion share the native capture coordinates.
const WIDTH = 1526;
const HEIGHT = 858;
const FRAMES = 450;
const TAU = 2 * Math.PI;
const DISC_COLORS = ['#d6bbf4', '#c39afa', '#afbff3', '#afbff3', '#c39afa'];
const DISC_RADII = [47, 17, 10.5, 10.5, 17];
const BOLT_COLORS = ['#c0b5fb', '#b2cef2', '#ffecd3', '#e3ddf8'];
const BOLTS = [[611, 377], [1402, 508], [149, 787], [912, 801], [1048, 11]];
const CHEVRONS = [[178, 87], [1362, 242], [953, 778]];
let art;

function keyIndex(keys, frame) {
  let left = 0;
  let right = keys.length;
  while (left + 1 < right) {
    const mid = (left + right) >>> 1;
    if (keys[mid][0] <= frame) left = mid;
    else right = mid;
  }
  return left;
}

function interpolate(keys, frame, period) {
  const index = keyIndex(keys, frame);
  const from = keys[index];
  const next = keys[index + 1] ?? (period ? keys[0] : from);
  const end = next === keys[0] && period ? period : next[0];
  const t = end > from[0] ? (frame - from[0]) / (end - from[0]) : 0;
  return from.slice(1).map((v, i) => v + (next[i + 1] - v) * t);
}

function activePose(tracks, frame) {
  const track = tracks.find(keys => frame >= keys[0][0] && frame <= keys.at(-1)[0]);
  return track && interpolate(track, frame);
}

function scallopedFrame() {
  const frame = new globalThis.Path2D();
  frame.moveTo(54, 40);
  frame.quadraticCurveTo(69, 13, 106, 24);
  const step = 38.15;
  for (let i = 0; i < 35; i++) {
    const x = 106 + step * i;
    frame.quadraticCurveTo(x + step / 2, 13, x + step, 24);
  }
  frame.quadraticCurveTo(1470, 14, 1474, 40);
  frame.quadraticCurveTo(1514, 50, 1501, 96);
  for (let i = 0; i < 18; i++) {
    const y = 96 + step * i;
    frame.quadraticCurveTo(1513, y + step / 2, 1501, y + step);
  }
  frame.quadraticCurveTo(1506, 815, 1472, 819);
  frame.quadraticCurveTo(1458, 843, 1420, 832);
  for (let i = 0; i < 35; i++) {
    const x = 1420 - step * i;
    frame.quadraticCurveTo(x - step / 2, 844, x - step, 832);
  }
  frame.quadraticCurveTo(55, 843, 52, 818);
  frame.quadraticCurveTo(12, 809, 25, 780);
  for (let i = 0; i < 18; i++) {
    const y = 780 - step * i;
    frame.quadraticCurveTo(12, y - step / 2, 25, y - step);
  }
  frame.quadraticCurveTo(11, 53, 54, 40);
  frame.closePath();
  return frame;
}

function dotPanel(x, y, columns, rows, step, round) {
  const path = new globalThis.Path2D();
  for (let col = 0; col < columns; col++) {
    for (let row = 0; row < rows; row++) {
      if (round && Math.hypot(col - (columns - 1) / 2, row - (rows - 1) / 2) > 5.15) continue;
      const cx = x + col * step;
      const cy = y + row * step;
      path.moveTo(cx + 1.55, cy);
      path.arc(cx, cy, 1.55, 0, TAU);
    }
  }
  return path;
}

function crystalBranches() {
  const shape = new globalThis.Path2D();
  for (let arm = 0; arm < 6; arm++) {
    const a = arm * TAU / 6;
    const along = (r, side) => [r * Math.cos(a) - side * Math.sin(a), r * Math.sin(a) + side * Math.cos(a)];
    shape.moveTo(0, 0);
    shape.lineTo(...along(44, 0));
    for (const [root, tip, spread] of [[15, 26, 12], [29, 37, 9]]) {
      shape.moveTo(...along(tip, -spread));
      shape.lineTo(...along(root, 0));
      shape.lineTo(...along(tip, spread));
    }
  }
  return shape;
}

function stageArt() {
  if (art) return art;
  const speckles = new globalThis.Path2D();
  for (let j = -2; j < 26; j++) {
    for (let i = -2; i < 33; i++) {
      const x = 1050 + i * 16.2 + (j % 2) * 6.3;
      const y = j * 16.1 + Math.sin(i * .46) * 3.4;
      speckles.moveTo(x + 1.5, y);
      speckles.ellipse(x, y, 1.7, 1.35, -.42, 0, TAU);
    }
  }
  const borderDots = new globalThis.Path2D();
  for (let y = 2, row = 0; y < HEIGHT; y += 31.8, row++) {
    for (let x = 2 + (row % 2) * 16; x < WIDTH; x += 31.8) {
      if (x > 32 && x < WIDTH - 32 && y > 30 && y < HEIGHT - 31) continue;
      borderDots.moveTo(x + 2.45, y);
      borderDots.arc(x, y, 2.45, 0, TAU);
    }
  }
  const grid = new globalThis.Path2D();
  for (let x = 24.4; x < WIDTH; x += 59.12) { grid.moveTo(x, 0); grid.lineTo(x, HEIGHT); }
  for (let y = 45.7; y < HEIGHT; y += 59.02) { grid.moveTo(0, y); grid.lineTo(WIDTH, y); }
  const dots = [
    [dotPanel(108, 48, 12, 12, 11.43), dotPanel(455, 657, 10, 11, 12.9, true), dotPanel(1467, 489, 12, 12, 13)],
    [dotPanel(772.3, 40.3, 12, 12, 11.43), dotPanel(-57.5, 390.5, 12, 12, 13), dotPanel(1142, 255, 10, 11, 12.9, true)],
  ];
  const track = new globalThis.Path2D();
  track.roundRect(218, 551.8, 1092, 39.9, 20);
  art = {
    frame: scallopedFrame(), grid, borderDots, speckles, dots, track, crystal: crystalBranches(),
    ribbons: new globalThis.Path2D(RIBBONS), stitches: new globalThis.Path2D(STITCHES),
    seam: new globalThis.Path2D(RIBBON_SEAM), crystalInk: new globalThis.Path2D(CRYSTAL_INK),
    butterfly: new globalThis.Path2D(BUTTERFLY), letters: GLYPHS.map(p => new globalThis.Path2D(p)),
    bolt: new globalThis.Path2D('M0 5L17 0 16 15 23 13 14 41 12 24 6 26Z'),
    zig: new globalThis.Path2D('M0 16l15.5-16 15.5 16 15.5-16 15.5 16 15.5-16 15.5 16 15.5-16 15.5 16M0 36l15.5-16 15.5 16 15.5-16 15.5 16 15.5-16 15.5 16 15.5-16 15.5 16'),
  };
  return art;
}

function drawWave(ctx, frame, knots, speckles) {
  const profile = interpolate(knots, frame);
  const points = profile.map((v, i) => {
    const u = 1090 + 22 * i;
    return [(u + v) / 2, (u - v) / 2];
  });
  const wave = new globalThis.Path2D();
  wave.moveTo(points[0][0] - 35, points[0][1] - 65);
  for (let i = 0; i < points.length - 1; i++) {
    const [x, y] = points[i];
    const [nx, ny] = points[i + 1];
    wave.quadraticCurveTo(x, y, (x + nx) / 2, (y + ny) / 2);
  }
  wave.lineTo(...points.at(-1));
  wave.lineTo(WIDTH + 12, 390);
  wave.lineTo(WIDTH + 12, -12);
  wave.closePath();
  const tint = ctx.createLinearGradient(1230, 6, 1410, 337);
  tint.addColorStop(0, '#c1a1f8');
  tint.addColorStop(.5, '#b6b0fa');
  tint.addColorStop(1, '#b6d1fb');
  ctx.fillStyle = tint;
  ctx.fill(wave);
  ctx.save();
  ctx.clip(wave);
  ctx.translate(7 * Math.sin(frame * TAU / 225), 7 * Math.cos(frame * TAU / 225));
  ctx.fillStyle = 'rgba(250,242,255,.17)';
  ctx.fill(speckles);
  ctx.restore();
}

function silhouette(coords) {
  const p = new globalThis.Path2D();
  const count = coords.length;
  p.moveTo((coords[count - 2] + coords[0]) / 2, (coords[count - 1] + coords[1]) / 2);
  for (let i = 0; i < count; i += 2) {
    p.quadraticCurveTo(coords[i], coords[i + 1], (coords[i] + coords[(i + 2) % count]) / 2,
      (coords[i + 1] + coords[(i + 3) % count]) / 2);
  }
  p.closePath();
  return p;
}

function drawPrintedMarks(ctx, a, frame) {
  DISCS.forEach((tracks, i) => {
    const center = activePose(tracks, frame);
    if (!center) return;
    ctx.fillStyle = DISC_COLORS[i];
    ctx.beginPath();
    ctx.arc(...center, DISC_RADII[i], 0, TAU);
    ctx.fill();
  });
  const dots = DOT_GROUPS[keyIndex(DOT_GROUPS, frame)];
  ctx.fillStyle = '#9d77a7';
  a.dots.forEach((family, i) => { if (dots[i + 1]) for (const path of family) ctx.fill(path); });
  const arrows = ARROWS[keyIndex(ARROWS, frame)];
  let bit = 1;
  ctx.fillStyle = '#a17ebc';
  for (const [x, y, count] of [[303, 34, 3], [1146, 224, 3], [-12, 634, 4]]) {
    for (let i = 0; i < count; i++, bit++) {
      if (!arrows[bit]) continue;
      const left = x + i * 27.5;
      ctx.beginPath();
      ctx.moveTo(left, y - 13);
      ctx.lineTo(left + 22, y);
      ctx.lineTo(left, y + 13);
      ctx.fill();
    }
  }
  const flashes = FLASHES[keyIndex(FLASHES, frame)];
  for (let i = 0; i < BOLTS.length; i++) {
    ctx.save();
    ctx.translate(...BOLTS[i]);
    ctx.fillStyle = BOLT_COLORS[flashes[i + 1]];
    ctx.fill(a.bolt);
    ctx.restore();
  }
  ctx.strokeStyle = '#fcfafc';
  ctx.lineWidth = 3.7;
  for (let i = 0; i < CHEVRONS.length; i++) {
    const [start, end] = interpolate(ZIGZAGS[i], frame);
    if (end <= start) continue;
    ctx.save();
    ctx.translate(...CHEVRONS[i]);
    ctx.beginPath();
    ctx.rect(start, -4, end - start, 45);
    ctx.clip();
    ctx.stroke(a.zig);
    ctx.restore();
  }
}

function drawSnowStar(ctx, path, x, y, radius, angle) {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(angle * Math.PI / 180);
  ctx.scale(radius / 48, radius / 48);
  ctx.lineWidth = 5;
  ctx.strokeStyle = 'rgba(255,253,255,.89)';
  ctx.stroke(path);
  ctx.restore();
}

function drawBackdrop(ctx, a, frame) {
  ctx.fillStyle = '#cabdf3';
  ctx.fillRect(0, 0, WIDTH, HEIGHT);
  ctx.fillStyle = '#d8caf8';
  ctx.fill(a.borderDots);
  ctx.save();
  ctx.clip(a.frame);
  ctx.fillStyle = '#e3ddf8';
  ctx.fillRect(0, 0, WIDTH, HEIGHT);
  ctx.save();
  const phase = frame * TAU / FRAMES;
  ctx.translate(.32 * Math.sin(phase), .28 * Math.sin(phase * 2));
  ctx.strokeStyle = 'rgba(255,252,255,.36)';
  ctx.lineWidth = 1.35;
  ctx.stroke(a.grid);
  ctx.restore();
  drawWave(ctx, frame, WAVES[0], a.speckles);
  ctx.save();
  ctx.translate(WIDTH, HEIGHT);
  ctx.rotate(Math.PI);
  drawWave(ctx, frame, WAVES[1], a.speckles);
  ctx.restore();
  const [discX, discY, discRadius] = interpolate(TUCKED_DISC, frame);
  ctx.beginPath();
  ctx.arc(discX, discY, discRadius, 0, TAU);
  ctx.fillStyle = '#cabdf3';
  ctx.fill();
  drawPrintedMarks(ctx, a, frame);
  for (const tracks of DRIFTING_STARS) {
    const pose = activePose(tracks, frame);
    if (pose) drawSnowStar(ctx, a.crystal, ...pose, frame * .95);
  }
  ctx.fillStyle = '#fff';
  const hares = HARES.map(keys => silhouette(interpolate(keys, frame % 90, 90)));
  for (const hare of hares) ctx.fill(hare);
  for (const [dx, dy] of [[458, -358], [1314, 437]]) {
    ctx.save();
    ctx.translate(dx, dy);
    ctx.fill(hares[0]);
    ctx.restore();
  }
  ctx.restore();
  ctx.strokeStyle = '#a38ed4';
  ctx.lineWidth = 6;
  ctx.stroke(a.frame);
  ctx.save();
  ctx.clip(a.frame);
  ctx.lineWidth = 6;
  ctx.strokeStyle = '#fcf9ff';
  ctx.stroke(a.frame);
  ctx.restore();
  ctx.lineWidth = 2.5;
  ctx.strokeStyle = '#d1c4e8';
  ctx.stroke(a.ribbons);
  ctx.fillStyle = '#fff';
  ctx.fill(a.ribbons, 'evenodd');
  ctx.fillStyle = '#dfd4ef';
  ctx.fill(a.seam, 'evenodd');
  ctx.fillStyle = '#cec0e8';
  ctx.fill(a.stitches, 'evenodd');
  CRYSTALS.forEach((keys, i) => {
    const [x, y, angle] = interpolate(keys, frame);
    const scale = CRYSTAL_SCALES[i] / 2;
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(angle * Math.PI / 180);
    ctx.scale(scale, scale);
    ctx.lineWidth = 10 / scale;
    ctx.strokeStyle = '#fffdfd';
    ctx.stroke(a.crystalInk);
    ctx.fillStyle = i % 3 === 1 ? '#d2dcfa' : '#d9d9f5';
    ctx.fill(a.crystalInk, 'evenodd');
    ctx.restore();
  });
}

function drawProgress(ctx, a, frame) {
  ctx.save();
  ctx.translate(233, 490);
  const letters = LETTERS.map(({ y, ink }) => [interpolate(y, frame)[0], INKS[ink[keyIndex(ink, frame)][1]]]);
  // Print all white keylines first so adjacent jumping letters share a clean rim.
  ctx.lineWidth = 7.6;
  ctx.strokeStyle = '#fffdfc';
  for (let pass = 0; pass < 2; pass++) {
    letters.forEach(([y, color], i) => {
      ctx.save();
      ctx.translate(0, y);
      if (pass === 0) ctx.stroke(a.letters[i]);
      else { ctx.fillStyle = color; ctx.fill(a.letters[i], 'evenodd'); }
      ctx.restore();
    });
  }
  ctx.restore();
  ctx.lineWidth = 19.4;
  ctx.strokeStyle = '#e4def0';
  ctx.stroke(a.track);
  ctx.lineWidth = 17;
  ctx.strokeStyle = '#fffdfd';
  ctx.stroke(a.track);
  ctx.lineWidth = 8.7;
  ctx.strokeStyle = '#b2a2da';
  ctx.stroke(a.track);
  ctx.fillStyle = '#fff';
  ctx.fill(a.track);
  ctx.save();
  ctx.clip(a.track);
  if (frame > 0) {
    ctx.fillStyle = '#d2ddfb';
    ctx.fillRect(205, 548, 12 + 1091 * frame / (FRAMES - 1), 49);
  }
  ctx.fillStyle = '#fffefe';
  const mirrored = BOW_FLIPS[keyIndex(BOW_FLIPS, frame)][1];
  for (const keys of BUTTERFLIES) {
    if (frame < keys[0][0] || frame > keys.at(-1)[0]) continue;
    const [x, y, w, h] = interpolate(keys, frame);
    ctx.save();
    ctx.translate(mirrored ? x + w : x, y);
    ctx.scale((mirrored ? -w : w) / 34, h / 27);
    ctx.fill(a.butterfly, 'evenodd');
    ctx.restore();
  }
  ctx.restore();
}

/** Paint one 1920 × 1080 stage at the supplied point on the 15-second loop. */
export function drawBunnyStage(ctx, tSeconds) {
  const tick = Math.floor(tSeconds * 30 + 1e-8);
  const frame = (tick % FRAMES + FRAMES) % FRAMES;
  const a = stageArt();
  ctx.save();
  ctx.scale(1920 / WIDTH, 1080 / HEIGHT);
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  drawBackdrop(ctx, a, frame);
  drawProgress(ctx, a, frame);
  ctx.restore();
}
