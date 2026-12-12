import { previewElement as element } from './component-preview-elements.js';
import { chart, countAxis, svgElement } from './song-statistics-chart-elements.js';
import { countFormat, periodComparisonText } from './song-statistics-format.js';

const units = { hour: '小时', day: '日', month: '月', year: '年' };

function tickLabel(key, unit) {
  if (unit === 'hour') return `${key.slice(-2)}时`;
  if (unit === 'day') return key.slice(5).replace('-', '/');
  return key;
}

function curvePath(points) {
  const slopes = points.slice(1).map((point, i) => (point.y - points[i].y) / (point.x - points[i].x));
  const tangents = points.map((_, i) => {
    if (i === 0) return slopes[0];
    if (i === points.length - 1) return slopes[i - 1];
    if (slopes[i - 1] * slopes[i] <= 0) return 0;
    const previous = points[i - 1];
    const next = points[i + 1];
    return (next.y - previous.y) / (next.x - previous.x);
  });

  let path = `M${points[0].x},${points[0].y}`;
  for (let i = 1; i < points.length; i++) {
    const previous = points[i - 1];
    const point = points[i];
    let handle = (point.x - previous.x) * 0.42;
    const change = Math.abs(point.y - previous.y);
    const controlChange = (Math.abs(tangents[i - 1]) + Math.abs(tangents[i])) * handle;
    // Shorten both handles together to keep controls ordered without changing the tangents.
    if (controlChange > change) handle *= change / controlChange;
    const first = `${previous.x + handle},${previous.y + tangents[i - 1] * handle}`;
    const second = `${point.x - handle},${point.y - tangents[i] * handle}`;
    path += ` C${first} ${second} ${point.x},${point.y}`;
  }
  return path;
}

export function trendChart(root, { unit, step = 1, buckets, comparison }) {
  const interval = step > 1 ? `每 ${step} 年` : `按${units[unit]}`;
  const panel = chart('上板趋势', `${interval} · 北京时间`);
  if (!buckets.length) return panel;
  if (comparison) {
    const current = buckets.reduce((sum, bucket) => sum + bucket.count, 0);
    const heading = element('div', 'song-stats-trend-heading');
    const change = element('small', 'hint', periodComparisonText(comparison, current));
    change.title = comparison.previousCount === null ? '连续记录起点晚于上期开始时间。'
      : `按相同筛选及截止时刻统计。本期 ${countFormat.format(current)} 次，上期 ${countFormat.format(comparison.previousCount)} 次。`;
    const head = panel.firstElementChild;
    heading.append(head.firstElementChild, change);
    head.prepend(heading);
  }
  const max = Math.max(...buckets.map(bucket => bucket.count));
  const peakIndex = max > 0 ? buckets.findIndex(bucket => bucket.count === max) : -1;
  const ceiling = max > 1 ? Math.ceil(max / 2) * 2 : 1;
  const levels = ceiling === 1 ? [1, 0] : [ceiling, ceiling / 2, 0];
  const last = buckets.length - 1;
  const firstComplete = buckets.findLastIndex(bucket => bucket.partial) + 1;
  const x = index => last > 0 ? index * 100 / last : 50;
  const y = count => 100 - 100 * count / ceiling;

  const plot = element('div', 'song-stats-trend-plot');
  const graphic = svgElement('svg', {
    class: 'song-stats-trend-graphic', id: `${root.id}-trend`, tabindex: 0, role: 'slider',
    'aria-label': '各时段的上板次数', 'aria-valuemin': 1, 'aria-valuemax': buckets.length,
  });
  if (firstComplete > 0) {
    const width = firstComplete > last ? 100 : x(firstComplete - 0.5);
    graphic.append(svgElement('rect', { class: 'song-stats-trend-partial', width: `${width}%`, height: '100%' }));
  }
  for (const level of levels) {
    const height = `${y(level)}%`;
    graphic.append(svgElement('line', { class: 'song-stats-gridline', x2: '100%', y1: height, y2: height }));
  }
  const series = svgElement('g', { class: 'song-stats-trend-series' });
  if (firstComplete < last) {
    const drawing = svgElement('svg', { viewBox: '0 0 100 100', preserveAspectRatio: 'none', overflow: 'visible' });
    const gradientId = `${root.id}-trend-wash`;
    const defs = svgElement('defs', {});
    const gradient = svgElement('linearGradient', {
      id: gradientId, class: 'song-stats-trend-wash', gradientUnits: 'userSpaceOnUse',
      x1: 0, y1: 0, x2: 0, y2: 100,
    });
    gradient.append(
      svgElement('stop', { offset: '0%', 'stop-opacity': 0.2 }),
      svgElement('stop', { offset: '100%', 'stop-opacity': 0 }),
    );
    defs.append(gradient);
    const line = curvePath(buckets.slice(firstComplete).map(({ count }, i) => ({ x: x(firstComplete + i), y: y(count) })));
    drawing.append(
      defs,
      svgElement('path', { class: 'song-stats-trend-fill', d: `${line} L100,100 L${x(firstComplete)},100 Z`, fill: `url(#${gradientId})` }),
      svgElement('path', { class: 'song-stats-trend-line', d: line }),
    );
    series.append(drawing);
  }
  for (const [index, { count, partial }] of buckets.entries()) {
    if (partial && !count) continue;
    if (partial || buckets.length <= 16 || index === peakIndex || firstComplete === last) {
      series.append(svgElement('circle', {
        class: partial ? 'song-stats-trend-retained' : 'song-stats-point',
        cx: `${x(index)}%`, cy: `${y(count)}%`, r: partial ? 2.5 : 3,
      }));
    }
  }
  const cursor = svgElement('g', { class: 'song-stats-trend-cursor' });
  const marker = svgElement('g', { class: 'song-stats-trend-marker' });
  marker.append(
    svgElement('circle', { class: 'song-stats-trend-halo', r: 7 }),
    svgElement('circle', { class: 'song-stats-trend-dot', r: 4 }),
  );
  cursor.append(svgElement('line', { class: 'song-stats-trend-guide', y2: '100%' }), marker);
  graphic.append(series, cursor, svgElement('rect', { width: '100%', height: '100%', fill: 'transparent' }));

  const dates = element('div', 'song-stats-trend-dates');
  for (const i of new Set([0, Math.round(last / 2), last])) {
    const label = element('span', '', tickLabel(buckets[i].key, unit));
    label.style.left = `${x(i)}%`;
    dates.append(label);
  }
  const readout = element('p', 'hint song-stats-trend-readout');
  const readingText = element('span');
  readout.append(readingText);
  if (firstComplete) readout.append(element('span', 'song-stats-partial-key', '记录不完整'));
  plot.append(countAxis(levels), graphic, dates);
  panel.append(plot, readout);

  let selectedIndex = buckets.findIndex(bucket => bucket.key === root.dataset.trendKey);
  if (selectedIndex < 0) {
    delete root.dataset.trendKey;
    selectedIndex = Math.max(0, peakIndex);
  }
  let activeIndex;
  function show(index) {
    if (index === activeIndex) return;
    activeIndex = index;
    const { key, count, partial } = buckets[index];
    const missing = partial && !count;
    const period = step > 1 ? `${key} 年起` : key.replace('T', ' ') + (unit === 'hour' ? '时' : '');
    const value = missing ? '无留存记录' : `${countFormat.format(count)} 次`;
    const reading = `${index === peakIndex ? '峰值 ' : ''}${period} · ${value}`;
    readingText.textContent = reading;
    graphic.setAttribute('aria-valuenow', index + 1);
    graphic.setAttribute('aria-valuetext', partial ? `${reading}（记录不完整）` : reading);
    cursor.style.transform = `translateX(${x(index)}%)`;
    marker.style.display = missing ? 'none' : '';
    if (!missing) marker.style.transform = `translateY(${y(count)}%)`;
  }
  function select(index) {
    selectedIndex = index;
    root.dataset.trendKey = buckets[index].key;
    show(index);
  }
  const clamp = index => Math.max(0, Math.min(last, index));
  function nearest(event) {
    const { left, width } = graphic.getBoundingClientRect();
    return clamp(Math.round((event.clientX - left) / width * last));
  }
  graphic.addEventListener('pointermove', event => {
    if (event.pointerType !== 'touch') show(nearest(event));
  });
  graphic.addEventListener('pointerleave', () => show(selectedIndex));
  graphic.addEventListener('click', event => {
    select(event.detail === 0 ? activeIndex : nearest(event));
    graphic.focus({ preventScroll: true });
  });
  graphic.addEventListener('keydown', event => {
    const next = {
      ArrowLeft: activeIndex - 1, ArrowDown: activeIndex - 1,
      ArrowRight: activeIndex + 1, ArrowUp: activeIndex + 1,
      Home: 0, End: last,
    }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    select(clamp(next));
  });
  show(selectedIndex);
  return panel;
}
