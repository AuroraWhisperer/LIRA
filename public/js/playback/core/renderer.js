// 编写人：Aurora
// 渲染协调模块
'use strict';

import * as PlaybackUtils from '../utils.js';
import { renderTrackRowMain } from '../ui/components.js';
import { renderMusicSettings } from '../ui/music-settings.js';

const ONLINE_CONTROL_TITLES = {
  playbackPrev: '上一首',
  playbackNext: '下一首',
  playbackSeek: '',
  playbackQueueBtn: '播放队列',
  playbackQualityBtn: '选择播放音质',
  playbackImportSongQueue: '导入点歌队列',
  songQueueImportPlayback: '将点歌队列导入播放器，不会自动完成点歌',
};

const IMPORT_CONTROL_LABELS = {
  playbackImportSongQueue: '导入点歌',
  songQueueImportPlayback: '导入播放器',
};

export function createRenderer(deps) {
  const { uiRenderer, playbackState, getPlaybackAudio, searchService, homeService, weSingService, escapeHtml } = deps;

  function renderPlayback(playbackAuthState, playbackProviderHealth) {
    const audio = getPlaybackAudio();

    // 使用 UI 渲染器渲染所有界面
    uiRenderer.renderAll(playbackState, audio);
    renderMusicSettings(playbackState);
    renderSourceView();

    // 渲染音乐源状态
    uiRenderer.renderProviderState(playbackAuthState, playbackProviderHealth, playbackState.selectedSource);

    // 更新"添加到歌单"按钮状态
    const addToPlaylistBtn = document.getElementById('playbackAddToPlaylistBtn');
    if (addToPlaylistBtn) {
      const track = playbackState.current;
      const canAdd = playbackState.selectedSource !== 'wesing' && PlaybackUtils.canAddTrackToPlaylist(track);
      addToPlaylistBtn.disabled = !canAdd;
      addToPlaylistBtn.title = canAdd
        ? `添加到${PlaybackUtils.getSourceName(track.source)}歌单`
        : '当前歌曲无法添加到歌单';
    }

    // 搜索结果由搜索、清空和切换音源的入口更新。
    renderPendingConfirmPopup();

    // 同步进度条显示
    renderPlaybackProgress();
  }

  function renderSourceView() {
    const source = playbackState.selectedSource;
    const isWeSing = source === 'wesing';
    const hasAccountLibrary = PlaybackUtils.isAccountMusicSource(source);
    document.querySelectorAll('[data-online-source-view]').forEach((element) => {
      element.hidden = !hasAccountLibrary;
    });
    const dailyCaption = document.getElementById('playbackDailyCaption');
    if (dailyCaption) {
      const text = source === 'kugou' ? '每天更新，根据听歌偏好推荐歌曲' : '每天刷新，100 首基于听歌偏好的推荐';
      if (dailyCaption.textContent !== text) dailyCaption.textContent = text;
    }
    const weSingView = document.getElementById('playbackWeSingView');
    if (weSingView) weSingView.hidden = !isWeSing;
    document.querySelector('.playback-player-panel')?.classList.toggle('is-external-source', isWeSing);
    [
      'playbackPrev',
      'playbackPlayPause',
      'playbackNext',
      'playbackSeek',
      'playbackModeBtn',
      'playbackQueueBtn',
      'playbackQualityBtn',
      'playbackImportSongQueue',
      'songQueueImportPlayback',
    ].forEach((id) => {
      const control = document.getElementById(id);
      if (!control) return;
      // The quality control already follows the internal track, including a replayed history item.
      if (source === 'kugou' && id === 'playbackQualityBtn') return;
      const importing = control.dataset.importing === 'true';
      const isImportControl = Object.hasOwn(IMPORT_CONTROL_LABELS, id);
      if (isImportControl) {
        control.disabled = importing;
        control.textContent = importing ? '导入中…' : IMPORT_CONTROL_LABELS[id];
        control.setAttribute('aria-busy', String(importing));
        control.title = importing ? '正在读取点歌队列并匹配歌曲，请稍候' : ONLINE_CONTROL_TITLES[id];
        return;
      }
      control.disabled = isWeSing && id !== 'playbackQueueBtn';
      if (control.disabled) {
        control.title = '全民 K 歌播放请在全民 K 歌客户端中控制';
      } else if (Object.hasOwn(ONLINE_CONTROL_TITLES, id)) {
        // Play and mode titles are dynamic and have already been restored by renderAll().
        control.title = ONLINE_CONTROL_TITLES[id];
      }
    });
    if (isWeSing) weSingService.render();
  }

  function renderPlaybackSearchResults() {
    const resultNode = document.getElementById('playbackSearchResults');
    if (!resultNode) return;

    const searchResults = searchService.getResults();
    if (!searchResults.length) {
      resultNode.innerHTML = '';
      return;
    }

    resultNode.innerHTML = searchResults
      .map(
        (track, index) => `
      <div class="queue-row playback-search-row">
        ${renderTrackRowMain(track)}
        <div class="queue-actions">
          <button type="button" data-playback-search-action="normal" data-playback-search-index="${index}" title="添加到播放队列末尾">入队</button>
          <button type="button" data-playback-search-action="requested" data-playback-search-index="${index}" title="插入到当前播放歌曲之后">插队</button>
          <button type="button" data-playback-search-action="play" data-playback-search-index="${index}" title="立即播放这首歌">播放</button>
          ${
            PlaybackUtils.canAddTrackToPlaylist(track)
              ? `<button type="button" data-playback-search-action="add-to-playlist" data-playback-search-index="${index}" title="添加到音乐歌单">歌单</button>`
              : ''
          }
        </div>
      </div>
    `,
      )
      .join('');
  }

  function renderPendingConfirmPopup() {
    const popup = document.getElementById('pendingConfirmPopup');
    if (!popup) return;

    const pending = playbackState.pendingRequests[0];
    if (!pending) {
      popup.classList.remove('visible');
      return;
    }

    const track = pending.track || {};
    const songName = document.getElementById('pendingConfirmSongName');
    const matchInfo = document.getElementById('pendingConfirmMatchInfo');
    const requester = document.getElementById('pendingConfirmRequester');
    const count = document.getElementById('pendingConfirmCount');

    if (songName) songName.textContent = pending.songName || track.title || '';
    if (matchInfo) {
      const reasons = Array.isArray(pending.reasons) ? pending.reasons.join('；') : '';
      matchInfo.textContent = `匹配：${track.title || ''} · ${PlaybackUtils.formatTrackMeta(track)} · ${pending.score || 0} 分${reasons ? ' · ' + reasons : ''}`;
    }
    if (requester) requester.textContent = `点歌人：${pending.requesterName || '观众'}`;
    if (count)
      count.textContent =
        playbackState.pendingRequests.length > 1 ? `+${playbackState.pendingRequests.length - 1}` : '';

    popup.classList.add('visible');
  }

  function renderPlaybackProgress() {
    const audio = getPlaybackAudio();
    const track = playbackState.current;
    uiRenderer.renderProgress(audio, playbackState.restoredTime, track);
    uiRenderer.updateMediaSessionPosition(audio, track);
  }

  function updatePlaybackMediaSession(togglePlayback, playbackPrevious, playbackNext) {
    const audio = getPlaybackAudio();
    uiRenderer.updateMediaSession(playbackState.current, audio, {
      onTogglePlayback: togglePlayback,
      onPrevious: playbackPrevious,
      onNext: () => playbackNext(false),
    });
  }

  function renderFullscreenPlayer() {
    const audio = getPlaybackAudio();
    uiRenderer.getFullscreenPlayer().render(playbackState.current, audio);
  }

  function renderPlaybackHomeResults(action = '', title = '') {
    const homeState = homeService.getHomeState();
    uiRenderer.getDrawer().renderContent(homeState.items, homeState.itemType, action, title, homeService.canGoBack(),
      Boolean(homeService.getPlaylistRemovalTarget(action)), homeState.libraryScope);
  }

  function renderPlaybackMatchResults(data) {
    const resultNode = document.getElementById('playbackMatchResults');
    if (!resultNode) return;
    const results = data && Array.isArray(data.results) ? data.results.slice(0, 5) : [];
    if (!results.length) {
      resultNode.textContent = [data?.searchSummary, data?.emptyReason || '没有找到候选歌曲。'].filter(Boolean).join(' ');
      return;
    }
    resultNode.innerHTML = (data?.searchSummary ? `<p class="hint">${escapeHtml(data.searchSummary)}</p>` : '') + results
      .map((item) => {
        const track = item.track || {};
        const reasons = Array.isArray(item.reasons) ? item.reasons.join('；') : '';
        return `
        <div class="match-result-row${item.autoAccept ? ' accepted' : ''}">
          <strong>${escapeHtml(track.title || '')}</strong>
          <span>${escapeHtml((track.artists || []).join(' / ') || '未知歌手')} · ${Number(item.score || 0)} 分 · ${item.autoAccept ? '可自动匹配' : '待确认'}</span>
          <small>${escapeHtml(reasons || '无命中原因')}</small>
        </div>
      `;
      })
      .join('');
  }

  return {
    renderPlayback,
    renderPlaybackSearchResults,
    renderPendingConfirmPopup,
    renderPlaybackProgress,
    updatePlaybackMediaSession,
    renderFullscreenPlayer,
    renderPlaybackHomeResults,
    renderPlaybackMatchResults,
  };
}
