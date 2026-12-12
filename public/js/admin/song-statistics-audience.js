import { previewElement as element } from './component-preview-elements.js';
import { chart } from './song-statistics-chart-elements.js';
import { countFormat, formatShare } from './song-statistics-format.js';

export function audienceChart({ once, repeat }) {
  const panel = chart('点歌观众', '仅可识别观众');
  if (!once.viewers && !repeat.viewers) {
    panel.append(element('p', 'hint song-stats-chart-empty', '当前范围没有可识别观众的点歌记录。'));
    return panel;
  }

  const groups = [['仅点一次', once], ['多次点歌', repeat]];
  const legend = element('div', 'song-stats-audience-legend');
  legend.setAttribute('aria-hidden', 'true');
  for (const [label] of groups) legend.append(element('span', '', label));
  panel.append(legend);

  for (const [field, caption, unit] of [['viewers', '观众人数', '人'], ['requests', '上板次数', '次']]) {
    const total = once[field] + repeat[field];
    const figure = element('figure', 'song-stats-audience-share');
    const heading = element('figcaption', '', caption);
    heading.append(element('small', 'hint', `共 ${countFormat.format(total)} ${unit}`));
    figure.append(heading);
    const bar = element('div', 'song-stats-audience-bar');
    bar.setAttribute('aria-hidden', 'true');
    const fill = element('span');
    fill.style.width = `${100 * once[field] / total}%`;
    bar.append(fill);

    const values = element('dl', 'song-stats-audience-values');
    for (const [label, counts] of groups) {
      const count = counts[field];
      const group = element('div');
      const value = element('dd');
      value.append(element('b', '', `${countFormat.format(count)} ${unit}`), ' ', element('small', 'hint', formatShare(count / total)));
      group.append(element('dt', 'sr-only', label), value);
      values.append(group);
    }
    figure.append(bar, values);
    panel.append(figure);
  }
  return panel;
}
