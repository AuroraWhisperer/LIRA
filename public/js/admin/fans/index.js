import { createFanEditor } from './editor.js';
import { createFanProfileActions } from './profile-actions.js';
import { createFanTransferUi } from './transfer-ui.js';
import { dangerConfirm, toast } from '../../shared/utils.js';
import { fitTextToWidth } from '../../shared/fit-text-to-width.js';
import { renderPeople, renderDetail, renderReminders, rosterUpdateNotices } from './view.js';
import { getBilibiliRoomProfileSnapshot } from '../settings-room-profile.js';
import { settingsForm, guardRosterForm } from './forms.js';
import { createFormerNameBatch } from './former-name-batch.js';
import { createAutosave } from '../settings-autosave.js';

let initialized = false;
const REMINDER_SUMMARY_HIDDEN_KEY = 'liraFanReminderSummaryHidden';
const CALENDAR_CHANGES = new Set([
  'configure', 'create', 'save', 'save-record', 'resolve-membership', 'reminder-state',
  'suppress', 'unsuppress', 'delete', 'delete-all', 'restore', 'restore-snapshot',
  'merge', 'sync-guard-roster',
]);

function createFanUi() {
  const root = document.getElementById('fanProfilesWorkspace');
  if (!root) return false;
  const get = (id) => document.getElementById(id);
  const editor = get('fanEditor');
  const form = get('fanEditorForm');
  const detailNode = get('fanDetail');
  const panel = get('otherFanProfilesFeature');
  const mainPage = get('otherAssistantPage');
  document.body.append(editor);
  const state = {
    contextId: null,
    roomId: '',
    profile: null,
    profiles: [],
    listStatus: 'ready',
    tab: 'overview',
    page: 'profiles',
    filters: [],
    archived: false,
    settings: {},
    syncStatus: 'pending',
    sequence: 0,
    selection: 0,
    selectionId: null,
    expanded: false,
    expiry: { badges: [] },
  };
  let disposed = false;
  const isVisible = () => !disposed && !document.hidden && !panel.hidden && mainPage.classList.contains('active');
  const profilesVisible = () => isVisible() && state.page === 'profiles';
  let searchTimer;
  let pollTimer;
  let expiryRead;
  let listRevision = 0;
  let reminderRevision = 0;
  let requestedReminderRevision = -1;
  let reminderRead;
  let reminderItems = [];
  let reminderSummaryHidden = false;
  try {
    reminderSummaryHidden = window.localStorage?.getItem(REMINDER_SUMMARY_HIDDEN_KEY) === 'true';
  } catch {
    reminderSummaryHidden = false;
  }
  const renderedMarkup = new WeakMap();
  const formEditor = createFanEditor({ editor, form, onError: (error) => showError(error, true) });
  const openForm = formEditor.open;
  const formerNameBatch = createFormerNameBatch({
    request,
    getContext: () => state.contextId,
    async onChanged(contextId) {
      await load({ refreshReminders: false });
      if (state.contextId === contextId) await refreshSelected();
    },
  });
  async function receiveProfile(profile, tab) {
    state.profile = profile;
    if (tab) state.tab = tab;
    await load();
    renderSelected();
  }
  const profileActions = createFanProfileActions({
    request,
    apiToken: window.__API_TOKEN__,
    openForm,
    onProfile: receiveProfile,
    async onChanged(profile, profileId, selection) {
      if (selection === state.selection && state.profile?.id === profileId) state.profile = profile;
      await load();
      renderSelected();
    },
    onArchived(profile, selection) {
      if (profile.archived !== state.archived) removeProfileSelection(profile.id, selection);
    },
    onSuppressed: removeProfileSelection,
    reload: load,
    async onDeleted(id) {
      removeProfileSelection(id);
      await load();
    },
  });
  const transfer = createFanTransferUi({
    request,
    openForm,
    beginIntent: formEditor.beginIntent,
    onProfile: receiveProfile,
    onUnsuppressed: load,
    onReset: async () => {
      state.profile = null;
      updateMarkup(detailNode, '<p class="fan-empty lira-content-state">恢复完成，请重新选择档案。</p>');
      await load();
    },
  });

  async function request(action, payload = {}, sequence, rowRevision) {
    if (!window.fanProfiles) throw new Error('请在 LIRA 桌面客户端中使用粉丝档案。');
    const contextId = state.contextId;
    const result = await window.fanProfiles.invoke({
      action,
      payload,
      contextId,
    });
    if (sequence !== undefined && sequence !== state.sequence) return;
    if (rowRevision !== undefined && rowRevision !== listRevision &&
        (action === 'list' || result.contextId === state.contextId)) return;
    if (!result.ok) {
      const error = new Error(result.error || '档案操作失败，未保存的输入仍保留。');
      error.existingId = result.existingId;
      throw error;
    }
    if (action !== 'open' && state.contextId !== contextId) throw new Error('登录状态已变化，请重新打开粉丝档案。');
    if (action === 'open' && state.contextId && state.contextId !== result.contextId) {
      formerNameBatch.reset();
      formEditor.invalidate();
      reminderItems = [];
      reminderRevision++;
      renderPageReminders();
      state.profile = null;
      state.selection++;
      state.tab = 'overview';
      get('fanPageError').hidden = true;
      get('fanRosterHelp').hideTooltip?.();
      get('fanRosterHelp').hidden = true;
      get('fanRosterResult').textContent = '';
      updateMarkup(detailNode, '<p class="fan-empty lira-content-state">登录状态已变化，请重新选择档案。</p>');
    }
    if (state.contextId !== result.contextId || state.roomId !== (result.roomId || '')) {
      expiryRead = null;
      state.expiry = { badges: [] };
    }
    state.contextId = result.contextId;
    state.roomId = result.roomId || '';
    state.syncStatus = result.syncStatus;
    renderSyncState();
    if (CALENDAR_CHANGES.has(action)) window.dispatchEvent(new Event('fan-profiles-changed'));
    return result.data;
  }

  function renderSyncState() {
    const syncLabel =
      {
        ready: '已同步',
        syncing: '资料仍在同步',
        pending: '资料仍在同步',
        offline: '离线 · 可维护本机档案',
        unsupported: '服务器尚未支持档案同步 · 可手动维护',
      }[state.syncStatus] || '';
    const expiryLabel = {
      loginRequired: '到期提示：请在连接设置登录主播账号',
      ownerMismatch: '到期提示：同步账号不是当前房主',
      roomNotConfigured: '到期提示：请先设置直播间',
      sourceChanged: '到期提示：账号或房间已变化，请重新加载',
      unavailable: '到期提示暂不可用，可重新加载重试',
      unsupported: '到期提示暂不可用，请联系管理员',
    }[state.expiry.state];
    const label = [syncLabel, expiryLabel].filter(Boolean).join(' · ');
    const isSyncing = state.syncStatus === 'syncing' || state.syncStatus === 'pending';
    const tone = expiryLabel || isSyncing ? 'warn' : state.syncStatus === 'ready' ? 'ready' : 'muted';
    const syncNode = get('fanSyncState');
    if (syncNode.textContent !== label) syncNode.textContent = label;
    syncNode.setAttribute('data-tone', tone);
    syncNode.setAttribute('data-syncing', String(isSyncing));
    if (label) syncNode.setAttribute('title', label);
    else syncNode.removeAttribute('title');
  }

  async function refreshExpiry(sequence, { retry = false } = {}) {
    if (expiryRead?.sequence === sequence && (expiryRead.pending || !retry)) return;
    const read = { sequence, pending: true };
    expiryRead = read;
    const contextId = state.contextId;
    const roomId = state.roomId;
    let expiry;
    try {
      const result = await window.fanProfiles.invoke({ action: 'guard-expiry', contextId, payload: { archived: state.archived } });
      if (!result.ok || result.contextId !== contextId || result.roomId !== roomId) throw new Error();
      expiry = result.data;
    } catch {
      expiry = { state: 'unavailable', badges: [] };
    }
    if (expiryRead !== read) return;
    read.pending = false;
    if (!isVisible() || sequence !== state.sequence || contextId !== state.contextId || roomId !== state.roomId) return;
    state.expiry = expiry;
    renderSyncState();
    renderList();
  }

  function showError(error, inEditor = false) {
    const node = get(inEditor ? 'fanEditorError' : 'fanPageError');
    node.textContent = error.message || String(error);
    node.hidden = false;
    if (inEditor && error.existingId) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = '打开已有档案';
      button.addEventListener('click', () => {
        editor.close();
        void select(error.existingId);
      });
      node.append(' ', button);
      if (error.mergeInput) {
        const merge = document.createElement('button');
        merge.type = 'button';
        merge.textContent = '预览合并草稿';
        merge.addEventListener('click', () => {
          void transfer.mergeDraft(error.mergeInput, error.existingId).catch((failure) => showError(failure, true));
        });
        node.append(' ', merge);
      }
    }
  }

  function updateMarkup(node, markup) {
    if (renderedMarkup.get(node) === markup) return false;
    const scroll = node.scrollTop;
    node.innerHTML = markup;
    node.scrollTop = scroll;
    renderedMarkup.set(node, markup);
    return true;
  }

  function renderSelected() {
    if (!profilesVisible()) return;
    renderSelectedDetail();
    renderList();
  }

  function renderSelectedDetail() {
    if (state.profile && updateMarkup(detailNode, renderDetail(state.profile, state.tab, window.__API_TOKEN__))) {
      renderExpanded();
    }
  }

  detailNode.addEventListener('error', (event) => {
    if (event.target.matches('.fan-detail-avatar img')) event.target.parentElement.hidden = true;
  }, true);

  function fitPeopleNames() {
    if (profilesVisible()) fitTextToWidth(get('fanPeople').querySelectorAll('.fan-name'));
  }

  function renderList() {
    if (!profilesVisible()) return;
    const list = get('fanPeople');
    const changed = updateMarkup(
      list,
      state.listStatus === 'loading'
        ? '<p class="fan-empty lira-content-state" role="status">正在加载档案…</p>'
        : state.listStatus === 'error'
          ? '<p class="fan-empty lira-content-state" data-state="error">档案加载失败，请在设置中重新加载。</p>'
          : renderPeople(
              state.profiles,
              state.profile?.id,
              Boolean(get('fanSearch').value || state.filters.length),
              state.archived,
              state.expiry,
            ),
    );
    get('fanSplit').classList.toggle('fan-has-selection', Boolean(state.profile));
    if (changed) fitPeopleNames();
  }

  function renderExpanded() {
    get('fanSplit').classList.toggle('fan-expanded', state.expanded);
    const expandButton = detailNode.querySelector('[data-fan-action="expand"]');
    const expandLabel = state.expanded ? '收起详情' : '展开详情';
    if (expandButton && expandButton.textContent !== expandLabel) expandButton.textContent = expandLabel;
  }

  function listPayload() {
    return { query: get('fanSearch').value, filters: state.filters, archived: state.archived };
  }

  function expiryIsStale() {
    const observed = Date.parse(state.expiry.observedAt);
    const beijingDay = (time) => Math.floor((time + 8 * 3600000) / 86400000);
    const now = Date.now();
    return !Number.isFinite(observed) || now < observed || now - observed >= 300000 || beijingDay(now) !== beijingDay(observed);
  }

  async function filterList() {
    clearTimeout(searchTimer);
    if (!state.contextId) return load({ refreshReminders: false });
    const sequence = state.sequence;
    if (state.expiry.badges.length && expiryIsStale()) {
      state.expiry = { badges: [] };
      renderList();
    }
    if (!(await readList(sequence, listPayload())) || sequence !== state.sequence) return;
    if (expiryIsStale()) void refreshExpiry(sequence, { retry: true });
    await loadReminders();
  }

  async function load({ open = false, background = false, refreshReminders = true } = {}) {
    if (refreshReminders) reminderRevision++;
    const sequence = ++state.sequence;
    if (!background || expiryIsStale()) {
      const hadBadges = state.expiry.badges.length > 0;
      state.expiry = { badges: [] };
      renderSyncState();
      if (hadBadges && state.listStatus === 'ready') renderList();
    }
    const payload = listPayload();
    await readList(sequence, payload, { open, background });
    if (sequence !== state.sequence) return false;
    void refreshExpiry(sequence);
    await loadReminders();
    return sequence === state.sequence;
  }

  async function readList(sequence, payload, { open = false, background = false } = {}) {
    const revision = ++listRevision;
    const contextId = state.contextId;
    const action = open || !contextId ? 'open' : 'list';
    const keepList = state.listStatus === 'ready' && contextId;
    get('fanPageError').hidden = true;
    if (!keepList) {
      state.listStatus = 'loading';
      renderList();
    }
    let data;
    try {
      data = await request(action, payload, sequence, revision);
    } catch (error) {
      if (sequence !== state.sequence || contextId !== state.contextId) return;
      if (revision !== listRevision && action === 'list') return;
      if (revision === listRevision && (!background || !keepList)) {
        state.listStatus = 'error';
        renderList();
      }
      throw error;
    }
    // A post-write list read supersedes only the rows. An open that switches
    // accounts must still replace every row from the previous context.
    const contextChanged = contextId !== state.contextId;
    const currentRows = contextChanged ? action === 'open' : revision === listRevision;
    if (sequence !== state.sequence || !currentRows) return;
    state.settings = data.settings;
    if (contextChanged && revision !== listRevision) {
      // A filter submitted during open used the old account. Read its rows in the new context.
      const latest = listPayload();
      const sameQuery = latest.query.trim().toLocaleLowerCase() === payload.query.trim().toLocaleLowerCase();
      const sameFilters = latest.filters.length === payload.filters.length &&
        latest.filters.every(filter => payload.filters.includes(filter));
      if (!sameQuery || !sameFilters || latest.archived !== payload.archived) {
        clearTimeout(searchTimer);
        state.profiles = [];
        state.listStatus = 'loading';
        return readList(sequence, latest);
      }
    }
    state.profiles = data.profiles;
    state.listStatus = 'ready';
    renderList();
    return true;
  }

  function loadReminders() {
    if (!state.contextId || state.page === 'settings' || !isVisible()) return;
    if (requestedReminderRevision === reminderRevision) return reminderRead;
    const revision = reminderRevision;
    requestedReminderRevision = revision;
    reminderRead = request('reminders').then(items => {
      if (disposed || revision !== reminderRevision) return;
      reminderItems = items;
      renderPageReminders();
    }).catch(error => {
      if (disposed || revision !== reminderRevision) return;
      requestedReminderRevision = -1;
      throw error;
    });
    return reminderRead;
  }

  function renderPageReminders() {
    if (!isVisible()) return;
    if (state.page === 'reminders') {
      updateMarkup(get('fanRemindersPage'), renderReminders(reminderItems));
      return;
    }
    if (state.page !== 'profiles') return;
    const actionable = reminderItems.filter((item) => item.actionable);
    const summary = get('fanReminderSummary');
    summary.hidden = reminderSummaryHidden || !actionable.length;
    updateMarkup(
      summary,
      actionable.length
        ? `<span>今天与近期有 ${actionable.length} 项重要日子待处理</span><div class="fan-actions"><button type="button" data-fan-page="reminders">查看提醒</button><button type="button" data-fan-action="hide-reminder-summary" title="仅隐藏本页横幅，不影响提醒和日历">不再显示</button></div>`
        : '',
    );
  }

  async function refreshSelected(id = state.profile?.id, selection = state.selection) {
    const sequence = state.sequence;
    const current = () => profilesVisible() && id && id === state.profile?.id
      && selection === state.selection && sequence === state.sequence;
    if (!current()) return;
    const profile = await request('detail', { id }, sequence);
    if (!current()) return;
    state.profile = profile;
    renderSelectedDetail();
  }

  async function refreshWorkspace(background = false) {
    const id = state.profile?.id;
    const selection = state.selection;
    if (!(await load({ open: true, background }))) return false;
    await refreshSelected(id, selection);
    return true;
  }

  async function select(id, resetTab = true, alignScope = false) {
    let selection = ++state.selection;
    state.selectionId = id;
    const profile = await request('detail', { id });
    if (selection !== state.selection) return;
    if (alignScope && Boolean(profile.archived) !== state.archived) {
      changeScope(Boolean(profile.archived));
      selection = state.selection;
      state.selectionId = id;
      const contextId = state.contextId;
      if (!(await load()) || selection !== state.selection || contextId !== state.contextId) return;
    }
    state.profile = profile;
    if (resetTab) {
      state.tab = 'overview';
      state.page = 'profiles';
      showPage();
    }
    renderSelected();
  }

  function showPage() {
    get('fanProfilesPage').hidden = state.page !== 'profiles';
    get('fanRemindersPage').hidden = state.page !== 'reminders';
    get('fanSettingsPage').hidden = state.page !== 'settings';
    get('fanNewProfileButton').hidden = state.page !== 'profiles' || state.archived;
    for (const node of root.querySelectorAll('.fan-scope [data-fan-action]'))
      node.setAttribute('aria-pressed', String((node.dataset.fanAction === 'archived') === state.archived));
    for (const node of root.querySelectorAll('[data-fan-page][role="tab"]'))
      node.setAttribute('aria-selected', String(node.dataset.fanPage === state.page));
    renderPageReminders();
  }

  function clearSelection(preservePending = false) {
    state.profile = null;
    if (!preservePending) {
      state.selection++;
      state.selectionId = null;
    }
    state.tab = 'overview';
    state.expanded = false;
    updateMarkup(detailNode, '<p class="fan-empty lira-content-state">选择一份档案查看详情</p>');
    renderExpanded();
    renderList();
  }

  function removeProfileSelection(id, selection) {
    state.profiles = state.profiles.filter((item) => item.id !== id);
    if (selection === state.selection || state.selectionId === id) clearSelection();
    else if (state.profile?.id === id) clearSelection(true);
  }

  function changeScope(archived) {
    clearTimeout(searchTimer);
    state.archived = archived;
    state.page = 'profiles';
    state.filters = [];
    get('fanSearch').value = '';
    for (const button of root.querySelectorAll('[data-fan-filter]'))
      button.setAttribute('aria-pressed', String(!button.dataset.fanFilter));
    state.profiles = [];
    state.listStatus = 'loading';
    clearSelection();
    showPage();
  }

  function settings() {
    const description = settingsForm(state.settings);
    description.autosave = true;
    description.saveLabel = '重试保存';
    description.hint = '';
    const formBind = description.bind;
    let retry;
    const persist = async payload => {
      state.settings = await request('configure', payload);
      await load();
    };
    description.bind = form => {
      formBind?.(form);
      const context = state.contextId;
      let draft = description.read(form), valid = true, closed = false;
      const autosave = createAutosave({ root: form,
        canSave: () => valid && context === state.contextId,
        save: async () => {
          const submitted = draft;
          try {
            await persist(submitted);
            if (!closed) { get('fanSaveButton').hidden = true; get('fanEditorError').hidden = true; }
            return true;
          } catch (error) {
            if (context !== state.contextId) return;
            if (!closed) {
              get('fanSaveButton').hidden = false;
              get('fanSaveButton').textContent = '重试保存';
              showError(error, true);
            } else toast('粉丝档案偏好未保存，请重新打开设置后重试。', { type: 'error' });
            return false;
          }
        } });
      const changed = () => { valid = form.checkValidity(); if (valid) draft = description.read(form); autosave.schedule(); };
      const commit = () => { changed(); void autosave.flush(); };
      retry = async payload => {
        draft = payload;
        valid = form.checkValidity();
        autosave.schedule();
        await autosave.flush();
        return { keepOpen: true };
      };
      form.addEventListener('input', changed);
      form.addEventListener('change', commit);
      editor.addEventListener('close', () => {
        closed = true;
        form.removeEventListener('input', changed);
        form.removeEventListener('change', commit);
        void autosave.flush().finally(() => autosave.dispose());
      }, { once: true });
    };
    openForm(description, payload => retry(payload));
  }

  async function action(name, element) {
    if (name === 'hide-reminder-summary') {
      reminderSummaryHidden = true;
      get('fanReminderSummary').hidden = true;
      try {
        window.localStorage?.setItem(REMINDER_SUMMARY_HIDDEN_KEY, 'true');
      } catch {
        console.warn('[FanProfiles] 无法保存提醒横幅偏好；本次隐藏仍生效。');
      }
      return;
    }
    if (name === 'cancel-edit' || name === 'close-editor') {
      if (get('fanSaveButton').disabled) return;
      editor.close();
      return;
    }
    if (name === 'expand') {
      state.expanded = !state.expanded;
      element.closest('details')?.removeAttribute('open');
      renderExpanded();
      return;
    }
    if (name === 'back-list') {
      clearSelection();
      return;
    }
    if (name === 'archived' || name === 'back-profiles') {
      const archived = name === 'archived';
      if (archived === state.archived) return;
      changeScope(archived);
      await load();
      return;
    }
    if (!state.contextId) await load({ open: true });
    if (name === 'supplement-all-former-names') {
      await formerNameBatch.run();
      return;
    }
    if (name === 'stop-former-names') {
      formerNameBatch.stop();
      return;
    }
    if (name === 'guard-roster') {
      await load({ open: true });
      if (!state.roomId) throw new Error('请先在连接设置中填写直播间号。');
      openForm(guardRosterForm(state.roomId, getBilibiliRoomProfileSnapshot(state.roomId)), async (payload) => {
        const result = await request('sync-guard-roster', payload);
        const notices = rosterUpdateNotices(result);
        get('fanRosterResult').textContent = notices.map((notice) => notice.message).join(' ');
        get('fanRosterHelp').hidden = false;
        await load();
        await refreshSelected();
        return { notices };
      });
      return;
    }
    if (name === 'new') {
      profileActions.editProfile();
      return;
    }
    if (name === 'settings') {
      settings();
      return;
    }
    if (name === 'refresh') {
      await refreshWorkspace();
      return;
    }
    if (name === 'clear-filter') {
      state.filters = [];
      get('fanSearch').value = '';
      for (const button of root.querySelectorAll('[data-fan-filter]'))
        button.setAttribute('aria-pressed', String(!button.dataset.fanFilter));
      await filterList();
      return;
    }
    if (name === 'backup') {
      await transfer.backup();
      return;
    }
    if (name === 'restore') {
      get('fanRestoreFile').click();
      return;
    }
    if (name === 'snapshots') {
      await transfer.snapshots();
      return;
    }
    if (name === 'suppressions') {
      await transfer.suppressions();
      return;
    }
    if (name === 'delete-all') {
      const confirmed = await dangerConfirm({
        title: '永久删除全部档案',
        message: '当前账号的全部档案（包括已归档和被屏蔽的档案）都会永久删除。建议先保存完整备份；清除后，未屏蔽的粉丝仍可在后续同步时重新建档。',
        deletes: ['全部粉丝档案', '档案内的手记与互动记录', '档案提醒状态'],
        keeps: ['原始礼物账本', '黑名单与档案设置', '现有恢复点'],
        confirmLabel: '永久删除全部档案',
      });
      if (!confirmed) return;
      const result = await request('delete-all', { confirm: true });
      state.profile = null;
      state.archived = false;
      state.expanded = false;
      state.selection++;
      detailNode.innerHTML = '<p class="fan-empty lira-content-state">档案已全部清除。</p>';
      renderExpanded();
      showPage();
      await load();
      toast(`已清除 ${result.deletedCount} 份档案`);
      return;
    }
    if (name === 'export') {
      transfer.exportList();
      return;
    }
    if (name === 'open-reminder') {
      await select(element.dataset.profileId, true, true);
      return;
    }
    if (name.startsWith('reminder-')) {
      const selection = state.selection;
      const profileId = element.dataset.profileId;
      await request('reminder-state', {
        profileId,
        key: element.dataset.reminderKey,
        status: name.slice(9),
      });
      reminderRevision++;
      await Promise.all([loadReminders(), readList(state.sequence, listPayload()), refreshSelected(profileId, selection)]);
      return;
    }
    if (!state.profile) return;
    if (name === 'supplement-former-names') {
      if (element.disabled) return;
      element.disabled = true;
      const label = element.textContent;
      element.textContent = '正在补充…';
      try { await profileActions.handle(name, state.profile, state.selection); }
      finally { element.disabled = false; element.textContent = label; }
      return;
    }
    if (await profileActions.handle(name, state.profile, state.selection, element.dataset.recordId)) return;
    await load();
    renderSelected();
  }

  document.addEventListener('click', (event) => {
    const element = event.target.closest?.(
      '[data-fan-action], [data-fan-id], [data-fan-tab], [data-fan-page], [data-fan-filter]',
    );
    if (!element) return;
    void (async () => {
      if (element.dataset.fanAction) await action(element.dataset.fanAction, element);
      else if (element.dataset.fanId) await select(element.dataset.fanId, false);
      else if (element.dataset.fanTab) {
        state.tab = element.dataset.fanTab;
        if (profilesVisible()) renderSelectedDetail();
      } else if (element.dataset.fanPage) {
        if (state.page === element.dataset.fanPage) return;
        formEditor.invalidate();
        state.selection++;
        state.selectionId = state.profile?.id ?? null;
        state.page = element.dataset.fanPage;
        showPage();
        if (state.page === 'profiles') renderList();
        await Promise.all([loadReminders(), refreshSelected()]);
      } else if ('fanFilter' in element.dataset) {
        const filter = element.dataset.fanFilter;
        state.filters = filter
          ? state.filters.includes(filter)
            ? state.filters.filter((v) => v !== filter)
            : [...state.filters, filter]
          : [];
        for (const button of root.querySelectorAll('[data-fan-filter]'))
          button.setAttribute(
            'aria-pressed',
            String(button.dataset.fanFilter ? state.filters.includes(button.dataset.fanFilter) : !state.filters.length),
          );
        await filterList();
      }
    })().catch((error) => showError(error));
  });
  get('fanSearch').addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      void filterList().catch((error) => showError(error));
    }, 180);
  });
  get('fanRestoreFile').addEventListener('change', () => {
    const file = get('fanRestoreFile').files[0];
    get('fanRestoreFile').value = '';
    if (file) void transfer.restoreFile(file).catch((error) => showError(error));
  });
  let wasVisible = false;
  const refreshVisible = () => {
    const visible = isVisible();
    if (visible === wasVisible) return;
    wasVisible = visible;
    clearInterval(pollTimer);
    if (!visible) {
      state.sequence++;
      if (!document.hidden) formEditor.invalidate();
      return;
    }
    let pendingSelection = null;
    async function refresh(background) {
      const selection = state.selection;
      if (pendingSelection === selection || !isVisible() || (background && (editor.open || !state.contextId))) return;
      pendingSelection = selection;
      try {
        const loaded = await refreshWorkspace(background);
        if (!background && loaded && isVisible() && !state.settings.initialized && !editor.open) settings();
      } catch (error) {
        showError(error);
      } finally {
        if (pendingSelection === selection) pendingSelection = null;
      }
    }
    void refresh(false);
    pollTimer = setInterval(() => refresh(true), 30000);
  };
  const observer = new MutationObserver(refreshVisible);
  observer.observe(panel, { attributes: true, attributeFilter: ['hidden'] });
  observer.observe(mainPage, { attributes: true, attributeFilter: ['class'] });
  const namesObserver = new ResizeObserver(fitPeopleNames);
  namesObserver.observe(get('fanPeople'));
  document.addEventListener('visibilitychange', refreshVisible);
  refreshVisible();
  window.addEventListener(
    'pagehide',
    () => {
      disposed = true;
      state.sequence++;
      formEditor.dispose();
      formerNameBatch.dispose();
      observer.disconnect();
      namesObserver.disconnect();
      document.removeEventListener('visibilitychange', refreshVisible);
      clearInterval(pollTimer);
      clearTimeout(searchTimer);
    },
    { once: true },
  );

  return true;
}

export function initFanProfiles() {
  if (!initialized) initialized = createFanUi();
}
