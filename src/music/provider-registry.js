'use strict';

const { createHash } = require('node:crypto');
const { KugouMusicProvider } = require('./providers/kugou-provider');
const { NeteaseMusicProvider } = require('./providers/netease-provider');
const { QQMusicProvider } = require('./providers/qq-provider');

const SUPPORTED_MUSIC_PLATFORMS = new Set(['qq', 'netease', 'kugou']);

function normalizeMusicPlatform(value) {
  const platform = String(value || '')
    .trim()
    .toLowerCase();
  if (!SUPPORTED_MUSIC_PLATFORMS.has(platform)) {
    const error = new Error('音乐平台只能是 qq、netease 或 kugou。');
    error.statusCode = 400;
    throw error;
  }
  return platform;
}

function createMusicProviderRegistry(options = {}) {
  const authorization = new Map();

  const providers = {
    qq: new QQMusicProvider(options),
    netease: new NeteaseMusicProvider(options),
    kugou: new KugouMusicProvider(options),
  };

  return {
    get(platform) {
      return providers[normalizeMusicPlatform(platform)];
    },
    list() {
      return Object.values(providers);
    },
    async getAuthorizationRevision(platform) {
      const source = normalizeMusicPlatform(platform);
      const cookie = await providers[source].getSafeCookieHeader();
      const signature = createHash('sha256').update(cookie).digest('hex');
      const previous = authorization.get(source);
      if (previous?.signature !== signature) {
        authorization.set(source, { signature, revision: (previous?.revision || 0) + 1 });
      }
      return authorization.get(source).revision;
    },
    async healthCheck(platform) {
      if (platform) return providers[normalizeMusicPlatform(platform)].healthCheck();
      return Promise.all(Object.values(providers).map((provider) => provider.healthCheck()));
    },
    async getHealthyFallback(preferredPlatform) {
      const preferred = preferredPlatform ? normalizeMusicPlatform(preferredPlatform) : '';
      if (preferred === 'kugou') return null;
      const candidates = [providers.qq, providers.netease].filter(provider => provider.source !== preferred);
      const health = await Promise.all(candidates.map(provider => provider.healthCheck()));
      return health.find(item => item.ok) || null;
    },
  };
}

module.exports = {
  SUPPORTED_MUSIC_PLATFORMS,
  createMusicProviderRegistry,
  normalizeMusicPlatform,
};
