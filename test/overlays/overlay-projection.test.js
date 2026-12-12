'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { loadModuleExports } = require('../helpers/frontend-modules');
const {
  projectOverlayState,
  projectOverlayResponse,
  projectWebSocketPayload,
} = require('../../src/server/overlay-projection');
const { chooseGameWord } = require('../helpers/draw-guess');

const scopes = [
  'queue',
  'songlist',
  'blindbox',
  'overtime',
  'gift-effects',
  'gift-feed',
  'gift-wishes',
  'heart-box-collection',
  'gift-sprint',
  'gift-export',
  'lyrics',
  'now-playing',
  'games',
  'danmaku',
  'wheel',
  'opening',
  'clock',
];

test('lyrics project both visual layers without exposing saved libraries or unrelated settings', () => {
  const settings = { desktopLyricSungColor: '#ff220080', desktopLyricTextColor: '#123456',
    desktopLyricEnabled: 'true', advancedLyricEnabled: 'true', advancedLyricLayout: 'corners',
    advancedLyricLayoutSequence: 'corners,arc', advancedLyricGlowEnabled: 'true',
    advancedLyricFontStyle: 'italic', advancedLyricHighlightOpacity: '0.35' };
  const projected = projectOverlayState('lyrics', { settings: { ...settings, aiApiKey: 'private', advancedLyricSavedPresets: 'private library' } });
  assert.deepEqual(projected.settings, settings);
});

test('lyric overlay snapshots and ticks carry the playback rate between samples', () => {
  const principal = { type: 'overlay', scope: 'lyrics' };
  const lyricState = { currentMs: 11000, playing: true, playbackRate: 2 };
  const snapshot = projectWebSocketPayload(principal, { type: 'snapshot', state: { lyricState } });
  const tick = projectWebSocketPayload(principal, { type: 'lyric-state', state: lyricState });
  assert.equal(snapshot.state.lyricState.playbackRate, 2);
  assert.equal(tick.state.playbackRate, 2);
});
const secret = 'PRIVATE_SENTINEL';
test('clock snapshot allows its scalar settings and style profiles without other domain state', () => {
  const clockKeys = ['clockStyle', 'clockShowDate', 'clockShowSeconds', 'clockHourFormat', 'clockLabel',
    'clockFlipFrameColor', 'clockFlipFaceColor', 'clockFlipTextColor', 'clockMoonMode', 'clockMoonIntervalSeconds', 'clockStyleOptions'];
  const settings = Object.fromEntries(clockKeys.map((key) => [key, 'value']));
  const projected = projectOverlayState('clock', { settings: { ...settings, roomId: secret, aiApiKey: secret },
    queue: { private: true }, overtime: { private: true } });
  assert.deepEqual(projected, { settings });
});
const item = {
  id: 'message',
  name: '观众',
  message: '弹幕',
  kind: 'gift',
  giftName: '花',
  giftCount: 2,
  giftTotalPrice: 12.5,
  giftImageUrl: '/overtime-gift-images/synthetic.webp',
  giftGuardLevel: 3,
  price: 30,
  messageId: 'sc-1',
  avatarUrl: 'https://i0.hdslb.com/avatar',
  emotes: [{ text: '[笑]', url: 'https://i0.hdslb.com/emote', kind: 'inline', width: 10, height: 10, secret }],
  secret,
};
const state = {
  secret,
  settings: {
    roomId: secret,
    songRequestUserBlacklist: JSON.stringify([{ uid: '123', name: secret, expiresAt: 0 }]),
    queueLivePinMode: 'keep',
    queueLivePinModeConfigured: 'true',
    aiApiKey: secret,
    songBoardTitle: '歌单',
    overlayTitle: '队列',
    blindboxOverlayTitle: '盲盒',
    desktopLyricFontSize: '56',
    danmakuOverlayStyle: 'glow',
    giftEffectDanmakuEnabled: 'true',
    giftDisplayConfig: secret,
    heartBoxCollectionShowRewards: 'false',
    heartBoxCollectionBackgroundStyle: 'lavender',
    giftWishRibbonDecorationStyle: 'sakura',
    wheelTextColor: '#ffebae',
    gameOpacity: '0.75',
    unknown: secret,
  },
  queue: {
    current: { song_name: '歌', requester_name: '观众', is_live: true, requester_uid: secret, secret },
    waiting: [41, 42].map(id => ({ id, song_name: '歌', requester_name: '观众', requester_uid: secret, song_id: secret })),
    requestResult: { id: 'request', accepted: false, requesterName: '观众', songName: '歌', reason: '用户点歌间隔尚未结束', expiresAt: 123, requesterUid: secret, secret },
    requestResults: [{ id: 'buffered', accepted: true, requesterName: '另一位观众', songName: '另一首歌', expiresAt: 456, requesterUid: secret, secret }],
    history: secret,
  },
  superChats: [{ message: '留言', price: 30, uid: secret }],
  gifts: { viewRevision: 'revision', activeSource: { secret }, secret },
  giftSprint: { targetRmb: 1000, remainingCrystalBalls: 7, receivedRmb: 300, sourceId: secret },
  liveStatus: { enabled: true, roomId: '123', connected: true, message: '已连接', cookie: secret },
  danmakuFeed: [item],
  overtime: {
    revision: 2,
    status: 'running',
    effectiveRemainingMs: 1000,
    serverNowMs: 123,
    background: { path: '/img/background.png', fit: 'cover', secret },
    rules: [
      {
        enabled: true,
        giftId: '1',
        giftName: '花',
        fixedEffect: { operation: 'add', value: 30, secret },
        outcomes: [{ secret }],
        secret,
      },
    ],
    secret,
  },
  lyricState: {
    status: 'ready',
    generation: 7,
    sequence: 8,
    words: [{ text: '歌', startMs: 0, endMs: 100, secret }],
    secret,
  },
  lyricTimeline: {
    status: 'ready',
    lines: [{ text: '歌', startMs: 0, endMs: 100, translation: 'song',
      words: [{ text: '歌', startMs: 0, endMs: 100, secret }], secret }],
    secret,
  },
  nowPlaying: { source: 'internal', trackTitle: 'Song', artists: ['Artist'], coverUrl: 'https://example.test/cover.jpg', playing: true, secret },
  nowPlayingConfig: { style: 'vinyl', nowPlayingShowArtist: true, secret },
};

test('every scope receives only its own snapshot fields and unknown principals fail closed', () => {
  const allowed = {
    queue: ['settings', 'queue', 'superChats'],
    songlist: ['settings'],
    blindbox: ['settings'],
    overtime: ['overtime'],
    'gift-effects': ['settings'],
    'gift-feed': ['gifts'],
    'gift-wishes': ['gifts', 'settings'],
    games: ['settings'],
    wheel: ['settings'],
    'heart-box-collection': ['gifts', 'settings'],
    'gift-sprint': ['giftSprint'],
    lyrics: ['settings', 'lyricState', 'lyricTimeline'],
    'now-playing': ['nowPlaying', 'nowPlayingConfig'],
    danmaku: ['settings', 'liveStatus', 'danmakuFeed'],
    clock: ['settings'],
  };
  for (const scope of scopes) {
    const result = projectWebSocketPayload(
      { type: 'overlay', scope },
      { type: 'snapshot', reason: 'connect', state, secret },
    );
    assert.equal(result.type, 'snapshot');
    assert.equal(result.reason, 'connect');
    assert.deepEqual(Object.keys(result.state).sort(), (allowed[scope] || []).sort(), scope);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_SENTINEL/, scope);
    assert.deepEqual(projectOverlayResponse(scope, '/api/state', state), result.state);
    assert.equal(result.state.settings?.heartBoxCollectionShowRewards, scope === 'heart-box-collection' ? 'false' : undefined);
    assert.equal(result.state.settings?.heartBoxCollectionBackgroundStyle, scope === 'heart-box-collection' ? 'lavender' : undefined);
    assert.equal(result.state.settings?.giftWishRibbonDecorationStyle, scope === 'gift-wishes' ? 'sakura' : undefined);
    assert.equal(result.state.settings?.wheelTextColor, scope === 'wheel' ? '#ffebae' : undefined);
    assert.equal(result.state.settings?.gameOpacity, scope === 'games' ? '0.75' : undefined);
    assert.equal(result.state.settings?.queueLivePinMode, undefined);
    assert.equal(result.state.settings?.queueLivePinModeConfigured, undefined);
    if (scope === 'queue') {
      assert.deepEqual(result.state.queue.waiting.map(row => row.id), [41, 42]);
      assert.equal(result.state.queue.current.is_live, true);
      assert.equal(result.state.queue.requestResult.id, 'request');
      assert.equal(result.state.queue.requestResult.accepted, false);
      assert.equal(result.state.queue.requestResult.reason, state.queue.requestResult.reason);
      assert.equal(result.state.queue.requestResults[0].id, 'buffered');
    }
    if (scope === 'lyrics') assert.deepEqual(result.state.lyricTimeline.lines[0].words,
      [{ text: '歌', startMs: 0, endMs: 100 }]);
  }
  assert.equal(projectWebSocketPayload(null, { type: 'snapshot', state }), null);
  assert.equal(projectWebSocketPayload({ type: 'overlay', scope: 'admin' }, { type: 'snapshot', state }), null);
  assert.equal(projectOverlayResponse('unknown', '/api/state', state), null);
  assert.equal(projectOverlayState('unknown', state), null);
  assert.equal(state.queue.current.secret, secret);
});

test('WS event scope matrix strips nested extras while preserving display and drawing payloads', () => {
  const events = [
    ['danmaku', { type: 'danmaku:message', item }],
    ['gift-feed', { type: 'gift-catalog:update', snapshot: { secret } }],
    [
      'gift-effects',
      { type: 'gift:frame', eventId: 'frame', userName: '观众', giftName: '花', num: 2, totalPriceCents: 100,
        avatarUrl: 'https://i0.hdslb.com/bfs/face/viewer.webp', secret },
    ],
    [
      'gift-effects',
      {
        type: 'gift:effect',
        eventId: 'effect',
        source: 'danmaku',
        effect: {
          mp4Url: 'https://i0.hdslb.com/effect.mp4',
          layout: {
            videoWidth: 100,
            videoHeight: 100,
            rgbFrame: [0, 0, 50, 100],
            alphaFrame: [50, 0, 50, 100],
            secret,
          },
          secret,
        },
        secret,
      },
    ],
    [
      'games',
      {
        type: 'game:draw',
        operation: {
          action: 'append',
          clientId: 'one',
          revision: 2,
          strokeId: 'stroke',
          color: '#fff',
          width: 4,
          points: [{ x: 0.1, y: 0.2, secret }],
          secret,
        },
      },
    ],
    [
      'games',
      { type: 'game:update', session: { game: 'number-bomb', state: { min: 1, max: 100, bomb: secret }, secret } },
    ],
    [
      'wheel',
      {
        type: 'wheel:update',
        state: {
          entries: [{ label: '一', weight: 1, secret }],
          spin: { id: 'spin', index: 0, startedAt: 123, durationMs: 5000, turns: 6, secret },
          secret,
        },
      },
    ],
    ['lyrics', { type: 'lyric-state', state: state.lyricState }],
    ['lyrics', { type: 'lyric-timeline', timeline: state.lyricTimeline }],
    ['now-playing', { type: 'now-playing', state: state.nowPlaying }],
    [
      'overtime',
      {
        type: 'overtime:update',
        state: state.overtime,
        adjustment: { mode: 'fixed', giftName: '花', effect: { operation: 'add', value: 3, secret }, secret },
      },
    ],
  ];
  for (const [owner, payload] of events) {
    for (const scope of scopes) {
      const result = projectWebSocketPayload({ type: 'overlay', scope }, payload);
      if (scope === owner) {
        assert.equal(result.type, payload.type);
        assert.doesNotMatch(JSON.stringify(result), /PRIVATE_SENTINEL/);
        if (payload.type === 'lyric-timeline') assert.deepEqual(result.timeline.lines[0].words,
          [{ text: '歌', startMs: 0, endMs: 100 }]);
      } else assert.equal(result, null, `${scope} must not receive ${payload.type}`);
    }
  }
  assert.deepEqual(projectWebSocketPayload({ type: 'overlay', scope: 'gift-feed' }, events[1][1]), {
    type: 'gift-catalog:update',
  });
  const draw = projectWebSocketPayload({ type: 'overlay', scope: 'games' }, events[4][1]);
  assert.equal(projectWebSocketPayload({ type: 'overlay', scope: 'gift-effects' }, events[2][1]).avatarUrl,
    'https://i0.hdslb.com/bfs/face/viewer.webp');
  assert.deepEqual(draw.operation.points, [{ x: 0.1, y: 0.2 }]);
  assert.equal(draw.operation.clientId, 'one');
  assert.equal(projectWebSocketPayload({ type: 'overlay', scope: 'wheel' }, events[6][1]).state.spin.index, 0);
});

test('danmaku gift totals survive both live events and reconnect snapshots', () => {
  const principal = { type: 'overlay', scope: 'danmaku' };
  const live = projectWebSocketPayload(principal, { type: 'danmaku:message', item }).item;
  assert.equal(live.giftTotalPrice, 12.5);
  assert.equal(live.giftImageUrl, '/overtime-gift-images/synthetic.webp');
  assert.equal(live.giftGuardLevel, 3);
  assert.equal(live.price, 30);
  assert.equal(live.messageId, 'sc-1');
  assert.deepEqual(projectOverlayState('danmaku', state).danmakuFeed[0], live);
});

test('room identity reaches danmaku snapshots and messages only within the danmaku overlay scope', () => {
  const message = { roomGuardLevel: 3, roomMedal: { name: '本房牌', level: 17, targetUid: secret } };
  const live = projectWebSocketPayload({ type: 'overlay', scope: 'danmaku' }, { type: 'danmaku:message', item: message });
  const snapshot = projectOverlayState('danmaku', { danmakuFeed: [message] });
  for (const item of [snapshot.danmakuFeed[0], live.item]) {
    assert.equal(item.roomGuardLevel, 3);
    assert.deepEqual(item.roomMedal, { name: '本房牌', level: 17 });
  }

  const session = { game: 'draw-guess', danmaku: [message] };
  const game = projectOverlayState('games', { games: session });
  const patch = projectWebSocketPayload({ type: 'overlay', scope: 'games' }, { type: 'game:patch', item: message });
  for (const item of [game.games.danmaku[0], patch.item]) {
    assert.equal(item.roomGuardLevel, undefined);
    assert.equal(item.roomMedal, undefined);
  }
});

test('danmaku SC retractions stay scoped and contain only public platform IDs', () => {
  const principal = { type: 'overlay', scope: 'danmaku' };
  assert.deepEqual(projectWebSocketPayload(principal, {
    type: 'danmaku:superchat-delete', messageIds: ['sc-1', '9007199254740993'], secret,
  }), { type: 'danmaku:superchat-delete', messageIds: ['sc-1', '9007199254740993'] });
  assert.equal(projectWebSocketPayload({ type: 'overlay', scope: 'queue' }, {
    type: 'danmaku:superchat-delete', messageIds: ['sc-1'],
  }), null);
});

test('emote kinds survive public live events and reconnect snapshots', () => {
  const principal = { type: 'overlay', scope: 'danmaku' };
  for (const kind of ['inline', 'sticker']) {
    const message = { ...item, emotes: [{ ...item.emotes[0], kind }] };
    assert.equal(
      projectWebSocketPayload(principal, { type: 'danmaku:message', item: message }).item.emotes[0].kind,
      kind,
    );
    assert.equal(projectOverlayState('danmaku', { danmakuFeed: [message] }).danmakuFeed[0].emotes[0].kind, kind);
  }
});

test('game HTTP and WS projections hide unrevealed answers independently of the owner DTO', () => {
  const session = {
    game: 'draw-guess',
    targetUid: secret,
    secret,
    danmaku: [item],
    winner: { uid: 'winner', secret },
    state: {
      phase: 'drawing',
      round: 1,
      totalRounds: 5,
      wordLength: 3,
      answer: secret,
      answerAliases: [secret],
      revealedAnswer: secret,
      answerRevealed: false,
      categoryIds: [secret],
      choices: [{ word: secret, categoryId: secret, category: secret }],
      correct: [{ name: '观众', rank: 1, points: 3, secret }],
      scores: [{ name: '观众', score: 3, secret }],
      canvas: {
        revision: 4,
        totalPoints: 1,
        strokes: [{ id: 's', color: '#fff', width: 4, points: [{ x: 0.1, y: 0.2, secret }], secret }],
        secret,
      },
    },
  };
  const result = projectOverlayResponse('games', '/api/games/session', session);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_SENTINEL/);
  assert.equal(result.state.revealedAnswer, '');
  assert.equal(result.danmaku[0].giftCount, 2);
  assert.equal(result.winner.uid, 'winner');
  assert.deepEqual(
    projectWebSocketPayload({ type: 'overlay', scope: 'games' }, { type: 'game:update', session }).session,
    result,
  );
  assert.deepEqual(projectOverlayState('games', { games: session }), { games: result, settings: {} });
  session.state.answerRevealed = true;
  session.state.revealedAnswer = '向日葵';
  assert.equal(projectOverlayResponse('games', '/api/games/session', session).state.revealedAnswer, '向日葵');
  assert.equal(projectOverlayResponse('games', '/api/games/session', null), null);
  assert.equal(projectOverlayResponse('games', '/api/games/host-state', { word: secret }), null);
});

test('REST projections retain display fields, strip nested ledger/config metadata and deny cross-page paths', () => {
  const cases = [
    ['songlist', '/api/songs', [{ id: 1, name: '歌', artist: '人', name_initial: 'G', mediaPath: secret }]],
    [
      'blindbox',
      '/api/gifts/blind-box-stats',
      {
        summary: { boxCount: 2, totalCost: 5, totalValue: 8, totalProfit: 3, secret },
        perUser: [{ userName: '人', boxCount: 1, totalProfit: 3, uid: secret }],
        heartBoxProgress: { totalDraws: 201, openedSinceCastle: 12, lastCastleDraws: 100, previousCastleDraws: 42, sourceId: secret },
      },
    ],
    [
      'gift-feed',
      '/api/gifts/history',
      {
        items: [
          {
            eventId: 'gift',
            sortId: 42,
            sortTime: '2026-09-01T17:00:00.000Z',
            gift: {
              giftId: '1',
              giftName: '花',
              giftVariantId: 'variant',
              coinType: 'gold',
              unitPrice: 1,
              num: 2,
              avatarUrl: 'https://i0.hdslb.com/avatar',
              guardLevel: 3,
              userName: '人',
              secret,
            },
            sourceId: secret,
          },
        ],
        nextCursor: 'cursor',
        viewRevision: 'revision',
        partial: true,
        delta: true,
        removedEventIds: ['old'],
        secret,
      },
    ],
    [
      'gift-feed',
      '/api/gifts/display-settings',
      { thresholds: [100, 200, 300], visibleRows: 3, intervalSeconds: 4, paused: false, lowPower: true,
        tailStyle: 'capsule', textureStyle: 'polka', sheen: true, secret },
    ],
    [
      'gift-feed',
      '/api/overtime/gifts/catalog',
      {
        gifts: [
          {
            id: 1,
            name: '花',
            imagePath: '/overtime-gift-images/1.webp',
            giftIdentity: { variantId: 'variant', secret },
            secret,
          },
        ],
        sourceId: secret,
      },
    ],
    ['games', '/api/games/winner-profile', { avatarUrl: 'https://i0.hdslb.com/avatar', cookie: secret }],
    ['games', '/api/games/session/draw', { revision: 7, secret }],
    [
      'clock',
      '/api/clock/config',
      { style: 'digital', showDate: true, showSeconds: true, hourFormat: '24', label: '时钟', secret },
    ],
    [
      'opening',
      '/api/opening/config',
      {
        enabled: true,
        audioUrl: '/opening-media/current.mp3',
        characterUrl: '/opening-character/current.png',
        pixelCharacterUrl: '/opening-character/pixel.png',
        pixelCharacterName: secret,
        audioName: secret,
        secret,
      },
    ],
    [
      'wheel',
      '/api/wheel/spin',
      { entries: [{ label: '一', weight: 1, secret }], spin: null, lastResult: { index: 0, secret }, secret },
    ],
  ];
  for (const [owner, pathname, data] of cases) {
    const projected = projectOverlayResponse(owner, pathname, data);
    assert.notEqual(projected, null, `${owner} ${pathname}`);
    assert.doesNotMatch(JSON.stringify(projected), /PRIVATE_SENTINEL/);
    if (owner === 'blindbox') {
      assert.deepEqual(projected.summary, { boxCount: 2, totalCost: 5, totalValue: 8, totalProfit: 3 });
      assert.deepEqual(projected.heartBoxProgress, { totalDraws: 201, openedSinceCastle: 12, lastCastleDraws: 100, previousCastleDraws: 42 });
    }
    if (pathname === '/api/gifts/history') {
      assert.equal(projected.delta, true);
      assert.deepEqual(projected.removedEventIds, ['old']);
      assert.equal(projected.items[0].sortId, 42);
      assert.equal(projected.items[0].sortTime, '2026-09-01T17:00:00.000Z');
    }
    if (pathname === '/api/gifts/display-settings') {
      assert.equal(projected.tailStyle, 'capsule');
      assert.equal(projected.textureStyle, 'polka');
      assert.equal(projected.sheen, true);
    }
    for (const scope of scopes.filter((scope) => scope !== owner))
      assert.equal(projectOverlayResponse(scope, pathname, data), null, `${scope} ${pathname}`);
  }
  assert.equal(projectOverlayResponse('queue', '/api/settings', {}), null);
  assert.equal(projectOverlayResponse('gift-export', '/api/gifts/selection', {}), null);
});

test('dynamic queue styles, songboard theme fallback and lyric settings survive explicit key projection', async () => {
  const { readQueueStyleSettings } = await loadModuleExports(path.join(__dirname, '../../public/js/shared/queue-style-settings.js'));
  const input = { unknown: secret, roomId: secret, overlayRuleColor6: '#abcdef', identityQueueScrollMode: 'loop',
    queueRequestRequesterColor: '#2468ac', queueRequestSongColor: '#703050' };
  for (const prefix of ['storybook', 'neonVinyl', 'cherryRibbon', 'goldenLily']) {
    Object.assign(input, {
      [`${prefix}QueueFontSize`]: '39',
      [`${prefix}QueueFontFamily`]: 'Serif',
      [`${prefix}QueueFontWeight`]: '600',
      [`${prefix}QueueUseCustomTextColor`]: 'true',
      [`${prefix}QueueTextColor`]: '#123456',
      [`${prefix}QueueScrollMode`]: 'loop',
      [`${prefix}QueueScrollSpeed`]: '45',
    });
  }
  const projected = projectOverlayState('queue', { settings: input }).settings;
  for (const style of ['identity', 'storybook', 'neon-vinyl', 'cherry-ribbon', 'golden-lily']) {
    assert.deepEqual(readQueueStyleSettings(projected, style), readQueueStyleSettings(input, style));
  }
  assert.equal(projected.overlayRuleColor6, '#abcdef');
  assert.equal(projected.queueRequestRequesterColor, '#2468ac');
  assert.equal(projected.queueRequestSongColor, '#703050');
  assert.equal(projected.unknown, undefined);
  // 点歌板读取的主键与板级覆盖键由共享映射拥有；这里按 owner 取键，不再扫描源码字面量。
  const { SONG_BOARD_THEME_FIELDS } = require('../../public/js/shared/song-board-theme-fields.js');
  const themeKeys = [
    ...Object.values(SONG_BOARD_THEME_FIELDS),
    ...Object.keys(SONG_BOARD_THEME_FIELDS),
    'overlayRequesterColor',
  ];
  const theme = Object.fromEntries(themeKeys.map((key) => [key, 'fixture']));
  assert.deepEqual(projectOverlayState('songlist', { settings: theme }).settings, theme);
  const lyricSource = fs.readFileSync(path.join(__dirname, '../../public/js/lyrics/desktop-lyric-defaults.js'), 'utf8');
  const lyricKeys = [...lyricSource.matchAll(/\b(desktopLyric\w+):/g)].map((match) => match[1]);
  const lyricSettings = Object.fromEntries(lyricKeys.map((key) => [key, 'fixture']));
  assert.deepEqual(projectOverlayState('lyrics', { settings: lyricSettings }).settings, lyricSettings);
});

test('allowlisted scalar names cannot smuggle nested objects and admin messages remain unchanged', () => {
  const result = projectOverlayState('queue', {
    settings: { overlayTitle: { secret } },
    queue: { current: { song_name: { secret } }, waiting: [] },
  });
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_SENTINEL/);
  const payload = { type: 'admin-only', state };
  assert.equal(projectWebSocketPayload({ type: 'admin' }, payload), payload);
  for (const scope of scopes) {
    assert.equal(projectWebSocketPayload({ type: 'overlay', scope }, payload), null);
    assert.deepEqual(
      projectWebSocketPayload({ type: 'overlay', scope }, { type: 'shutdown', reason: 'restart', state, secret }),
      { type: 'shutdown', reason: 'restart' },
    );
  }
});

test('real game owner retains moves, canvas recovery, results and restart through the projection', (t) => {
  const { createGameSessionService } = require('../../src/games/game-session-service');
  t.mock.method(Math, 'random', () => 0);
  const service = createGameSessionService({
    random: () => 0,
    drawGuessWords: [{ word: '独立答案', category: '测试' }],
  });
  const project = () => projectOverlayResponse('games', '/api/games/session', service.getSession());
  try {
    service.start({ game: 'number-bomb', mode: 'multi' });
    assert.equal(Object.hasOwn(project().state, 'bomb'), false);
    const result = service.move({ value: 1 }, 'host');
    assert.equal(result.accepted, true);
    assert.equal(project().state.winner, 'viewer');
    assert.equal(project().state.lastGuess, 1);
    service.restart();
    assert.equal(project().state.winner, '');
    service.stop();
    service.start({ game: 'gomoku', mode: 'multi' });
    service.move({ value: 'A1' }, 'host');
    assert.equal(project().state.board[0][0], 'black');
    assert.equal(project().state.turn, 'viewer');
    service.stop();
    service.start({ game: 'draw-guess' });
    assert.equal(project().state.phase, 'choosing');
    assert.doesNotMatch(JSON.stringify(project()), /独立答案|choices/);
    chooseGameWord(service, '独立答案');
    assert.equal(service.getHostState().word, '独立答案');
    assert.doesNotMatch(JSON.stringify(project()), /独立答案/);
    const operation = {
      action: 'append',
      clientId: 'client',
      strokeId: 'stroke',
      color: '#222034',
      width: 4,
      points: [{ x: 0.2, y: 0.3 }],
    };
    assert.equal(service.draw(operation).accepted, true);
    assert.deepEqual(project().state.canvas.strokes[0].points, operation.points);
    assert.equal(service.draw({ action: 'undo', clientId: 'client' }).accepted, true);
    assert.deepEqual(project().state.canvas.strokes, []);
    service.move({ action: 'finish-round' }, 'host');
    assert.equal(project().state.revealedAnswer, '');
    service.move({ action: 'reveal-answer' }, 'host');
    assert.equal(project().state.revealedAnswer, '独立答案');
    service.stop();
    assert.equal(project(), null);
  } finally {
    service.dispose();
  }
});

test('actual shared gift banner renders the same avatar, guard, artwork, amount and text from projected REST data', async () => {
  function element(tag) {
    const node = {
      tag,
      children: [],
      dataset: {},
      properties: {},
      attributes: {},
      textContent: '',
      append(...items) {
        this.children.push(...items);
      },
      setAttribute(name, value) { this.attributes[name] = String(value); },
      removeAttribute(name) { delete this.attributes[name]; },
      addEventListener() {},
    };
    node.style = {
      getPropertyValue(key) { return node.properties[key] || ''; },
      setProperty(key, value) {
        node.properties[key] = value;
      },
    };
    return node;
  }
  const { createGiftBanner } = await loadModuleExports(path.join(__dirname, '../../public/js/shared/gift-banner.js'), {
    document: { createElement: element }, window: { __API_TOKEN__: 'scoped-token' },
  });
  const data = {
    items: [
      {
        eventId: 'one',
        gift: {
          giftId: '1',
          giftName: '花',
          giftVariantId: 'v1',
          coinType: 'gold',
          userName: '观众',
          unitPrice: 23,
          num: 42,
          avatarUrl: 'https://i0.hdslb.com/avatar',
          guardLevel: 3,
          secret,
        },
        secret,
      },
    ],
  };
  const catalog = {
    gifts: [{ id: 1, name: '花', variantId: 'v1', imagePath: '/overtime-gift-images/1.webp', secret }],
  };
  const config = {
    palette: 'bilibili-four',
    tailStyle: 'swallowtail',
    textureStyle: 'argyle',
    thresholds: [10000, 50000, 100000],
    visibleRows: 3,
    intervalSeconds: 4,
    paused: false,
    lowPower: false,
    secret,
  };
  const projected = projectOverlayResponse('gift-feed', '/api/gifts/history', data);
  const projectedCatalog = projectOverlayResponse('gift-feed', '/api/overtime/gifts/catalog', catalog);
  const projectedConfig = projectOverlayResponse('gift-feed', '/api/gifts/display-settings', config);
  assert.equal(
    JSON.stringify(createGiftBanner(projected.items[0], projectedConfig, projectedCatalog.gifts)),
    JSON.stringify(createGiftBanner(data.items[0], config, catalog.gifts)),
  );
});
