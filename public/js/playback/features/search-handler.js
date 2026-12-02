// 编写人：Aurora
// 搜索处理模块
'use strict';

import * as PlaybackUtils from '../utils.js';

/**
 * 创建搜索处理模块
 * @param {Object} deps - 依赖对象
 * @returns {Object} 搜索处理函数集合
 */
export function createSearchHandler(deps) {
  const { searchService, getPendingAccountChange, value, toast, renderPlaybackSearchResults } = deps;
  let searchGeneration = 0;

  /**
   * 执行搜索
   */
  async function runPlaybackSearch() {
    const generation = ++searchGeneration;
    const keyword = value('playbackSearchKeyword');
    const resultNode = document.getElementById('playbackSearchResults');

    if (resultNode) resultNode.textContent = '正在搜索...';
    try {
      const limit = Number(value('playbackSearchLimit') || 9);
      const accountChange = getPendingAccountChange?.();
      if (accountChange) {
        await accountChange;
        if (generation !== searchGeneration) return;
      }
      await searchService.search(keyword, limit);
      if (generation !== searchGeneration) return;
      renderPlaybackSearchResults();
    } catch (error) {
      if (generation !== searchGeneration) return;
      if (resultNode) resultNode.textContent = error.message || String(error);
    }
  }

  /**
   * 清除搜索
   */
  function clearPlaybackSearch() {
    const keywordInput = document.getElementById('playbackSearchKeyword');
    if (keywordInput) keywordInput.value = '';
    resetPlaybackSearchResults();
  }

  function resetPlaybackSearchResults() {
    searchGeneration += 1;
    searchService.clearResults();
    renderPlaybackSearchResults();
  }

  /**
   * 处理搜索结果的交互操作
   * @param {string} action - 操作类型
   * @param {number} index - 结果索引
   * @param {Object} callbacks - 回调函数集合（见 searchCallbacks）
   */
  async function handlePlaybackSearchAction(action, index, callbacks) {
    const track = searchService.getResultByIndex(index);
    if (!track) return;

    if (action === 'add-to-playlist') {
      void callbacks.addTrackToPlaylist(track);
      return;
    }

    const queuedTrack = PlaybackUtils.normalizeOnlineTrack(track);

    if (action === 'play') {
      await callbacks.insertAndPlayPlaybackTrack(queuedTrack);
      callbacks.renderPlayback();
      return;
    }

    if (action === 'requested') {
      callbacks.insertPlaybackTracksNext([
        {
          ...queuedTrack,
          requestedBy: '手动搜索',
        },
      ]);
      toast('已插入当前歌曲之后');
    } else {
      callbacks.appendPlaybackTracks([queuedTrack]);
      callbacks.rebuildPlaybackShuffleOrder();
      toast('已加入当前队列');
    }

    callbacks.savePlaybackState();
    callbacks.renderPlayback();
  }

  return {
    runPlaybackSearch,
    clearPlaybackSearch,
    resetPlaybackSearchResults,
    handlePlaybackSearchAction,
  };
}
