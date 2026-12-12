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
import { saveQueueLiveMode } from './queue-live-settings.js';

let liveActionPending = false;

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
  const list = document.getElementById('queueList');
  const size = document.getElementById('queueSize');
  const label = `${queueItems.length} 首`;
  if (size.textContent !== label) size.textContent = label;
  renderQueueRows(list, queueItems, createSongRow, queueItems.length ? '' : emptyQueueHtml(settings), {
    pinLive: settings.queueLivePinMode !== 'keep',
    configured: settings.queueLivePinModeConfigured === 'true',
  });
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
  const actionButton = (action, title, text, onClick = runQueueAction) => {
    const button = queueButton(title, text, onClick);
    button.dataset.action = action;
    button.dataset.id = String(id);
    return button;
  };
  let needsModeChoice;
  const live = actionButton('live', '', 'LIVE', button => runLiveAction(button, needsModeChoice));
  live.className = 'queue-live-button';
  live.setAttribute('aria-disabled', String(liveActionPending));
  actions.prepend(live);
  const remove = actionButton('delete', '移出点歌队列', '×');
  actions.append(remove);
  let pin;
  function update(item, index, { pinLive, configured }) {
    element.className = item.is_live ? 'queue-row is-live' : 'queue-row';
    const pinMark = item.is_pinned
      ? '<svg class="queue-pin-icon" aria-hidden="true"><use href="/img/admin/workbench-icons.svg#pin"></use></svg>' : '';
    song.innerHTML = `${pinMark}${index + 1}. ${escapeHtml(item.song_name)}`;
    const length = (item.song_name || '').length;
    if (length > 20) song.dataset.length = length > 35 ? 'very-long' : 'long';
    else delete song.dataset.length;
    meta.textContent = `${requesterLabel(item)} · ${sourceLabel(item)} · ${formatTime(item.created_at)}`;
    copy.dataset.copy = item.song_name ?? '';
    remove.setAttribute('aria-label', `将《${item.song_name}》移出点歌队列`);
    needsModeChoice = index > 0 && !configured;
    live.dataset.action = item.is_live ? 'unlive' : 'live';
    live.title = item.is_live
      ? (pinLive ? '取消 LIVE，恢复原来位置' : '取消 LIVE')
      : (pinLive ? '标记 LIVE 并置顶到队首' : '在原位置标记 LIVE');
    live.setAttribute('aria-pressed', String(Boolean(item.is_live)));
    live.setAttribute('aria-label', `《${item.song_name}》LIVE`);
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
  } finally {
    button.disabled = false;
  }
}

const boundLiveModeDialogs = new WeakSet();

function chooseLiveMode() {
  const dialog = document.getElementById('queueLiveModeDialog');
  if (!boundLiveModeDialogs.has(dialog)) {
    boundLiveModeDialogs.add(dialog);
    dialog.addEventListener('click', event => {
      if (event?.target === dialog) dialog.close('');
    });
  }
  dialog.returnValue = '';
  dialog.showModal();
  return new Promise(resolve => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue), { once: true });
  });
}

function setLiveActionPending(pending) {
  liveActionPending = pending;
  for (const button of document.getElementById('queueList').getElementsByClassName('queue-live-button')) {
    button.setAttribute('aria-disabled', String(pending));
  }
}

async function runLiveAction(button, needsModeChoice) {
  if (liveActionPending) return;
  const { action, id } = button.dataset;
  const chooseMode = action === 'live' && needsModeChoice;
  setLiveActionPending(true);
  try {
    if (chooseMode) {
      const mode = await chooseLiveMode();
      if (!mode) return;
      await saveQueueLiveMode(mode);
    }
    await queueAction(action, id, chooseMode);
  } catch (error) {
    showError(error);
  } finally {
    setLiveActionPending(false);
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

async function queueAction(action, id, settingsSaved = false) {
  try {
    await api('/api/queue/action', { action, id });
  } catch (error) {
    // api 已提示错误。目标失效或偏好已保存时仍需同步快照。
    if (error.status !== 409 && !settingsSaved) return;
  }
  await stateService.reloadState().catch(showError);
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
