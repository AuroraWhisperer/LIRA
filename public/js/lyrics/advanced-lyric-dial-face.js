function point(radius, degrees) {
  const angle = degrees * Math.PI / 180;
  return `${(radius * Math.cos(angle)).toFixed(2)},${(radius * Math.sin(angle)).toFixed(2)}`;
}

function gearOutline(teeth, root, tip) {
  const pitch = 360 / teeth;
  const points = [];
  for (let tooth = 0; tooth < teeth; tooth++) {
    const angle = tooth * pitch;
    points.push(point(root, angle), point(tip, angle + pitch * 0.14),
      point(tip, angle + pitch * 0.42), point(root, angle + pitch * 0.56));
  }
  return points.join(' ');
}

const OUTER_GEAR = gearOutline(42, 100, 104);
const CHAPTER_MARKS = Array.from({ length: 60 }, (_, minute) => {
  const angle = minute * 6;
  return `M${point(113, angle)}L${point(minute % 5 === 0 ? 119 : 116, angle)}`;
}).join(' ');

const HUB = gearOutline(18, 17.5, 19);
const PINIONS = [
  { transform: 'translate(19 -77) rotate(9)', points: gearOutline(21, 21, 23), rim: 18, holes: [90, 270] },
  { transform: 'translate(32 75)', points: gearOutline(23, 23, 25), rim: 20, holes: [0, 120, 240] },
  { transform: 'translate(64 62) rotate(6)', points: gearOutline(14, 11, 13), rim: 9, holes: [] },
];

export function createLyricDialFace(document) {
  function node(tag, attributes) {
    const element = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, String(value));
    return element;
  }

  const face = node('svg', {
    viewBox: '-120 -120 240 240', width: '100%', height: '100%', display: 'block',
    'aria-hidden': 'true', focusable: 'false', 'pointer-events': 'none',
    fill: 'none', stroke: 'var(--advanced-accent)', 'stroke-linejoin': 'round',
  });
  const track = node('g', { stroke: 'var(--advanced-secondary)', 'stroke-width': 0.36, 'stroke-opacity': 0.52 });
  track.append(node('circle', { r: 113 }), node('path', { d: CHAPTER_MARKS }));

  const plate = node('g', { stroke: 'var(--advanced-secondary)', 'stroke-width': 0.38, 'stroke-opacity': 0.52 });
  for (let arm = 0; arm < 6; arm++) {
    const sector = node('g', { transform: `rotate(${arm * 60 - 12})` });
    sector.append(node('path', { d: 'M19 0H93' }), node('circle', { cx: 49, cy: 23, r: 13 }));
    plate.append(sector);
  }
  face.append(track, node('polygon', { points: OUTER_GEAR, 'stroke-width': 0.55, 'stroke-opacity': 0.56 }),
    node('circle', { r: 94, 'stroke-width': 0.34, 'stroke-opacity': 0.5 }),
    node('circle', { r: 91.5, 'stroke-width': 0.22, 'stroke-opacity': 0.38 }), plate);

  const train = node('g', { class: 'advanced-lyric-dial-train', 'stroke-width': 0.42, 'stroke-opacity': 0.5 });
  train.append(node('polygon', { points: HUB }), node('circle', { r: 15.5 }), node('circle', { r: 2 }));
  for (const { transform, points, rim, holes } of PINIONS) {
    const pinion = node('g', { transform });
    pinion.append(node('polygon', { points }), node('circle', { r: rim }), node('circle', { r: 2 }));
    for (const angle of holes) {
      pinion.append(node('circle', { cx: rim * 0.58, r: rim * 0.2, transform: `rotate(${angle})` }));
    }
    train.append(pinion);
  }
  face.append(train);
  return face;
}
