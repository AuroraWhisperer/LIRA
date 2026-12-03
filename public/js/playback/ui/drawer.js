// 编写人：Aurora
// 播放助手抽屉组件
'use strict';

import * as PlaybackUtils from '../utils.js';
import * as UIComponents from './components.js';
import { escapeHtml } from '../../shared/html-escape.js';

/**
 * 抽屉管理器
 */
export class Drawer {
  constructor() {
    this.drawer = null;
    this.backdrop = null;
    this.titleEl = null;
    this.subtitleEl = null;
    this.bodyEl = null;
    this.actionsEl = null;
    this.backBtn = null;
    this.refreshBtn = null;
    this.returnFocus = null;
  }

  /**
   * 初始化抽屉
   */
  init() {
    this.drawer = document.getElementById('playbackDrawer');
    this.backdrop = document.getElementById('playbackDrawerBackdrop');
    this.titleEl = document.getElementById('playbackDrawerTitle');
    this.subtitleEl = document.getElementById('playbackDrawerSubtitle');
    this.bodyEl = document.getElementById('playbackDrawerBody');
    this.actionsEl = document.getElementById('playbackDrawerActions');
    this.backBtn = document.getElementById('playbackDrawerBack');
    this.refreshBtn = document.getElementById('playbackDrawerRefresh');
    if (this.drawer) this.drawer.inert = true;
  }

  /**
   * 打开抽屉
   * @param {string} title - 标题
   * @param {string} subtitle - 副标题
   * @param {boolean} loading - 是否显示加载状态
   */
  open(title, subtitle, loading = false, loadingHint = '') {
    if (this.drawer?.inert) {
      this.returnFocus = document.activeElement;
      this.drawer.inert = false;
    }
    this.drawer?.classList.add('open');
    this.backdrop?.classList.add('open');

    if (this.titleEl) this.titleEl.textContent = title || '浏览内容';
    if (this.subtitleEl) this.subtitleEl.textContent = subtitle || '';
    this.showingPublicProfile = false;

    if (this.backBtn) {
      this.backBtn.style.display = 'none';
    }

    if (loading) {
      this.setLoading('正在加载...', loadingHint);
    }
  }

  /**
   * 关闭抽屉
   */
  close() {
    const restoreFocus = this.drawer?.contains(document.activeElement) || document.activeElement === document.body;
    if (this.drawer) this.drawer.inert = true;
    this.drawer?.classList.remove('open');
    this.backdrop?.classList.remove('open');
    if (restoreFocus && this.returnFocus?.isConnected && !this.returnFocus.disabled &&
        !this.returnFocus.closest('[inert], [hidden]')) {
      this.returnFocus.focus({ preventScroll: true });
    }
    this.returnFocus = null;

    // 取消卡片高亮
    document.querySelectorAll('[data-playback-home-action]').forEach((btn) => {
      btn.classList.remove('active');
    });
  }

  /**
   * 设置加载状态
   * @param {string} message - 加载消息
   */
  setLoading(message, hint = '') {
    if (!this.bodyEl) return;

    const hintHtml = hint ? `<small>${escapeHtml(hint)}</small>` : '';
    this.bodyEl.innerHTML = `<div class="playback-drawer-loading ui-body"><span>${escapeHtml(message)}</span>${hintHtml}</div>`;
    this.updateActions(false);
  }

  /**
   * 设置错误状态
   * @param {string} message - 错误消息
   */
  setError(message) {
    if (!this.bodyEl) return;

    this.bodyEl.innerHTML = `<p class="playback-drawer-state playback-drawer-error ui-caption">${escapeHtml(message)}</p>`;
    this.updateActions(false);
  }

  /**
   * 渲染内容
   * @param {Array} items - 项目列表
   * @param {string} itemType - 项目类型 ('playlist' 或 'track')
   * @param {string} action - 操作类型
   * @param {string} title - 标题（可选）
   * @param {boolean} canGoBack - 是否可以返回上一层
   * @param {boolean} canRemove - 是否可以移除曲目
   * @param {string} [libraryScope] - 当前列表的可见范围
   */
  renderContent(items, itemType, action = '', title = '', canGoBack = false, canRemove = false, libraryScope = '') {
    if (this.backBtn) this.backBtn.style.display = canGoBack ? '' : 'none';
    if (!this.bodyEl) return;

    const publicProfile = libraryScope === 'public-profile';
    const count = items?.length || 0;
    // 空详情或云目录也要替换上一份公开结果的数量和范围。
    if (this.subtitleEl && (count || publicProfile || this.showingPublicProfile)) {
      const quantity = `${count} ${itemType === 'playlist' ? '个歌单' : '首'}`;
      this.subtitleEl.textContent = publicProfile ? `${quantity} · 酷狗公开主页` : quantity;
    }
    this.showingPublicProfile = publicProfile;

    if (!count) {
      let message = '暂无内容';
      if (publicProfile && action === 'liked') {
        message = '酷狗公开主页没有可显示的红心歌曲';
      } else if (publicProfile && action === 'created-playlists') {
        message = '酷狗公开主页没有可显示的自建歌单';
      }
      this.bodyEl.innerHTML = `<p class="playback-drawer-state playback-drawer-empty ui-caption">${message}</p>`;
      this.updateActions(false, action);
      return;
    }

    // 更新标题
    const heading = title || PlaybackUtils.getHomeActionTitle(action);
    if (this.titleEl) this.titleEl.textContent = heading;

    // 渲染内容
    if (itemType === 'playlist') {
      this.renderPlaylists(items);
      this.updateActions(false, action);
    } else {
      this.renderTracks(items, action, canRemove);
      this.updateActions(true, action);
    }
  }

  /**
   * 渲染歌单列表
   * @param {Array} playlists - 歌单数组
   */
  renderPlaylists(playlists) {
    if (!this.bodyEl) return;

    const html = playlists.map((playlist, index) => UIComponents.renderPlaylistCard(playlist, index)).join('');

    this.bodyEl.innerHTML = html;
  }

  /**
   * 渲染轨道列表
   * @param {Array} tracks - 轨道数组
   * @param {string} action - 操作类型
   */
  renderTracks(tracks, action = '', canRemove = false) {
    if (!this.bodyEl) return;

    const html = tracks.map((track, index) => UIComponents.renderHomeTrackRow(track, index, 'home', action, canRemove)).join('');

    this.bodyEl.innerHTML = html;
  }

  /**
   * 更新底部操作按钮
   * @param {boolean} showPlayAll - 是否显示"播放全部"按钮
   * @param {string} action - 操作类型（用于判断是否显示刷新按钮）
   */
  updateActions(showPlayAll, action = '') {
    const canRefresh = ['personalized', 'daily', 'radio'].includes(action);

    // 头部刷新按钮
    if (this.refreshBtn) {
      this.refreshBtn.hidden = !canRefresh;
    }

    // 底部操作按钮
    if (!this.actionsEl) return;

    this.actionsEl.hidden = !showPlayAll;
  }
}
