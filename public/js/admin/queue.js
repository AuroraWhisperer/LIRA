// 点歌队列的交互与展示。
'use strict';

import {
  value,
  toast,
  showError,
  api,
  dangerConfirm,
} from '../shared/utils.js';
import { escapeHtml } from '../shared/html-escape.js';
import { withMultilingualFallback } from '../shared/font-family.js';
import { formatTime } from '../shared/display-format.js';
import { stateService } from './state.js';
import { bindQueueWheel, createQueueRow, queueButton, renderQueueRows } from './queue-list-view.js';

let queueHeadId = null;

function initQueueForm() {
  const randomButton = document.getElementById('randomSongBtn');
  randomButton.addEventListener('click', async () => {
    if (randomButton.disabled) return;
    randomButton.disabled = true;
    try {
      const result = await api('/api/queue/random', {}, { notifyError: false });
      await stateService.reloadState();
      toast(`已随机点歌：${result.data.song_name}`);
    } catch (error) {
      showError(error);
    } finally {
      randomButton.disabled = false;
    }
  });
  const nextButton = document.getElementById('nextBtn');
  nextButton.addEventListener('click', async () => {
    if (nextButton.disabled || queueHeadId === null) return;
    nextButton.disabled = true;
    try {
      await api('/api/queue/action', { action: 'done', id: queueHeadId }, { notifyError: false });
      await stateService.reloadState();
    } catch (error) {
      showError(error);
    } finally {
      nextButton.disabled = false;
    }
  });
  document.getElementById('clearBtn').addEventListener('click', async () => {
    const confirmed = await dangerConfirm({
      title: '清空点歌队列',
      message: '点歌队列中的全部歌曲都会被移除，此操作不可撤销。',
      deletes: ['点歌队首歌曲', '全部等待点歌'],
      confirmLabel: '清空点歌队列',
    });
    if (confirmed) await queueAction('clear');
  });

  bindQueueWheel(document.getElementById('queueList'));
}

function renderQueueState(queue = {}, settings = {}) {
  const queueItems = [queue.current, ...(queue.waiting || [])].filter(Boolean);
  queueHeadId = queueItems[0]?.id ?? null;
  const list = document.getElementById('queueList');
  const size = document.getElementById('queueSize');
  const label = `${queueItems.length} 首`;
  if (size.textContent !== label) size.textContent = label;
  renderQueueRows(list, queueItems, createSongRow, queueItems.length ? '' : emptyQueueHtml(settings));
}

function emptyQueueHtml(settings) {
  const paused = settings.paused === true || settings.paused === 'true';
  const monitoringOff = settings.danmakuMonitoringEnabled === false || settings.danmakuMonitoringEnabled === 'false';
  const hint = monitoringOff ? '弹幕监控已关闭，暂不接收观众点歌'
    : paused ? '点歌已暂停，恢复后可接收观众点歌' : '观众点歌后，会按顺序出现在这里';
  return `
      <div class="empty queue-empty">
        <div class="empty-icon" aria-hidden="true"><img class="empty-queue-image" src="/img/admin/queue/admin-queue-song.webp" alt="" draggable="false"></div>
        <div class="empty-text">暂无点歌</div>
        <div class="empty-hint">${hint}</div>
      </div>
    `;
}

function createSongRow(id) {
  const { element, song, meta, actions, copy } = createQueueRow('复制歌名', '歌名已复制');
  const actionButton = (action, title, text) => {
    const button = queueButton(title, text, runQueueAction);
    button.dataset.action = action;
    button.dataset.id = String(id);
    return button;
  };
  actions.append(actionButton('delete', '删除', '×'));
  let live, pin;
  function update(item, index) {
    element.className = item.is_live ? 'queue-row is-live' : 'queue-row';
    const pinMark = item.is_pinned
      ? '<svg class="queue-pin-icon" aria-hidden="true"><use href="/img/admin/workbench-icons.svg#pin"></use></svg>' : '';
    song.innerHTML = `${pinMark}${index + 1}. ${escapeHtml(item.song_name)}`;
    const length = (item.song_name || '').length;
    if (length > 20) song.dataset.length = length > 35 ? 'very-long' : 'long';
    else delete song.dataset.length;
    meta.textContent = `${requesterLabel(item)} · ${sourceLabel(item)} · ${formatTime(item.created_at)}`;
    copy.dataset.copy = item.song_name ?? '';
    if (index === 0) {
      live ??= actionButton('live', '', 'LIVE');
      live.className = 'queue-live-button';
      live.dataset.action = item.is_live ? 'unlive' : 'live';
      live.title = item.is_live ? '取消 LIVE，恢复排队顺序' : '标记 LIVE，准备唱或正在唱，保留第 1 位';
      live.setAttribute('aria-pressed', String(Boolean(item.is_live)));
      live.setAttribute('aria-label', item.is_live ? '取消 LIVE' : '标记 LIVE');
      if (!live.parentNode) actions.prepend(live);
    } else live?.remove();
    if (index > 0 || item.is_pinned) {
      pin ??= actionButton('pin', '', '');
      pin.dataset.action = item.is_pinned ? 'unpin' : 'pin';
      pin.title = item.is_pinned ? '取消置顶' : '置顶';
      pin.textContent = item.is_pinned ? '↧' : '↑';
      if (!pin.parentNode) actions.insertBefore(pin, copy);
    } else pin?.remove();
  }
  return { element, update };
}

async function runQueueAction(button) {
  if (button.disabled) return;
  button.disabled = true;
  try {
    await queueAction(button.dataset.action, button.dataset.id);
  } catch (error) {
    if (error.code === 'QUEUE_LIVE_NOT_FIRST') await stateService.reloadState();
  } finally {
    button.disabled = false;
  }
}

function applyAdminQueueFontPreview(settings = {}) {
  const list = document.getElementById('queueList');
  if (!list) return;
  const fontFamily = settings.overlayFontFamily || value('overlayFontFamily') || 'Microsoft YaHei';
  const fontWeight = settings.overlayFontWeight || value('overlayFontWeight') || '700';
  list.style.setProperty('--admin-queue-font-family', withMultilingualFallback(fontFamily));
  list.style.setProperty('--admin-queue-font-weight', fontWeight);
}

async function queueAction(action, id) {
  console.log('[queueAction]', action, id);
  const result = await api('/api/queue/action', { action, id });
  console.log('[queueAction] result:', result);
  await stateService.reloadState();
}

function requesterLabel(item) {
  const name = String((item && item.requester_name) || '').trim();
  if (name) return name;
  const uid = String((item && item.requester_uid) || '').trim();
  return uid ? `观众 ${uid}` : '观众';
}

function sourceLabel(itemOrSource) {
  const item = typeof itemOrSource === 'object' && itemOrSource ? itemOrSource : null;
  const source = item ? item.source : itemOrSource;
  if (source === 'random' || String(source || '').startsWith('random:')) {
    const scope = String(source || '').startsWith('random:')
      ? String(source).slice('random:'.length).trim()
      : randomScopeLabel(item && item.request_message);
    return scope ? `随机点歌 · ${scope}` : '随机点歌';
  }
  return (
    {
      admin: '手动',
      danmaku: '弹幕',
      superchat: '醒目留言',
      history: '历史补偿',
    }[source] ||
    source ||
    '未知'
  );
}

function randomScopeLabel(message) {
  const text = String(message || '')
    .trim()
    .replace(/\s+/g, ' ');
  if (!text.startsWith('随机')) return '';
  if (text.startsWith('随机点歌')) {
    return stripRandomScopePrefix(text.slice('随机点歌'.length));
  }
  if (text.startsWith('随机 ')) {
    return stripRandomScopePrefix(text.slice('随机 '.length));
  }
  const scope = stripRandomScopePrefix(text.slice('随机'.length));
  return scope === '点歌' ? '' : scope;
}

function stripRandomScopePrefix(val) {
  let text = String(val || '').trim();
  while (text && '+＋:：-—'.includes(text[0])) {
    text = text.slice(1).trim();
  }
  return text;
}

export { initQueueForm, renderQueueState, applyAdminQueueFontPreview };
