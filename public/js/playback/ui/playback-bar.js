// 编写人：Aurora
// 播放助手播放条组件
'use strict';

import * as PlaybackUtils from '../utils.js';
import * as UIComponents from './components.js';

const MARQUEE_PAUSE_MS = 1000;
const MARQUEE_SPEED_PX_PER_SECOND = 35;
const MARQUEE_MIN_TRAVEL_MS = 1500;

/**
 * 播放条管理器
 */
export class PlaybackBar {
  constructor() {
    this.coverEl = null;
    this.titleEl = null;
    this.artistEl = null;
    this.playBtn = null;
    this.modeBtn = null;
    this.modeLabelEl = null;
    this.volumeSlider = null;
    this.qualityButton = null;
    this.qualityLabel = null;
    this.qualityPanel = null;
    this.renderedQualityKey = null;
    this.marqueeAnimations = new WeakMap();
    this.marqueeDistances = new WeakMap();
    this.marqueeResizeObserver = null;
    this.pendingMarqueeElements = new Set();
    this.marqueeRafId = null;
  }

  /**
   * 初始化播放条
   */
  init() {
    this.coverEl = document.getElementById('playbackCover');
    this.titleEl = document.getElementById('playbackTrackTitle');
    this.artistEl = document.getElementById('playbackTrackArtist');
    this.playBtn = document.getElementById('playbackPlayPause');
    this.modeBtn = document.getElementById('playbackModeBtn');
    this.modeLabelEl = document.getElementById('playbackModeLabel');
    this.volumeSlider = document.getElementById('playbackVolume');
    this.qualityButton = document.getElementById('playbackQualityBtn');
    this.qualityLabel = document.getElementById('playbackQualityLabel');
    this.qualityPanel = document.getElementById('playbackQualityPanel');
    this.renderedQualityKey = null;

    const marqueeElements = [this.titleEl, this.artistEl].filter(Boolean);
    if (this.marqueeResizeObserver) {
      this.marqueeResizeObserver.disconnect();
      this.marqueeResizeObserver = null;
    }
    this.cancelPendingMarqueeFrame();
    if (typeof ResizeObserver === 'function') {
      this.marqueeResizeObserver = new ResizeObserver((entries) => {
        this.scheduleMarqueeUpdates(entries);
      });
      marqueeElements.forEach((element) => this.marqueeResizeObserver.observe(element));
    }
    marqueeElements.forEach((element) => this.updateMarquee(element));
  }

  cancelPendingMarqueeFrame() {
    if (this.marqueeRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.marqueeRafId);
    }
    this.marqueeRafId = null;
    this.pendingMarqueeElements.clear();
  }

  scheduleMarqueeUpdates(entries) {
    if (typeof requestAnimationFrame !== 'function') {
      entries.forEach((entry) => this.updateMarquee(entry.target));
      return;
    }
    for (const entry of entries) {
      if (entry?.target) this.pendingMarqueeElements.add(entry.target);
    }
    if (this.marqueeRafId !== null || this.pendingMarqueeElements.size === 0) return;
    this.marqueeRafId = requestAnimationFrame(() => {
      this.marqueeRafId = null;
      const targets = [...this.pendingMarqueeElements];
      this.pendingMarqueeElements.clear();
      targets.forEach((element) => this.updateMarquee(element));
    });
  }

  /**
   * 渲染播放条
   * @param {Object} state - 播放状态
   * @param {HTMLAudioElement} audio - 音频元素
   */
  render(state, audio) {
    const track = state.current;

    // 渲染轨道信息
    this.renderTrackInfo(track);

    // 渲染播放控制
    this.renderPlayButton(audio);

    // 渲染播放模式
    this.renderMode(state.mode);

    // 渲染音量
    this.renderVolume(state.volume);

    // 渲染音质
    this.renderQuality(state);
  }

  /**
   * 渲染轨道信息
   * @param {Object} track - 轨道对象
   */
  renderTrackInfo(track) {
    // 封面
    if (this.coverEl) {
      UIComponents.renderCurrentCover(this.coverEl, track);
    }

    // 标题
    if (this.titleEl) {
      const hasTrack = Boolean(track);
      this.setMarqueeText(this.titleEl, hasTrack ? track.title : '未选择歌曲');
      this.titleEl.classList.toggle('no-track', !hasTrack);
    }

    // 歌手
    if (this.artistEl) {
      const isLocal = track ? PlaybackUtils.isLocalTrack(track) : false;
      const needsFile = isLocal && track && !track.objectUrl;
      const fileMissing = isLocal && track && track.fileMissing;
      const suffix = fileMissing ? ' · 文件已移动，请重新选择' : needsFile ? ' · 需重新选择文件' : '';

      this.setMarqueeText(
        this.artistEl,
        track
          ? `${(track.artists || []).join(' / ') || '未知歌手'}${suffix}`
          : '搜索歌曲、打开歌单或电台，即可开始播放',
      );
      this.artistEl.classList.toggle('no-track', !track);
    }
  }

  setMarqueeText(element, text) {
    if (typeof element.querySelector !== 'function') {
      element.textContent = text;
      return;
    }
    const textElement = element.querySelector('.playback-marquee-text');
    if (!textElement || textElement.textContent === text) return;
    textElement.textContent = text;
    this.marqueeDistances.delete(element);
    this.updateMarquee(element);
  }

  updateMarquee(element) {
    this.pendingMarqueeElements.delete(element);
    if (typeof element.querySelector !== 'function') return;
    const textElement = element.querySelector('.playback-marquee-text');
    if (!textElement) return;

    const clientWidth = element.clientWidth;
    const distance = Math.ceil(textElement.scrollWidth - clientWidth);
    const shouldScroll =
      clientWidth > 0 &&
      distance > 1 &&
      typeof textElement.animate === 'function' &&
      !(
        typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches
      );

    const currentAnimation = this.marqueeAnimations.get(element);
    if (!shouldScroll) {
      if (currentAnimation) {
        currentAnimation.cancel();
        this.marqueeAnimations.delete(element);
      }
      this.marqueeDistances.delete(element);
      if (element.classList.contains('is-scrolling')) {
        element.classList.remove('is-scrolling');
      }
      return;
    }

    if (currentAnimation && this.marqueeDistances.get(element) === distance) {
      return;
    }

    if (currentAnimation) {
      currentAnimation.cancel();
      this.marqueeAnimations.delete(element);
    }

    const travelDuration = Math.max(MARQUEE_MIN_TRAVEL_MS, (distance / MARQUEE_SPEED_PX_PER_SECOND) * 1000);
    const totalDuration = travelDuration * 2 + MARQUEE_PAUSE_MS * 2;
    const rightTransform = `translateX(-${distance}px)`;
    const animation = textElement.animate(
      [
        { transform: 'translateX(0)', offset: 0 },
        {
          transform: 'translateX(0)',
          offset: MARQUEE_PAUSE_MS / totalDuration,
        },
        {
          transform: rightTransform,
          offset: (MARQUEE_PAUSE_MS + travelDuration) / totalDuration,
        },
        {
          transform: rightTransform,
          offset: (MARQUEE_PAUSE_MS * 2 + travelDuration) / totalDuration,
        },
        { transform: 'translateX(0)', offset: 1 },
      ],
      {
        duration: totalDuration,
        iterations: Infinity,
        easing: 'linear',
      },
    );

    if (!element.classList.contains('is-scrolling')) {
      element.classList.add('is-scrolling');
    }
    this.marqueeAnimations.set(element, animation);
    this.marqueeDistances.set(element, distance);
  }

  /**
   * 渲染播放按钮
   * @param {HTMLAudioElement} audio - 音频元素
   */
  renderPlayButton(audio) {
    if (!this.playBtn) return;

    const isPlaying = audio && !audio.paused;
    this.playBtn.classList.toggle('playing', isPlaying);
    this.playBtn.title = isPlaying ? '暂停' : '播放';
  }

  /**
   * 渲染播放模式
   * @param {string} mode - 播放模式
   */
  renderMode(mode) {
    // 模式标签
    if (this.modeLabelEl) {
      this.modeLabelEl.textContent = PlaybackUtils.getModeLabel(mode);
    }

    // 模式按钮
    if (this.modeBtn) {
      this.modeBtn.dataset.mode = mode;
      this.modeBtn.title = PlaybackUtils.getModeHint(mode);
    }
  }

  /**
   * 渲染音量
   * @param {number} volume - 音量值 (0-1)
   */
  renderVolume(volume) {
    if (this.volumeSlider) {
      this.volumeSlider.value = String(volume);
    }

    UIComponents.updateVolumeUI(volume);
  }

  renderQuality(state) {
    if (!this.qualityButton || !this.qualityLabel || !this.qualityPanel) return;

    const currentSource = state.current?.source;
    const source = PlaybackUtils.isAccountMusicSource(currentSource) ? currentSource : state.selectedSource;
    const options = PlaybackUtils.getQualityOptions(source);
    const disabled = options.length === 0 || currentSource === 'local';
    const preferredQuality = PlaybackUtils.normalizeQuality(source, state.qualityPreferences?.[source]);
    const actualQuality =
      currentSource === source && state.current?.playbackQuality ? state.current.playbackQuality : preferredQuality;

    this.qualityButton.disabled = disabled;
    this.qualityButton.title = disabled
      ? '当前音源不支持在这里切换音质'
      : `播放音质：${PlaybackUtils.getQualityLabel(source, actualQuality)}`;
    this.qualityLabel.textContent = disabled ? '音质' : PlaybackUtils.getQualityLabel(source, actualQuality);

    // Keep focused and pressed options attached during unrelated playback updates.
    const qualityKey = `${source}:${preferredQuality}`;
    if (qualityKey === this.renderedQualityKey) return;
    this.renderedQualityKey = qualityKey;
    this.qualityPanel.innerHTML = options
      .map(
        (option) => `
      <button class="playback-quality-option lira-select-option" type="button" role="menuitemradio" aria-checked="${option.id === preferredQuality}" data-playback-quality="${option.id}">
        <span>${option.label}</span>
        <small>${option.detail}</small>
      </button>
    `,
      )
      .join('');
  }

  /**
   * 渲染音乐源状态
   * @param {Object} authState - 认证状态
   * @param {Object} healthState - 健康状态
   * @param {string} selectedSource - 选中的音乐源
   */
  renderProviderState(authState, healthState, selectedSource) {
    console.log('[PlaybackBar] renderProviderState called with selectedSource:', selectedSource);

    const sourceName = PlaybackUtils.getSourceName(selectedSource);
    const hasAccountLibrary = PlaybackUtils.isAccountMusicSource(selectedSource);
    const loggedIn = hasAccountLibrary && Boolean(authState?.loggedIn);

    // 更新音乐源标签
    document.querySelectorAll('.source-tab').forEach((button) => {
      const shouldBeActive = button.dataset.source === selectedSource;
      button.classList.toggle('active', shouldBeActive);
      button.setAttribute('aria-selected', String(shouldBeActive));
      button.tabIndex = shouldBeActive ? 0 : -1;
      if (shouldBeActive) document.getElementById('playbackSourcePanel')?.setAttribute('aria-labelledby', button.id);
      console.log(`[PlaybackBar] Tab ${button.dataset.source}: active=${shouldBeActive}`);
    });

    // 更新状态显示
    const sourceStatus = document.getElementById('playbackSourceStatus');
    if (sourceStatus) {
      sourceStatus.hidden = !loggedIn;
      const statusLabel = selectedSource === 'kugou' && authState?.authKind !== 'client' ? '网页已登录' : '已登录';
      sourceStatus.textContent = loggedIn ? statusLabel : '';
      sourceStatus.title = loggedIn ? `${sourceName}已检测到登录` : '';
    }

    // 更新登录/登出按钮（确保互斥显示）
    const loginBtn = document.getElementById('playbackLoginBtn');
    const logoutBtn = document.getElementById('playbackLogoutBtn');
    if (loginBtn && logoutBtn) {
      // 始终更新登录按钮文本，确保切换音乐源时文本正确
      const needsLibraryAuth = selectedSource === 'kugou' && loggedIn && authState?.authKind !== 'client';
      loginBtn.textContent = needsLibraryAuth ? '授权云歌单' : '登录';
      loginBtn.title = needsLibraryAuth ? '用手机酷狗扫码授权云歌单' : `登录 ${sourceName}`;
      loginBtn.setAttribute('aria-label', loginBtn.title);

      const canLogin = hasAccountLibrary && (!loggedIn || needsLibraryAuth);
      const canLogout = loggedIn;
      loginBtn.style.display = canLogin ? '' : 'none';
      loginBtn.disabled = !canLogin;
      logoutBtn.style.display = canLogout ? '' : 'none';
      logoutBtn.disabled = !canLogout;
    }

    const clearCacheBtn = document.getElementById('playbackClearCacheBtn');
    if (clearCacheBtn) clearCacheBtn.style.display = hasAccountLibrary ? '' : 'none';
    const healthBtn = document.getElementById('playbackHealthBtn');
    if (healthBtn) {
      healthBtn.textContent = '检查连接';
      healthBtn.style.display = hasAccountLibrary ? '' : 'none';
      const message = healthState?.message || '检查音乐服务连接';
      healthBtn.title = message + (healthState?.details ? ` (${healthState.details})` : '');
    }

    // 更新搜索框的音乐源显示
    const searchKeyword = document.getElementById('playbackSearchKeyword');
    if (searchKeyword) searchKeyword.placeholder = `${sourceName} · 歌名 / 歌手`;
  }
}
