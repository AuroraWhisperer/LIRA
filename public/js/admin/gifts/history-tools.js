import { toast } from '../../shared/utils.js';
import { readApiResponse } from '../../shared/json-response.js';
import { createGiftExportPreview } from './export-preview.js';
import { createTableRowSelection } from '../table-row-selection.js';

export function createGiftHistoryTools({ state, reload, resetPagination }) {
  const get = (id) => document.getElementById(id);
  let selectionController = null;
  let operation = 0;
  const rowSelection = createTableRowSelection({
    surface: get('giftHistoryScroll'),
    body: get('giftHistoryBody'),
    marquee: get('giftHistoryMarquee'),
    idAttribute: 'data-event-id',
    state,
    update,
    onManualSelection: () => {
      cancelSelection();
      if (get('giftHistorySelectionNotice')) get('giftHistorySelectionNotice').textContent = '';
    },
  });
  function showPane(pane) {
    rowSelection.cancel();
    const focusedPane = document.activeElement?.closest('[data-gift-pane]');
    document.querySelectorAll?.('#giftHistoryDrawer [data-gift-pane]').forEach((node) => {
      node.hidden = node.dataset.giftPane !== pane;
    });
    get('giftHistoryDrawer').dataset.view = pane;
    if (focusedPane?.hidden) {
      const focusId = pane === 'export' ? 'giftExportBack'
        : state.selected.size > 0 ? 'giftHistoryExport' : 'giftHistoryClose';
      get(focusId)?.focus();
    }
  }
  const exporter = createGiftExportPreview({ showPane });
  const run = (fn) =>
    Promise.resolve()
      .then(fn)
      .catch((error) => toast(error.message));
  const options = () => ({
    ...state.filters,
    range: 'all',
    viewRevision: state.viewRevision,
    sortField: state.sortField || 'created_at',
    sortDirection: state.sortDirection || 'desc',
  });

  function cancelSelection() {
    operation += 1;
    selectionController?.abort();
    selectionController = null;
    if (get('giftHistoryCancelSelect')) get('giftHistoryCancelSelect').hidden = true;
  }

  function clear() {
    rowSelection.cancel();
    cancelSelection();
    state.selected.clear();
    exporter.close();
    if (get('giftHistorySelectionNotice')) get('giftHistorySelectionNotice').textContent = '';
    update();
  }

  function update() {
    const changes = rowSelection.refresh();
    const count = state.selected.size;
    get('giftHistoryTools')?.classList?.toggle('has-selection', count > 0);
    const deselectBtn = get('giftHistoryDeselect');
    if (deselectBtn) {
      deselectBtn.disabled = count === 0;
      deselectBtn.hidden = count === 0;
    }
    const counter = get('giftHistorySelectedCount');
    if (counter) {
      if (typeof document.createElement === 'function' && typeof counter.replaceChildren === 'function') {
        const nodes = [`已选 ${count} 条`];
        if (changes !== null) {
          const delta = document.createElement('span');
          delta.className = 'gift-history-selection-delta';
          delta.textContent = `本次 +${changes.added} / -${changes.removed}`;
          nodes.push(' ', delta);
        }
        counter.replaceChildren(...nodes);
      } else {
        const suffix = changes === null ? '' : `（本次 +${changes.added} / -${changes.removed}）`;
        counter.textContent = `已选 ${count} 条${suffix}`;
      }
    }
    const exportBtn = get('giftHistoryExport');
    if (exportBtn) {
      exportBtn.disabled = count === 0;
      const exportLabel = get('giftHistoryExportLabel') || exportBtn;
      exportLabel.textContent = count ? `导出所选 ${count} 条` : '导出所选';
    }
    const header = get('giftHistorySelectPage');
    const selected = state.items.filter((item) => state.selected.has(item.eventId)).length;
    if (header) {
      header.checked = state.items.length > 0 && selected === state.items.length;
      header.indeterminate = selected > 0 && selected < state.items.length;
    }
    document.querySelectorAll?.('#giftHistoryBody input[data-gift-select]').forEach((input) => {
      input.checked = state.selected.has(input.dataset.giftSelect);
      input.closest('tr').classList.toggle('is-selected', input.checked);
    });
    const selectAllBtn = get('giftHistorySelectAll');
    if (selectAllBtn) {
      selectAllBtn.disabled = !state.viewRevision || !state.total;
      const formattedTotal = Number(state.total || 0).toLocaleString('zh-CN');
      selectAllBtn.textContent = `全选${state.partial ? '已同步' : ''}筛选结果 (${formattedTotal})`;
    }
  }

  function applyFilters() {
    if (!get('giftHistoryFilters').reportValidity()) return;
    const filters = {
      startDate: get('giftHistoryStartDate').value,
      endDate: get('giftHistoryEndDate').value,
      userQuery: get('giftHistoryUserQuery').value.trim(),
      giftQuery: get('giftHistoryGiftQuery').value.trim(),
      amountAbove: get('giftHistoryAmountAbove').value,
    };
    if (filters.startDate && filters.endDate && filters.startDate > filters.endDate) {
      get('giftHistoryFilterError').textContent = '开始日期不能晚于结束日期。';
      return;
    }
    get('giftHistoryFilterError').textContent = '';
    state.filters = filters;
    clear();
    resetPagination();
    reload();
  }

  get('giftHistoryFilters')?.addEventListener('submit', (event) => {
    event.preventDefault();
    applyFilters();
  });
  get('giftHistoryToday')?.addEventListener('click', () => {
    const day = new Date(Date.now() + 28800000).toISOString().slice(0, 10);
    get('giftHistoryStartDate').value = day;
    get('giftHistoryEndDate').value = day;
    applyFilters();
  });
  get('giftHistoryReset')?.addEventListener('click', () => {
    get('giftHistoryFilters').reset();
    applyFilters();
  });
  get('giftHistoryDeselect')?.addEventListener('click', clear);
  get('giftHistoryCancelSelect')?.addEventListener('click', () => {
    cancelSelection();
    get('giftHistorySelectionNotice').textContent = '已取消选择全部。';
  });
  get('giftHistoryBody')?.addEventListener('change', (event) => {
    const id = event.target.dataset.giftSelect;
    if (!id) return;
    cancelSelection();
    if (get('giftHistorySelectionNotice')) get('giftHistorySelectionNotice').textContent = '';
    if (event.target.checked) state.selected.add(id);
    else state.selected.delete(id);
    update();
  });
  get('giftHistorySelectPage')?.addEventListener('change', (event) => {
    cancelSelection();
    if (get('giftHistorySelectionNotice')) get('giftHistorySelectionNotice').textContent = '';
    for (const item of state.items) {
      if (event.target.checked) state.selected.add(item.eventId);
      else state.selected.delete(item.eventId);
    }
    update();
  });
  get('giftHistorySelectAll')?.addEventListener('click', () =>
    run(async () => {
      cancelSelection();
      selectionController = new AbortController();
      const current = operation;
      get('giftHistoryCancelSelect').hidden = false;
      get('giftHistorySelectionNotice').textContent = '正在选中全部筛选结果…';
      try {
        const response = await fetch('/api/gifts/selection', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(options()),
          signal: selectionController.signal,
        });
        const result = await readApiResponse(response, '选中筛选结果失败');
        if (current !== operation) return;
        state.selected = new Set(result.data.items.map((item) => item.eventId));
        get('giftHistorySelectionNotice').textContent =
          result.data.partial ? `已选 ${state.selected.size} 条已同步记录，仍可能有记录待补齐` : '';
        update();
      } catch (error) {
        if (current === operation) {
          get('giftHistorySelectionNotice').textContent = '';
          throw error;
        }
      } finally {
        if (current === operation) cancelSelection();
      }
    }),
  );
  get('giftHistoryExport')?.addEventListener('click', () =>
    run(() => exporter.open({ ...options(), eventIds: [...state.selected] })),
  );
  return { clear, update, showPane, close: clear };
}
