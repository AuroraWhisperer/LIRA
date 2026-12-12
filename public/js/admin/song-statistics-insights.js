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
    list.classList.toggle('song-stats-switch', changed);
    const rows = insights[key].filter(item => item.count > 0);
    const top = Math.max(1, ...rows.map(row => row.count));
    list.replaceChildren(...rows.map((row, index) => {
      const item = element('li');
      if (changed) item.style.setProperty('--song-stats-delay', `${index * 24}ms`);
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

function rankingChart(root, rankings, onRank, outside = false) {
  const panel = outside ? chart('观众指定点歌', '上板时不在歌库 · 前 5 首') : chart('热门排行');
  const orderField = outside ? 'outsideOrder' : 'songOrder';
  const countsOnly = outside && !rankings.songsByViewers.length;
  const table = element('table', 'song-stats-ranking-table');
  const head = table.createTHead().insertRow();
  const body = table.createTBody();
  const empty = element('p', 'hint');
  function renderRanking(dimension, changed) {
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
      const metric = order === 'songs' ? 'count' : 'viewerCount';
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
        if (songs) row.append(element('td', 'song-stats-rank-value', outside && !viewerCount ? '—' : countFormat.format(viewerCount)));
        if (outside) {
          const cell = row.cells[order === 'songs' ? 2 : 3];
          const value = element('span', 'song-stats-ranked-value');
          const bar = element('span', 'metric-bar');
          bar.setAttribute('aria-hidden', 'true');
          const fill = element('span');
          fill.style.width = `${100 * rows[index][metric] / rows[0][metric]}%`;
          bar.append(fill);
          value.append(bar, cell.textContent);
          cell.replaceChildren(value);
        }
        return row;
      }));
      empty.textContent = order === 'songsByViewers' || group === 'user'
        ? '当前范围没有可识别观众的点歌记录。' : `当前范围暂无${subject}排行数据。`;
      empty.hidden = Boolean(rows.length);
    }
    if (songs) {
      for (const [order, text] of Object.entries({ songs: '上板次数', songsByViewers: '点歌人数' })) {
        const header = element('th', 'song-stats-rank-value');
        if (countsOnly) {
          header.textContent = text;
          if (order === 'songs') header.setAttribute('aria-sort', 'descending');
          else header.title = '这些记录没有可核实的观众身份';
          head.append(header);
          continue;
        }
        header.dataset.order = order;
        const button = element('button', 'song-stats-sort', text);
        button.type = 'button';
        button.id = `${root.id}-order-${order}`;
        button.title = `按${text}从高到低查看前五首歌曲`;
        button.addEventListener('click', () => {
          if (header.hasAttribute('aria-sort')) return;
          root.dataset[orderField] = order;
          showRows(order);
        });
        header.append(button);
        head.append(header);
      }
    } else {
      head.append(element('th', 'song-stats-rank-value', '上板次数'));
    }
    const order = countsOnly ? 'songs' : root.dataset[orderField] || (outside ? 'songsByViewers' : 'songs');
    showRows(songs ? order : dimension);
  }
  if (outside) {
    panel.classList.add('song-stats-outside');
    renderRanking('songs', false);
  } else {
    panel.firstElementChild.append(dimensionSwitch(root, 'ranking', rankingDimensions, '热门排行维度', renderRanking));
  }
  panel.append(table, empty);
  return panel;
}

export function renderSongStatisticsInsights(root, insights, onRank, outside) {
  const { sc, nonSc, unknown } = insights.channels;
  const total = sc + nonSc + unknown;
  if (!total) {
    root.replaceChildren();
    return;
  }
  const focusId = root.contains(document.activeElement) && document.activeElement.id;
  const content = outside ? rankingChart(root, insights.rankings, onRank, true) : analysisGrid(root, insights, total, onRank);
  root.replaceChildren(content);
  if (focusId) document.getElementById(focusId)?.focus({ preventScroll: true });
}

function analysisGrid(root, insights, total, onRank) {
  const grid = element('div', 'song-stats-charts');
  if (!root.firstElementChild) grid.classList.add('song-stats-enter');
  grid.append(trendChart(root, insights.trend), preferenceChart(root, insights, total), channelChart(root, insights.channels, total));
  if (insights.rankings && insights.hours) {
    const activity = element('div', 'song-stats-activity');
    activity.append(rankingChart(root, insights.rankings, onRank), timeChart(root, insights), audienceChart(insights.audience));
    grid.append(activity);
  }
  return grid;
}
