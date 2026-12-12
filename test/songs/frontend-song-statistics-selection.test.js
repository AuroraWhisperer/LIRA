'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { allNodes } = require('../helpers/fake-dom');
const { loadModuleExports } = require('../helpers/frontend-modules');
const { createClock, createDom } = require('../helpers/toast-dom');

const js = file => path.join(__dirname, '../../public/js', file);
const flush = () => new Promise(setImmediate);

async function fixture() {
  const { documentRef: document, windowRef: window } = createDom();
  const clock = createClock();
  const create = document.createElement;
  document.createElement = tag => {
    const node = create(tag);
    node.dataset = {};
    const append = node.append.bind(node);
    node.append = (...children) => append(...children.map(child =>
      typeof child === 'object' ? child : Object.assign(create('text'), { textContent: child })));
    if (tag === 'tr') {
      Object.defineProperty(node, 'cells', { get: () => node.children });
      node.insertCell = () => node.appendChild(document.createElement('td'));
    }
    return node;
  };
  document.createElementNS = (_, tag) => document.createElement(tag);
  const elements = new Map();
  document.getElementById = id => {
    if (!elements.has(id)) elements.set(id, document.createElement('div'));
    return elements.get(id);
  };
  const get = name => document.getElementById(`songStats${name}`);
  const header = get('SelectPage');
  get('Head').appendChild(create('th')).append(header);
  const rows = get('Rows');
  const inputs = () => allNodes(rows).filter(node => node.type === 'checkbox');
  rows.querySelectorAll = inputs;
  const filters = get('Filters');
  filters.reset = () => {
    get('Range').value = 'all';
    get('Group').value = '';
    for (const input of allNodes(filters)) if (input.type === 'checkbox') input.checked = false;
  };
  const requests = [];
  const dialogs = [];
  const notices = [];
  let accountChanged;
  const [page, { eventBus }] = await loadModuleExports([js('admin/song-statistics.js'), js('shared/event-bus.js')], {
    document, window, URLSearchParams, AbortController,
    FormData: class extends URLSearchParams {
      constructor(form) {
        super({ range: get('Range').value, group: get('Group').value });
        for (const input of allNodes(form)) if (input.checked) this.append(input.name, input.value);
      }
    },
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    fetch(url, options) {
      const { promise, resolve } = Promise.withResolvers();
      requests.push({ url: new URL(url, 'http://localhost'), options, resolve });
      return promise;
    },
  }, { moduleFixtures: new Map([
    [js('admin/authorized-account.js'), { observeAuthorizedAccount(listener) {
      accountChanged = listener;
      listener('A');
      return () => {};
    } }],
    [js('admin/panel-visibility.js'), { isPanelVisible: () => true, observePanelVisibility: () => () => {} }],
    [js('admin/song-statistics-dates.js'), { initSongStatisticsDates: () => () => {} }],
    [js('admin/song-statistics-filter-menus.js'), { initSongStatisticsFilterMenus: () => () => {} }],
    [js('admin/song-statistics-insights.js'), { renderSongStatisticsInsights(root, insights, onRank) {
      root.openRank = onRank;
      root.replaceChildren(String(insights.channels.sc));
    } }],
    [js('shared/confirmation-dialog.js'), {
      dangerConfirm() {
        const { promise, resolve } = Promise.withResolvers();
        dialogs.push(resolve);
        return promise;
      },
      logoutConfirm() {}, showConfirmationDialog() {},
    }],
    [js('shared/toast.js'), { toast: text => notices.push(text), showStackedToast() {} }],
  ]) });
  page.initSongStatistics();

  return {
    get, inputs, header, dialogs, notices, requests, accountChanged, clock,
    posts: () => requests.filter(request => request.options.method === 'POST'),
    checked: () => inputs().filter(input => input.checked).map(input => input.value),
    select(index, checked) {
      const input = inputs()[index];
      input.checked = checked;
      rows.fire('change', { target: input });
    },
    selectPage(checked) { header.checked = checked; header.fire('change'); },
    remove: () => get('DeleteSelected').fire('click'),
    change(name, value) {
      const target = Object.assign(get(name), { value, matches: () => true });
      get('Filters').fire('change', { target });
    },
    checkFilters(name, values) {
      for (const value of values) {
        const target = Object.assign(create('input'), { type: 'checkbox', name, value, checked: true, matches: () => true });
        filters.append(target);
        filters.fire('change', { target });
      }
      clock.tick(250);
    },
    refresh() { eventBus.emit('queue:song-statistics-changed'); clock.tick(400); },
    async render(ids, overrides = {}, request = requests.at(-1)) {
      assert.equal(request.url.pathname, '/api/queue/song-statistics');
      request.resolve(Response.json({ ok: true, data: {
        rows: ids.map(stableId => ({ stableId, songName: '同名歌曲' })), groups: [],
        total: 102, matched: ids.length, songs: 1, viewers: 1, page: 1, pageSize: 100, totalPages: 1,
        ...overrides,
      } }));
      await flush();
    },
  };
}

test('a refresh keeps only visible selected IDs and an older confirmation cannot delete the changed selection', async () => {
  const f = await fixture();
  await f.render(['moved', 'kept', 'unselected']);
  f.selectPage(true);
  assert.equal(f.header.checked, true);
  f.select(2, false);
  assert.equal(f.header.indeterminate, true);
  const confirming = f.remove();
  await f.remove();
  assert.equal(f.dialogs.length, 1);

  f.refresh();
  await f.render(['new', 'unselected', 'kept']);
  assert.deepEqual(f.checked(), ['kept']);
  f.dialogs[0](true);
  await confirming;
  assert.equal(f.posts().length, 0);
  assert.equal(f.get('DeleteSelected').disabled, false);
});

test('paging and filters clear even matching IDs, and only drilled group details offer selection', async () => {
  const f = await fixture();
  await f.render(['same'], { totalPages: 2 });
  f.selectPage(true);
  f.get('Next').fire('click');
  await f.render(['same'], { page: 2, totalPages: 2 });
  assert.deepEqual(f.checked(), []);
  f.selectPage(true);
  f.change('Range', 'today');
  await f.render(['same']);
  assert.deepEqual(f.checked(), []);
  f.selectPage(true);
  f.change('Group', 'artist');
  await f.render([], { matched: 49, groups: [{ key: '', label: '未记录', count: 49 }] });
  assert.equal(f.inputs().length, 0);
  assert.equal(f.get('Head').contains(f.header), false);
  assert.equal(f.get('DeleteSelected').hidden, true);

  const group = f.get('Rows').children[0];
  f.get('Rows').fire('click', { target: { closest: () => group } });
  assert.equal(f.requests.at(-1).url.searchParams.get('groupKey'), '');
  await f.render(['same']);
  assert.equal(f.get('Head').contains(f.header), true);
  f.selectPage(true);
  assert.deepEqual(f.checked(), ['same']);
  f.get('AnalysisMode').fire('click');
  const scope = f.requests.at(-1).url.searchParams;
  assert.equal(scope.get('group'), 'artist');
  assert.equal(scope.get('groupKey'), '');
  assert.equal(f.get('DeleteSelected').hidden, true);
  await f.render([], { matched: 49, insights: { channels: { sc: 2 } } });
  f.get('Insights').openRank({ group: 'user', key: 'uid:9', label: '小鱼' });
  const ranking = f.requests.at(-1).url.searchParams;
  assert.equal(ranking.get('rankKey'), 'uid:9');
  assert.equal(ranking.get('groupKey'), '');
  assert.equal(ranking.has('insights'), false);
  await f.render(['by-user']);
  f.selectPage(true);
  f.get('Back').fire('click');
  assert.deepEqual(f.checked(), []);
  assert.equal(f.requests.at(-1).url.searchParams.toString(), scope.toString());
  const beforeBack = f.requests.length;
  f.get('Back').fire('click');
  const grouped = f.requests.at(-1).url.searchParams;
  assert.equal(f.requests.length, beforeBack + 1);
  assert.equal(grouped.get('group'), 'artist');
  assert.equal(grouped.has('groupKey'), false);
  assert.equal(grouped.has('insights'), false);
  assert.equal(f.get('DeleteSelected').hidden, true);
});

test('analysis queries once for the same filters and preserves the detail grouping and page', async () => {
  const f = await fixture();
  assert.equal(f.requests[0].url.searchParams.has('insights'), false);
  f.change('Range', 'today');
  const beforeChecking = f.requests.length;
  f.checkFilters('method', ['number', 'random']);
  assert.equal(f.requests.length, beforeChecking + 1);
  f.checkFilters('channel', ['sc', 'unknown']);
  f.change('Group', 'song');
  const groups = [{ key: 'A', label: 'A', count: 2 }];
  await f.render([], { groups, matched: 360, totalPages: 4 });
  f.get('Page').valueAsNumber = 4;
  f.get('Jump').fire('submit', { preventDefault() {} });
  assert.equal(f.requests.at(-1).url.searchParams.get('page'), '4');
  await f.render([], { groups, matched: 360, page: 4, totalPages: 4 });

  const before = f.requests.length;
  f.get('AnalysisMode').fire('click');
  f.get('AnalysisMode').fire('click');
  const params = f.requests.at(-1).url.searchParams;
  assert.equal(params.get('insights'), 'only');
  assert.deepEqual(params.getAll('method'), ['number', 'random']);
  assert.deepEqual(params.getAll('channel'), ['sc', 'unknown']);
  assert.equal(params.get('range'), 'today');
  assert.equal(params.has('group'), false);
  await f.render([], { matched: 360, insights: { channels: { sc: 17 } } });
  assert.equal(f.requests.length, before + 1);
  assert.equal(f.get('Insights').hidden, false);

  f.get('Insights').openRank({ group: 'artist', key: '甲', label: '甲' });
  assert.equal(f.requests.at(-1).url.searchParams.has('group'), false);
  f.get('AnalysisMode').fire('click');
  f.get('DetailsMode').fire('click');
  const detail = f.requests.at(-1).url.searchParams;
  assert.equal(detail.has('insights'), false);
  assert.equal(detail.get('range'), 'today');
  assert.equal(detail.get('group'), 'song');
  assert.deepEqual(detail.getAll('method'), ['number', 'random']);
  assert.equal(detail.get('page'), '4');
  assert.equal(detail.has('rankKey'), false);
  assert.equal(f.get('Insights').hidden, true);
});

test('outside ranking and its drill use only shared filters, leaving the original detail scope intact', async () => {
  const f = await fixture();
  f.change('Range', 'today');
  f.checkFilters('method', ['random']);
  f.checkFilters('library', ['in']);
  f.checkFilters('channel', ['sc', 'nonSc']);
  f.change('Group', 'artist');
  await f.render([], { matched: 2, groups: [{ key: '甲', label: '甲', count: 2 }] });
  const group = f.get('Rows').children[0];
  f.get('Rows').fire('click', { target: { closest: () => group } });
  const params = () => f.requests.at(-1).url.searchParams;
  const original = params().toString();
  const before = f.requests.length;
  f.get('Outside').fire('click');
  f.get('Outside').fire('click');
  assert.equal(f.requests.length, before + 1);
  assert.equal(params().get('insights'), 'only');
  assert.equal(params().get('range'), 'today');
  assert.deepEqual(params().getAll('channel'), ['sc', 'nonSc']);
  assert.deepEqual(params().getAll('method'), ['named']);
  assert.deepEqual(params().getAll('library'), ['out']);
  assert.equal(params().has('groupKey'), false);
  const outside = params().toString();
  await f.render([], { matched: 3, insights: { channels: { sc: 1 } } });
  f.get('Insights').openRank({ group: 'song', key: '歌曲键', label: '歌曲' });
  assert.equal(params().get('rankKey'), '歌曲键');
  assert.equal(params().get('library'), 'out');
  assert.equal(params().has('insights'), false);
  f.get('Back').fire('click');
  assert.equal(params().toString(), outside);
  f.get('DetailsMode').fire('click');
  assert.equal(params().toString(), original);
});

test('switching views blocks stale rows and a superseded read cannot clear or replace the new result', async () => {
  const f = await fixture();
  await f.render(['a']);
  f.selectPage(true);
  f.get('AnalysisMode').fire('click');
  const late = f.requests.at(-1);
  assert.equal(f.get('Results').inert, true);
  assert.deepEqual(f.checked(), []);
  assert.equal(f.get('TableWrap').hidden, false);
  f.get('Outside').fire('click');
  await f.render([], { matched: 2, insights: { channels: { sc: 2 } } });
  f.clock.tick(500);
  await f.render([], { matched: 5, insights: { channels: { sc: 5 } } }, late);
  assert.equal(f.get('Results').inert, false);
  assert.equal(f.get('TableWrap').hidden, true);
  assert.equal(f.get('Insights').textContent, '2');
});

test('an incoming request during filter debounce updates historical choices in the same read', async () => {
  const f = await fixture();
  const facets = { categories: [], tags: [] };
  await f.render(['a'], { facets });
  f.get('Filters').fire('input', { target: { type: 'search', name: 'q' } });
  f.refresh();
  assert.equal(f.requests.length, 2);
  assert.equal(f.requests.at(-1).url.searchParams.get('facets'), '1');
  await f.render(['a', 'b'], { facets });
  f.change('Range', 'today');
  assert.equal(f.requests.at(-1).url.searchParams.has('facets'), false);
});

test('live and manual refresh keep the current chart until the reply, including empty and failed replies', async () => {
  const f = await fixture();
  const root = f.get('Insights');
  const data = { matched: 2, insights: { channels: { sc: 1 } } };
  f.get('AnalysisMode').fire('click');
  await f.render([], data);
  const chart = root.children[0];
  const before = f.requests.length;
  f.refresh();
  assert.equal(f.requests.length, before + 1);
  assert.equal(root.hidden, false);
  assert.equal(root.children[0], chart);
  await f.render([], { matched: 3, insights: { channels: { sc: 2 } } });
  assert.equal(root.textContent, '2');

  const updated = root.children[0];
  f.get('Refresh').fire('click');
  assert.equal(root.hidden, false);
  assert.equal(root.children[0], updated);
  await f.render([], { matched: 0, insights: { trend: { comparison: { days: 7, previousCount: 18 } } } });
  assert.equal(root.hidden, true);
  assert.equal(root.textContent, '');
  assert.match(f.get('Status').textContent, /18/);
  f.get('Refresh').fire('click');
  await f.render([], data);
  f.get('Refresh').fire('click');
  f.requests.at(-1).resolve(Response.json({ ok: false }, { status: 403 }));
  await flush();
  assert.equal(root.hidden, true);
  assert.equal(root.textContent, '');
});

test('a new filter or account clears the chart and a late analysis cannot replace the new account’s results', async () => {
  const f = await fixture();
  const root = f.get('Insights');
  const data = { matched: 2, insights: { channels: { sc: 1 } } };
  f.get('AnalysisMode').fire('click');
  await f.render([], data);
  f.change('Range', 'today');
  assert.equal(root.hidden, true);
  assert.equal(root.textContent, '');
  await f.render([], { matched: 2 });
  assert.equal(root.hidden, true);
  assert.equal(f.get('Status').hidden, false);
  f.get('Refresh').fire('click');
  await f.render([], data);

  f.refresh();
  const late = f.requests.at(-1);
  f.accountChanged('B');
  assert.equal(root.hidden, true);
  assert.equal(root.textContent, '');
  await f.render([], { matched: 4, insights: { channels: { sc: 3 } } });
  await f.render([], data, late);
  assert.equal(root.textContent, '3');
  f.accountChanged('');
  assert.equal(root.hidden, true);
  assert.equal(f.get('Refresh').disabled, true);
});

test('failed deletion can be retried once, uses the actual deleted count and reloads the nearest valid page', async () => {
  const f = await fixture();
  await f.render(['first'], { matched: 102, totalPages: 2 });
  f.get('Next').fire('click');
  await f.render(['a', 'b'], { page: 2, totalPages: 2, matched: 102 });
  f.selectPage(true);
  const first = f.remove();
  f.dialogs.at(-1)(true);
  await flush();
  const failed = f.posts()[0];
  assert.equal(failed.url.pathname, '/api/queue/song-statistics/delete');
  assert.deepEqual(JSON.parse(failed.options.body), { stableIds: ['a', 'b'] });
  await f.remove();
  assert.equal(f.posts().length, 1);
  failed.resolve(Response.json({ ok: false, error: '暂时无法删除' }, { status: 503 }));
  await first;
  assert.equal(f.get('DeleteSelected').disabled, false);
  assert.deepEqual(f.checked(), ['a', 'b']);

  const retry = f.remove();
  f.dialogs.at(-1)(true);
  await flush();
  f.posts()[1].resolve(Response.json({ ok: true, data: { deleted: 1 } }));
  await retry;
  assert.match(f.notices.at(-1), /1/);
  assert.equal(f.requests.at(-1).url.searchParams.get('page'), '2');
  await f.render(['remaining']);
  assert.equal(f.get('Prev').disabled, true);
  assert.equal(f.get('Next').disabled, true);
  await f.remove();
  assert.equal(f.dialogs.length, 2);
});

test('account changes invalidate confirmations and late POST responses even when the same IDs reappear', async () => {
  const f = await fixture();
  await f.render(['same']);
  f.selectPage(true);
  const previousDialog = f.remove();
  f.accountChanged('B');
  await f.render(['same']);
  f.accountChanged('A');
  await f.render(['same']);
  f.selectPage(true);
  f.dialogs[0](true);
  await previousDialog;
  assert.equal(f.posts().length, 0);

  const previousPost = f.remove();
  f.dialogs.at(-1)(true);
  await flush();
  const posted = f.posts()[0];
  f.accountChanged('B');
  assert.equal(posted.options.signal.aborted, true);
  await f.render(['same']);
  assert.deepEqual(f.checked(), []);
  f.selectPage(true);
  const readsBeforeReply = f.requests.length;
  posted.resolve(Response.json({ ok: true, data: { deleted: 1 } }));
  await previousPost;
  assert.equal(f.requests.length, readsBeforeReply);
  assert.deepEqual(f.checked(), ['same']);
  assert.deepEqual(f.notices, []);
});
