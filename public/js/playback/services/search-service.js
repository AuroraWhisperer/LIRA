// 编写人：Aurora
// 搜索服务 - 负责在线搜索和搜索结果管理
'use strict';

import { assertApiResponse } from '../../shared/json-response.js';
/**
 * 搜索服务类
 */
export class SearchService {
  constructor(options = {}) {
    this.state = options.state || null;
    this.onError = options.onError || (() => {});
    this.readJsonResponse = options.readJsonResponse || ((r) => r.json());
    this.toast = options.toast || (() => {});
    this.searchResults = [];
    this.pendingSearch = null;
  }

  /**
   * 执行在线搜索
   * @param {string} keyword - 搜索关键词
   * @param {number} limit - 结果数量限制
   * @returns {Promise<Array>} 搜索结果
   */
  async search(keyword, limit = 9) {
    if (!keyword || !keyword.trim()) {
      this.pendingSearch = null;
      this.toast('请输入要搜索的歌名或歌手');
      return [];
    }

    if (!this.state) {
      throw new Error('State not initialized');
    }

    const body = JSON.stringify({
      platform: this.state.selectedSource,
      keyword: keyword.trim(),
      limit: Number(limit) || 9,
    });
    if (this.pendingSearch?.body === body) return this.pendingSearch.promise;

    const request = { body };
    this.pendingSearch = request;
    request.promise = this.#fetchResults(request);
    return request.promise;
  }

  async #fetchResults(request) {
    try {
      const response = await fetch('/api/music/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: request.body,
      });

      const payload = await this.readJsonResponse(response, '在线搜索失败');
      if (request !== this.pendingSearch) return [];

      assertApiResponse(response, payload, '在线搜索失败');

      this.searchResults = Array.isArray(payload.data && payload.data.tracks) ? payload.data.tracks : [];

      return this.searchResults;
    } catch (error) {
      if (request !== this.pendingSearch) return [];
      this.searchResults = [];
      this.onError(error);
      throw error;
    } finally {
      if (request === this.pendingSearch) this.pendingSearch = null;
    }
  }

  /**
   * 获取当前搜索结果
   * @returns {Array}
   */
  getResults() {
    return this.searchResults;
  }

  /**
   * 获取指定索引的搜索结果
   * @param {number} index - 索引
   * @returns {Object|null}
   */
  getResultByIndex(index) {
    if (!Number.isInteger(index) || index < 0 || index >= this.searchResults.length) {
      return null;
    }
    return this.searchResults[index];
  }

  /**
   * 清空搜索结果
   */
  clearResults() {
    this.pendingSearch = null;
    this.searchResults = [];
  }
}
