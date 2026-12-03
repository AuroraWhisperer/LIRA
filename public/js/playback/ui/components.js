// 编写人：Aurora
// 播放助手 UI 通用组件模块
'use strict';

import * as PlaybackUtils from '../utils.js';
import { escapeAttr, escapeHtml } from '../../shared/html-escape.js';
import { showConfirmationDialog } from '../../shared/confirmation-dialog.js';
import { renderTrackMenu } from './track-menu.js';

/**
 * 渲染当前播放封面
 * @param {HTMLElement} coverElement - 封面容器元素
 * @param {Object} track - 轨道对象
 */
export function renderCurrentCover(coverElement, track) {
  if (!coverElement) return;

  const coverUrl = String((track && track.coverUrl) || '').trim();
  const current = coverElement.firstElementChild;
  if (coverUrl ? current?.getAttribute('src') === coverUrl : current?.localName === 'svg') return;

  coverElement.classList.toggle('has-image', Boolean(coverUrl));

  if (coverUrl) {
    coverElement.innerHTML = `<img src="${escapeAttr(coverUrl)}" alt="" referrerpolicy="no-referrer" onerror="this.parentElement.classList.remove('has-image');this.remove();">`;
  } else {
    coverElement.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>`;
  }
}

function renderLyricText(text) {
  // CJK fonts can give curly apostrophes a full-em width inside English words.
  return escapeHtml((text || '').replace(/([A-Za-z])[\u2018\u2019\uFF07](?=[A-Za-z])/g, "$1'"));
}

export function renderLyricLineContent(text, secondary) {
  return `<button class="lyric-seek-btn" type="button" aria-label="从此处播放" title="从此处播放">
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <polygon points="5 3 19 12 5 21 5 3"/>
    </svg>
  </button>
  <div class="lyric-content">
    <span class="lyric-text">${renderLyricText(text)}</span>
    ${secondary ? `<span class="lyric-trans">${renderLyricText(secondary)}</span>` : ''}
  </div>`;
}

/**
 * 更新音量 UI
 * @param {number} volume - 音量值 (0-1)
 */
export function updateVolumeUI(volume) {
  const numericVolume = Number(volume);
  const normalizedVolume = Number.isFinite(numericVolume) ? Math.max(0, Math.min(1, numericVolume)) : 0;
  const volumePct = Math.round(normalizedVolume * 100) + '%';
  const volSlider = document.getElementById('playbackVolume');
  const volValue = document.getElementById('playbackVolumeValue');
  const volWrap = document.querySelector('.playback-volume-wrap');

  if (volWrap) {
    volWrap.classList.toggle('muted', normalizedVolume === 0);
  }

  if (volSlider) {
    volSlider.style.setProperty('--vol-pos', volumePct);
    if (typeof volSlider.setAttribute === 'function') {
      volSlider.setAttribute('aria-valuetext', volumePct);
    }
  }

  if (volValue) {
    volValue.textContent = volumePct;
  }
}

/**
 * 渲染进度条
 * @param {HTMLAudioElement} audio - 音频元素
 * @param {number} restoredTime - 恢复的时间位置
 */
export function renderProgress(audio, restoredTime = 0, track) {
  // readyState === 0 (HAVE_NOTHING) 表示没有媒体加载，此时 audio.currentTime 为 0
  // 应使用 restoredTime 来显示上次退出时保存的播放位置
  const hasMedia = audio && audio.readyState >= 1;
  const mediaLimit = PlaybackUtils.getPlaybackMediaLimit(track);
  const currentTime = Math.min(mediaLimit, hasMedia && Number.isFinite(audio.currentTime) ? audio.currentTime : restoredTime);
  const mediaDuration = hasMedia && Number.isFinite(audio.duration) && audio.duration > 0
    ? audio.duration : (track?.durationMs || 0) / 1000;
  const duration = Math.min(mediaLimit, mediaDuration);

  const seek = document.getElementById('playbackSeek');
  if (seek) {
    seek.max = String(Math.max(0, duration));
    seek.value = String(Math.max(0, Math.min(currentTime, duration || currentTime)));
    const pct = duration > 0 ? Math.round((currentTime / duration) * 1000) / 10 : 0;
    seek.style.setProperty('--seek-pos', pct + '%');
  }

  const current = document.getElementById('playbackCurrentTime');
  const elapsedText = PlaybackUtils.formatTime(currentTime);
  if (current && current.textContent !== elapsedText) current.textContent = elapsedText;

  const total = document.getElementById('playbackDuration');
  const durationText = PlaybackUtils.formatTime(duration);
  if (total && total.textContent !== durationText) total.textContent = durationText;
}

/**
 * 更新 Media Session API
 * @param {Object} track - 当前轨道
 * @param {HTMLAudioElement} audio - 音频元素
 * @param {Object} handlers - 操作处理器
 * @param {Function} handlers.onTogglePlayback - 播放/暂停处理器
 * @param {Function} handlers.onPrevious - 上一首处理器
 * @param {Function} handlers.onNext - 下一首处理器
 */
export function updateMediaSession(track, audio, handlers = {}) {
  if (!('mediaSession' in navigator)) return;

  if (!track) {
    navigator.mediaSession.metadata = null;
    return;
  }

  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: track.title || '',
      artist: Array.isArray(track.artists) ? track.artists.join(' / ') : '',
      album: track.album || '',
      artwork: track.coverUrl ? [{ src: track.coverUrl, sizes: '300x300', type: 'image/jpeg' }] : [],
    });

    navigator.mediaSession.playbackState = audio?.paused ? 'paused' : 'playing';

    if (handlers.onTogglePlayback) {
      navigator.mediaSession.setActionHandler('play', handlers.onTogglePlayback);
      navigator.mediaSession.setActionHandler('pause', handlers.onTogglePlayback);
    }

    if (handlers.onPrevious) {
      navigator.mediaSession.setActionHandler('previoustrack', handlers.onPrevious);
    }

    if (handlers.onNext) {
      navigator.mediaSession.setActionHandler('nexttrack', handlers.onNext);
    }

    navigator.mediaSession.setActionHandler('seekto', (details) => {
      if (!audio || !Number.isFinite(details.seekTime)) return;
      audio.currentTime = Math.max(0, Math.min(audio.duration || details.seekTime, details.seekTime, PlaybackUtils.getPlaybackMediaLimit(track)));
    });

    updateMediaSessionPosition(audio, track);
  } catch (_) {
    // Media Session is best-effort and should never block playback.
  }
}

/**
 * 更新 Media Session 播放位置
 * @param {HTMLAudioElement} audio - 音频元素
 */
export function updateMediaSessionPosition(audio, track) {
  if (!('mediaSession' in navigator) || typeof navigator.mediaSession.setPositionState !== 'function') return;
  if (!audio || !Number.isFinite(audio.duration) || audio.duration <= 0) return;

  try {
    const duration = Math.min(audio.duration, PlaybackUtils.getPlaybackMediaLimit(track));
    navigator.mediaSession.setPositionState({
      duration,
      playbackRate: audio.playbackRate || 1,
      position: Math.max(0, Math.min(audio.currentTime || 0, duration)),
    });
  } catch (_) {
    // Ignore invalid transient duration/position values.
  }
}

// 队列与歌单行共用的副信息：本地文件缺失时补充重新选择提示。
function trackRowMeta(track) {
  const isLocal = PlaybackUtils.isLocalTrack(track);
  const needsFile = isLocal && !track.objectUrl;
  const fileMissing = isLocal && track.fileMissing;
  return `${PlaybackUtils.formatTrackMeta(track)}${fileMissing ? ' · 文件已移动，请重新选择' : needsFile ? ' · 需重新选择文件' : ''}`;
}

/**
 * 行内公共部分：封面、歌名与副信息。操作按钮和行状态仍归各调用点。
 * @param {Object} track - 轨道对象
 * @param {Object} [options]
 * @param {string} [options.meta] - 副信息，缺省使用曲目元信息
 * @param {string} [options.songPrefix] - 歌名前缀（如当前播放标记）
 * @returns {string} HTML 字符串
 */
export function renderTrackRowMain(track, { meta, songPrefix = '' } = {}) {
  const detail = meta ?? PlaybackUtils.formatTrackMeta(track);
  return `
    <div class="playback-row-main">
      ${PlaybackUtils.renderArtwork(track)}
      <div>
        <div class="song">${songPrefix}${escapeHtml(track.title || '')}</div>
        <div class="meta">${escapeHtml(detail)}</div>
      </div>
    </div>
  `;
}

/**
 * 渲染队列行
 * @param {Object} track - 轨道对象
 * @param {string} origin - 队列来源
 * @param {number} index - 队列索引
 * @param {boolean} readonly - 是否只读
 * @param {Object} currentTrack - 当前播放轨道
 * @param {string} currentOrigin - 当前播放来源
 * @returns {string} HTML 字符串
 */
export function renderQueueRow(track, origin, index, readonly, currentTrack, currentOrigin) {
  const isActive =
    origin === currentOrigin && currentTrack &&
    PlaybackUtils.getQueueTrackKey(track) === PlaybackUtils.getQueueTrackKey(currentTrack);

  return `
    <div class="queue-row playback-queue-row${isActive ? ' active' : ''}">
      ${renderTrackRowMain(track, { meta: trackRowMeta(track) })}
      ${
        readonly
          ? ''
          : `
        <div class="queue-actions">
          <button type="button" data-playback-queue="${escapeAttr(origin)}" data-playback-index="${index}">播放</button>
        </div>
      `
      }
    </div>
  `;
}

/**
 * 渲染歌单行（带当前播放标记）
 * @param {Object} track - 轨道对象
 * @param {number} index - 歌单索引
 * @param {boolean} isCurrent - 是否为当前播放
 * @returns {string} HTML 字符串
 */
export function renderPlaylistRow(track, index, isCurrent, readonly = false) {
  const stateClass = isCurrent ? ' playlist-current' : '';
  const btnLabel = isCurrent ? '重播' : '播放';
  const songPrefix = isCurrent ? '<span class="playlist-now-icon" aria-hidden="true">▶</span> ' : '';

  return `
    <div class="queue-row playback-queue-row${stateClass}">
      ${renderTrackRowMain(track, { meta: trackRowMeta(track), songPrefix })}
      <div class="queue-actions">
        <button type="button" data-playback-playlist-jump="${index}"${readonly ? ' disabled' : ''}>${btnLabel}</button>
      </div>
    </div>
  `;
}

/**
 * 渲染待确认点歌行
 * @param {Object} item - 待确认点歌项
 * @param {number} index - 索引
 * @returns {string} HTML 字符串
 */
export function renderPendingRow(item, index) {
  const track = item.track || {};
  const reasons = Array.isArray(item.reasons) ? item.reasons.join('；') : '';

  return `
    <div class="queue-row playback-queue-row pending">
      <div>
        <div class="song">${escapeHtml(item.songName || track.title || '')}</div>
        <div class="meta">${escapeHtml(`候选：${track.title || ''} · ${PlaybackUtils.formatTrackMeta(track)} · ${item.score || 0} 分 · ${reasons || '无命中原因'}`)}</div>
      </div>
      <div class="queue-actions">
        <button type="button" data-playback-pending-action="confirm" data-playback-pending-index="${index}">设为下一首</button>
        <button type="button" data-playback-pending-action="ignore" data-playback-pending-index="${index}">跳过</button>
      </div>
    </div>
  `;
}

/**
 * 渲染推荐/搜索结果的轨道行
 * @param {Object} track - 轨道对象
 * @param {number} index - 索引
 * @param {string} context - 上下文 ('home' 或 'search')
 * @param {string} action - 当前 action（用于判断是否显示电台按钮）
 * @returns {string} HTML 字符串
 */
export function renderHomeTrackRow(track, index, context, action = '', canRemove = false) {
  const dataPrefix = context === 'search' ? 'playback-search' : 'playback-home-track';

  if (context === 'home') {
    return `
      <div class="queue-row playback-home-row" data-${dataPrefix}-row-index="${index}">
        ${renderTrackRowMain(track)}
        <div class="queue-actions">
          ${renderTrackMenu(track, index, action, canRemove)}
        </div>
      </div>
    `;
  }

  const showRadioButton = action === 'radio';
  const canAddToPlaylist = PlaybackUtils.canAddTrackToPlaylist(track);

  return `
    <div class="queue-row playback-home-row" data-${dataPrefix}-row-index="${index}">
      ${renderTrackRowMain(track)}
      <div class="queue-actions">
        <button type="button" data-${dataPrefix}-action="normal" data-${dataPrefix}-index="${index}" title="添加到播放队列末尾">入队</button>
        ${
          showRadioButton
            ? `<button type="button" data-${dataPrefix}-action="radio" data-${dataPrefix}-index="${index}" title="切换到电台队列并播放">电台</button>`
            : `<button type="button" data-${dataPrefix}-action="requested" data-${dataPrefix}-index="${index}" title="插入到当前播放歌曲之后">插队</button>`
        }
        <button type="button" data-${dataPrefix}-action="play" data-${dataPrefix}-index="${index}" title="立即播放这首歌">播放</button>
        ${
          canAddToPlaylist
            ? `<button type="button" data-${dataPrefix}-action="add-to-playlist" data-${dataPrefix}-index="${index}" title="添加到音乐歌单">歌单</button>`
            : ''
        }
      </div>
    </div>
  `;
}

/**
 * 渲染歌单卡片
 * @param {Object} playlist - 歌单对象
 * @param {number} index - 索引
 * @returns {string} HTML 字符串
 */
export function renderPlaylistCard(playlist, index) {
  return `
    <div class="playback-drawer-playlist-card" data-playback-playlist-index="${index}">
      ${PlaybackUtils.renderArtwork(playlist, { fallback: '单' })}
      <div style="flex:1 1 auto;min-width:0;">
        <div class="song playlist-title">${escapeHtml(playlist.title || '')}</div>
        <div class="meta">${escapeHtml(PlaybackUtils.formatPlaylistMeta(playlist))}</div>
      </div>
      <span class="playlist-card-arrow" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" style="width:16px;height:16px;display:block;"><polyline points="9 18 15 12 9 6"/></svg></span>
    </div>
  `;
}

/**
 * 显示美化的确认对话框
 * @param {Object} options - 对话框选项
 * @param {string} options.title - 对话框标题
 * @param {string} options.message - 确认消息
 * @param {string} options.confirmText - 确认按钮文本（默认：确定）
 * @param {string} options.cancelText - 取消按钮文本（默认：取消）
 * @returns {Promise<boolean>} 用户是否确认
 */
export function showConfirmDialog(options = {}) {
  const {
    title = '确认操作',
    message = '',
    confirmText = '确定',
    cancelText = '取消',
    variant = 'normal',
    trackName = '',
  } = options;
  return showConfirmationDialog({
    title,
    description: message,
    confirmLabel: confirmText,
    cancelLabel: cancelText,
    variant,
    closeOnBackdrop: variant !== 'destructive',
    initialFocus: 'cancel',
    deletes: trackName ? [trackName] : [],
  });
}
