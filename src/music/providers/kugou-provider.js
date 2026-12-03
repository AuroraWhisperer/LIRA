'use strict';

const { randomBytes } = require('node:crypto');
const { createPublicError } = require('../../shared/public-error');
const { sanitizeAuthState } = require('../auth-state');
const { createKugouHome } = require('./kugou-home');
const { createKugouLyricsAdapter } = require('./kugou-lyrics');
const { resolveKugouStream } = require('./kugou-streams');

class KugouMusicProvider {
  constructor({ getRequestSession, fetchImpl = fetch } = {}) {
    this.source = 'kugou';
    this.name = '酷狗音乐';
    this.getRequestSession = getRequestSession;
    this.fetchImpl = fetchImpl;
    this.guestMid = BigInt(`0x${randomBytes(16).toString('hex')}`).toString();
    Object.assign(this, createKugouLyricsAdapter({ fetchImpl }));
    Object.assign(this, createKugouHome({ getSession: () => this.getSession(), fetchImpl }));
  }

  async getSession(includeBackup = false) {
    if (!this.getRequestSession) return { state: { loggedIn: false }, cookieHeader: '' };
    let session;
    try {
      session = await this.getRequestSession(this.source, includeBackup);
    } catch {
      throw createPublicError('无法读取当前工作区的酷狗音乐会话。', 503);
    }
    if (typeof session?.state?.loggedIn !== 'boolean' ||
        (session.state.platform && session.state.platform !== this.source) || typeof session.cookieHeader !== 'string') {
      throw createPublicError('当前工作区的酷狗音乐会话无效。', 503);
    }
    return session;
  }

  async getSafeCookieHeader() {
    return (await this.getSession()).cookieHeader;
  }

  async healthCheck() {
    let auth = sanitizeAuthState(null);
    try {
      auth = sanitizeAuthState((await this.getSession(true)).state);
      await this.searchTracks('晴天', { limit: 1 });
      return {
        source: this.source, name: this.name, auth, ok: true, status: auth.loggedIn ? 'logged-in' : 'public-ok',
        message: auth.loggedIn ? '酷狗音乐公开搜索可用。个人歌单会在打开时验证当前登录信息。' : '酷狗音乐公开搜索可用。',
      };
    } catch (error) {
      return {
        source: this.source, name: this.name, auth, ok: false, status: 'api-error',
        message: error.publicMessage || '酷狗音乐接口检查失败。',
      };
    }
  }

  resolvePlayableUrl(track) {
    return resolveKugouStream(track, {
      getSession: () => this.getSession(), fetchImpl: this.fetchImpl, guestMid: this.guestMid,
    });
  }
}

module.exports = { KugouMusicProvider };
