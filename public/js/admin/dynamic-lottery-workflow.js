'use strict';

import { copyText, readJsonResponse, toast } from '../shared/utils.js';
import { trackUnsavedItem } from '../shared/unsaved-changes.js';

const BASE = '/api/bilibili/dynamic-lottery';
const NEW_LOTTERY_HINT = '另开一场前，请先复制要保留的旧中奖名单，再点「新建抽奖」。点击「获取参与名单」时会重新确定评论截止时间，建场成功后会清理当前 LIRA 账号已结束的场次。';
const ERRORS = {
  LOTTERY_IDENTITY_UNAVAILABLE: '请先完成 LIRA 账号授权。',
  LOTTERY_DESKTOP_REQUIRED: '请在 LIRA 桌面客户端使用动态抽奖。',
  LOTTERY_STORAGE_UNAVAILABLE: '抽奖数据库不可用，请重启客户端。其他功能不受影响。',
  LOTTERY_STORAGE_FAILED: '保存抽奖进度失败，请停止操作并检查本地数据目录。',
  LOTTERY_DYNAMIC_LINK_INVALID: '请粘贴 B 站动态、BV 视频或 b23.tv 的 HTTPS 链接。',
  LOTTERY_DYNAMIC_TYPE_UNSUPPORTED: '此动态类型暂不支持，请使用原创文字/图文动态，或直接使用 BV 视频链接。',
  LOTTERY_DYNAMIC_OWNER_MISMATCH: '抽奖账号不是内容作者，请在上方切换为作者的专用账号。',
  LOTTERY_VIDEO_SOURCE_UNAVAILABLE:
    '视频支持评论抽奖及关注核验；暂不能可靠取得视频点赞、分享用户名单。请关闭这两个条件，或使用原创图文动态。',
  LOTTERY_BILIBILI_AUTH_REQUIRED: '抽奖登录已失效，请退出并重新登录作者账号。',
  LOTTERY_SESSION_CHANGED: '账号或授权发生变化，操作已停止。确认原作者账号后继续。',
  LOTTERY_SESSION_DISPOSED: '客户端正在关闭；重新打开后可继续。',
  LOTTERY_AUTH_BUSY: '账号正在登录或退出，请稍后继续。',
  LOTTERY_BILIBILI_CHALLENGE: 'B 站要求验证或触发风控。请先在登录窗口处理，稍后手动继续。',
  LOTTERY_BILIBILI_RATE_LIMITED: 'B 站限制了请求频率。进度已保存，请等待请求限制解除后再继续。',
  LOTTERY_REQUEST_PAUSED: '请求已暂停；确认登录和网络后点击继续，冷却期间仍会等待。',
  LOTTERY_COOLING_DOWN: 'B 站请求仍在冷却期，请至少等待 5 分钟或服务器要求的更长时间后继续。',
  LOTTERY_UPSTREAM_INVALID: 'B 站返回的名单或分页不完整，已停止；不会用部分名单开奖。请稍后继续。',
  LOTTERY_REACTION_UNKNOWN: 'B 站返回了无法识别的互动类型，已暂停，不能把它当作点赞或转发。',
  LOTTERY_REACTION_INCOMPLETE:
    `获取到的互动人数少于内容页显示的人数，采集已停止。这份名单不完整，不能开奖。${NEW_LOTTERY_HINT}`,
  LOTTERY_BILIBILI_API_ERROR: 'B 站接口暂时无法读取，请稍后重试；已保存的名单不会丢失。',
  LOTTERY_REQUEST_TIMEOUT: 'B 站请求超时，进度已保存，可稍后继续。',
  LOTTERY_RELATION_UNKNOWN: '无法确认当前候选人是否关注作者。停在该候选人，继续时不会跳过或重新乱序。',
  LOTTERY_INTERRUPTED: '上次操作被中断，进度已保存。请手动继续。',
  LOTTERY_COLLECTION_PAUSED: '采集已暂停，可从保存的位置继续。',
  LOTTERY_OPERATION_PAUSED: '操作已暂停；名单、顺序和已确认的中奖者均已保留。',
  LOTTERY_COLLECTION_INCOMPLETE: '请先完成所有所选来源的采集，再开始开奖。',
  LOTTERY_CURSOR_CONFLICT: `名单翻页时出现重复或冲突，无法确认名单是否完整，不能开奖。${NEW_LOTTERY_HINT}`,
  LOTTERY_COLLECTION_LIMIT: '已达到本次采集上限，名单不完整，不能开奖。',
  LOTTERY_DRAW_CONFLICT: '抽奖信息有冲突，请点「刷新进度」后重试。',
  LOTTERY_BUSY: '已有采集或开奖操作在进行，请先等待或暂停。',
  LOTTERY_RULES_INVALID: '请填写链接和 1–100 的整数中奖人数。',
  LOTTERY_LEGACY_TASK: `这是旧版规则的抽奖，仅供查看。${NEW_LOTTERY_HINT}`,
  LOTTERY_TASK_NOT_FOUND: '当前 LIRA 账号下找不到这场抽奖。',
  LOTTERY_TASK_CLEARED: '这场抽奖已经结束并清理，请新建抽奖。',
};
const SOURCE_NAMES = { comment: '评论', like: '点赞', repost: '转发' };
const WINNERS_PER_PAGE = 5;
const STATUSES = {
  draft: '待采集',
  collecting: '正在采集',
  ready: '名单就绪',
  frozen: '顺序已保存',
  drawing: '正在核验',
  paused: '已暂停',
  failed: '采集失败',
  completed: '开奖完成',
  exhausted: '候选名单已用尽',
};

function errorText(code) {
  return code ? ERRORS[code] || '操作未完成，已保留进度。请刷新状态后再继续。' : '';
}

export function initLotteryWorkflow(root, { notify = toast, copy = copyText } = {}) {
  const form = root.querySelector('[data-lottery-form]');
  if (!form) return { setAuth() {}, reset() {}, dispose() {} };
  const find = (key) => root.querySelector(`[data-lottery-${key}]`);
  const fields = find('fields');
  const history = find('history');
  const progress = find('progress');
  const status = find('task-status');
  const message = find('message');
  const winners = find('winners');
  const resultPanel = find('result-panel');
  const resultNote = find('result-note');
  const taskInfo = find('task-info');
  const listeners = [];
  let auth = { available: false, loggedIn: false, busy: false };
  let data = { tasks: [], task: null, result: null, job: null, error: '' };
  let selectedId = '';
  let hydratedId = '';
  let creating = false;
  const readDraft = () => JSON.stringify(['url', 'winnerCount', 'requireLike', 'requireRepost', 'requireFollow']
    .map(name => {
      const field = form.elements[name];
      return field.type === 'checkbox' ? field.checked : field.value;
    }));
  let savedDraft = readDraft();
  trackUnsavedItem(form, '动态抽奖设置', () => creating && readDraft() !== savedDraft);
  let submission = null;
  let creationRequestId = null;
  let busy = false;
  let disposed = false;
  let timer = null;
  let controller = null;
  let generation = 0;
  let resultPage = 0;
  let resultRoundId = null;
  let visibleHistory = [];
  let visibleWinners = [];
  let scanViewKey = '';
  let lastNotice = '';

  function notifyOutcome(previous, request, accepted) {
    const taskId = data.task?.id || data.job?.taskId || '';
    const phase = data.result?.status || data.task?.status;
    const watching = request || (previous.working && (!previous.taskId || previous.taskId === taskId));
    if (!watching) return;
    let text = '';
    let type = 'success';
    const pauseCode = ['LOTTERY_OPERATION_PAUSED', 'LOTTERY_COLLECTION_PAUSED'].includes(data.error);
    const pauseAccepted = accepted && request?.action === 'pause' && (!data.error || pauseCode) &&
      (data.job ? (data.job.taskId || '') === (request.taskId || '') : phase === 'paused');
    if (accepted && data.job && !pauseAccepted && (!data.error || pauseCode)) {
      if (!previous.working) lastNotice = '';
      return;
    }
    const paused = pauseAccepted || pauseCode || (!data.error && phase === 'paused');
    const noticeTaskId = pauseCode && previous.working ? previous.taskId : taskId;
    if (paused) {
      text = noticeTaskId ? '抽奖已暂停，进度还在。请回到动态抽奖查看后继续。' : '已暂停获取抽奖名单。';
      type = 'warning';
    } else if (data.error) {
      text = data.error === 'LOTTERY_OPERATION_FAILED'
        ? '暂时读不到抽奖结果，请刷新状态确认。' : '抽奖操作没完成，请回到动态抽奖查看原因。';
      type = 'error';
    } else if (phase === 'ready') {
      text = '抽奖名单已准备好，可以开奖了。';
    } else if (phase === 'completed' || phase === 'exhausted') {
      const count = data.result?.winners?.length || 0;
      const shortage = data.result?.shortage || 0;
      text = shortage ? `抽奖已结束，找到 ${count} 位符合条件的观众，还差 ${shortage} 位。`
        : `抽奖已完成，共 ${count} 位观众中奖。`;
      if (shortage) type = 'warning';
    } else if (phase === 'failed') {
      text = '抽奖名单没取到，请回到动态抽奖查看原因。';
      type = 'error';
    } else {
      lastNotice = '';
    }
    const signature = paused ? `${noticeTaskId}:paused` : `${taskId}:${data.result?.roundId || ''}:${phase}:${data.error || ''}`;
    if (text && signature !== lastNotice) {
      lastNotice = signature;
      notify(text, { key: `dynamic-lottery:${noticeTaskId || 'current'}`, update: true, type });
    }
  }

  function listen(element, type, handler) {
    element.addEventListener(type, handler);
    listeners.push(() => element.removeEventListener(type, handler));
  }

  function fillForm(task) {
    if (!task || hydratedId === task.id || creating) return;
    hydratedId = task.id;
    form.elements.url.value = task.target.url || '';
    form.elements.winnerCount.value = task.rules.winnerCount || 10;
    form.elements.requireLike.checked = task.rules.requiredActions?.includes('like') === true;
    form.elements.requireRepost.checked = task.rules.requiredActions?.includes('repost') === true;
    form.elements.requireFollow.checked = task.rules.requireFollow === true;
    savedDraft = readDraft();
  }

  function renderControls(loadingHistory = false) {
    const task = data.task;
    const result = data.result;
    const working = Boolean(data.job);
    const hasTask = Boolean(task && !creating);
    const legacy = hasTask && task.rules.version !== 2;
    const canRead = auth.available && !auth.busy;
    const canAct = canRead && auth.loggedIn && !busy;
    fields.disabled = busy || working || hasTask;
    find('create').disabled = !canAct || fields.disabled;
    find('new').disabled = busy || working;
    find('new').hidden = !hasTask;
    find('state-refresh').disabled = !canRead || busy;
    find('pause').disabled = !canAct || !working;
    find('pause').hidden = !working;
    find('pause').textContent = result ? '暂停核验' : '暂停获取';
    const canResume = hasTask && !legacy && ['paused', 'draft', 'frozen'].includes(task.status);
    const canDraw = hasTask && !legacy && task.status === 'ready';
    find('resume').disabled = !canAct || working || !canResume;
    find('resume').hidden = working || !canResume;
    find('draw').disabled = !canAct || working || !canDraw;
    find('draw').hidden = working || !canDraw;
    find('task-actions').hidden = !working && !canResume && !canDraw;
    find('resume').textContent = result ? '继续原顺序核验' : '继续获取';
    find('setup').hidden = loadingHistory || hasTask;
    find('activity').hidden = loadingHistory || (!hasTask && !working && !data.error);
    find('task-details').hidden = !hasTask;
    if (loadingHistory) resultPanel.hidden = true;
    const disableHistory = !canRead || working || data.tasks.length === 0 || (busy && !loadingHistory);
    if (history.disabled !== disableHistory) history.disabled = disableHistory;
    return { task, result, working, hasTask, legacy };
  }

  function renderHistory(tasks, taskId) {
    const empty = tasks.length === 0;
    if (history.hidden !== empty) history.hidden = empty;
    find('history-empty').hidden = !empty;
    let selectedIndex = creating || empty ? -1 : 0;
    for (const [index, entry] of tasks.entries()) {
      if (!creating && entry.id === taskId) selectedIndex = index;
      const previous = visibleHistory[index];
      const title = entry.description.slice(0, 45);
      if (previous && previous.id === entry.id && previous.createdAtMs === entry.createdAtMs &&
          previous.status === entry.status && previous.description.slice(0, 45) === title) continue;
      const option = history.children[index] || document.createElement('option');
      option.value = entry.id;
      option.textContent = `${new Date(entry.createdAtMs).toLocaleString()} · ${title} · ${STATUSES[entry.status] || entry.status}`;
      if (!previous) history.append(option);
    }
    while (history.children.length > tasks.length) history.removeChild(history.lastElementChild);
    visibleHistory = tasks;
    if (history.selectedIndex !== selectedIndex) history.selectedIndex = selectedIndex;
  }

  function render() {
    const { task, result, working, hasTask, legacy } = renderControls();
    renderHistory(data.tasks, task?.id);
    fillForm(task);
    status.textContent =
      working && !data.job.taskId
        ? '正在确认链接与作者账号…'
        : legacy
          ? '旧版抽奖记录'
          : task
            ? STATUSES[task.status] || '等待操作'
            : data.error
              ? '操作未完成'
              : '获取名单与开奖';
    taskInfo.textContent = task?.target.description || '';
    if (task) {
      const conditions = ['评论', ...(task.rules.requiredActions || []).map((source) => SOURCE_NAMES[source])];
      if (task.rules.requireFollow) conditions.push('关注作者');
      find('task-summary').textContent =
        `${conditions.join(' + ')}${task.rules.winnerCount ? ` · 抽取 ${task.rules.winnerCount} 人` : ''}`;
      const link = find('task-link');
      link.textContent = task.target.url || '未保存链接';
      if (task.target.url?.startsWith('https://')) link.href = task.target.url;
      else link.removeAttribute('href');
      find('task-author').textContent = `UID ${task.ownerUid}`;
      find('task-cutoff').textContent = new Date(task.rules.endsAtMs).toLocaleString();
    }
    progress.replaceChildren();
    const nextScanViewKey = `${task?.id || ''}:${Boolean(result)}`;
    if (nextScanViewKey !== scanViewKey) find('scan-details').open = !result;
    scanViewKey = nextScanViewKey;
    find('scan-details').hidden = !task?.scan;
    find('source-table').hidden = !task?.scan;
    if (task?.scan) {
      for (const [source, state] of Object.entries(task.scan.sources)) {
        const item = document.createElement('tr');
        const name = document.createElement('th');
        name.scope = 'row';
        name.textContent = SOURCE_NAMES[source] || source;
        const count = document.createElement('td');
        count.textContent = `${state.readCount} 条`;
        const coverage = document.createElement('td');
        coverage.textContent = state.coverage === 'exhausted' ? '已完成' : '未采集完';
        item.append(name, count, coverage);
        progress.append(item);
      }
    }
    find('candidate-info').textContent =
      task?.candidateCount != null ? `候选名单 ${task.candidateCount} 人 · 已去重并排除作者` : '';
    find('rate-note').hidden = !working || Boolean(result) || !task?.scan;
    message.textContent = errorText(
      data.error || result?.reason || task?.scan?.pauseReason || (legacy ? 'LOTTERY_LEGACY_TASK' : ''),
    );
    renderResult(hasTask ? result : null);
  }

  function renderResult(result) {
    if (resultRoundId !== result?.roundId) {
      resultRoundId = result?.roundId;
      resultPage = 0;
      visibleWinners = [];
      winners.replaceChildren();
    }
    const entries = result?.winners || [];
    find('copy-winners').disabled = entries.length === 0;
    const pageCount = Math.max(1, Math.ceil(entries.length / WINNERS_PER_PAGE));
    resultPage = Math.min(resultPage, pageCount - 1);
    resultPanel.hidden = !result;
    find('result-status').textContent = result ? STATUSES[result.status] || '' : '';
    find('result-empty').hidden = entries.length > 0;
    find('pager').hidden = pageCount === 1;
    find('previous').disabled = resultPage === 0;
    find('next').disabled = resultPage >= pageCount - 1;
    find('page-info').textContent = `${resultPage + 1} / ${pageCount} 页 · 共 ${entries.length} 人`;
    const start = resultPage * WINNERS_PER_PAGE;
    const pageWinners = entries.slice(start, start + WINNERS_PER_PAGE);
    for (const [index, winner] of pageWinners.entries()) {
      const previous = visibleWinners[index];
      if (previous && previous.uid === winner.uid && previous.position === winner.position &&
          previous.displayName === winner.displayName && previous.commentText === winner.commentText &&
          previous.verification.reason === winner.verification.reason) continue;
      const item = document.createElement('li');
      const rank = document.createElement('span');
      rank.className = 'dynamic-lottery-rank';
      rank.textContent = String(winner.position);
      const content = document.createElement('div');
      const person = document.createElement('div');
      person.className = 'dynamic-lottery-winner-person';
      const link = document.createElement('a');
      link.href = `https://space.bilibili.com/${winner.uid}`;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.className = 'dynamic-lottery-winner-name';
      link.textContent = winner.displayName || `UID ${winner.uid}`;
      person.append(link);
      if (winner.displayName) {
        const uid = document.createElement('span');
        uid.className = 'dynamic-lottery-winner-uid';
        uid.textContent = `UID ${winner.uid}`;
        person.append(uid);
      }
      const verified = document.createElement('span');
      verified.className = 'dynamic-lottery-verification';
      verified.textContent = winner.verification.reason === 'FOLLOW_NOT_REQUIRED' ? '未要求关注' : '已确认关注';
      person.append(verified);
      const comment = document.createElement('p');
      comment.className = 'dynamic-lottery-comment';
      const label = document.createElement('span');
      label.className = 'dynamic-lottery-comment-label';
      label.textContent = '参与评论';
      const text = document.createElement('span');
      text.textContent = winner.commentText ?? '该记录未保存评论内容';
      comment.append(label, text);
      content.append(person, comment);
      item.append(rank, content);
      if (previous) winners.replaceChild(item, winners.children[index]);
      else winners.append(item);
    }
    while (winners.children.length > pageWinners.length) winners.removeChild(winners.lastElementChild);
    visibleWinners = pageWinners;
    resultNote.textContent = result
      ? `已确认 ${entries.length} / ${result.requestedCount} 人 · 已核验 ${result.checkedCount} 人 · 不符合 ${result.excludedCount} 人${result.shortage ? ` · 缺额 ${result.shortage} 人` : ''}`
      : '';
    find('draw-proof').textContent = result
      ? `名单摘要 SHA-256：${result.digest} · ${result.algorithm} · 顺序已固定，继续不会重排`
      : '';
  }

  function cancelRequest() {
    generation += 1;
    controller?.abort();
    controller = null;
    clearTimeout(timer);
    timer = null;
  }

  async function load({ path = '/state', body, historyId } = {}) {
    if (disposed || !auth.available || auth.busy) return;
    const previous = { taskId: data.task?.id || data.job?.taskId || '',
      working: Boolean(data.job) || ['collecting', 'drawing'].includes(data.task?.status) };
    if (body && body.action !== 'pause') lastNotice = '';
    cancelRequest();
    const current = generation;
    let accepted = false;
    controller = new AbortController();
    busy = true;
    renderControls(Boolean(historyId));
    try {
      const headers = {};
      if (window.__API_TOKEN__) headers.Authorization = `Bearer ${window.__API_TOKEN__}`;
      if (body) headers['Content-Type'] = 'application/json';
      const taskId = historyId || selectedId;
      const query = path === '/state' && taskId ? `?taskId=${encodeURIComponent(taskId)}` : '';
      const response = await fetch(`${BASE}${path}${query}`, {
        method: body ? 'POST' : 'GET',
        headers,
        cache: 'no-store',
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      });
      const payload = await readJsonResponse(response, '无法读取抽奖状态');
      if (disposed || current !== generation) return;
      if (!payload.ok) {
        data.error = payload.error;
      } else {
        accepted = true;
        data = payload.data;
        if (historyId) creationRequestId = null;
        if (creationRequestId) {
          if (data.task?.requestId === creationRequestId) {
            creationRequestId = null;
            creating = false;
          } else {
            // History may first arrive in the create response. Only the persisted
            // submission ID proves this task belongs to the current draft.
            data = { ...data, task: null, result: null };
            creating = true;
          }
        }
        selectedId = data.task?.id || '';
        if (historyId || (path === '/tasks' && !creationRequestId)) creating = false;
        if (!data.task && !data.job) creating = true;
      }
    } catch (error) {
      if (disposed || current !== generation || error.name === 'AbortError') return;
      data.error = 'LOTTERY_OPERATION_FAILED';
    } finally {
      if (!disposed && current === generation) {
        busy = false;
        notifyOutcome(previous, body, accepted);
        render();
        if (data.job)
          timer = setTimeout(() => {
            void load();
          }, 1500);
      }
    }
  }

  listen(find('copy-winners'), 'click', async () => {
    const entries = data.result?.winners || [];
    if (resultPanel.hidden || !entries.length) return;
    const lines = entries.map((winner) =>
      `${winner.position}. ${winner.displayName || '未提供昵称'} · UID ${winner.uid} · https://space.bilibili.com/${winner.uid}`);
    try {
      await copy(lines.join('\n'));
      notify('已复制全部中奖名单', { type: 'success' });
    } catch (_) {
      notify('复制失败，请重试或保存结果截图。', { type: 'error' });
    }
  });

  listen(form, 'submit', (event) => {
    event.preventDefault();
    if (find('create').disabled || !form.reportValidity()) return;
    submission ||= { requestId: crypto.randomUUID(), submittedAtMs: Date.now() };
    creationRequestId = submission.requestId;
    selectedId = '';
    void load({
      path: '/tasks',
      body: {
        url: form.elements.url.value.trim(),
        winnerCount: Number(form.elements.winnerCount.value),
        requireLike: form.elements.requireLike.checked,
        requireRepost: form.elements.requireRepost.checked,
        requireFollow: form.elements.requireFollow.checked,
        ...submission,
      },
    });
  });
  listen(form, 'input', () => {
    submission = null;
  });
  for (const action of ['pause', 'resume', 'draw']) {
    listen(find(action), 'click', () => {
      if (find(action).disabled) return;
      void load({
        path: '/tasks/action',
        body: {
          taskId: action === 'pause' ? data.job?.taskId : data.task?.id,
          revision: data.task?.revision,
          action,
        },
      });
    });
  }
  listen(find('new'), 'click', () => {
    cancelRequest();
    creating = true;
    submission = null;
    creationRequestId = null;
    selectedId = '';
    hydratedId = '';
    data = { ...data, task: null, result: null, job: null, error: '' };
    render();
    form.elements.url.focus();
  });
  listen(find('state-refresh'), 'click', () => {
    creating = false;
    void load();
  });
  listen(history, 'change', () => {
    void load({ historyId: history.value });
  });
  listen(find('history-toggle'), 'click', () => {
    const panel = find('history-panel');
    panel.hidden = !panel.hidden;
    find('history-toggle').setAttribute('aria-expanded', String(!panel.hidden));
  });
  for (const [action, change] of [
    ['previous', -1],
    ['next', 1],
  ]) {
    listen(find(action), 'click', () => {
      if (resultPanel.hidden || find(action).disabled) return;
      resultPage += change;
      renderResult(data.result);
    });
  }

  function reset() {
    cancelRequest();
    lastNotice = '';
    data = { tasks: [], task: null, result: null, job: null, error: '' };
    busy = false;
    selectedId = '';
    hydratedId = '';
    submission = null;
    creating = false;
    creationRequestId = null;
    form.reset();
    savedDraft = readDraft();
    render();
  }

  render();
  return {
    setAuth(next) {
      if (disposed) return;
      const changed = auth.available !== next.available || auth.loggedIn !== next.loggedIn || auth.busy !== next.busy;
      auth = next;
      if (changed) {
        cancelRequest();
        busy = false;
        render();
        if (auth.available && !auth.busy) void load();
      }
    },
    reset,
    dispose() {
      disposed = true;
      cancelRequest();
      for (const remove of listeners) remove();
    },
  };
}
