'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { loadModuleExports } = require('../helpers/frontend-modules');

const settle = () => new Promise((resolve) => setImmediate(resolve));
const html = fs.readFileSync(path.resolve(__dirname, '../../public/pages/admin/toolbox/dynamic-lottery.html'), 'utf8');

function element(tagName = 'div') {
  const listeners = new Map();
  let text = '';
  return {
    tagName,
    children: [],
    get lastElementChild() { return this.children.at(-1) || null; },
    attributes: {},
    disabled: false,
    hidden: false,
    value: '',
    get textContent() {
      return text + this.children.map((child) => child.textContent).join('');
    },
    set textContent(value) {
      text = String(value);
      this.children = [];
    },
    set innerHTML(_) {
      throw new Error('Untrusted content must not be rendered as HTML');
    },
    append(...children) {
      this.children.push(...children);
    },
    replaceChildren(...children) {
      text = '';
      this.children = children;
    },
    replaceChild(next, previous) {
      this.children.splice(this.children.indexOf(previous), 1, next);
    },
    removeChild(child) {
      this.children.splice(this.children.indexOf(child), 1);
    },
    setAttribute(name, value) {
      this.attributes[name] = value;
    },
    removeAttribute(name) {
      delete this.attributes[name];
    },
    focus() {
      this.focused = true;
    },
    reportValidity() {
      return true;
    },
    reset() {},
    addEventListener: (event, callback) => listeners.set(event, callback),
    removeEventListener: (event) => listeners.delete(event),
    dispatch(event) {
      if (!this.disabled) listeners.get(event)?.({ preventDefault() {} });
    },
  };
}

const descendants = (node) => node.children.flatMap(child => [child, ...descendants(child)]);
const winnerLink = (node) => descendants(node).find(child => child.tagName === 'a');

function task(status = 'collecting') {
  return {
    id: 'task-1',
    requestId: 'previous-request',
    revision: 4,
    createdAtMs: 1_700_000_000_000,
    status,
    ownerUid: '999',
    target: { url: 'https://t.bilibili.com/888', description: '真实活动标题' },
    rules: {
      version: 2,
      winnerCount: 10,
      requiredActions: ['like', 'repost'],
      requireFollow: true,
      endsAtMs: 1_700_000_000_000,
    },
    scan: {
      sources: {
        comment: { readCount: 80, coverage: 'exhausted' },
        like: { readCount: 30, coverage: 'unknown' },
        repost: { readCount: 20, coverage: 'unknown' },
      },
    },
    candidateCount: null,
  };
}

function result(count = 7) {
  return {
    roundId: 'round-1',
    status: 'exhausted',
    requestedCount: 10,
    checkedCount: 12,
    excludedCount: 12 - count,
    shortage: 10 - count,
    digest: 'abc123',
    algorithm: 'fisher-yates-crypto-v1',
    winners: Array.from({ length: count }, (_, index) => ({
      uid: String(index + 101),
      position: index + 1,
      displayName: `昵称${index + 1}`,
      commentText: `参与评论${index + 1}`,
      verification: { reason: 'FOLLOWING' },
    })),
  };
}

function state(currentTask = null, currentResult = null, job = null) {
  return {
    tasks: currentTask ? [{ ...currentTask, description: currentTask.target.description }] : [],
    task: currentTask,
    result: currentResult,
    job,
    error: '',
  };
}

async function fixture(initial = state()) {
  const elements = new Map([...html.matchAll(/\bdata-lottery-([\w-]+)/g)].map((match) => [match[1], element()]));
  const get = (name) => elements.get(name);
  const form = get('form');
  form.elements = {
    url: { value: 'https://t.bilibili.com/888', focus() {} },
    winnerCount: { value: '10' },
    requireLike: { checked: false },
    requireRepost: { checked: false },
    requireFollow: { checked: true },
  };
  get('history-panel').hidden = true;
  Object.defineProperty(get('history'), 'selectedIndex', {
    get() { return this.children.findIndex(option => option.selected); },
    set(index) { this.children.forEach((option, i) => { option.selected = i === index; }); },
  });
  let responseState = initial;
  let pending = null;
  const calls = [];
  const notices = [];
  const copied = [];
  const timers = new Map();
  let nextTimer = 0;
  const { initLotteryWorkflow } = await loadModuleExports(
    path.resolve(__dirname, '../../public/js/admin/dynamic-lottery-workflow.js'),
    {
      document: { createElement: element },
      AbortController,
      crypto: { randomUUID: () => 'request-1' },
      setTimeout: (callback) => {
        const id = ++nextTimer;
        timers.set(id, callback);
        return id;
      },
      clearTimeout: (id) => timers.delete(id),
      window: { __API_TOKEN__: 'fixture-token' },
      fetch: async (url, options) => {
        calls.push({ url, ...options });
        const payload = pending ? await pending : { ok: true, data: responseState };
        return { ok: true, text: async () => JSON.stringify(payload) };
      },
    },
  );
  const controller = initLotteryWorkflow({
    querySelector: (selector) => elements.get(selector.match(/data-lottery-([\w-]+)/)[1]),
  }, { notify: (message, options) => notices.push({ message, ...options }), copy: async (text) => copied.push(text) });
  controller.setAuth({ available: true, loggedIn: true, busy: false });
  await settle();
  return {
    get,
    calls,
    notices,
    copied,
    controller,
    timers,
    setState(next) {
      responseState = next;
    },
    setPending(next) {
      pending = next;
    },
    async click(name) {
      get(name).dispatch('click');
      await settle();
    },
  };
}

test('lottery announces running task outcomes once but does not announce historical results', async (t) => {
  const f = await fixture(state(task('completed'), { ...result(10), status: 'completed', shortage: 0 }));
  t.after(() => f.controller.dispose());
  assert.equal(f.notices.length, 0);
  await f.click('state-refresh');
  assert.equal(f.notices.length, 0);
  f.setState(state(task('collecting'), null, { kind: 'collect', taskId: 'task-1' }));
  await f.click('state-refresh');
  f.setState(state(task('ready')));
  [...f.timers.values()].at(-1)();
  await settle();
  assert.equal(f.notices.at(-1).type, 'success');
  await f.click('state-refresh');
  assert.equal(f.notices.length, 1);
  f.setState(state(task('ready'), null, { kind: 'draw', taskId: 'task-1' }));
  await f.click('draw');
  assert.equal(f.notices.length, 1);
  f.setState(state(task('exhausted'), result(7)));
  [...f.timers.values()].at(-1)();
  await settle();
  assert.equal(f.notices.length, 2);
  assert.equal(f.notices[1].type, 'warning');
});

test('copying winners includes all result pages and their Bilibili identities', async () => {
  const f = await fixture(state(task(), result(7)));
  f.get('copy-winners').dispatch('click');
  await settle();
  assert.equal(f.copied.length, 1);
  assert.equal(f.copied[0].split('\n').length, 7);
  assert.match(f.copied[0], /7\. 昵称7 · UID 107 · https:\/\/space.bilibili.com\/107/);
});

function historyStates() {
  const records = ['A', 'B', 'C'].map((id, index) => {
    const activity = task(index === 0 ? 'exhausted' : 'paused');
    activity.id = id;
    activity.target.description = `场次 ${id}`;
    const draw = result(index === 0 ? 7 : 6);
    draw.roundId = `round-${id}`;
    draw.status = activity.status;
    for (const winner of draw.winners) winner.uid = String((index + 1) * 100 + winner.position);
    return state(activity, draw);
  });
  const tasks = records.flatMap(record => record.tasks);
  return records.map(record => ({ ...record, tasks }));
}

function selectPendingHistory(f, id) {
  const pending = Promise.withResolvers();
  f.setPending(pending.promise);
  const history = f.get('history');
  assert.equal(history.disabled, false);
  history.value = id;
  history.selectedIndex = history.children.findIndex(option => option.value === id);
  history.dispatch('change');
  assert.equal(f.calls.at(-1).url, `/api/bilibili/dynamic-lottery/state?taskId=${id}`);
  return pending;
}

test('newer history selections own the displayed, paged and copied winners even after a late response', async t => {
  const [a, b, c] = historyStates();
  const f = await fixture(a);
  t.after(() => f.controller.dispose());
  const older = selectPendingHistory(f, 'B');
  const oldRequest = f.calls.at(-1);
  assert.equal(f.get('activity').hidden, true);
  assert.equal(f.get('result-panel').hidden, true);
  await f.click('copy-winners');
  await f.click('next');
  assert.deepEqual(f.copied, []);

  const latest = selectPendingHistory(f, 'C');
  assert.equal(oldRequest.signal.aborted, true);
  latest.resolve({ ok: true, data: c });
  await settle();
  assert.equal(f.get('activity').hidden, false);
  assert.equal(f.get('result-panel').hidden, false);
  assert.equal(f.get('task-info').textContent, '场次 C');
  assert.equal(winnerLink(f.get('winners').children[0]).href, 'https://space.bilibili.com/301');
  await f.click('next');
  older.resolve({ ok: true, data: b });
  await settle();
  assert.equal(f.get('history').children.find(option => option.selected).value, 'C');
  assert.equal(f.get('page-info').textContent, '2 / 2 页 · 共 6 人');
  assert.equal(winnerLink(f.get('winners').children[0]).href, 'https://space.bilibili.com/306');
  await f.click('copy-winners');
  assert.deepEqual(f.copied[0].match(/UID \d+/g), c.result.winners.map(winner => `UID ${winner.uid}`));
});

test('failed history selections restore the confirmed record, original page, copy and refresh target', async t => {
  const [a] = historyStates();
  const f = await fixture(a);
  t.after(() => f.controller.dispose());
  await f.click('next');
  for (const fail of [
    pending => pending.resolve({ ok: false, error: 'LOTTERY_TASK_NOT_FOUND' }),
    pending => pending.reject(new Error('connection lost')),
  ]) {
    const pending = selectPendingHistory(f, 'B');
    await f.click('previous');
    const copies = f.copied.length;
    await f.click('copy-winners');
    assert.equal(f.copied.length, copies);
    fail(pending);
    await settle();
    assert.ok(f.get('message').textContent);
    assert.equal(f.get('history').children.find(option => option.selected).value, 'A');
    assert.equal(f.get('activity').hidden, false);
    assert.equal(f.get('task-info').textContent, '场次 A');
    assert.equal(f.get('result-panel').hidden, false);
    assert.equal(f.get('page-info').textContent, '2 / 2 页 · 共 7 人');
    assert.equal(winnerLink(f.get('winners').children[0]).href, 'https://space.bilibili.com/106');
    await f.click('copy-winners');
    assert.deepEqual(f.copied.at(-1).match(/UID \d+/g), a.result.winners.map(winner => `UID ${winner.uid}`));
    f.setPending(null);
    await f.click('state-refresh');
    assert.equal(f.calls.at(-1).url, '/api/bilibili/dynamic-lottery/state?taskId=A');
  }
});

test('lottery polling errors notify once and disposed requests cannot announce outcomes', async (t) => {
  const f = await fixture(state(task(), null, { kind: 'collect', taskId: 'task-1' }));
  t.after(() => f.controller.dispose());
  f.setPending(Promise.resolve({ ok: false, error: 'LOTTERY_BILIBILI_AUTH_REQUIRED' }));
  [...f.timers.values()].at(-1)();
  await settle();
  [...f.timers.values()].at(-1)();
  await settle();
  assert.equal(f.notices.length, 1);
  assert.equal(f.notices[0].type, 'error');
  const pending = Promise.withResolvers();
  f.setPending(pending.promise);
  [...f.timers.values()].at(-1)();
  f.controller.dispose();
  pending.resolve({ ok: true, data: state(task('ready')) });
  await settle();
  assert.equal(f.notices.length, 1);
});

test('setup submits the original rule fields once with authorization', async (t) => {
  const f = await fixture();
  t.after(() => f.controller.dispose());
  f.setState(state(null, null, { kind: 'create', taskId: null }));
  f.get('form').dispatch('submit');
  await settle();
  const { submittedAtMs, ...fields } = JSON.parse(f.calls.at(-1).body);
  assert.ok(Number.isSafeInteger(submittedAtMs) && submittedAtMs > 0);
  assert.deepEqual(fields, {
    url: 'https://t.bilibili.com/888',
    winnerCount: 10,
    requireLike: false,
    requireRepost: false,
    requireFollow: true,
    requestId: 'request-1',
  });
  assert.equal(f.calls.at(-1).headers.Authorization, 'Bearer fixture-token');
  assert.equal(f.get('create').disabled, true);
});

test('new task polling follows the new current task after a completed result is removed', async (t) => {
  const f = await fixture(state(task('completed'), result()));
  t.after(() => f.controller.dispose());
  await f.click('new');
  f.setState(state(null, null, { kind: 'collect', taskId: null }));
  f.get('form').dispatch('submit');
  await settle();
  const next = { ...task('collecting'), id: 'task-2', requestId: 'request-1' };
  f.setState(state(next, null, { kind: 'collect', taskId: next.id }));
  [...f.timers.values()].at(-1)();
  await settle();
  assert.equal(f.calls.at(-1).url, '/api/bilibili/dynamic-lottery/state');
  assert.equal(f.get('history').children[0].value, next.id);
  f.setState(state({ ...next, status: 'ready' }));
  [...f.timers.values()].at(-1)();
  await settle();
  assert.match(f.calls.at(-1).url, /taskId=task-2$/);
  assert.equal(f.get('draw').disabled, false);
});

for (const knownHistory of [true, false]) {
  test(`a failed new task cannot restore old history (previously loaded: ${knownHistory})`, async (t) => {
    const previous = task('ready');
    const f = await fixture(knownHistory ? state(previous) : state());
    t.after(() => f.controller.dispose());
    await f.click('new');
    f.get('form').elements.url.value = 'https://t.bilibili.com/999';
    f.setState({ ...state(), tasks: state(previous).tasks, job: { kind: 'create', taskId: null } });
    f.get('form').dispatch('submit');
    await settle();
    f.setState({ ...state(previous), error: 'LOTTERY_BILIBILI_CHALLENGE' });
    [...f.timers.values()].at(-1)();
    await settle();
    assert.equal(f.get('draw').disabled, true);
    assert.equal(f.get('fields').disabled, false);
    assert.equal(f.get('form').elements.url.value, 'https://t.bilibili.com/999');
    await f.click('state-refresh');
    assert.equal(f.get('draw').disabled, true);
    const requests = f.calls.length;
    await f.click('draw');
    assert.equal(f.calls.length, requests, 'the old activity cannot be drawn implicitly');
    f.get('history').value = previous.id;
    f.get('history').dispatch('change');
    await settle();
    assert.equal(f.get('draw').disabled, false, 'history requires an explicit selection');
  });
}

test('a retried submission accepts only its persisted request, including an already-known task', async (t) => {
  const created = { ...task('ready'), requestId: 'request-1' };
  const f = await fixture(state(created));
  t.after(() => f.controller.dispose());
  await f.click('new');
  f.get('form').dispatch('submit');
  await settle();
  assert.equal(f.get('draw').disabled, false);
  await f.click('draw');
  assert.equal(JSON.parse(f.calls.at(-1).body).taskId, created.id);
});

test('logged-out users can prepare settings and new drafts but cannot fetch participants', async (t) => {
  const f = await fixture(state(task('completed'), result()));
  t.after(() => f.controller.dispose());
  f.controller.setAuth({ available: true, loggedIn: false, busy: false });
  await settle();
  assert.equal(f.get('new').disabled, false);
  await f.click('new');
  assert.equal(f.get('fields').disabled, false);
  assert.equal(f.get('create').disabled, true);
  const inputs = f.get('form').elements;
  inputs.url.value = 'https://t.bilibili.com/123';
  inputs.winnerCount.value = '5';
  inputs.requireFollow.checked = false;
  inputs.requireLike.checked = true;
  inputs.requireRepost.checked = true;
  const callCount = f.calls.length;
  f.get('form').dispatch('submit');
  await settle();
  assert.equal(f.calls.length, callCount);
  f.setState(state());
  f.controller.setAuth({ available: true, loggedIn: true, busy: false });
  await settle();
  assert.equal(f.get('create').disabled, false);
  f.get('form').dispatch('submit');
  await settle();
  const { submittedAtMs, ...fields } = JSON.parse(f.calls.at(-1).body);
  assert.ok(Number.isSafeInteger(submittedAtMs));
  assert.deepEqual(fields, {
    url: 'https://t.bilibili.com/123',
    winnerCount: 5,
    requireLike: true,
    requireRepost: true,
    requireFollow: false,
    requestId: 'request-1',
  });
});

test('collection pause, resume and draw send the current revision and gate drawing', async (t) => {
  const current = task();
  const f = await fixture(state(current, null, { kind: 'collect', taskId: current.id }));
  t.after(() => f.controller.dispose());
  assert.equal(f.get('draw').disabled, true);
  const paused = { ...current, status: 'paused', revision: 5 };
  f.setState(state(paused));
  await f.click('pause');
  assert.deepEqual(JSON.parse(f.calls.at(-1).body), { taskId: current.id, revision: 4, action: 'pause' });
  assert.equal(f.get('resume').disabled, false);
  const ready = { ...current, status: 'ready', revision: 6, candidateCount: 0 };
  f.setState(state(ready));
  await f.click('resume');
  assert.equal(JSON.parse(f.calls.at(-1).body).revision, 5);
  assert.equal(f.get('draw').disabled, false);
  await f.click('draw');
  assert.deepEqual(JSON.parse(f.calls.at(-1).body), { taskId: current.id, revision: 6, action: 'draw' });
});

test('verification can pause and resume while confirmed winners remain visible', async (t) => {
  const current = task('drawing');
  const partial = { ...result(1), status: 'drawing', shortage: 0 };
  const job = { kind: 'draw', taskId: current.id };
  const f = await fixture(state(current, partial, job));
  t.after(() => f.controller.dispose());
  assert.equal(f.get('winners').children.length, 1);
  const paused = state({ ...current, status: 'paused' }, { ...partial, status: 'paused' });
  f.setState({ ...paused, job });
  await f.click('pause');
  assert.deepEqual(f.notices.map(notice => notice.type), ['warning']);
  f.setState({ ...paused, error: 'LOTTERY_OPERATION_PAUSED' });
  await f.click('state-refresh');
  assert.equal(f.notices.length, 1);
  assert.equal(f.get('resume').disabled, false);
  assert.equal(f.get('winners').children.length, 1);
  f.setState({ ...paused, job, error: 'LOTTERY_OPERATION_PAUSED' });
  await f.click('resume');
  assert.equal(JSON.parse(f.calls.at(-1).body).action, 'resume');
  assert.equal(f.notices.length, 1);
  f.setState(state(task('completed'), { ...partial, status: 'completed' }));
  await f.click('state-refresh');
  assert.deepEqual(f.notices.map(notice => notice.type), ['warning', 'success']);
});

test('scan progress preserves history options and a changed summary updates its label', async t => {
  const current = state(task(), null, { kind: 'collect', taskId: 'task-1' });
  const f = await fixture(current);
  t.after(() => f.controller.dispose());
  const history = f.get('history');
  const option = history.children[0];
  current.task.scan.sources.comment.readCount++;
  [...f.timers.values()].at(-1)();
  await settle();
  assert.equal(history.children[0], option);
  assert.match(f.get('progress').children[0].textContent, /81 条/);
  current.tasks[0].description = '改名后的活动';
  [...f.timers.values()].at(-1)();
  await settle();
  assert.match(history.children[0].textContent, /改名后的活动/);
});

test('polling keeps existing winner links while waiting, confirming and appending results', async t => {
  const job = { kind: 'draw', taskId: 'task-1' };
  const current = state(task('drawing'), result(2), job);
  const f = await fixture(current);
  t.after(() => f.controller.dispose());
  const list = f.get('winners');
  const original = list.children.map(winnerLink);
  const progress = f.get('progress').children[0];
  const pending = Promise.withResolvers();
  f.setPending(pending.promise);
  const calls = f.calls.length;
  [...f.timers.values()].at(-1)();
  assert.equal(f.get('pause').disabled, true);
  assert.equal(f.calls.length, calls + 1);
  assert.equal(winnerLink(list.children[0]), original[0]);
  assert.equal(f.get('progress').children[0], progress);
  pending.resolve({ ok: true, data: current });
  await settle();
  assert.equal(f.get('pause').disabled, false);
  assert.equal(winnerLink(list.children[0]), original[0]);
  f.setPending(null);
  f.setState(state(task('drawing'), result(3), job));
  [...f.timers.values()].at(-1)();
  await settle();
  assert.equal(list.children.length, 3);
  assert.equal(winnerLink(list.children[1]), original[1]);
  const changed = result(2);
  changed.winners[1].commentText = '更正后的评论';
  f.setState(state(task('drawing'), changed, job));
  await f.click('state-refresh');
  assert.equal(list.children.length, 2);
  assert.match(list.children[1].textContent, /更正后的评论/);
  assert.equal(winnerLink(list.children[0]), original[0]);
  f.setState(state(task('drawing'), { ...changed, roundId: 'round-2' }, job));
  await f.click('state-refresh');
  assert.notEqual(winnerLink(list.children[0]), original[0]);
  f.controller.reset();
  assert.equal(list.children.length, 0);
});

test('results render full untrusted text, legacy fallback, all pages and shortage without losing proof', async (t) => {
  const completed = result();
  const text = '<img src=x onerror=alert(1)>\n长评论'.repeat(100);
  completed.winners[0].displayName = '<script>昵称</script>';
  completed.winners[0].commentText = text;
  completed.winners[1].displayName = null;
  completed.winners[1].commentText = null;
  const f = await fixture(state(task('exhausted'), completed));
  t.after(() => f.controller.dispose());
  const [first, second] = f.get('winners').children;
  assert.ok(first.textContent.includes(text));
  assert.equal(winnerLink(first).textContent, '<script>昵称</script>');
  assert.equal(winnerLink(first).href, 'https://space.bilibili.com/101');
  assert.match(second.textContent, /UID 102/);
  f.get('scan-details').open = true;
  assert.match(f.get('result-note').textContent, /已确认 7 \/ 10 人.*已核验 12 人.*不符合 5 人.*缺额 3 人/);
  assert.match(f.get('draw-proof').textContent, /abc123.*fisher-yates-crypto-v1.*不会重排/);
  const shown = [];
  for (;;) {
    const rows = f.get('winners').children;
    assert.ok(descendants(rows[0]).some(node => node.textContent === String(shown.length + 1)));
    shown.push(...rows.map(row => winnerLink(row).href));
    if (f.get('next').disabled || shown.length > completed.winners.length) break;
    await f.click('next');
  }
  assert.deepEqual(shown, completed.winners.map(winner => `https://space.bilibili.com/${winner.uid}`));
  f.setState(state({ ...task('completed'), id: 'task-2' }, { ...result(1), roundId: 'round-2' }));
  f.get('history').value = 'task-2';
  f.get('history').dispatch('change');
  await settle();
  assert.match(f.calls.at(-1).url, /taskId=task-2/);
  assert.ok(descendants(f.get('winners').children[0]).some(node => node.textContent === '1'));
});

test('errors before task creation are visible and old-rule records remain read-only', async (t) => {
  const f = await fixture({ ...state(), error: 'LOTTERY_DYNAMIC_LINK_INVALID' });
  t.after(() => f.controller.dispose());
  assert.notEqual(f.get('message').textContent, '');
  const legacy = task('ready');
  legacy.rules.version = 1;
  f.setState(state(legacy));
  f.get('history').disabled = false;
  f.get('history').value = legacy.id;
  f.get('history').dispatch('change');
  await settle();
  assert.equal(f.get('draw').disabled, true);
  assert.equal(f.get('resume').disabled, true);
});

test('authorization reset discards late results and dispose stops polling and handlers', async () => {
  const f = await fixture(state(task('drawing'), result(1), { kind: 'draw', taskId: 'task-1' }));
  const pending = Promise.withResolvers();
  f.setPending(pending.promise);
  f.get('state-refresh').dispatch('click');
  const request = f.calls.at(-1);
  f.controller.reset();
  assert.equal(request.signal.aborted, true);
  pending.resolve({ ok: true, data: state(task('completed'), result()) });
  await settle();
  assert.equal(f.get('result-panel').hidden, true);
  assert.equal(f.get('history').children.length, 0);
  assert.equal(f.timers.size, 0);
  const callCount = f.calls.length;
  f.controller.dispose();
  await f.click('state-refresh');
  assert.equal(f.calls.length, callCount);
});
