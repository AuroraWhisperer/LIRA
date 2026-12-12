import { api, dangerConfirm, toast } from '../shared/utils.js';

export function createSongStatisticsSelection({ rows, selectPage, deleteButton, reload }) {
  let selected = new Set();
  let operation = null;
  const checkboxes = () => rows.querySelectorAll('input[type="checkbox"]');

  function update() {
    const inputs = checkboxes();
    const visibleSelection = new Set();
    for (const input of inputs) {
      input.checked = selected.has(input.value);
      input.disabled = Boolean(operation);
      if (input.checked) visibleSelection.add(input.value);
    }
    selected = visibleSelection;
    const count = selected.size;
    selectPage.checked = count > 0 && count === inputs.length;
    selectPage.indeterminate = count > 0 && count < inputs.length;
    selectPage.disabled = Boolean(operation) || !inputs.length;
    deleteButton.hidden = !count;
    deleteButton.disabled = Boolean(operation) || !count;
    deleteButton.textContent = `删除所选（${count}）`;
  }

  function clear() {
    selected.clear();
    update();
  }

  function cancelForAccountChange() {
    operation?.abort();
    operation = null;
    clear();
  }

  rows.addEventListener('change', ({ target }) => {
    if (operation || target.type !== 'checkbox') return;
    if (target.checked) selected.add(target.value);
    else selected.delete(target.value);
    update();
  });
  selectPage.addEventListener('change', () => {
    if (operation) return;
    selected = new Set(selectPage.checked ? Array.from(checkboxes(), input => input.value) : []);
    update();
  });
  deleteButton.addEventListener('click', async () => {
    if (operation || !selected.size) return;
    const stableIds = [...selected];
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
      if (!stableIds.every(id => selected.has(id))) {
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
