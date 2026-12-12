import { previewElement as element } from './component-preview-elements.js';
import { chart, svgElement } from './song-statistics-chart-elements.js';
import { countFormat, formatShare } from './song-statistics-format.js';

const channels = {
  sc: { label: 'SC 点歌', caption: 'SC 占比' },
  nonSc: { label: '普通点歌', caption: '普通占比' },
  unknown: { label: '渠道未记录', caption: '未记录占比' },
};

function arcPath(start, end) {
  const radius = 40; // Allow 8 units for the highlighted half-stroke and 2 for clear space.
  function point(fraction) {
    const angle = fraction * 2 * Math.PI;
    return `${50 + radius * Math.sin(angle)} ${50 - radius * Math.cos(angle)}`;
  }
  // Two half-arcs also draw a full ring when a single channel accounts for 100%.
  const arc = `A${radius} ${radius} 0 0 1`;
  return `M${point(start)} ${arc} ${point((start + end) / 2)} ${arc} ${point(end)}`;
}

export function channelChart(root, counts, total) {
  const panel = chart('点歌渠道');
  const body = element('div', 'song-stats-channel-body');
  const ring = element('div', 'song-stats-ring');
  ring.setAttribute('aria-hidden', 'true');
  const graphic = svgElement('svg', { viewBox: '0 0 100 100' });
  const center = element('div', 'song-stats-ring-center');
  const reading = element('strong');
  const caption = element('span', 'hint');
  center.append(reading, caption);
  ring.append(graphic, center);
  const legend = element('ul', 'song-stats-channel-legend');
  legend.setAttribute('aria-label', '固定查看的点歌渠道');
  body.append(ring, legend);

  const buttons = [];
  let hoveredKey;
  let shownKey;
  const percentage = key => formatShare(counts[key] / total);
  const defaultKey = counts.sc ? 'sc' : counts.nonSc ? 'nonSc' : 'unknown';
  if (!counts[root.dataset.channel]) delete root.dataset.channel;
  function highlight(key = root.dataset.channel || defaultKey) {
    if (key === shownKey) return;
    shownKey = key;
    reading.textContent = percentage(key);
    caption.textContent = channels[key].caption;
    for (const mark of body.querySelectorAll('[data-channel]')) {
      mark.classList.toggle('is-active', mark.dataset.channel === key);
    }
  }
  function pin(key) {
    if (key) root.dataset.channel = key;
    key ||= root.dataset.channel || defaultKey;
    for (const button of buttons) button.setAttribute('aria-pressed', String(button.dataset.channel === key));
    highlight(key);
  }
  function bindChoice(mark, key, button) {
    mark.dataset.channel = key;
    function preview(event) {
      if (event.pointerType === 'touch') return;
      hoveredKey = key;
      highlight(key);
    }
    mark.addEventListener('pointerenter', preview);
    mark.addEventListener('pointermove', preview);
    mark.addEventListener('pointerleave', () => {
      if (hoveredKey !== key) return;
      hoveredKey = undefined;
      highlight();
    });
    mark.addEventListener('click', () => {
      button.focus({ preventScroll: true });
      pin(key);
    });
  }

  let offset = 0;
  for (const [key, { label }] of Object.entries(channels)) {
    const count = counts[key];
    if (key === 'unknown' && !count) continue;
    const button = element('button', 'song-stats-channel-key');
    if (count > 0) {
      const start = offset / total;
      offset += count;
      const arc = svgElement('path', {
        class: 'song-stats-channel-arc', d: arcPath(start, offset / total),
      });
      bindChoice(arc, key, button);
      graphic.append(arc);
    }

    const row = element('li');
    button.type = 'button';
    button.id = `${root.id}-channel-${key}`;
    const amount = `${countFormat.format(count)} 次`;
    button.setAttribute('aria-label', `${label}，${amount}，占比 ${percentage(key)}`);
    button.append(element('i'), element('span', '', label), element('b', 'song-stats-count', amount));
    bindChoice(button, key, button);
    button.addEventListener('focus', () => highlight(key));
    button.addEventListener('blur', () => highlight(hoveredKey));
    buttons.push(button);
    row.append(button);
    legend.append(row);
  }
  legend.addEventListener('keydown', event => {
    const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const index = buttons.indexOf(event.target);
    const next = buttons[(index + step + buttons.length) % buttons.length];
    next.focus({ preventScroll: true });
    pin(next.dataset.channel);
  });
  pin();
  panel.append(body);
  return panel;
}
