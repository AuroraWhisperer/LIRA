import { previewElement as element } from './component-preview-elements.js';
import { countFormat } from './song-statistics-format.js';

export function svgElement(tag, attributes) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  return node;
}

export function chart(title, meta) {
  const panel = element('section', 'song-stats-chart');
  const head = element('div', 'song-stats-chart-head');
  head.append(element('h3', 'ui-card-title', title));
  if (meta) head.append(element('small', 'hint', meta));
  panel.append(head);
  return panel;
}

export function dimensionSwitch(root, field, choices, label, render, defaultKey = Object.keys(choices)[0]) {
  const controls = element('div', 'fan-filters');
  controls.setAttribute('role', 'group');
  controls.setAttribute('aria-label', label);
  let active;
  function select(key) {
    if (active === key) return;
    const changed = active !== undefined;
    active = key;
    for (const button of controls.children) button.setAttribute('aria-pressed', String(button.dataset[field] === key));
    render(key, changed);
  }
  for (const [key, text] of Object.entries(choices)) {
    const button = element('button', 'secondary', text);
    button.type = 'button';
    button.id = `${root.id}-${field}-${key}`;
    button.dataset[field] = key;
    button.addEventListener('click', () => {
      root.dataset[field] = key;
      select(key);
    });
    controls.append(button);
  }
  select(root.dataset[field] || defaultKey);
  return controls;
}

export function countAxis(levels) {
  const axis = element('div', 'song-stats-trend-scale');
  axis.setAttribute('aria-hidden', 'true');
  for (const level of levels) axis.append(element('span', '', countFormat.format(level)));
  return axis;
}
