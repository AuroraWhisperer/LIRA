// 编写人：Aurora
// 主播工作台：日历、备忘与待办。
'use strict';

import { trackUnsavedItem } from '../shared/unsaved-changes.js';

import { isPanelVisible, observePanelVisibility } from './panel-visibility.js';
import {
  STAGES,
  NOTE_STAGE,
  createDefaultState,
  createItemId,
  toDateValue,
  shiftMonth,
  normalizeEvent,
  normalizeTask,
  normalizeNote,
} from './streamer-planner-model.js';
import { createPlannerStorage } from './streamer-planner-storage.js';
import { createPlannerSync } from './streamer-planner-sync.js';
import { sameItem } from './streamer-planner-merge.js';
import { createPlannerReminderSync } from './streamer-planner-reminders.js';
import { createFanCalendar } from './fans/calendar.js';
import { dangerConfirm, showConfirmationDialog } from '../shared/confirmation-dialog.js';
import { toast } from '../shared/toast.js';

import {
  renderTodo,
  renderTodoCalendar,
  renderTodoAgenda,
  renderTodoTasks,
  getRenderedTask,
  renderTaskTitle,
  renderPlannerSaveState,
  readTodoAction,
} from './streamer-planner-view.js';

export const todo = (() => {
  const getStorage = () => window.localStorage;
  const cloud = window.plannerCloud && createPlannerSync({
    bridge: window.plannerCloud,
    getStorage,
    onPlanner: applyPlanner,
    onStatus: () => renderPlannerSaveState(storage.getStatus()),
  });
  const storage = cloud || createPlannerStorage(getStorage);

  const moduleState = {
    initialized: false,
    planner: cloud ? createDefaultState() : storage.read(),
    selectedDate: toDateValue(),
    month: toDateValue().slice(0, 7),
    taskFilter: 'pending',
    editingNote: null,
    editingEvent: null,
  };
  const reminders = createPlannerReminderSync({
    getBridge: () => window.plannerReminders,
    onStatusChange: handleReminderStatus,
  });

  const byId = (id) => document.getElementById(id);
  const editedEvents = new WeakSet();
  let fanCalendar;
  let viewCache;
  let eventsRevision = 0;
  let accountGeneration = 0;
  let editingTask;
  let refreshTasks = false;
  const reminderLimitHint = '待提醒日程最多 1000 条。请取消部分日程的提醒并保存，当前仍按上次同步的日程提醒。';

  function handleReminderStatus(status, previousStatus) {
    if (status === 'limit' && previousStatus !== 'limit') {
      toast(reminderLimitHint, { key: 'planner-reminders', update: true, type: 'error' });
    } else if (status === 'error' && previousStatus !== 'error') {
      toast('日程提醒没设好，请重新保存一次日程。', { key: 'planner-reminders', update: true, type: 'error' });
    } else if (status === 'ready' && (previousStatus === 'error' || previousStatus === 'limit')) {
      toast('日程提醒已恢复。LIRA 运行时会按时提醒你。', { key: 'planner-reminders', update: true, type: 'success' });
    }
    updateReminderFields();
  }

  function applyPlanner(planner, switched) {
    const previous = moduleState.planner;
    moduleState.planner = planner;
    viewCache = null;
    if (switched) {
      accountGeneration++;
      editingTask = null;
      refreshTasks = false;
      moduleState.selectedDate = toDateValue();
      moduleState.month = moduleState.selectedDate.slice(0, 7);
      moduleState.taskFilter = 'pending';
      editNote();
      byId('plannerTaskTitle').value = '';
      byId('plannerEventDialog').close();
      byId('plannerEventForm').reset?.();
      moduleState.editingEvent = null;
      fanCalendar?.dispose();
      fanCalendar = null;
      const { locked } = storage.getStatus();
      byId('streamerPlanner').inert = locked;
      if (!locked) startFanCalendar();
    }
    if (!storage.getStatus().readFailed && (switched || !sameItem(previous.events, planner.events))) {
      if (!switched) {
        const prior = new Map(previous.events.map(event => [event.id, event]));
        for (const event of planner.events) {
          if (prior.has(event.id) && !sameItem(event, prior.get(event.id))) editedEvents.add(event);
        }
      }
      void reminders.sync(planner.events, editedEvents, ++eventsRevision);
    }
    render();
  }

  function commit(collection, planner, selectedDate, renderChanges = render, staleEdit) {
    viewCache = null;
    const saved = storage.write(planner, staleEdit);
    if (saved) {
      moduleState.planner = planner;
      if (selectedDate) {
        moduleState.selectedDate = selectedDate;
        moduleState.month = selectedDate.slice(0, 7);
      }
      if (collection === 'events') eventsRevision++;
      void reminders.sync(planner.events, editedEvents, eventsRevision);
    } else if (!cloud && collection !== 'events') moduleState.planner = planner;
    renderChanges();
    return saved;
  }

  function getState() {
    return {
      version: 3,
      session: { ...moduleState.planner.session },
      tasks: getTasks(),
      notes: moduleState.planner.notes.map((note) => ({ ...note })),
      events: moduleState.planner.events.map((event) => ({ ...event })),
    };
  }

  function getTasks() {
    return moduleState.planner.tasks.map((task) => ({ ...task }));
  }

  function updateSession(patch = {}) {
    const session = { ...moduleState.planner.session };
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(patch.date))) session.date = String(patch.date);
    if (/^\d{2}:\d{2}$/.test(String(patch.time))) session.time = String(patch.time);
    if (patch.title !== undefined) session.title = String(patch.title || '').slice(0, 60);
    if (patch.goal !== undefined) session.goal = String(patch.goal || '').slice(0, 100);
    commit('session', { ...moduleState.planner, session });
    return { ...session };
  }

  function addTask(input = {}) {
    const task = normalizeTask({
      ...input,
      id: input.id || createItemId('task'),
    });
    if (!task) return null;
    moduleState.taskFilter = task.done ? 'done' : 'pending';
    const planner = moduleState.planner;
    if (!commit('tasks', { ...planner, tasks: [...planner.tasks, task] }) && cloud) return null;
    return { ...task };
  }

  function updateTask(taskId, patch = {}, renderChanges = render, draft) {
    const planner = moduleState.planner;
    const index = planner.tasks.findIndex(item => item.id === taskId);
    const current = planner.tasks[index];
    if (!current && !draft) return null;
    const task = { ...(current || draft) };
    if (patch.title !== undefined) {
      const title = normalizeTask({ ...task, title: patch.title })?.title;
      if (title) task.title = title;
    }
    if (STAGES.includes(patch.stage)) task.stage = patch.stage;
    if (patch.done !== undefined) task.done = patch.done === true;
    if (patch.progress !== undefined) task.done = Number(patch.progress) === 100;
    const tasks = current ? planner.tasks.with(index, task) : [...planner.tasks, task];
    const stale = draft && draft.title !== current?.title && { collection: 'tasks', id: taskId };
    if (!commit('tasks', { ...planner, tasks }, undefined, renderChanges, stale) && cloud) return null;
    return { ...task };
  }

  function removeItem(collection, id) {
    const items = moduleState.planner[collection];
    const index = items.findIndex((item) => item.id === id);
    if (index < 0) return false;
    return commit(collection, { ...moduleState.planner, [collection]: items.toSpliced(index, 1) });
  }

  function removeTask(taskId) {
    return removeItem('tasks', taskId);
  }
  function removeNote(noteId) {
    return removeItem('notes', noteId);
  }
  function removeEvent(eventId) {
    return removeItem('events', eventId);
  }

  function addNote(input = {}) {
    const note = normalizeNote({
      ...input,
      id: input.id || createItemId('note'),
    });
    if (!note) return null;
    const planner = moduleState.planner;
    if (!commit('notes', { ...planner, notes: [...planner.notes, note] }) && cloud) return null;
    return { ...note };
  }

  function updateNote(noteId, patch = {}, draft) {
    const index = moduleState.planner.notes.findIndex((note) => note.id === noteId);
    const current = moduleState.planner.notes[index];
    const original = current || draft;
    if (!original) return null;
    const note = normalizeNote({
      ...original,
      ...patch,
      id: original.id,
      createdAt: original.createdAt,
      promotedTaskId: original.promotedTaskId,
    });
    if (!note) return null;
    const planner = moduleState.planner;
    const notes = current ? planner.notes.with(index, note) : [...planner.notes, note];
    const stale = draft && (draft.body !== current?.body || draft.type !== current?.type) && { collection: 'notes', id: noteId };
    if (!commit('notes', { ...planner, notes }, undefined, render, stale) && cloud) return null;
    return { ...note };
  }

  function promoteNote(noteId) {
    const note = moduleState.planner.notes.find((item) => item.id === noteId);
    if (!note) return null;
    const existing = moduleState.planner.tasks.find((task) => task.id === note.promotedTaskId);
    if (existing) return { ...existing };
    const task = normalizeTask({
      title: note.body,
      stage: NOTE_STAGE[note.type],
      id: createItemId('task'),
    });
    if (!task) return null;
    moduleState.taskFilter = 'pending';
    const planner = moduleState.planner;
    const notes = planner.notes.map(item => item === note ? { ...item, promotedTaskId: task.id } : item);
    if (!commit('tasks', { ...planner, tasks: [...planner.tasks, task], notes }) && cloud) return null;
    return { ...task };
  }

  function saveEvent(input, index, draft) {
    const planner = moduleState.planner;
    const current = planner.events[index];
    const original = current || draft;
    const event = normalizeEvent(original
      ? { ...original, ...input, id: original.id, createdAt: original.createdAt }
      : { ...input, id: createItemId('event') });
    if (!event) return { error: '请填写日程名称和有效的日期、时间。' };
    if (original) editedEvents.add(event);
    const events = current ? planner.events.with(index, event) : [...planner.events, event];
    const stale = draft && !sameItem(draft, current) && { collection: 'events', id: draft.id };
    if (!commit('events', { ...planner, events }, event.date, render, stale)) return { error: '日程未能保存到本机，请重试。' };
    return { event: { ...event } };
  }

  function saveEditedEvent(id, input, draft) {
    const index = moduleState.planner.events.findIndex(event => event.id === id);
    return index < 0 && !draft ? { error: '找不到要修改的日程。' } : saveEvent(input, index, draft);
  }

  function viewSnapshot() {
    const published = fanCalendar?.getEvents();
    const fanEvents = published?.length ? published : null;
    if (!viewCache || viewCache.fanEvents !== fanEvents) {
      const planner = getState();
      if (fanEvents) planner.events = planner.events.concat(fanEvents);
      viewCache = { planner, fanEvents };
    }
    return {
      planner: viewCache.planner,
      month: moduleState.month,
      selectedDate: moduleState.selectedDate,
      taskFilter: moduleState.taskFilter,
      ...storage.getStatus(),
    };
  }

  function render() {
    if (editingTask) refreshTasks = true;
    renderTodo(viewSnapshot(), Boolean(editingTask));
  }

  function selectDate(date, focus = false) {
    moduleState.selectedDate = date;
    moduleState.month = date.slice(0, 7);
    const view = viewSnapshot();
    renderTodoCalendar(view);
    renderTodoAgenda(view);
    if (focus) byId('plannerCalendarGrid').querySelector('[aria-pressed="true"]')?.focus();
  }

  function editNote(noteId = '') {
    const note = moduleState.planner.notes.find((item) => item.id === noteId);
    moduleState.editingNote = note;
    byId('plannerNoteBody').value = note?.body || '';
    byId('plannerNoteType').value = note?.type || 'idea';
    byId('plannerNoteCancel').hidden = !note;
    byId('plannerNoteSubmit').textContent = note ? '保存修改' : '保存备忘';
    if (note) byId('plannerNoteBody').focus();
  }

  function openEvent(eventId = '') {
    const event = moduleState.planner.events.find((item) => item.id === eventId);
    moduleState.editingEvent = event;
    byId('plannerEventDialogTitle').textContent = event ? '编辑日程' : '新建日程';
    byId('plannerEventTitle').value = event?.title || '';
    byId('plannerEventDate').value = event?.date || moduleState.selectedDate;
    byId('plannerEventTime').value = event ? event.time : '20:00';
    byId('plannerEventAllDay').checked = Boolean(event && !event.time);
    byId('plannerEventReminder').checked = Boolean(event?.reminderTime);
    byId('plannerEventReminderTime').value = event?.reminderTime || '09:00';
    updateReminderFields();
    byId('plannerEventDetail').value = event?.detail || '';
    byId('plannerEventForm')
      .querySelectorAll('[name="plannerEventType"]')
      .forEach((radio) => {
        radio.checked = radio.value === (event?.type || 'live');
      });
    byId('plannerEventDelete').hidden = !event;
    byId('plannerEventError').hidden = true;
    byId('plannerEventDialog').showModal();
    byId('plannerEventTitle').focus();
  }

  function updateReminderFields() {
    const reminder = byId('plannerEventReminder');
    if (!reminder) return;
    const allDay = byId('plannerEventAllDay').checked;
    const time = byId('plannerEventTime');
    time.disabled = allDay;
    time.required = !allDay;
    byId('plannerEventTimeField').hidden = allDay;
    const reminderStatus = reminders.getStatus();
    const canRemoveReminder = reminderStatus === 'limit' && moduleState.planner.events.some(
      event => event.id === moduleState.editingEvent?.id && event.reminderTime,
    );
    reminder.disabled = storage.getStatus().readFailed || (reminderStatus !== 'ready' && !canRemoveReminder);
    byId('plannerEventReminderTimeField').hidden = !allDay || !reminder.checked;
    byId('plannerEventReminderTime').required = allDay && reminder.checked;
    const messages = {
      loading: '正在检查系统通知…',
      unsupported: '请在支持系统通知的 LIRA 桌面应用中设置提醒。',
      error: '提醒未能同步，请重新保存日程后重试。',
      limit: reminderLimitHint,
    };
    byId('plannerEventReminderHint').textContent = messages[reminderStatus] ||
      (reminder.checked
        ? (allDay ? '按所选时间提醒。' : `在日程开始时${time.value ? `（${time.value}）` : ''}提醒。`)
        : '如需提醒，请勾选本条日程的「系统通知提醒」并确认提醒时间。') +
      '请在「设置 → 桌面通知」开启「工作台日程提醒」，并保持 LIRA 运行。';
  }

  async function confirmTaskDelete(taskId) {
    const generation = accountGeneration;
    const task = moduleState.planner.tasks.find(item => item.id === taskId);
    const confirmed = await dangerConfirm({
      title: '删除待办？',
      description: '删除后无法恢复。',
      confirmLabel: '删除待办',
    });
    if (confirmed && generation === accountGeneration && sameItem(task, moduleState.planner.tasks.find(item => item.id === taskId))) {
      removeTask(taskId);
    }
  }

  function hasNoteChanges() {
    const body = byId('plannerNoteBody').value.trim();
    const previous = moduleState.editingNote;
    return body !== (previous?.body || '') || byId('plannerNoteType').value !== (previous?.type || 'idea');
  }

  async function confirmNoteEdit(noteId) {
    const generation = accountGeneration;
    if (hasNoteChanges()) {
      const confirmed = await showConfirmationDialog({
        variant: 'caution',
        title: '放弃修改？',
        description: '尚未保存的备忘内容将会丢失。',
        confirmLabel: '放弃修改',
        cancelLabel: '继续编辑',
        initialFocus: 'cancel',
      });
      if (!confirmed || generation !== accountGeneration) return;
    }
    editNote(noteId);
  }

  async function confirmNoteDelete(noteId) {
    const generation = accountGeneration;
    const note = moduleState.planner.notes.find(item => item.id === noteId);
    const confirmed = await dangerConfirm({
      title: '删除备忘？',
      description: '删除后无法恢复。',
      confirmLabel: '删除备忘',
    });
    if (confirmed && generation === accountGeneration && sameItem(note, moduleState.planner.notes.find(item => item.id === noteId))) {
      if (removeNote(noteId) && moduleState.editingNote?.id === noteId) editNote();
    }
  }

  function toggleNotePin(noteId) {
    const note = moduleState.planner.notes.find((item) => item.id === noteId);
    if (note) updateNote(note.id, { pinned: !note.pinned });
  }

  function handleAction(action) {
    if (!action) return;
    const { type, value } = action;
    switch (type) {
      case 'monthOffset':
        return selectDate(`${shiftMonth(moduleState.month, Number(value))}-01`);
      case 'calendarDate':
        return selectDate(value, true);
      case 'eventNew':
        return openEvent();
      case 'eventEdit':
        return openEvent(value);
      case 'eventCancel':
        return byId('plannerEventDialog').close();
      case 'taskFilter':
        moduleState.taskFilter = value;
        return renderTodoTasks(viewSnapshot());
      case 'taskDelete':
        return confirmTaskDelete(value);
      case 'notePromote':
        return promoteNote(value);
      case 'noteEdit':
        return confirmNoteEdit(value);
      case 'notePin':
        return toggleNotePin(value);
      case 'noteDelete':
        return confirmNoteDelete(value);
    }
  }

  function submitTask(event) {
    event.preventDefault();
    if (addTask({ title: byId('plannerTaskTitle').value })) {
      byId('plannerTaskTitle').value = '';
      byId('plannerTaskTitle').focus();
    }
  }

  function submitNote(event) {
    event.preventDefault();
    const input = {
      body: byId('plannerNoteBody').value,
      type: byId('plannerNoteType').value,
    };
    const draft = moduleState.editingNote;
    const note = draft ? updateNote(draft.id, input, draft) : addNote(input);
    if (note) editNote();
  }

  function submitEvent(event) {
    event.preventDefault();
    const allDay = byId('plannerEventAllDay').checked;
    const time = byId('plannerEventTime').value;
    const reminderTime = byId('plannerEventReminder').checked ? (allDay ? byId('plannerEventReminderTime').value : time) : '';
    if ((!allDay && !time) || (byId('plannerEventReminder').checked && !reminderTime)) {
      byId('plannerEventError').textContent = '请填写日程时间；全天日程开启提醒后，请选择提醒时间。';
      byId('plannerEventError').hidden = false;
      return;
    }
    const input = {
      title: byId('plannerEventTitle').value,
      date: byId('plannerEventDate').value,
      time: allDay ? '' : time,
      reminderTime,
      type: byId('plannerEventForm').querySelector('[name="plannerEventType"]:checked').value,
      detail: byId('plannerEventDetail').value,
    };
    const draft = moduleState.editingEvent;
    const result = draft ? saveEditedEvent(draft.id, input, draft) : saveEvent(input);
    if (result.event) byId('plannerEventDialog').close();
    else {
      byId('plannerEventError').textContent = result.error;
      byId('plannerEventError').hidden = false;
    }
  }

  async function confirmEventDelete() {
    const generation = accountGeneration;
    const draft = moduleState.editingEvent;
    if (!draft) return;
    byId('plannerEventDialog').close();
    const confirmed = await dangerConfirm({
      title: '删除日程？',
      description: '删除后无法恢复。',
      confirmLabel: '删除日程',
    });
    if (generation !== accountGeneration) return;
    if (confirmed && sameItem(draft, moduleState.planner.events.find(event => event.id === draft.id)) && removeEvent(draft.id)) return;
    byId('plannerEventDialog').showModal();
    if (confirmed) {
      byId('plannerEventError').textContent = '未能删除，请核对最新日程后重试。';
      byId('plannerEventError').hidden = false;
    }
  }

  function startFanCalendar() {
    const panel = byId('otherDailyTodoFeature');
    fanCalendar = createFanCalendar({
      isVisible: () => isPanelVisible(panel),
      onChange: () => {
        const view = viewSnapshot();
        renderTodoCalendar(view);
        renderTodoAgenda(view);
      },
    });
  }

  function init() {
    const root = byId('streamerPlanner');
    if (!root || moduleState.initialized) return;
    trackUnsavedItem(byId('plannerNoteForm'), '工作台备忘', hasNoteChanges);
    trackUnsavedItem(byId('plannerTaskForm'), '工作台待办', () => byId('plannerTaskTitle').value.trim());
    byId('plannerTaskForm').addEventListener('submit', submitTask);
    byId('plannerNoteForm').addEventListener('submit', submitNote);
    byId('plannerNoteCancel').addEventListener('click', () => editNote());
    byId('plannerGoToday').addEventListener('click', () => selectDate(toDateValue()));
    byId('plannerEventAllDay').addEventListener('change', updateReminderFields);
    byId('plannerEventReminder').addEventListener('change', updateReminderFields);
    byId('plannerEventTime').addEventListener('input', updateReminderFields);
    byId('plannerEventForm').addEventListener('submit', submitEvent);
    byId('plannerEventDelete').addEventListener('click', confirmEventDelete);
    root.addEventListener('focusin', ({ target }) => {
      if (target.dataset.taskTitle) editingTask = getRenderedTask(target);
    });
    root.addEventListener('focusout', ({ target }) => {
      if (!target.dataset.taskTitle) return;
      editingTask = null;
      if (refreshTasks) setTimeout(() => {
        if (editingTask || !refreshTasks) return;
        refreshTasks = false;
        renderTodoTasks(viewSnapshot());
      }, 0);
    });
    root.addEventListener('change', (event) => {
      const target = event.target;
      if (target.dataset.taskComplete) updateTask(target.dataset.taskComplete, { done: target.checked });
      if (target.dataset.taskTitle) {
        // A blur-triggered rename must leave the next pointer target attached.
        const task = updateTask(target.dataset.taskTitle, { title: target.value }, () => renderPlannerSaveState(storage.getStatus()), editingTask);
        if (task) renderTaskTitle(target, task);
      }
    });
    root.addEventListener('click', (event) => handleAction(readTodoAction(event.target)));
    byId('plannerCalendarGrid').addEventListener('keydown', (event) => {
      const offsets = {
        ArrowLeft: -1,
        ArrowRight: 1,
        ArrowUp: -7,
        ArrowDown: 7,
      };
      if (!offsets[event.key]) return;
      event.preventDefault();
      const date = new Date(`${moduleState.selectedDate}T12:00:00`);
      date.setDate(date.getDate() + offsets[event.key]);
      selectDate(toDateValue(date), true);
    });
    moduleState.initialized = true;
    if (cloud) {
      root.inert = true;
      render();
      byId('plannerImportConfirm').addEventListener('click', cloud.importLocal);
      byId('plannerImportSkip').addEventListener('click', cloud.skipImport);
      byId('plannerKeepLocal').addEventListener('click', () => cloud.resolve(false));
      byId('plannerKeepRemote').addEventListener('click', () => cloud.resolve(true));
      cloud.start();
    } else {
      commit(undefined, moduleState.planner);
      if (storage.getStatus().readFailed) root.inert = true;
      startFanCalendar();
    }
    const stop = observePanelVisibility(byId('otherDailyTodoFeature'), () => fanCalendar?.syncVisibility());
    window.addEventListener('pagehide', () => {
      stop();
      cloud?.dispose();
    }, { once: true });
  }

  return {
    init,
    updateSession,
    addTask,
    updateTask,
    removeTask,
    getTasks,
    addNote,
    updateNote,
    removeNote,
    promoteNote,
    addEvent: input => saveEvent(input).event ?? null,
    updateEvent: (id, input) => saveEditedEvent(id, input).event ?? null,
    removeEvent,
    getState,
  };
})();
