import { copyText, toast } from '../shared/utils.js';

const QUEUE_BOTTOM_HOLD_MS = 750;
const QUEUE_WHEEL_GESTURE_GAP_MS = 180;

// 将 wheel 事件的 deltaY 归一化为像素值（Windows 普通鼠标报告行模式 deltaMode=1）
function normalizedWheelDelta(event, el) {
  switch (event.deltaMode) {
    case 1:
      return event.deltaY * 40; // 行模式：行高约 40px
    case 2:
      return event.deltaY * el.clientHeight; // 页模式：按容器高度换算
    default:
      return event.deltaY; // 像素模式：直接使用
  }
}

// 触底后缓冲当前滚动；停顿后的新手势可以提前交给页面。
export function bindQueueWheel(list) {
  if (!list) return;
  const panel = list.closest('.queue-panel') || list;
  let bottomReleaseAt = null;
  let lastWheelAt = null;
  const onWheel = (event) => {
    const delta = normalizedWheelDelta(event, list);
    if (delta === 0) return;
    const now = event.timeStamp;
    const newGesture = lastWheelAt !== null && now - lastWheelAt >= QUEUE_WHEEL_GESTURE_GAP_MS;
    lastWheelAt = now;
    const maxScrollTop = Math.max(0, list.scrollHeight - list.clientHeight);
    if (delta > 0 && maxScrollTop > 0 && list.scrollTop >= maxScrollTop) {
      if (bottomReleaseAt === null) bottomReleaseAt = now + QUEUE_BOTTOM_HOLD_MS;
      else if (newGesture) bottomReleaseAt = now;
      if (now < bottomReleaseAt) event.preventDefault();
      return;
    }

    bottomReleaseAt = null;
    const canScroll =
      maxScrollTop > 0 && (delta < 0 ? list.scrollTop > 0 : delta > 0 && list.scrollTop < maxScrollTop);
    if (!canScroll) return;

    event.preventDefault();
    list.scrollTop += delta * 0.3;
    if (delta > 0 && list.scrollTop >= maxScrollTop) bottomReleaseAt = now + QUEUE_BOTTOM_HOLD_MS;
  };
  panel.addEventListener('wheel', onWheel, { passive: false });
  return () => panel.removeEventListener('wheel', onWheel);
}

const listViews = new WeakMap();

export function renderQueueRows(list, items, createRow, emptyHtml, rowContext) {
  const previous = listViews.get(list);
  if (!items.length) {
    if (previous?.emptyHtml !== emptyHtml) list.innerHTML = emptyHtml;
    listViews.set(list, { emptyHtml });
    return;
  }
  if (!previous?.rows) list.replaceChildren();
  const rows = previous?.rows ?? new Map();
  const contextKey = JSON.stringify(rowContext);
  let orderChanged = rows.size !== items.length;
  items.forEach((item, index) => {
    let row = rows.get(item.id);
    if (!row) {
      row = createRow(item.id);
      rows.set(item.id, row);
    }
    const moved = row.index !== index;
    if (moved) orderChanged = true;
    const signature = JSON.stringify(item);
    if (moved || row.signature !== signature || row.contextKey !== contextKey) {
      row.update(item, index, rowContext);
      row.signature = signature;
      row.index = index;
      row.contextKey = contextKey;
    }
  });
  if (!orderChanged) return;
  for (const [id, row] of rows) {
    if (items[row.index]?.id === id) continue;
    row.element.remove();
    rows.delete(id);
  }
  for (const [index, item] of items.entries()) {
    const { element } = rows.get(item.id);
    const before = list.children[index] ?? null;
    if (element === before) continue;
    if (element.parentNode === list) list.moveBefore(element, before);
    else list.insertBefore(element, before);
  }
  listViews.set(list, { rows });
}

export function queueButton(title, text, onClick) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'icon';
  button.title = title;
  button.textContent = text;
  button.addEventListener('click', () => onClick(button));
  return button;
}

export function createQueueRow(copyTitle, successMessage) {
  const element = document.createElement('div');
  const info = document.createElement('div');
  const song = document.createElement('div');
  const meta = document.createElement('div');
  const actions = document.createElement('div');
  song.className = 'song';
  meta.className = 'meta';
  actions.className = 'queue-actions';
  const copy = queueButton(copyTitle, '', async button => {
    try {
      await copyText(button.dataset.copy);
      toast(successMessage);
    } catch {
      toast('复制失败，请重试');
    }
  });
  copy.setAttribute('aria-label', copyTitle);
  copy.innerHTML = '<svg class="queue-action-icon" aria-hidden="true"><use href="/img/admin/workbench-icons.svg#copy"></use></svg>';
  actions.append(copy);
  info.append(song, meta);
  element.append(info, actions);
  return { element, song, meta, actions, copy };
}
