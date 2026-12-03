import { renderSaveStatus } from '../shared/save-status.js';
import { draftSaveDecision, trackUnsavedItem } from '../shared/unsaved-changes.js';

export function createAutosave({ save, canSave = () => true, root, windowRef = globalThis, delay = 600 }) {
  let timer = null, pending = null, wanted = false, composing = false, disposed = false, generation = 0;
  const clear = () => { windowRef.clearTimeout(timer); timer = null; };
  function resume() {
    if (disposed || composing || pending || !wanted || timer !== null) return;
    timer = windowRef.setTimeout(() => { timer = null; void flush(); }, delay);
  }
  function schedule() { wanted = true; clear(); resume(); }
  async function flush() {
    clear();
    const decision = draftSaveDecision(root?.ownerDocument);
    if (decision && !await decision) return false;
    if (disposed || composing || !wanted) return false;
    if (pending) { await pending.catch(() => false); return flush(); }
    if (!canSave()) return false;
    wanted = false;
    const requested = generation;
    try { pending = Promise.resolve(save()); return await pending; }
    catch { return false; }
    finally {
      if (generation === requested) { pending = null; resume(); }
    }
  }
  function cancel() { generation++; clear(); wanted = false; pending = null; }
  const begin = () => { composing = true; clear(); };
  const end = () => { composing = false; if (wanted) { clear(); resume(); } };
  root?.addEventListener('compositionstart', begin);
  root?.addEventListener('compositionend', end);
  function dispose() {
    disposed = true;
    cancel();
    root?.removeEventListener('compositionstart', begin);
    root?.removeEventListener('compositionend', end);
    windowRef.removeEventListener?.('pagehide', dispose);
  }
  windowRef.addEventListener?.('pagehide', dispose, { once: true });
  return { schedule, resume, flush, cancel, dispose };
}

export function validAutosaveFields(root) {
  return ![...(root?.querySelectorAll('input, select, textarea') || [])].some(field =>
    !field.disabled && field.willValidate !== false && !field.hasAttribute?.('data-preview-parameter')
      && (field.checkValidity?.() === false
        || (field.type === 'number' && !field.value && field.dataset?.autosaveOptional !== 'true')));
}

export function bindComponentAutosave(controller, { root, draftLabel, saveButton, discardButton, status, actions, windowRef } = {}) {
  let signature, generation, retryError = '';
  if (draftLabel) trackUnsavedItem(saveButton ?? root, draftLabel, () => controller.getStatus().dirty);
  const autosave = createAutosave({ root, windowRef,
    canSave: () => {
      const state = controller.getStatus();
      return state.loaded && !state.loading && !state.saving && state.dirty && !state.conflict
        && validAutosaveFields(root);
    },
    save: () => controller.save({ source: 'local' }),
  });
  const stop = controller.subscribe(state => {
    const localChanges = controller.getChanges('local');
    const hasLocalChanges = Object.keys(localChanges).length > 0;
    const next = JSON.stringify(localChanges);
    if (generation !== state.generation) { autosave.cancel(); signature = undefined; retryError = ''; }
    if (!hasLocalChanges) autosave.cancel();
    else if (next !== signature) autosave.schedule();
    else if (!state.saving && !state.loading && !state.error && !state.conflict) autosave.resume();
    signature = next;
    generation = state.generation;
    if (state.error || state.conflict) retryError = state.error || '请核对其他入口的修改。';
    else if (!hasLocalChanges) retryError = '';
    const failed = Boolean(retryError);
    if (saveButton) {
      saveButton.hidden = !failed;
      saveButton.textContent = state.conflict ? '保存本机修改' : '重试保存';
    }
    if (discardButton) discardButton.hidden = !failed;
    if (actions) actions.hidden = !failed && state.loaded;
    if (status) {
      const message = failed ? `自动保存未完成，修改已保留。${retryError}`
        : state.loaded ? '' : status.textContent;
      renderSaveStatus(status, failed ? 'error' : state.loading ? 'loading' : 'idle', message);
      status.hidden = !status.textContent;
    }
  });
  return { ...autosave, dispose() { stop(); autosave.dispose(); } };
}
