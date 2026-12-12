import { previewElement as element } from './component-preview-elements.js';
import { countFormat, formatShare, methodBadge } from './song-statistics-format.js';
import { chart, dimensionSwitch } from './song-statistics-chart-elements.js';
import { audienceChart } from './song-statistics-audience.js';
import { channelChart } from './song-statistics-channels.js';
import { timeChart } from './song-statistics-time.js';
import { trendChart } from './song-statistics-trend.js';

const dimensions = { methods: '点歌方式', categories: '曲风', prices: '歌库标价' };
const rankingDimensions = { songs: '歌曲', artists: '歌手', viewers: '点歌人' };
const rankingGroups = { songs: 'song', artists: 'artist', viewers: 'user' };

function preferenceChart(root, insights, total) {
  const panel = chart('点歌偏好');
  const list = element('ol', 'song-stats-ranks');
  const note = element('p', 'hint');
  const controls = dimensionSwitch(root, 'preference', dimensions, '偏好排行维度', (key, changed) => {
    const animate = changed && window.matchMedia('(prefers-reduced-motion: no-preference)').matches;
    const previousWidths = animate
      ? [...list.querySelectorAll('.metric-bar > span')].map(fill => fill.getBoundingClientRect().width) : [];
    list.classList.toggle('song-stats-switch', changed);
    const rows = insights[key].filter(item => item.count > 0);
    const top = Math.max(1, ...rows.map(row => row.count));
    list.replaceChildren(...rows.map(row => {
      const item = element('li');
      const label = key === 'methods' ? methodBadge({ requestMethod: row.key }) : element('span', '', row.label);
      label.title = label.textContent;
      const bar = element('span', 'metric-bar');
      bar.setAttribute('aria-hidden', 'true');
      const fill = element('span');
      fill.style.width = `${100 * row.count / (key === 'prices' ? total : top)}%`;
      bar.append(fill);
      const count = element('b', 'song-stats-count', `${countFormat.format(row.count)} 次`);
      if (key === 'prices') count.append(' ', element('small', 'hint', formatShare(row.count / total)));
      item.append(label, bar, count);
      return item;
    }));
    if (animate) {
      const fills = [...list.querySelectorAll('.metric-bar > span')];
      const widths = fills.map(fill => fill.getBoundingClientRect().width);
      fills.forEach((fill, index) => {
        if (!widths[index]) return;
        const scale = (previousWidths[index] || 0) / widths[index];
        fill.animate([{ transform: `scaleX(${scale})` }, { transform: 'scaleX(1)' }], {
          duration: 320, easing: 'cubic-bezier(.22, 1, .36, 1)',
        });
      });
    }
    const notes = {
      methods: '',
      categories: rows.length ? '前五种曲风，多曲风分别计次。' : '这些记录没有填写曲风。',
      prices: rows.length ? '前五种歌库标价，占比按全部匹配次数计算。' : '这些记录没有可统计的歌库标价。',
    };
    note.textContent = notes[key];
    note.hidden = !note.textContent;
  });
  panel.firstElementChild.append(controls);
  panel.append(list, note);
  return panel;
}

function rankingChart(root, rankings, onRank) {
  const panel = chart('热门排行');
  const table = element('table', 'song-stats-ranking-table');
  const head = table.createTHead().insertRow();
  const body = table.createTBody();
  const empty = element('p', 'hint');
  const controls = dimensionSwitch(root, 'ranking', rankingDimensions, '热门排行维度', (dimension, changed) => {
    const group = rankingGroups[dimension];
    const songs = group === 'song';
    const subject = group === 'user' ? '可识别观众' : rankingDimensions[dimension];
    table.setAttribute('aria-label', `${subject}前五`);
    table.classList.toggle('song-stats-switch', changed);
    const rankHead = element('th', 'song-stats-rank-position', '#');
    rankHead.setAttribute('aria-label', '名次');
    head.replaceChildren(rankHead, element('th', '', subject));

    function showRows(order) {
      for (const header of head.querySelectorAll('[data-order]')) {
        if (header.dataset.order === order) header.setAttribute('aria-sort', 'descending');
        else header.removeAttribute('aria-sort');
      }
      const rows = rankings[order];
      body.replaceChildren(...rows.map(({ key, songName, artist, label, count, viewerCount }, index) => {
        const row = element('tr');
        const name = element('button', 'song-stats-rank-name');
        name.type = 'button';
        name.id = `${root.id}-rank-${group}-${encodeURIComponent(key)}`;
        name.title = label;
        name.setAttribute('aria-label', `查看${label}的上板明细`);
        name.append(element('span', '', songs ? songName : label));
        if (songs && artist) name.append(element('small', 'hint', artist));
        name.addEventListener('click', () => onRank({ group, key, label }));
        row.append(element('td', 'song-stats-rank-position', String(index + 1)));
        row.insertCell().append(name);
        row.append(element('td', 'song-stats-rank-value', countFormat.format(count)));
        if (songs) row.append(element('td', 'song-stats-rank-value', countFormat.format(viewerCount)));
        return row;
      }));
      empty.textContent = order === 'songsByViewers' || group === 'user'
        ? '当前范围没有可识别观众的点歌记录。' : `当前范围暂无${subject}排行数据。`;
      empty.hidden = Boolean(rows.length);
    }
    if (songs) {
      for (const [order, text] of Object.entries({ songs: '上板次数', songsByViewers: '点歌人数' })) {
        const header = element('th', 'song-stats-rank-value');
        header.dataset.order = order;
        const button = element('button', 'song-stats-sort', text);
        button.type = 'button';
        button.id = `${root.id}-order-${order}`;
        button.title = `按${text}从高到低查看前五首歌曲`;
        button.addEventListener('click', () => {
          if (header.hasAttribute('aria-sort')) return;
          root.dataset.songOrder = order;
          showRows(order);
        });
        header.append(button);
        head.append(header);
      }
    } else {
      head.append(element('th', 'song-stats-rank-value', '上板次数'));
    }
    showRows(songs ? root.dataset.songOrder || 'songs' : dimension);
  });
  panel.firstElementChild.append(controls);
  panel.append(table, empty);
  return panel;
}

export function renderSongStatisticsInsights(root, insights, onRank) {
  const { sc, nonSc, unknown } = insights.channels;
  const total = sc + nonSc + unknown;
  if (!total) {
    root.replaceChildren();
    return;
  }
  const focusId = root.contains(document.activeElement) && document.activeElement.id;
  const grid = element('div', 'song-stats-charts');
  if (!root.firstElementChild) grid.classList.add('song-stats-enter');
  grid.append(trendChart(root, insights.trend), preferenceChart(root, insights, total), channelChart(root, insights.channels, total));
  if (insights.rankings && insights.hours) {
    const activity = element('div', 'song-stats-activity');
    activity.append(rankingChart(root, insights.rankings, onRank), timeChart(root, insights), audienceChart(insights.audience));
    grid.append(activity);
  }
  root.replaceChildren(grid);
  if (focusId) document.getElementById(focusId)?.focus({ preventScroll: true });
}
