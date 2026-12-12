import { eventBus } from '../shared/event-bus.js';
import { readApiResponse } from '../shared/json-response.js';
import { observeAuthorizedAccount } from './authorized-account.js';
import { isPanelVisible, observePanelVisibility } from './panel-visibility.js';
import { methodBadge, countFormat, formatShare, periodComparisonText } from './song-statistics-format.js';
import { initSongStatisticsDates } from './song-statistics-dates.js';
import { initSongStatisticsFilterMenus } from './song-statistics-filter-menus.js';
import { renderSongStatisticsInsights } from './song-statistics-insights.js';
import { createSongStatisticsSelection } from './song-statistics-selection.js';

const get = name => document.getElementById(`songStats${name}`);
const groupLabels = { day: '日期', user: '点歌人', artist: '歌手', song: '歌曲', initial: '首字母' };
const detailColumns = ['上板时间', '歌曲', '歌手', '点歌方式', '曲风', '标签', '歌库标价', '点歌人'];
const beijingTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

function formatTime(value) {
  return value == null || value === '' ? '—' : beijingTime.format(new Date(value));
}

function detailRow(item) {
  const row = document.createElement('tr');
  row.dataset.stableId = item.stableId;
  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  checkbox.value = item.stableId;
  checkbox.setAttribute('aria-label', `选择《${item.songName}》的这条上板明细`);
  row.insertCell().append(checkbox);
  row.insertCell().textContent = formatTime(item.createdAt);
  const song = row.insertCell();
  song.textContent = item.songName || '—';
  if (item.inLibrary === false) {
    const note = document.createElement('small');
    note.className = 'hint';
    note.textContent = '库外';
    song.append(' ', note);
  }
  for (const value of [item.artist, methodBadge(item), item.categoryName, item.tags, item.requestPrice, item.requesterName]) {
    row.insertCell().append(value === '' || value == null ? '—' : value);
  }
  return row;
}

function groupRow({ key, label, count }, matched) {
  const row = document.createElement('tr');
  row.dataset.groupKey = key;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'ghost';
  button.textContent = label;
  button.setAttribute('aria-label', `查看${label}的上板明细`);
  row.insertCell().append(button);
  const share = count / matched;
  const bar = document.createElement('span');
  bar.className = 'metric-bar';
  bar.setAttribute('aria-hidden', 'true');
  const fill = document.createElement('span');
  fill.style.width = `${share * 100}%`;
  bar.append(fill);
  const percent = document.createElement('span');
  percent.className = 'hint';
  percent.textContent = formatShare(share);
  row.insertCell().append(countFormat.format(count), ' ', bar, ' ', percent);
  return row;
}

function showStatus(message, title) {
  const status = get('Status');
  status.textContent = message;
  if (title) {
    const heading = document.createElement('strong');
    heading.className = 'lira-content-state-title';
    heading.textContent = title;
    status.prepend(heading);
  }
  status.hidden = !message;
}

function clearHistory() {
  get('Total').textContent = '—';
  get('TrackingSince').textContent = '';
}

function renderSummary(data) {
  for (const key of ['total', 'matched', 'songs', 'viewers']) {
    get(key[0].toUpperCase() + key.slice(1)).textContent = countFormat.format(data[key]);
  }
  get('TrackingSince').textContent = data.trackingSince == null ? '' : `连续记录起点（北京时间）${formatTime(data.trackingSince)}。`;
}

function emptyMessage(total) {
  return total ? '没有符合筛选条件的上板记录。' : '还没有上板记录。';
}

function clearInsights() {
  get('Insights').hidden = true;
  get('Insights').replaceChildren();
}

function renderAnalysis(data, onRank, outside) {
  if (data.matched === 0) {
    clearInsights();
    const comparison = data.insights?.trend?.comparison;
    const change = comparison?.previousCount > 0 ? ` ${periodComparisonText(comparison, 0)}。` : '';
    const coverage = data.insights?.trend?.incomplete ? ` 所选时段记录不完整，连续记录始于 ${formatTime(data.trackingSince)}。` : '';
    const message = outside ? '只统计观众指定、成功上板且当时不在歌库的歌曲。' : emptyMessage(data.total);
    showStatus(message + change + coverage, outside ? '当前范围暂无库外点歌' : '');
    return;
  }
  if (!(data.matched > 0) || !data.insights?.channels) {
    throw new Error('缺少分析数据。');
  }
  renderSongStatisticsInsights(get('Insights'), data.insights, onRank, outside);
  get('Insights').hidden = false;
  showStatus('');
}

function renderDetails(data, group, selectColumn) {
  const columns = group ? [groupLabels[group], '上板次数 / 占筛选结果'] : detailColumns;
  const headers = columns.map(label => {
    const th = document.createElement('th');
    th.scope = 'col';
    th.textContent = label;
    if (label === '歌库标价') th.title = '上板时的歌库点歌条件，不代表实收金额';
    return th;
  });
  if (!group) headers.unshift(selectColumn);
  get('Head').replaceChildren(...headers);
  const rows = group ? data.groups.map(item => groupRow(item, data.matched)) : data.rows.map(detailRow);
  get('Rows').replaceChildren(...rows);
  get('TableWrap').hidden = !rows.length;
  showStatus(rows.length ? '' : emptyMessage(data.total));
  const offset = (data.page - 1) * data.pageSize;
  const unit = group ? '组' : '条';
  const range = rows.length ? `${offset + 1}–${offset + rows.length}` : '0';
  get('PageInfo').textContent = `${range} ${unit} · 第 ${data.page}/${data.totalPages} 页 · 每页 ${data.pageSize} ${unit}`;
  get('Pagination').hidden = !rows.length;
  get('Jump').hidden = data.totalPages <= 1;
  get('Page').max = data.totalPages;
  if (document.activeElement !== get('Page')) get('Page').value = data.page;
  get('Prev').disabled = data.page <= 1;
  get('Next').disabled = data.page >= data.totalPages;
}

export function initSongStatistics() {
  const panel = document.getElementById('otherSongStatisticsFeature');
  const form = get('Filters');
  const resetDates = initSongStatisticsDates(form);
  const syncFilterMenus = initSongStatisticsFilterMenus(form);
  const modes = { details: get('DetailsMode'), analysis: get('AnalysisMode'), outside: get('Outside') };
  let account = '';
  let mode = 'details';
  let page = 1;
  let drill = null;
  let rank = null;
  let needFacets = true;
  let timer = null;
  let switchTimer = null;
  let request = null;
  let refreshPending = false;
  const selectColumn = get('SelectPage').parentElement;
  const selection = createSongStatisticsSelection({ get, reload: () => refresh(false) });

  function endSwitch() {
    clearTimeout(switchTimer);
    switchTimer = null;
    get('Results').inert = false;
    get('Advanced').inert = false;
  }

  function clearResults(message) {
    endSwitch();
    get('Advanced').hidden = mode === 'outside';
    clearInsights();
    get('Rows').replaceChildren();
    selection.clear();
    get('TableWrap').hidden = true;
    get('Pagination').hidden = true;
    for (const name of ['Matched', 'Songs', 'Viewers']) get(name).textContent = '—';
    showStatus(message);
  }

  function setBusy(busy) {
    get('Results').setAttribute('aria-busy', String(busy));
    get('Refresh').disabled = busy || !account;
  }

  function cancelRead() {
    endSwitch();
    clearTimeout(timer);
    timer = null;
    refreshPending = false;
    request?.abort();
    request = null;
  }

  async function read(params, group, scrollTop) {
    timer = null;
    if (needFacets) params.set('facets', '1');
    const current = new AbortController();
    request = current;
    try {
      const response = await fetch(`/api/queue/song-statistics?${params}`, { signal: current.signal });
      const { data } = await readApiResponse(response, '歌曲统计读取失败');
      if (current.signal.aborted) return;
      if (switchTimer !== null) clearResults('');
      renderSummary(data);
      if (data.facets) {
        syncFilterMenus(data.facets);
        needFacets = false;
      }
      if (params.has('insights')) {
        renderAnalysis(data, openRank, mode === 'outside');
        return;
      }
      const tableWrap = get('TableWrap');
      const newPage = tableWrap.hidden || page !== data.page;
      page = data.page;
      renderDetails(data, group, selectColumn);
      if (newPage) {
        tableWrap.scrollTop = scrollTop;
        selection.clear();
      } else {
        selection.update();
      }
    } catch (error) {
      if (!current.signal.aborted) {
        clearHistory();
        clearResults(`读取失败，可点击刷新重试。${error.message}`);
      }
    } finally {
      if (request === current) {
        request = null;
        setBusy(false);
        if (refreshPending) scheduleRefresh();
      }
    }
  }

  function query({ delay = 0, keepResults = false, scrollTop = 0, switching = false } = {}) {
    cancelRead();
    const outside = mode === 'outside';
    const analysis = mode !== 'details' && !rank;
    const activeDrill = outside ? null : drill;
    get('GroupField').hidden = mode !== 'details';
    get('Drill').hidden = !activeDrill && !rank;
    const sameGroup = rank && activeDrill?.group === rank.group && activeDrill.key === rank.key;
    const scope = sameGroup ? [rank] : [activeDrill, rank].filter(Boolean);
    get('GroupLabel').textContent = scope.map(item => `${groupLabels[item.group]} · ${item.label}`).join(' / ');
    get('Back').textContent = outside ? '返回库外榜' : rank ? '返回分析' : '返回分组';
    const params = new URLSearchParams();
    for (const [key, value] of new FormData(form)) {
      if (outside && !['q', 'range', 'from', 'to', 'channel'].includes(key)) continue;
      if (value.trim()) params.append(key, value.trim());
    }
    // 明细的分组方式只在钻取后才限定分析范围。
    if (mode !== 'details' && (!activeDrill || sameGroup)) params.delete('group');
    get('Reset').hidden = ![...params].some(([key, value]) => key !== 'range' || value !== 'all');
    if (rank) {
      params.set('rank', rank.group);
      params.set('rankKey', rank.key);
    }
    if (outside) {
      params.set('method', 'named');
      params.set('library', 'out');
    }
    if (!account || !isPanelVisible(panel)) {
      get('Advanced').hidden = outside;
      return;
    }
    if (analysis) params.set('insights', 'only');
    else params.set('page', page);
    if (activeDrill && !sameGroup) params.set('groupKey', activeDrill.key);
    const group = activeDrill || rank ? '' : params.get('group');
    const loading = !analysis ? '正在读取上板记录…' : outside ? '正在读取库外歌曲榜…' : '正在读取数据分析…';
    if (switching) {
      // 短查询直接替换整页，避免在切换途中闪出空表和占位数字。
      selection.clear();
      get('Results').inert = true;
      get('Advanced').inert = true;
      switchTimer = setTimeout(() => clearResults(loading), 180);
    } else if (!keepResults) clearResults(loading);
    setBusy(true);
    if (delay) timer = setTimeout(() => read(params, group, scrollTop), delay);
    else void read(params, group, scrollTop);
  }

  function refresh(keepResults = true) {
    needFacets = true;
    query({ keepResults });
  }

  function scheduleRefresh() {
    if (!account || !isPanelVisible(panel)) return;
    needFacets = true;
    if (timer !== null) return;
    if (request) refreshPending = true;
    else timer = setTimeout(refresh, 400);
  }

  function filtersChanged(delay = 0) {
    page = 1;
    if (drill) drill.listPage = 1;
    if (rank) rank.listPage = 1;
    query({ delay });
  }

  function openRank(item) {
    rank = { ...item, listPage: page };
    page = 1;
    query();
    get('Back').focus();
  }
  function switchMode(next) {
    if (mode === next && !rank) return;
    if (rank) {
      page = rank.listPage;
      rank = null;
    }
    mode = next;
    for (const [key, button] of Object.entries(modes)) button.setAttribute('aria-pressed', String(mode === key));
    query({ switching: true });
  }
  for (const [key, button] of Object.entries(modes)) button.addEventListener('click', () => switchMode(key));

  form.addEventListener('submit', event => event.preventDefault());
  form.addEventListener('input', event => {
    if (event.target.type === 'search' && event.target.name && !event.isComposing) filtersChanged(250);
  });
  function onFilterChange(event) {
    if (event.target !== get('Range') && !event.target.matches('select, input[type="checkbox"]')) return;
    if (event.target === get('Group')) drill = null;
    if (event.target.name === 'channel') delete get('Insights').dataset.channel;
    filtersChanged(event.target.type === 'checkbox' ? 180 : 0);
  }
  form.addEventListener('change', onFilterChange);
  get('Group').addEventListener('change', onFilterChange);
  function resetFilters(clearOptions = false) {
    if (mode === 'outside' && !clearOptions) {
      get('Search').value = '';
      for (const input of form.querySelectorAll('input[name="channel"]')) input.checked = false;
    } else {
      form.reset();
      drill = null;
    }
    resetDates();
    delete get('Insights').dataset.channel;
    syncFilterMenus(clearOptions ? { categories: [], tags: [] } : undefined);
    rank = null;
    filtersChanged();
  }
  get('Reset').addEventListener('click', () => {
    resetFilters();
    get('Search').focus();
  });
  get('Rows').addEventListener('click', event => {
    const row = event.target.closest('tr[data-group-key]');
    if (!row) return;
    drill = { group: get('Group').value, key: row.dataset.groupKey, label: row.cells[0].textContent, listPage: page };
    page = 1;
    query();
    get('Back').focus();
  });
  get('Back').addEventListener('click', () => {
    if (rank) {
      switchMode(mode);
      modes[mode].focus();
      return;
    }
    page = drill.listPage;
    drill = null;
    if (mode === 'analysis') switchMode('details');
    else query();
    get('Group').focus();
  });
  function goToPage(target) {
    if (page === target) return;
    page = target;
    query({ scrollTop: get('TableWrap').scrollTop });
  }
  get('Prev').addEventListener('click', () => goToPage(page - 1));
  get('Next').addEventListener('click', () => goToPage(page + 1));
  get('Jump').addEventListener('submit', event => {
    event.preventDefault();
    goToPage(get('Page').valueAsNumber);
  });
  get('Refresh').addEventListener('click', () => refresh());
  const unsubscribe = eventBus.on('queue:song-statistics-changed', scheduleRefresh);
  const stopObserving = observePanelVisibility(panel, visible => {
    if (visible) refresh(false);
    else {
      cancelRead();
      clearInsights();
      selection.clear();
    }
  });
  const stopAccount = observeAuthorizedAccount(next => {
    account = next;
    cancelRead();
    selection.cancelForAccountChange();
    clearHistory();
    needFacets = true;
    clearResults(account ? '正在读取上板记录…' : '请登录后查看歌曲统计。');
    setBusy(false);
    resetFilters(true);
  });
  window.addEventListener('pagehide', () => {
    stopAccount();
    stopObserving();
    unsubscribe();
    cancelRead();
    clearInsights();
    selection.cancelForAccountChange();
  }, { once: true });
}
