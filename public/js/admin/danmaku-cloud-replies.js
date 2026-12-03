import { createCustomReplyEditor } from './danmaku-libraries.js';
import { createScheduledLibraryEditor } from './danmaku-scheduled-library.js';
import { initDanmakuInteractionThanks } from './danmaku-interaction-thanks.js';
import { createAutosave } from './settings-autosave.js';
import { renderSaveStatus } from '../shared/save-status.js';
import { observeLicenseState } from './authorized-account.js';
import { trackUnsavedItem } from '../shared/unsaved-changes.js';

export function initDanmakuCloudReplies({
  documentRef = globalThis.document,
  windowRef = globalThis.window,
  bridge = windowRef?.liraLicense,
  toast = () => {},
} = {}) {
  const get = (id) => documentRef.getElementById(id);
  const exactToggle = get('danmakuExactReplyToggle');
  const scheduledToggle = get('danmakuScheduledToggle');
  const form = get('danmakuScheduledPanel');
  if (!exactToggle || !scheduledToggle || !form) return;
  const exactState = get('danmakuExactState');
  const scheduledState = get('danmakuScheduledState');
  const saveState = get('danmakuScheduledSaveState');
  const mode = get('danmakuScheduledMode');
  const interval = get('danmakuScheduledInterval');
  const min = get('danmakuScheduledMin');
  const max = get('danmakuScheduledMax');
  const selection = get('danmakuScheduledSelection');
  const library = createScheduledLibraryEditor({ documentRef, changed: () => markDirty() });
  const available = Boolean(bridge?.getFixedReplySettings && bridge?.updateFixedReplySettings);
  let owner = '', generation = 0, saved = null, pending = false, dirty = false, disposed = false;
  let draftRevision = 0;
  trackUnsavedItem(form, '定时弹幕', () => {
    if (!dirty || !saved) return false;
    const schedule = saved.scheduledDanmaku;
    return mode.value !== schedule.mode || selection.value !== schedule.selection
      || interval.value !== String(schedule.intervalSeconds) || min.value !== String(schedule.minSeconds)
      || max.value !== String(schedule.maxSeconds)
      || JSON.stringify(library.read({ reportValidity: false })) !== JSON.stringify(schedule.messages);
  });
  let syncQueue = Promise.resolve();
  const scheduledAutosave = createAutosave({ root: form, windowRef,
    canSave: () => Boolean(dirty && owner && available && saved && !pending && !disposed), save: saveScheduled });
  const interactionThanks = initDanmakuInteractionThanks({ documentRef, windowRef, saveSettings: sync });
  const exactEditor = createCustomReplyEditor({
    document: documentRef, kind: 'exact', toast,
    saveSetting: async (_key, value) => {
      await sync({ customExactReplies: JSON.parse(value).map(({ keyword, reply }) => ({ trigger: keyword, reply })) });
    },
  });

  function controls() {
    const unavailable = !owner || !available || !saved;
    exactState.ariaBusy = String(Boolean(owner && available && pending && !saved));
    exactToggle.checked = saved?.customExactReplyEnabled === true;
    scheduledToggle.checked = saved?.scheduledDanmakuEnabled === true;
    for (const toggle of [exactToggle, scheduledToggle]) {
      toggle.disabled = unavailable || pending;
      toggle.setAttribute('data-switch-pending', String(!unavailable && pending));
    }
    get('danmakuExactFields').disabled = get('danmakuScheduledFields').disabled = unavailable;
    for (const kind of ['exact', 'scheduled']) {
      documentRef.querySelector(`[data-fixed-open="${kind}"]`).disabled = unavailable;
    }
    interactionThanks.updateState({ saved, owner, available, pending, message: exactState.textContent });
  }

  function timingFields() {
    const random = mode.value === 'random';
    get('danmakuScheduledFixedField').hidden = random;
    get('danmakuScheduledMinField').hidden = get('danmakuScheduledMaxField').hidden = !random;
    interval.disabled = random;
    min.disabled = max.disabled = !random;
  }

  function render() {
    if (!saved) return;
    const schedule = saved.scheduledDanmaku;
    exactEditor.load(JSON.stringify(saved.customExactReplies.map(({ trigger, reply }) => ({ keyword: trigger, reply }))));
    if (!dirty) {
      mode.value = schedule.mode;
      interval.value = schedule.intervalSeconds;
      min.value = schedule.minSeconds;
      max.value = schedule.maxSeconds;
      selection.value = schedule.selection;
      library.load(schedule.messages);
      timingFields();
    }
    exactState.textContent = '';
    get('danmakuScheduledSummary').textContent = schedule.mode === 'random'
      ? `随机 ${schedule.minSeconds}–${schedule.maxSeconds} 秒 · ${schedule.messages.length} 条`
      : `每 ${schedule.intervalSeconds} 秒 · ${schedule.messages.length} 条`;
    scheduledState.textContent = !schedule.messages.length ? '添加词库后才会发送' : '';
  }

  function failure(result) {
    if (result?.error === 'FIXED_REPLY_UNSUPPORTED') return '当前服务暂不支持完整匹配回复，请联系管理员。';
    if (result?.error === 'INVALID_FIXED_REPLY_SETTINGS') return '设置无效：请检查重复或保留触发词、字数及秒数范围。';
    return result?.message || '云端设置未确认，请检查连接并刷新。';
  }

  function sync(patch) {
    const requested = generation;
    const operation = syncQueue.then(() => {
      if (disposed || requested !== generation) throw new Error('账号已变化，请重新读取设置。');
      return syncNow(patch);
    });
    syncQueue = operation.catch(() => {});
    return operation;
  }

  async function syncNow(patch) {
    const writing = Boolean(patch);
    if (!owner || !available || disposed || pending || (writing && !saved)) {
      if (writing) throw new Error('当前不能保存，请刷新云端状态后重试。');
      return;
    }
    const requested = generation;
    pending = true;
    controls();
    try {
      const result = writing ? await bridge.updateFixedReplySettings(patch) : await bridge.getFixedReplySettings();
      if (disposed || generation !== requested) throw new Error('账号已变化，请重新读取设置。');
      if (result?.ok !== true || !Array.isArray(result.customExactReplies) || !Array.isArray(result.scheduledDanmaku?.messages)) {
        throw new Error(failure(result));
      }
      saved = result;
      render();
      return result;
    } catch (error) {
      if (!disposed && generation === requested) {
        exactState.textContent = scheduledState.textContent = writing
          ? '更改尚未确认，请刷新核对云端状态。' : error.message;
      }
      if (writing) throw error;
    } finally {
      if (!disposed && generation === requested) {
        pending = false;
        controls();
        scheduledAutosave.resume();
      }
    }
  }

  for (const [toggle, key] of [
    [exactToggle, 'customExactReplyEnabled'],
    [scheduledToggle, 'scheduledDanmakuEnabled'],
  ]) {
    toggle.addEventListener('change', async () => {
      const value = toggle.checked;
      const requested = generation;
      try {
        await sync({ [key]: value });
      } catch (error) {
        if (generation === requested && !disposed) toast(error.message, { type: 'error' });
      }
    });
  }

  function markDirty() {
    dirty = true;
    draftRevision += 1;
    renderSaveStatus(saveState, 'pending');
    max.setCustomValidity('');
    scheduledAutosave.schedule();
  }
  for (const field of [mode, interval, min, max, selection]) {
    field.addEventListener('input', markDirty);
    field.addEventListener('change', markDirty);
  }
  mode.addEventListener('change', timingFields);
  async function saveScheduled(reportValidity = false) {
    if (!dirty || pending || !owner || !available || !saved || disposed) return;
    if (mode.value === 'random' && Number(min.value) > Number(max.value)) {
      max.setCustomValidity('最长间隔不能小于最短间隔。');
      if (reportValidity) max.reportValidity();
      return;
    }
    if (!(reportValidity ? form.reportValidity() : form.checkValidity())) return;
    const messages = library.read({ reportValidity });
    if (!messages) return;
    const requested = generation;
    const revision = draftRevision;
    const previous = saved.scheduledDanmaku;
    const scheduledDanmaku = {
      mode: mode.value,
      intervalSeconds: mode.value === 'fixed' ? Number(interval.value) : previous.intervalSeconds,
      minSeconds: mode.value === 'random' ? Number(min.value) : previous.minSeconds,
      maxSeconds: mode.value === 'random' ? Number(max.value) : previous.maxSeconds,
      selection: selection.value,
      messages,
    };
    renderSaveStatus(saveState, 'saving');
    try {
      await sync({ scheduledDanmaku });
      if (generation !== requested || disposed) return;
      if (revision === draftRevision) {
        dirty = false;
        renderSaveStatus(saveState, 'saved', '已自动保存到云端');
      }
    } catch (error) {
      if (generation === requested && !disposed) {
        renderSaveStatus(saveState, 'error', `自动保存失败，草稿已保留。${error.message}`);
        toast('自动保存失败，修改已保留。请检查连接，重新编辑或刷新云端状态后重试。', { type: 'error' });
      }
    }
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void saveScheduled(true);
  });

  function account(snapshot) {
    if (disposed) return;
    const name = snapshot?.streamer?.accountName;
    const next = snapshot?.state === 'authorized' && name ? JSON.stringify([name, snapshot.streamer.songPageUrl]) : '';
    if (next === owner) {
      if (!owner) exactState.textContent = scheduledState.textContent = available
        ? '连接 LIRA 账号后可设置' : '请升级桌面客户端后设置';
      return;
    }
    owner = next;
    generation += 1;
    syncQueue = Promise.resolve();
    saved = null;
    pending = dirty = false;
    scheduledAutosave.cancel();
    exactEditor.reset();
    form.reset();
    library.reset();
    max.setCustomValidity('');
    renderSaveStatus(saveState, 'idle', '');
    get('danmakuScheduledSummary').textContent = '直播中按间隔发送词库';
    exactState.textContent = scheduledState.textContent = !available ? '请升级桌面客户端后设置' :
      owner ? '正在读取云端设置…' : '连接 LIRA 账号后可设置';
    timingFields();
    controls();
    void sync();
  }
  const refresh = () => { if (dirty) scheduledAutosave.schedule(); return sync(); };
  const { unsubscribe } = observeLicenseState(bridge, account, () => {
    exactState.textContent = scheduledState.textContent = '账号信息读取失败，请重新连接。';
  });
  windowRef.addEventListener('online', refresh);
  windowRef.addEventListener('pagehide', () => {
    disposed = true;
    generation += 1;
    scheduledAutosave.dispose();
    exactEditor.reset();
    unsubscribe();
    windowRef.removeEventListener('online', refresh);
  }, { once: true });
  exactState.textContent = scheduledState.textContent = available ? '正在读取云端设置…' : '请升级桌面客户端后设置';
  controls();
  timingFields();
  return { refresh };
}
