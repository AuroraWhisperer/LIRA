'use strict';

import { NOTE_LABELS, EVENT_LABELS, getCalendarDays, toDateValue } from './streamer-planner-model.js';
import { renderSaveStatus } from '../shared/save-status.js';

const byId = (id) => document.getElementById(id);
const monthFormat = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'long', timeZone: 'UTC' });
const agendaFormat = new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric', weekday: 'short', timeZone: 'UTC' });
const todayFormat = new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric', weekday: 'long', timeZone: 'UTC' });
const noteFormat = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', timeZone: 'UTC' });
const calendarIndexes = new WeakMap();

// Rendering consumes a detached snapshot; all edits are actions handled by streamer-planner.js.
function createElement(tag, className = '', text = '') {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text) element.textContent = text;
  return element;
}

function createIcon(name) {
  const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  icon.setAttribute('class', 'planner-icon');
  icon.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `/img/admin/workbench-icons.svg#${name}`);
  icon.append(use);
  return icon;
}

function iconButton(icon, label, action, id) {
  const button = createElement('button', 'planner-icon-button');
  button.type = 'button';
  button.title = label;
  button.setAttribute('aria-label', label);
  button.dataset[action] = id;
  button.append(createIcon(icon));
  return button;
}

function formatDate(value, formatter) {
  // The input is already a local calendar date; UTC keeps reused formatters
  // independent of the timezone that was active when this module loaded.
  return formatter.format(new Date(`${value}T12:00:00Z`));
}

function calendarIndex(events) {
  let index = calendarIndexes.get(events);
  if (!index) {
    index = { dates: new Map(), months: new Map() };
    for (const event of events) {
      const date = event.date;
      if (!index.dates.has(date)) index.dates.set(date, []);
      index.dates.get(date).push(event);
      const month = date.slice(0, 7);
      index.months.set(month, (index.months.get(month) || 0) + 1);
    }
    for (const events of index.dates.values()) events.sort((a, b) => a.time.localeCompare(b.time));
    calendarIndexes.set(events, index);
  }
  return index;
}

export function renderTodoCalendar(view) {
  const index = calendarIndex(view.planner.events);
  const today = toDateValue();
  byId('plannerTodayLabel').textContent = formatDate(today, todayFormat);
  byId('plannerMonthLabel').textContent = formatDate(`${view.month}-01`, monthFormat);
  byId('plannerMonthCount').textContent =
    `本月 ${index.months.get(view.month) || 0} 项安排`;
  byId('plannerCalendarGrid').replaceChildren(
    ...getCalendarDays(view.month).map((day) => {
      const events = index.dates.get(day.date) || [];
      const button = createElement('button', 'planner-calendar-day');
      button.type = 'button';
      button.dataset.calendarDate = day.date;
      button.classList.toggle('is-outside', !day.isCurrentMonth);
      button.classList.toggle('is-today', day.date === today);
      button.classList.toggle('is-selected', day.date === view.selectedDate);
      button.tabIndex = day.date === view.selectedDate ? 0 : -1;
      button.setAttribute('aria-pressed', String(day.date === view.selectedDate));
      button.setAttribute('aria-label', `${day.date}，${events.length} 项安排`);
      if (day.date === today) button.setAttribute('aria-current', 'date');
      button.append(createElement('span', 'planner-calendar-day-number', String(Number(day.date.slice(-2)))));
      if (events.length) {
        const event = events[0];
        button.append(createElement('span', `planner-calendar-event event-${event.type}`, event.title));
        button.title = events.map((item) => `${item.time || '全天'} ${item.title}`).join('\n');
      }
      if (events.length > 1) button.append(createElement('span', 'planner-calendar-more', `+${events.length - 1} 项`));
      return button;
    }),
  );
}

export function renderTodoAgenda(view) {
  const date = view.selectedDate;
  const events = calendarIndex(view.planner.events).dates.get(date) || [];
  byId('plannerAgendaTitle').textContent =
    `${date === toDateValue() ? '今天 · ' : ''}${formatDate(date, agendaFormat)}`;
  byId('plannerAgendaCount').textContent = `${events.length} 项安排`;
  byId('plannerAgendaList').replaceChildren(
    ...(events.length
      ? events.map((event) => {
          const row = createElement('article', `planner-agenda-row event-${event.type}`);
          row.setAttribute('role', 'listitem');
          const time = createElement('time', 'planner-agenda-time', event.time || '全天');
          time.dateTime = event.time ? `${event.date}T${event.time}` : event.date;
          const open = createElement(event.readonly ? 'div' : 'button', 'planner-event-open');
          if (!event.readonly) {
            open.type = 'button';
            open.dataset.eventEdit = event.id;
            open.title = '编辑日程';
          }
          open.append(createElement('strong', '', event.title));
          open.append(createElement('span', '', event.detail || EVENT_LABELS[event.type]));
          row.append(time, open);
          if (!event.readonly) row.append(iconButton('pencil', '编辑日程', 'eventEdit', event.id));
          return row;
        })
      : [createElement('p', 'planner-empty-state lira-content-state', '这一天暂无安排')]),
  );
}

const renderedTasks = new WeakMap();

export function getRenderedTask(input) {
  return renderedTasks.get(input);
}

function setTaskTitle(task, title, check, remove) {
  renderedTasks.set(title, task);
  title.value = title.title = task.title;
  check.setAttribute('aria-label', `${task.done ? '恢复待办' : '完成'}：${task.title}`);
  remove.title = `删除待办：${task.title}`;
  remove.setAttribute('aria-label', remove.title);
}

export function renderTaskTitle(input, task) {
  const row = input.closest('.planner-task-row');
  setTaskTitle(task, input, row.querySelector('[data-task-complete]'), row.querySelector('[data-task-delete]'));
}

export function renderTodoTasks(view) {
  const tasks = view.planner.tasks;
  const done = tasks.filter((task) => task.done).length;
  byId('plannerPendingCount').textContent = String(tasks.length - done);
  byId('plannerDoneCount').textContent = String(done);
  byId('streamerPlanner')
    .querySelectorAll('[data-task-filter]')
    .forEach((button) => {
      button.setAttribute('aria-pressed', String(button.dataset.taskFilter === view.taskFilter));
    });
  const visible = tasks.filter((task) => task.done === (view.taskFilter === 'done'));
  byId('plannerTaskList').replaceChildren(
    ...(visible.length
      ? visible.map((task) => {
          const row = createElement('article', `planner-task-row${task.done ? ' is-complete' : ''}`);
          row.setAttribute('role', 'listitem');
          const check = createElement('input', 'planner-task-check');
          check.type = 'checkbox';
          check.checked = task.done;
          check.dataset.taskComplete = task.id;
          const title = createElement('input', 'planner-task-copy');
          title.type = 'text';
          title.maxLength = 80;
          title.dataset.taskTitle = task.id;
          title.setAttribute('aria-label', '编辑待办内容');
          const remove = iconButton('x', '', 'taskDelete', task.id);
          setTaskTitle(task, title, check, remove);
          row.append(check, title, remove);
          return row;
        })
      : [createElement('p', 'planner-empty-state lira-content-state', view.taskFilter === 'done' ? '暂无已完成事项' : '暂无待办')]),
  );
}

function renderNote(note, taskIds) {
  const card = createElement('article', `planner-note-card note-${note.type}${note.pinned ? ' is-pinned' : ''}`);
  card.setAttribute('role', 'listitem');
  const head = createElement('div', 'planner-note-card-head');
  const date = new Date(note.createdAt);
  const time = createElement(
    'time',
    '',
    Number.isNaN(date.getTime())
      ? ''
      : formatDate(toDateValue(date), noteFormat),
  );
  time.dateTime = note.createdAt;
  const pin = iconButton('pin', note.pinned ? '取消置顶' : '置顶备忘', 'notePin', note.id);
  pin.setAttribute('aria-pressed', String(note.pinned));
  head.append(createElement('span', 'planner-note-type', NOTE_LABELS[note.type]), time, pin);
  const actions = createElement('div', 'planner-note-card-actions');
  const promoted = taskIds.has(note.promotedTaskId);
  const promote = createElement('button', 'planner-note-promote', promoted ? '已加入待办' : '转为待办');
  promote.type = 'button';
  promote.dataset.notePromote = note.id;
  promote.disabled = promoted;
  if (!promoted) promote.append(createIcon('arrow-up-right'));
  actions.append(
    promote,
    iconButton('pencil', '编辑备忘', 'noteEdit', note.id),
    iconButton('x', '删除备忘', 'noteDelete', note.id),
  );
  card.append(head, createElement('p', 'planner-note-copy', note.body), actions);
  return card;
}

export function renderTodoNotes(view) {
  const notes = [...view.planner.notes].reverse().sort((a, b) => Number(b.pinned) - Number(a.pinned));
  const taskIds = new Set(view.planner.tasks.map(task => task.id));
  byId('plannerNoteCount').textContent = `${notes.length} 条`;
  byId('plannerNoteList').replaceChildren(
    ...(notes.length
      ? notes.map((note) => renderNote(note, taskIds))
      : [createElement('p', 'planner-empty-state lira-content-state', '暂无备忘')]),
  );
}

function describeVersion(collection, item) {
  if (!item) return '已删除';
  if (collection === 'notes') return `${NOTE_LABELS[item.type]}${item.pinned ? ' · 已置顶' : ''}${item.promotedTaskId ? ' · 已转为待办' : ''}：${item.body}`;
  if (collection === 'tasks') {
    const stage = { before: '开播前', live: '直播中', after: '下播后' }[item.stage];
    return `${stage} · ${item.done ? '已完成' : '未完成'}：${item.title}`;
  }
  const reminder = item.reminderTime ? ` · ${item.reminderTime} 提醒` : '';
  return `${EVENT_LABELS[item.type]} · ${item.date} ${item.time || '全天'}${reminder}：${item.title}\n${item.detail}`;
}

function renderSyncChoices({ canImport, accountName, importError, conflict }) {
  byId('plannerImport').hidden = !canImport && !importError;
  byId('plannerImportMessage').textContent = importError ? '本机旧记录读取失败，原记录已保留。' : canImport
    ? `发现未关联账号的本机旧记录。确认属于你，并合并到「${accountName}」？` : '';
  byId('plannerImportConfirm').hidden = !canImport;
  byId('plannerImportSkip').hidden = !canImport;
  byId('plannerConflict').hidden = !conflict;
  const label = { tasks: '待办', events: '日程', notes: '备忘' }[conflict?.collection];
  byId('plannerConflictTitle').textContent = conflict ? `这条${label}在两端都有修改，选择要保留的版本（待处理 ${conflict.count} 条）` : '';
  byId('plannerLocalVersion').textContent = conflict ? `本机 · ${describeVersion(conflict.collection, conflict.local)}` : '';
  byId('plannerRemoteVersion').textContent = conflict ? `云端 · ${describeVersion(conflict.collection, conflict.remote)}` : '';
}

export function renderPlannerSaveState(view) {
  const status = byId('plannerSaveState');
  if (view.cloudState) {
    renderSyncChoices(view);
    if (!view.readFailed && !view.saveFailed) {
      const states = {
        unavailable: ['loading', '等待确认当前账号'],
        offline: ['pending', '已保存到本机，等待重连'],
        syncing: ['saving', '正在同步…'],
        synced: view.conflict ? ['pending', '有冲突待处理'] : ['saved', '已同步到主播中心'],
        PLANNER_LIMIT: ['error', '已保存到本机，超出云端容量'],
        INVALID_PLANNER: ['error', '已保存到本机，请检查未同步的内容'],
      };
      return renderSaveStatus(status, ...states[view.cloudState]);
    }
  }
  const message = view.readFailed
    ? '本机记录读取失败，已暂停写入'
    : view.saveFailed
      ? '保存失败，请勿关闭页面'
      : '已保存到本机';
  renderSaveStatus(status, view.readFailed || view.saveFailed ? 'error' : 'saved', message);
}

export function renderTodo(view, keepTaskDraft = false) {
  if (!byId('streamerPlanner')) return;
  renderPlannerSaveState(view);
  renderTodoCalendar(view);
  renderTodoAgenda(view);
  renderTodoNotes(view);
  if (!keepTaskDraft) renderTodoTasks(view);
}

export function readTodoAction(target) {
  const button = target.closest('button');
  if (!button) return null;
  for (const type of [
    'monthOffset',
    'calendarDate',
    'eventNew',
    'eventEdit',
    'eventCancel',
    'taskFilter',
    'taskDelete',
    'notePromote',
    'noteEdit',
    'notePin',
    'noteDelete',
  ]) {
    if (button.dataset[type] !== undefined) {
      return { type, value: button.dataset[type] };
    }
  }
  return null;
}
