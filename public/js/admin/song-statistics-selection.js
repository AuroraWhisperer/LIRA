import { api, dangerConfirm, toast } from '../shared/utils.js';
import { createTableRowSelection } from './table-row-selection.js';

export function createSongStatisticsSelection({ get, reload }) {
  const rows = get('Rows');
  const selectPage = get('SelectPage');
  const deleteButton = get('DeleteSelected');
  const deselect = get('Deselect');
  const preview = get('SelectionPreview');
  const state = { selected: new Set() };
  let operation = null;
  const checkboxes = () => rows.querySelectorAll('input[type="checkbox"]');
  const rowSelection = createTableRowSelection({
    surface: get('TableWrap'), body: rows, marquee: get('Marquee'), idAttribute: 'data-stable-id',
    state, update, isDisabled: () => Boolean(operation),
  });

  function update() {
    const changes = rowSelection.refresh();
    const inputs = checkboxes();
    const visibleSelection = new Set();
    for (const input of inputs) {
      input.checked = state.selected.has(input.value);
      input.disabled = Boolean(operation);
      if (input.checked) visibleSelection.add(input.value);
    }
    state.selected = visibleSelection;
    const count = visibleSelection.size;
    selectPage.checked = count > 0 && count === inputs.length;
    selectPage.indeterminate = count > 0 && count < inputs.length;
    selectPage.disabled = Boolean(operation) || !inputs.length;
    get('Pagination').inert = Boolean(operation);
    preview.hidden = !changes;
    if (changes) preview.textContent = `已选 ${count} 条　本次 +${changes.added} / -${changes.removed}`;
    deselect.hidden = deleteButton.hidden = !count || Boolean(changes);
    deselect.disabled = Boolean(operation);
    deleteButton.disabled = Boolean(operation) || !count;
    deleteButton.textContent = `删除所选 (${count})`;
  }

  function clear() {
    rowSelection.cancel();
    state.selected.clear();
    update();
  }

  function cancelForAccountChange() {
    operation?.abort();
    operation = null;
    clear();
  }

  rows.addEventListener('change', ({ target }) => {
    if (operation || target.type !== 'checkbox') return;
    if (target.checked) state.selected.add(target.value);
    else state.selected.delete(target.value);
    update();
  });
  selectPage.addEventListener('change', () => {
    if (operation) return;
    state.selected = new Set(selectPage.checked ? Array.from(checkboxes(), input => input.value) : []);
    update();
  });
  deselect.addEventListener('click', clear);
  deleteButton.addEventListener('click', async () => {
    if (operation || !state.selected.size) return;
    const stableIds = [...state.selected];
    const current = new AbortController();
    operation = current;
    try {
      const confirmed = await dangerConfirm({
        title: `永久删除所选的 ${stableIds.length} 条历史明细？`,
        description: '历史累计上板次数会保留。筛选和分组按剩余明细统计。点歌板和歌库中的歌曲都会保留。',
        confirmLabel: '永久删除',
      });
      if (!confirmed || current.signal.aborted) return;
      // 确认期间可能换页，或有已选记录被实时刷新移出本页。
      if (!stableIds.every(id => state.selected.has(id))) {
        toast('本页所选明细已变化，请核对后再删除。');
        return;
      }
      update();
      const { data } = await api('/api/queue/song-statistics/delete', { stableIds }, {
        signal: current.signal, notifyError: false,
      });
      if (current.signal.aborted) return;
      toast(`已删除 ${data.deleted} 条历史明细。`);
      reload();
    } catch (error) {
      if (!current.signal.aborted) toast(`删除失败，可重试。${error.message}`, { type: 'error' });
    } finally {
      if (operation === current) {
        operation = null;
        update();
      }
    }
  });

  return { clear, update, cancelForAccountChange };
}
