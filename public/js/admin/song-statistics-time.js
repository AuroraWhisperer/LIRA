import { previewElement as element } from './component-preview-elements.js';
import { chart, countAxis, dimensionSwitch } from './song-statistics-chart-elements.js';
import { countFormat } from './song-statistics-format.js';

const weekdays = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

function hourPeriod(hour) {
  const hh = String(hour).padStart(2, '0');
  return `${hh}:00–${hh}:59`;
}

function hourTicks() {
  const ticks = element('div', 'song-stats-hour-ticks');
  ticks.setAttribute('aria-hidden', 'true');
  for (const hour of [0, 6, 12, 18, 23]) {
    const tick = element('span', '', `${hour}时`);
    tick.style.gridColumn = String(hour + 1);
    ticks.append(tick);
  }
  return ticks;
}

function hoursPlot(root, hours, read) {
  const plot = element('div', 'song-stats-trend-plot song-stats-hour-plot');
  const bars = element('div', 'song-stats-hours');
  bars.setAttribute('role', 'radiogroup');
  bars.setAttribute('aria-label', '查看每小时的上板次数');
  const peak = Math.max(...hours);
  const focusedHour = root.querySelector('.song-stats-hours input:focus')?.value;
  let selected = Number(focusedHour ?? root.dataset.hour ?? hours.indexOf(peak));
  let active;
  function showHour(hour) {
    if (active === hour) return;
    bars.children[active]?.classList.remove('is-active');
    active = hour;
    bars.children[hour].classList.add('is-active');
    bars.style.setProperty('--song-stats-hour', hour);
    read(hourPeriod(hour), hours[hour], peak);
  }
  for (const [hour, count] of hours.entries()) {
    const lane = element('label', 'song-stats-hour');
    const radio = element('input', 'sr-only');
    radio.type = 'radio';
    radio.name = `${root.id}-hour`;
    radio.id = `${radio.name}-${hour}`;
    radio.value = String(hour);
    radio.checked = hour === selected;
    radio.setAttribute('aria-label', `${hourPeriod(hour)} · ${countFormat.format(count)} 次`);
    const bar = element('span', 'song-stats-hour-bar');
    bar.hidden = !count;
    bar.style.height = `${100 * count / (peak || 1)}%`;
    bar.style.setProperty('--song-stats-delay', `${hour * 9}ms`);
    lane.addEventListener('pointerenter', event => {
      if (event.pointerType !== 'touch') showHour(hour);
    });
    radio.addEventListener('focus', () => showHour(hour));
    radio.addEventListener('change', () => {
      selected = hour;
      root.dataset.hour = radio.value;
      showHour(hour);
    });
    lane.append(radio, bar);
    bars.append(lane);
  }
  bars.addEventListener('pointerleave', () => showHour(selected));
  showHour(selected);
  plot.append(countAxis([peak || 1, 0]), bars, hourTicks());
  return plot;
}

function heatTile(level) {
  const tile = element('span', 'song-stats-heat-tile');
  tile.dataset.level = String(level);
  return tile;
}

function weekdayPlot(root, weekdayHours, read) {
  const grid = element('div', 'song-stats-week-grid');
  grid.id = `${root.id}-weekday-hours`;
  grid.tabIndex = 0;
  grid.setAttribute('role', 'grid');
  grid.setAttribute('aria-label', '北京时间上板次数，左右键查看小时，上下键查看星期');
  grid.append(hourTicks());
  const counts = weekdayHours.flat();
  const peak = Math.max(...counts);
  let selected = Number(root.dataset.weekdayHour ?? counts.indexOf(peak));
  const cells = [];
  for (const [day, hours] of weekdayHours.entries()) {
    const row = element('div', 'song-stats-week-row');
    row.setAttribute('role', 'row');
    const label = element('span', '', weekdays[day]);
    label.setAttribute('role', 'rowheader');
    row.append(label);
    for (const [hour, count] of hours.entries()) {
      const index = cells.length;
      const cell = heatTile(count ? Math.ceil(4 * count / peak) : 0);
      cell.id = `${grid.id}-${index}`;
      cell.dataset.slot = String(index);
      cell.setAttribute('role', 'gridcell');
      cell.setAttribute('aria-selected', String(index === selected));
      cell.setAttribute('aria-label', `${weekdays[day]} ${hourPeriod(hour)} · ${countFormat.format(count)} 次`);
      cells.push(cell);
      row.append(cell);
    }
    grid.append(row);
  }

  let active;
  function show(index) {
    if (index === active) return;
    cells[active]?.classList.remove('is-active');
    active = index;
    cells[index].classList.add('is-active');
    grid.setAttribute('aria-activedescendant', cells[index].id);
    read(`${weekdays[Math.floor(index / 24)]} ${hourPeriod(index % 24)}`, counts[index], peak);
  }
  function pin(index) {
    cells[selected].setAttribute('aria-selected', 'false');
    selected = index;
    root.dataset.weekdayHour = String(index);
    cells[index].setAttribute('aria-selected', 'true');
    show(index);
  }
  grid.addEventListener('pointerover', event => {
    const { slot } = event.target.dataset;
    if (event.pointerType !== 'touch' && slot !== undefined) show(Number(slot));
  });
  grid.addEventListener('pointerleave', () => show(selected));
  grid.addEventListener('focus', () => show(selected));
  grid.addEventListener('click', event => {
    const { slot } = event.target.dataset;
    if (slot === undefined) return;
    pin(Number(slot));
    grid.focus({ preventScroll: true });
  });
  grid.addEventListener('keydown', event => {
    const hour = active % 24;
    const rowStart = active - hour;
    const next = {
      ArrowLeft: rowStart + Math.max(0, hour - 1),
      ArrowRight: rowStart + Math.min(23, hour + 1),
      ArrowUp: Math.max(0, rowStart - 24) + hour,
      ArrowDown: Math.min(counts.length - 24, rowStart + 24) + hour,
      Home: rowStart, End: rowStart + 23,
    }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    pin(next);
  });
  show(selected);

  const legend = element('div', 'song-stats-week-legend');
  legend.setAttribute('aria-hidden', 'true');
  legend.append(heatTile(0), '0 次', element('span', 'song-stats-week-low', '少'), ...[1, 2, 3, 4].map(heatTile), '多');
  const plot = element('div');
  plot.append(grid, legend);
  return plot;
}

export function timeChart(root, { hours, weekdayHours, trend }) {
  const panel = chart('点歌时段', '北京时间');
  panel.classList.add('song-stats-time');
  const view = element('div');
  const readout = element('div', 'song-stats-hour-readout');
  const timeLabel = element('span', 'hint');
  const countLabel = element('strong', 'song-stats-count');
  readout.append(timeLabel, countLabel);
  function read(period, count, peak) {
    timeLabel.textContent = `${count > 0 && count === peak ? '高峰 · ' : ''}${period}`;
    countLabel.textContent = `${countFormat.format(count)} 次`;
  }

  const { unit, buckets } = trend;
  const defaultView = unit === 'hour' || (unit === 'day' && buckets.length < 7) ? 'hour' : 'weekday';
  const range = [unit, buckets[0]?.key.slice(0, 10), buckets.at(-1)?.key.slice(0, 10)].join('/');
  if (root.dataset.timeRange !== range) {
    delete root.dataset.timeView;
    root.dataset.timeRange = range;
  }
  const controls = dimensionSwitch(root, 'timeView', { hour: '小时', weekday: '星期' }, '点歌时段视图', key => {
    view.replaceChildren(key === 'hour' ? hoursPlot(root, hours, read) : weekdayPlot(root, weekdayHours, read));
  }, defaultView);
  panel.firstElementChild.append(controls);
  panel.append(view, readout);
  return panel;
}
