// 编写人：Aurora
// 播放助手全屏播放器组件
'use strict';

import * as PlaybackUtils from '../utils.js';
import { findLyricLineIndex, getLyricDisplayCues, getLyricMotionBudget } from '../../shared/lyric-line-index.js';
import { initPlayerAppearance } from './appearance.js';
import { renderCurrentCover, renderLyricLineContent } from './components.js';
import { scrollActiveLyricIntoView } from './lyric-layout.js';

const TONEARM_SVG = `
  <svg viewBox="0 0 240 440" data-player-tonearm="curved" aria-hidden="true">
    <defs>
      <linearGradient id="playerFsMetal" x1="0" y1="0" x2="1" y2="0">
        <stop offset="0" stop-color="#7c8389"/>
        <stop offset="0.28" stop-color="#f8fafb"/>
        <stop offset="0.52" stop-color="#aeb5ba"/>
        <stop offset="0.78" stop-color="#fff"/>
        <stop offset="1" stop-color="#6e7479"/>
      </linearGradient>
      <filter id="playerFsArmShadow" x="-40%" y="-20%" width="180%" height="160%">
        <feDropShadow dx="7" dy="9" stdDeviation="7" flood-color="#20242a" flood-opacity=".22"/>
      </filter>
    </defs>
    <g filter="url(#playerFsArmShadow)">
      <rect x="130" y="0" width="42" height="62" rx="5" fill="url(#playerFsMetal)"/>
      <rect x="124" y="10" width="54" height="12" rx="3" fill="url(#playerFsMetal)"/>
      <rect x="124" y="36" width="54" height="12" rx="3" fill="url(#playerFsMetal)"/>
      <rect x="145" y="56" width="12" height="38" rx="5" fill="url(#playerFsMetal)"/>
      <circle cx="151" cy="105" r="42" fill="#eef0f1" fill-opacity=".72"/>
      <circle cx="151" cy="105" r="27" fill="url(#playerFsMetal)"/>
      <circle cx="151" cy="105" r="18" fill="#f5f6f6"/>
      <circle cx="151" cy="105" r="17" fill="none" stroke="#c8cccf" stroke-width="2"/>
      <path d="M151 126 C151 230 158 294 128 348 C116 369 101 387 83 401" fill="none" stroke="#737a80" stroke-width="13" stroke-linecap="round"/>
      <path d="M148 126 C148 230 154 291 124 344 C112 365 98 382 80 396" fill="none" stroke="url(#playerFsMetal)" stroke-width="8" stroke-linecap="round"/>
      <g transform="translate(80 398) rotate(42)">
        <rect x="-23" y="-16" width="48" height="34" rx="13" fill="#f6f7f7"/>
        <circle cx="0" cy="1" r="8" fill="#d8dcde"/>
      </g>
    </g>
  </svg>
  <svg viewBox="0 0 300 260" data-player-tonearm="vinyl" aria-hidden="true">
    <path d="M40 40 C89 79 122 111 165 116 L247 122" fill="none" stroke="#f7f8fa" stroke-width="9" stroke-linecap="round" />
    <circle cx="40" cy="40" r="27" fill="#e7edf4" fill-opacity=".14" />
    <circle cx="40" cy="40" r="20" fill="#fff" />
    <circle cx="40" cy="40" r="7" fill="#dedee1" />
    <g transform="translate(247 122) rotate(4)">
      <rect x="-12" y="-6" width="21" height="12" rx="3" fill="#f7f8fa" />
      <rect x="4" y="-13" width="25" height="26" rx="4" fill="#fff" />
      <path d="M10 -7h13M10 1h13M10 8h13" stroke="#c7cbd0" stroke-width="2" stroke-linecap="round" />
    </g>
  </svg>`;

/**
 * 全屏播放器管理器
 */
export class FullscreenPlayer {
  constructor() {
    this.fsEl = null;
    this.titleEl = null;
    this.artistEl = null;
    this.artEl = null;
    this.artworkUrl = null;
    this.bgEl = null;
    this.vinylDiscEl = null;
    this.tonearmEl = null;
    this.vinylPlaying = null;
    this.lyricsContainer = null;
    this.lyricTogglesEl = null;
    this.romaToggleBtn = null;
    this.translationToggleBtn = null;
    this.lyricsInitialized = false;
    this.lastActiveLyricIndex = -1;
    this.highlightedLyricIndex = null;
    this.lyricNodes = null;
    this._extraLyricLines = undefined;
    this.lyricOffsetMs = 0;
    this.lyricMediaLimit = Infinity;
    this.pendingLyricCue = null;
    this.scrollDeadlineMs = Infinity;
    this.lyricMode = 'none'; // 'none' | 'trans' | 'roma'
    this._lastLyricTrackId = null;
    this.manualBrowsing = false;
    this.followBtn = null;
  }

  /**
   * 初始化全屏播放器
   */
  init() {
    this.fsEl = document.getElementById('playerFullscreen');
    this.titleEl = document.getElementById('playerFsTitle');
    this.artistEl = document.getElementById('playerFsArtist');
    this.artEl = document.getElementById('playerFsArt');
    this.bgEl = document.getElementById('playerFsBg');
    this.vinylDiscEl = document.getElementById('playerFsVinylDisc');
    this.tonearmEl = document.getElementById('playerFsTonearm');
    if (this.tonearmEl && !String(this.tonearmEl.innerHTML || '').includes('data-player-tonearm="curved"')) {
      this.tonearmEl.innerHTML = TONEARM_SVG;
    }
    this.lyricsContainer = document.getElementById('playerFsLyrics');
    this.followBtn = document.getElementById('playerFsFollowBtn');
    this.followBtn?.addEventListener('click', () => {
      this.lyricsContainer?.focus({ preventScroll: true });
      this.setManualBrowsing(false);
      this.scrollToActiveLyric();
    });
    for (const type of ['wheel', 'touchstart', 'pointerdown']) {
      this.lyricsContainer?.addEventListener(
        type,
        () => {
          if (this._lastLyricLines?.length) this.setManualBrowsing(true);
        },
        { passive: true },
      );
    }
    this.lyricsContainer?.addEventListener('keydown', (event) => {
      if (
        ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', 'Tab'].includes(event.key) &&
        this._lastLyricLines?.length
      ) {
        this.setManualBrowsing(true);
      }
    });
    this.lyricTogglesEl = document.getElementById('playerFsLyricToggles');
    this.romaToggleBtn = document.getElementById('fsRomaToggleBtn');
    this.translationToggleBtn = document.getElementById('fsTranslationToggleBtn');

    this.romaToggleBtn?.addEventListener('click', () => this._toggleLyricMode('roma'));
    this.translationToggleBtn?.addEventListener('click', () => this._toggleLyricMode('trans'));
    initPlayerAppearance(this.fsEl, { onTypographyChange: () => this.scrollToActiveLyric() });
    window.addEventListener('pagehide', () => this.clearLyricCue(), { once: true });
  }

  /**
   * 渲染全屏播放器
   * @param {Object} track - 当前轨道
   * @param {HTMLAudioElement} audio - 音频元素
   */
  render(track, audio) {
    // 无论全屏是否打开，始终更新封面、歌曲信息和背景主题
    // 这样退出重进后打开全屏时，唱片机上已经有缓存的信息展示
    this.renderTrackInfo(track);
    this.renderArtwork(track);
    this.applyBackgroundTheme(track);

    if (!this.fsEl) return;
    // 外观预览在大播放器收起时也跟随唱片与唱臂的播放状态。
    this.updateVinylAnimation(Boolean(audio && !audio.paused));
    if (!this.fsEl.classList.contains('open')) {
      this.clearLyricCue();
      return;
    }

    const lyricTrackId = track?.id ?? '';
    if (this._lastLyricTrackId !== lyricTrackId) {
      this.lyricMode = 'none';
      this._lastLyricTrackId = lyricTrackId;
      this.setManualBrowsing(false);
      if (this.lyricsContainer) this.lyricsContainer.innerHTML = '';
      this.lyricNodes = null;
      this.lastActiveLyricIndex = -1;
    }

    // 渲染歌词
    this.renderLyrics(track, audio);

    // 更新歌词切换按钮可见性
    this._updateLyricToggles(track);
  }

  /**
   * 渲染轨道信息
   * @param {Object} track - 轨道对象
   */
  renderTrackInfo(track) {
    if (this.titleEl) {
      const title = track ? track.title : '未选择歌曲';
      if (this.titleEl.textContent !== title) this.titleEl.textContent = title;
    }

    if (this.artistEl) {
      const artist = track ? (track.artists || []).join(' / ') || '未知歌手' : '—';
      if (this.artistEl.textContent !== artist) this.artistEl.textContent = artist;
    }
  }

  /**
   * 渲染封面艺术
   * @param {Object} track - 轨道对象
   */
  renderArtwork(track) {
    if (!this.artEl) return;

    const coverUrl = track && track.coverUrl ? track.coverUrl : '';
    if (coverUrl === this.artworkUrl) return;
    this.artworkUrl = coverUrl;
    renderCurrentCover(this.artEl, track);
  }

  /**
   * 应用背景主题
   * @param {Object} track - 轨道对象
   */
  applyBackgroundTheme(track) {
    if (!this.bgEl) return;

    const theme = `theme-${PlaybackUtils.pickBackgroundTheme(track, 30)}`;

    if (this.bgEl.dataset.bgTheme === theme) return;

    if (this.bgEl.dataset.bgTheme) {
      this.bgEl.classList.remove(this.bgEl.dataset.bgTheme);
    }

    this.bgEl.classList.add(theme);
    this.bgEl.dataset.bgTheme = theme;
  }

  /**
   * 更新唱片和唱针动画
   * @param {boolean} isPlaying - 是否正在播放
   */
  updateVinylAnimation(isPlaying) {
    if (this.vinylPlaying === isPlaying) return;
    this.vinylPlaying = isPlaying;

    // 唱片旋转动画：播放时旋转，暂停时保持当前角度
    if (this.vinylDiscEl) {
      this.vinylDiscEl.classList.add('spinning');
      this.vinylDiscEl.classList.toggle('paused', !isPlaying);
    }

    // 唱针状态：播放时落下，暂停时抬起
    if (this.tonearmEl) {
      this.tonearmEl.classList.toggle('playing', isPlaying);
    }
  }

  /**
   * 渲染歌词
   * @param {Object} track - 轨道对象
   * @param {HTMLAudioElement} audio - 音频元素
   */
  renderLyrics(track, audio) {
    if (!this.lyricsContainer) return;

    this.lyricOffsetMs = PlaybackUtils.getPlaybackLyricOffsetMs(track);
    this.lyricMediaLimit = PlaybackUtils.getPlaybackMediaLimit(track);
    const lines = track && track.lyrics && Array.isArray(track.lyrics.lines) ? track.lyrics.lines : [];
    const lyricsChanged = this._lastLyricLines !== lines;

    // 保存歌词行引用，供 _toggleLyricMode 重渲染使用
    this._lastLyricLines = lines;

    if (!lines.length) {
      this.clearLyricCue();
      this.setManualBrowsing(false);
      if (!this.lyricsContainer.querySelector('.player-fs-lyrics-empty')) {
        this.lyricsContainer.innerHTML = '<div class="player-fs-lyrics-empty">暂无歌词</div>';
      }
      this.lastActiveLyricIndex = -1;
      this.lyricNodes = null;
      return;
    }

    const currentMs = audio && Number.isFinite(audio.currentTime) ? Math.min(audio.currentTime, this.lyricMediaLimit) * 1000 + this.lyricOffsetMs : 0;

    // 找到当前行索引
    const currentIndex = this.findCurrentLyricIndex(lines, currentMs);

    // 重新渲染（仅在歌词变化时）
    const existingCount = this.lyricNodes?.length || 0;
    if (lyricsChanged || existingCount !== lines.length) {
      this.renderLyricLines(lines);
      this.lastActiveLyricIndex = -1; // 歌词列表变化，重置索引以触发初始滚动
      this.scrollDeadlineMs = Infinity;
    }

    const rate = audio?.playbackRate || 1;
    if (currentIndex !== this.lastActiveLyricIndex) {
      const budget = getLyricMotionBudget(Number(lines[currentIndex]?.startMs) || 0, currentMs, rate);
      this.lyricsContainer.style?.setProperty('--lyric-line-budget', `${budget}ms`);
      this.updateLyricHighlight(currentIndex);
      this.scrollDeadlineMs = budget > 0 ? currentMs + budget * rate : Infinity;
      if (currentIndex >= 0) this.scrollToActiveLyric(budget === 0);
      this.lastActiveLyricIndex = currentIndex;
    } else if (currentMs >= this.scrollDeadlineMs) {
      this.scrollToActiveLyric(true);
      this.scrollDeadlineMs = Infinity;
    }

    // Native timeupdate can miss a short breath. Wake only for the next cue or scroll deadline.
    const nextCue = getLyricDisplayCues(lines)[currentIndex + 1];
    const nextMs = Math.min(nextCue?.displayMs ?? Infinity, this.scrollDeadlineMs);
    if (!audio || audio.paused || !this.fsEl?.classList.contains('open') || !Number.isFinite(nextMs)) {
      this.clearLyricCue();
      return;
    }
    const mediaMs = nextMs - this.lyricOffsetMs;
    const delay = Math.max(16, Math.ceil((nextMs - currentMs) / rate));
    const dueAt = Date.now() + delay;
    const pending = this.pendingLyricCue;
    // A stall or a discontinuous media clock can move the same cue to a different wall-clock deadline.
    if (pending?.mediaMs === mediaMs && pending.rate === rate && pending.track === track
      && !lyricsChanged && Math.abs(pending.dueAt - dueAt) < 16) return;
    this.clearLyricCue();
    const sampledTime = audio.currentTime;
    const timer = window.setTimeout(() => {
      this.pendingLyricCue = null;
      if (!audio.paused && audio.currentTime > sampledTime && this.fsEl.classList.contains('open')) {
        this.renderLyrics(track, audio);
      }
    }, delay);
    this.pendingLyricCue = { timer, mediaMs, dueAt, rate, track };
  }

  clearLyricCue() {
    if (!this.pendingLyricCue) return;
    window.clearTimeout(this.pendingLyricCue.timer);
    this.pendingLyricCue = null;
  }

  /**
   * 查找当前歌词行索引
   * @param {Array} lines - 歌词行数组
   * @param {number} currentMs - 当前播放时间（毫秒）
   * @returns {number} 当前行索引
   */
  findCurrentLyricIndex(lines, currentMs) {
    return findLyricLineIndex(getLyricDisplayCues(lines), currentMs, cue => cue.displayMs);
  }

  /**
   * 渲染歌词行
   * @param {Array} lines - 歌词行数组
   */
  renderLyricLines(lines) {
    if (!this.lyricsContainer) return;
    this.highlightedLyricIndex = null;

    const showTrans = this.lyricMode === 'trans';
    const showRoma = this.lyricMode === 'roma';

    this.lyricsContainer.innerHTML = lines
      .map(
        (line, i) => `
      <div class="player-fs-lyric-line" data-lyric-index="${i}" data-lyric-start-ms="${line.startMs || 0}">
        ${renderLyricLineContent(line.text, (showTrans && line.translation) || (showRoma && line.roma))}
      </div>
    `,
      )
      .join('');
    this.lyricNodes = this.lyricsContainer.querySelectorAll('.player-fs-lyric-line');

    // 绑定点击事件（仅一次）
    if (!this.lyricsInitialized) {
      this.lyricsContainer.addEventListener('click', (event) => this.handleLyricClick(event));
      this.lyricsInitialized = true;
    }
  }

  /**
   * 更新歌词高亮
   * @param {number} currentIndex - 当前行索引
   */
  updateLyricHighlight(currentIndex) {
    if (!this.lyricsContainer || this.highlightedLyricIndex === currentIndex) return;

    this.lyricNodes ||= this.lyricsContainer.querySelectorAll('.player-fs-lyric-line');
    this.lyricNodes[this.highlightedLyricIndex]?.classList.toggle('active', false);
    this.lyricNodes[currentIndex]?.classList.toggle('active', true);
    this.highlightedLyricIndex = currentIndex;
  }

  /**
   * 滚动到当前歌词行
   */
  scrollToActiveLyric(instant = false) {
    if (!this.lyricsContainer || this.manualBrowsing) {
      return;
    }

    scrollActiveLyricIntoView(this.lyricsContainer, { center: this.fsEl?.dataset.playerLayout === 'lyrics', instant });
  }

  setManualBrowsing(manual) {
    this.manualBrowsing = manual;
    this.lyricsContainer?.classList.toggle('is-manual-browsing', manual);
    if (this.followBtn) this.followBtn.hidden = !manual;
  }

  /**
   * 处理歌词点击事件
   * @param {Event} event - 点击事件
   */
  async handleLyricClick(event) {
    const lineEl = event.target.closest('.player-fs-lyric-line');
    if (!lineEl) return;

    const startMs = Number(lineEl.dataset.lyricStartMs);
    if (!Number.isFinite(startMs) || startMs < 0) return;

    const audio = document.getElementById('music-player');
    if (!audio) return;

    const seekTime = (startMs - this.lyricOffsetMs) / 1000;
    if (seekTime < 0 || seekTime > this.lyricMediaLimit || (Number.isFinite(audio.duration) && seekTime > audio.duration)) return;
    if (await this.onSeek?.(seekTime)) this.setManualBrowsing(false);
  }

  /**
   * 切换指定歌词显示模式；再次点击当前模式时关闭
   * @param {'trans' | 'roma'} mode - 要切换的歌词模式
   */
  _toggleLyricMode(mode) {
    this.lyricMode = this.lyricMode === mode ? 'none' : mode;
    this._updateLyricToggleButtons();

    // 重新渲染歌词以反映新模式
    const lines = this._lastLyricLines;
    if (lines?.length > 0) {
      const audio = document.getElementById('music-player');
      const currentMs = audio && Number.isFinite(audio.currentTime) ? Math.min(audio.currentTime, this.lyricMediaLimit) * 1000 + this.lyricOffsetMs : 0;
      const currentIndex = this.findCurrentLyricIndex(lines, currentMs);
      this.renderLyricLines(lines);
      this.updateLyricHighlight(currentIndex);
      this.scrollToActiveLyric();
      this.lastActiveLyricIndex = currentIndex;
    }
  }

  /**
   * 更新歌词切换按钮的可见性和激活状态
   * @param {Object} track - 轨道对象
   */
  _updateLyricToggles(track) {
    if (!this.lyricTogglesEl) return;

    const lines = track && track.lyrics && Array.isArray(track.lyrics.lines) ? track.lyrics.lines : null;
    if (this._extraLyricLines === lines) {
      this._updateLyricToggleButtons();
      return;
    }
    this._extraLyricLines = lines;
    const hasTranslation = Boolean(lines?.some((line) => line.translation));
    const hasRoma = Boolean(lines?.some((line) => line.roma));
    const hasAnyExtra = hasTranslation || hasRoma;

    // 有额外歌词数据就显示按钮
    const hasLyrics = lines?.length > 0;
    this.lyricTogglesEl.style.display = hasLyrics && hasAnyExtra ? 'flex' : 'none';

    if (this.romaToggleBtn) this.romaToggleBtn.style.display = hasRoma ? 'grid' : 'none';
    if (this.translationToggleBtn) this.translationToggleBtn.style.display = hasTranslation ? 'grid' : 'none';

    this._updateLyricToggleButtons();
  }

  /**
   * 同步按钮激活样式
   */
  _updateLyricToggleButtons() {
    const romaActive = this.lyricMode === 'roma';
    const translationActive = this.lyricMode === 'trans';

    if (this.romaToggleBtn) {
      this.romaToggleBtn.classList.remove('mode-roma');
      if (romaActive) this.romaToggleBtn.classList.add('mode-roma');
      this.romaToggleBtn.title = romaActive ? '当前显示罗马音，点击关闭' : '显示罗马音';
      this.romaToggleBtn.setAttribute?.('aria-pressed', String(romaActive));
    }

    if (this.translationToggleBtn) {
      this.translationToggleBtn.classList.remove('mode-trans');
      if (translationActive) this.translationToggleBtn.classList.add('mode-trans');
      this.translationToggleBtn.title = translationActive ? '当前显示中文翻译，点击关闭' : '显示中文翻译';
      this.translationToggleBtn.setAttribute?.('aria-pressed', String(translationActive));
    }
  }

  /**
   * 设置 seek 回调
   * @param {Function} callback - 回调函数
   */
  setSeekCallback(callback) {
    this.onSeek = callback;
  }
}
