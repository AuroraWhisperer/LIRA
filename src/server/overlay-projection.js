'use strict';

const { normalizeStyleParameters } = require('../shared/component-style-parameters');
const { normalizeClockStyleOptions } = require('./clock-contract');
const { NOW_PLAYING_FIELDS } = require('../../public/js/shared/now-playing-appearance.js');
const { BUNNY_OPENING_FIELDS } = require('../../public/js/shared/opening-appearance.js');
const { LYRIC_VISUAL_DEFAULTS } = require('../../public/js/shared/advanced-lyric-appearance.js');
const { SHARED_SCENE_SETTING_FIELDS } = require('../../public/js/shared/scene-shared-appearance.js');
const { CASTLE_FIELDS } = require('../../public/js/shared/blindbox-castle-appearance.js');

// Page capabilities select fields, never a whole runtime object or settings prefix.
const SETTING_KEYS = {
  queue: `backdropBlur enableGradient glowIntensity gradientEnd
    themeAccent themeBackground themeFontScale themeOpacity themePrimary themeRadius themeText
    overlayFontFamily overlayFontWeight overlayIndexColor overlayIndexThreshold overlayLowPowerMode
    overlayPin1 overlayPin2 overlayPin3 overlayQueueStyle overlayRequesterColor
    overlayRule1 overlayRule2 overlayRule3 overlayRule4 overlayRule5 overlayRule6
    overlayRuleColor1 overlayRuleColor2 overlayRuleColor3 overlayRuleColor4 overlayRuleColor5 overlayRuleColor6
    overlayRuleFontSize overlayShowIndex overlaySongColor overlayTitle
    queueScrollMode queueScrollSpeed queueSongFontSize queueTitleFontSize queueRequestRequesterColor queueRequestSongColor
    identityQueueFontSize identityQueueFontFamily identityQueueMedalStyle identityQueueScrollMode identityQueueScrollSpeed
    illustratedQueueFontFamily illustratedQueueFontWeight illustratedQueueTextColor illustratedQueueUseCustomTextColor
    storybookQueueFontFamily storybookQueueFontSize storybookQueueFontWeight storybookQueueScrollMode
    storybookQueueScrollSpeed storybookQueueTextColor storybookQueueUseCustomTextColor
    neonVinylQueueFontFamily neonVinylQueueFontSize neonVinylQueueFontWeight neonVinylQueueScrollMode
    neonVinylQueueScrollSpeed neonVinylQueueTextColor neonVinylQueueUseCustomTextColor
    cherryRibbonQueueFontFamily cherryRibbonQueueFontSize cherryRibbonQueueFontWeight cherryRibbonQueueScrollMode
    cherryRibbonQueueScrollSpeed cherryRibbonQueueTextColor cherryRibbonQueueUseCustomTextColor
    goldenLilyQueueFontFamily goldenLilyQueueFontSize goldenLilyQueueFontWeight goldenLilyQueueScrollMode
    goldenLilyQueueScrollSpeed goldenLilyQueueTextColor goldenLilyQueueUseCustomTextColor`,
  songlist: `backdropBlur enableGradient glowIntensity gradientEnd
    themeAccent themeBackground themeOpacity themePrimary themeRadius themeText
    overlayFontFamily overlayFontWeight overlayLowPowerMode overlayRequesterColor overlaySongColor overlayTitle
    scrollSeconds songBoardBackdropBlur songBoardCategory songBoardEnableGradient songBoardFontFamily songBoardFontSize
    songBoardFontWeight songBoardGlowIntensity songBoardGradientEnd songBoardSongColor songBoardSongFontSize
    songBoardSortMode songBoardSyncTheme songBoardThemeAccent songBoardThemeBackground songBoardThemeOpacity
    songBoardThemePrimary songBoardThemeRadius songBoardThemeText songBoardTitle songBoardTitleFontSize`,
  blindbox: `backdropBlur blindboxStyle blindboxOverlayTitle blindboxOverlayTop blindboxWinnersOnly blindboxHeartBoxOnly blindboxCompact blindboxAutoPages
    blindboxCastleMultiplier blindboxCastlesRemaining blindboxShowCastlesRemaining blindboxShowOpenedSinceCastle
    ${Object.keys(CASTLE_FIELDS).join(' ')} enableGradient glowIntensity gradientEnd
    overlayFontFamily overlayFontWeight overlayLowPowerMode overlayRequesterColor overlaySongColor
    themeAccent themeBackground themeFontScale themeOpacity themePrimary themeRadius themeText`,
  lyrics: `desktopLyricAlignAnchor desktopLyricAlignPosition desktopLyricBackgroundEnabled
    desktopLyricBackgroundRenderer desktopLyricBaseOpacity desktopLyricBgOpacity desktopLyricBlurEffect
    desktopLyricBrightness desktopLyricContrast desktopLyricCurrentLineEnhanced desktopLyricFallbackFontFamily
    desktopLyricFontFamily desktopLyricFontSize desktopLyricFontWeight desktopLyricGlobalOpacity
    desktopLyricHideOnPause desktopLyricHidePassedLines desktopLyricInterludeOffsetEm desktopLyricKaraokeEnabled
    desktopLyricKaraokeMode desktopLyricLetterSpacing desktopLyricLineHeight desktopLyricLineGap desktopLyricNoLyricText
    desktopLyricOpacity desktopLyricPerspective desktopLyricRotateX desktopLyricRotateY desktopLyricSaturation
    desktopLyricScale desktopLyricScaleEffect desktopLyricShadowBlur desktopLyricShadowColor
    desktopLyricShadowEnabled desktopLyricShadowIntensity desktopLyricShadowOffsetX desktopLyricShadowOffsetY
    desktopLyricShowTitleWhenNoLyric desktopLyricShowTranslation desktopLyricShowRoma desktopLyricSpringAnimation
    desktopLyricStrokeColor desktopLyricStrokeEnabled desktopLyricStrokeWidth desktopLyricTextAlign
    desktopLyricTextColor desktopLyricSungColor
    desktopLyricTimeOffsetMs desktopLyricTraditionalMode desktopLyricTranslateX
    desktopLyricTranslateY desktopLyricTranslationOpacity desktopLyricTranslationScale desktopLyricVisibleLines desktopLyricWordBounceEnabled`,
  danmaku: 'danmakuOverlayStyle danmakuFullscreenDurationSeconds',
  'gift-effects': 'giftEffectDanmakuEnabled',
  interactions: `interactionOverlayTitle interactionOverlayHint interactionRatingRules interactionTextColor
    interactionBackgroundColor interactionBackgroundOpacity interactionOverallOpacity interactionBarColor interactionTrackColor
    interactionFontSize interactionCornerRadius interactionShowStatus interactionShowParticipants`,
  overtime: '',
  games: Object.values(SHARED_SCENE_SETTING_FIELDS.games).join(' '),
  wheel: Object.values(SHARED_SCENE_SETTING_FIELDS.wheel).join(' '),
  'gift-feed': '',
  'gift-wishes': Object.values(SHARED_SCENE_SETTING_FIELDS['gift-wishes']).join(' '),
  'heart-box-collection': 'heartBoxCollectionShowRewards heartBoxCollectionBackgroundStyle',
  'gift-sprint': '',
  'gift-export': '',
  'now-playing': '',
  opening: '',
  clock: `clockStyle clockShowDate clockShowSeconds clockHourFormat clockLabel
    clockFlipFrameColor clockFlipFaceColor clockFlipTextColor clockMoonMode clockMoonIntervalSeconds clockStyleParameters clockStyleOptions`,
};

function fields(names) {
  return Object.fromEntries(
    names
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map((name) => [name, true]),
  );
}

const SETTING_SCHEMAS = Object.fromEntries(Object.entries(SETTING_KEYS).map(([scope, keys]) => [scope, fields(keys)]));
Object.assign(SETTING_SCHEMAS.lyrics, fields(Object.keys(LYRIC_VISUAL_DEFAULTS).join(' ')));
const POINT = fields('x y');
const EFFECT = fields('operation value');
const DANMAKU_ITEM = {
  ...fields(
    'id uid timestamp name message guardLevel medalName medalLevel isStreamer avatarUrl kind giftName giftCount giftTotalPrice giftImageUrl giftGuardLevel price messageId',
  ),
  emotes: [fields('text url kind width height')],
};
const DANMAKU_OVERLAY_ITEM = { ...DANMAKU_ITEM, roomGuardLevel: true, roomMedal: fields('name level') };
const QUEUE_ITEM = fields(
  'id song_name requester_name is_pinned is_live requester_guard_level requester_medal_level requester_medal_name',
);
const QUEUE_REQUEST_RESULT = fields('id accepted requesterName songName reason expiresAt');
const OVERTIME = {
  ...fields('revision status serverNowMs effectiveRemainingMs'),
  background: fields('path fit'),
  rules: [{ ...fields('enabled bindingStatus giftId giftName imagePath mode displayText fixedSeconds'),
    giftIdentity: fields('variantId'), fixedEffect: EFFECT }],
};
const LYRIC_STATE = {
  ...fields('trackTitle lineText translation currentMs durationMs progress playing playbackRate locked generation sequence status'),
  artists: [true],
  words: [fields('text startMs endMs')],
};
const LYRIC_TIMELINE = {
  ...fields('trackTitle status truncatedAtMs'),
  artists: [true],
  lines: [{ ...fields('startMs endMs text translation roma'), words: [fields('text startMs endMs')] }],
};
const NOW_PLAYING = { ...fields('source trackTitle coverUrl playing'), artists: [true] };
const NOW_PLAYING_CONFIG = fields(Object.keys(NOW_PLAYING_FIELDS).join(' '));
const BUNNY_OPENING_DISPLAY = fields([...Object.keys(BUNNY_OPENING_FIELDS), 'bunnyPetUrl', 'bunnyLogoUrl'].join(' '));
const WHEEL = {
  entries: [fields('label weight')],
  spin: fields('id index startedAt durationMs turns'),
  lastResult: fields('index'),
};
const DRAW_STATE = {
  ...fields('phase round totalRounds wordLength remainingMs serverNowMs answerRevealed revealedAnswer'),
  correct: [fields('name rank points')],
  scores: [fields('name score')],
  canvas: {
    ...fields('revision totalPoints'),
    strokes: [{ ...fields('id color width'), points: [POINT], segments: [fields('revision end')] }],
  },
};
const GAME_STATES = {
  'number-bomb': fields('min max lastGuess turn winner'),
  gomoku: { ...fields('size turn winner'), board: [[true]] },
  'draw-guess': DRAW_STATE,
};
const GAME_SESSION = {
  ...fields('game restartBlocked sessionId eventRevision'), winner: fields('uid'), danmaku: [DANMAKU_ITEM],
};
const GAME_PATCH = {
  ...fields('type sessionId eventRevision round restartBlocked'), item: DANMAKU_ITEM, avatar: fields('uid avatarUrl'),
};
const STATE_SCHEMAS = {
  queue: { queue: { current: QUEUE_ITEM, waiting: [QUEUE_ITEM],
    requestResult: QUEUE_REQUEST_RESULT, requestResults: [QUEUE_REQUEST_RESULT] }, superChats: [fields('message price')] },
  songlist: {},
  blindbox: fields('giftSourceEpoch'),
  'gift-effects': fields('giftSourceEpoch'),
  'gift-feed': { gifts: fields('viewRevision') },
  'gift-wishes': { gifts: fields('viewRevision') },
  'heart-box-collection': { gifts: fields('viewRevision') },
  'gift-sprint': { giftSprint: fields('targetRmb remainingCrystalBalls') },
  overtime: { overtime: OVERTIME },
  lyrics: { lyricState: LYRIC_STATE, lyricTimeline: LYRIC_TIMELINE },
  'now-playing': { nowPlaying: NOW_PLAYING, nowPlayingConfig: NOW_PLAYING_CONFIG },
  danmaku: { danmakuFeed: [DANMAKU_OVERLAY_ITEM], liveStatus: fields('enabled roomId connected message') },
  interactions: {},
  games: {},
  wheel: {},
  opening: {},
  clock: {},
  'gift-export': {},
};
const INTERACTION = {
  ...fields('runtimeId revision'),
  session: {
    ...fields(
      'sessionId kind title phase rule startedAt endsAt remainingMs serverNowMs finishedAt finishReason receptionInterrupted connected participants average',
    ),
    options: [fields('text votes percentage')],
  },
};
const RESPONSE_SCHEMAS = {
  'heart-box-collection': {
    '/api/gifts/heart-box-collection': {
      ...fields('viewRevision asOf startsAt endsAt nextStartsAt status partial count target remaining completed imagePath castleImagePath'),
      stages: [fields('target multiplier castles unlocked')],
    },
  },
  'now-playing': { '/api/now-playing/config': NOW_PLAYING_CONFIG },
  danmaku: { '/api/bilibili/room/profile': fields('roomId uid name avatarUrl') },
  interactions: { '/api/interactions/session': INTERACTION },
  'gift-wishes': {
    '/api/gifts/wishes': {
      ...fields('viewRevision asOf day partial'),
      settings: SETTING_SCHEMAS['gift-wishes'],
      session: fields('state stale startedAt endedAt'),
      items: [
        {
          ...fields('id period giftId giftName giftCategory imagePath target displayStyle textTemplate textImagePosition textImageFormat textPendingColor textReceivedColor count todayCount remaining completed progress startAt'),
          textRuns: [fields('text bold italic underline stroke shadow fontSize fontFamily color')],
        },
      ],
    },
  },
  songlist: { '/api/songs': [fields('id name artist category_name language name_initial')] },
  blindbox: {
    '/api/gifts/blind-box-stats': {
      summary: fields('boxCount totalCost totalValue totalProfit'),
      perUser: [fields('userName boxCount totalProfit')],
      heartBoxProgress: fields('totalDraws openedSinceCastle lastCastleDraws previousCastleDraws'),
    },
  },
  'gift-feed': {
    '/api/gifts/display-settings': {
      ...fields('palette tailStyle textureStyle sheen visibleRows scrollSpeed minGiftAmountCents'),
      thresholds: [true],
    },
    '/api/gifts/history': {
      ...fields('viewRevision nextCursor partial contentRevision unchanged delta'),
      removedEventIds: [true],
      items: [
        {
          ...fields('eventId artworkPath sortId sortTime'),
          gift: fields('userName giftName giftId giftVariantId coinType unitPrice num avatarUrl guardLevel createdAt'),
        },
      ],
    },
    '/api/gifts/card-profiles': {
      ...fields('viewRevision day partial contentRevision unchanged'),
      items: [fields('eventId senderId userName avatarUrl guardLevel createdAt')],
    },
    '/api/overtime/gifts/catalog': {
      ...fields('contentRevision unchanged'),
      gifts: [{ ...fields('id name variantId imagePath'), giftIdentity: fields('variantId') }],
    },
  },
  games: {
    '/api/games/winner-profile': fields('avatarUrl'),
    '/api/games/session/draw': fields('revision'),
  },
  wheel: { '/api/wheel': WHEEL, '/api/wheel/spin': WHEEL },
  clock: {
    '/api/clock/config': fields('style showDate showSeconds hourFormat label flipFrameColor flipFaceColor flipTextColor moonMode moonIntervalSeconds'),
  },
  opening: {
    '/api/opening/config': {
      ...fields('enabled style title subtitle name footer quality trackMotion showNotes showEq audio volume audioUrl characterUrl pixelCharacterUrl'),
      ...BUNNY_OPENING_DISPLAY,
      styles: {
        ...Object.fromEntries(['classic', 'pixel-cassette'].map(style => [style,
          fields('style title subtitle name footer quality trackMotion showNotes showEq audio volume audioUrl characterUrl pixelCharacterUrl')])),
        'bunny-loading': { style: true, ...BUNNY_OPENING_DISPLAY },
      },
    },
  },
};
const EVENT_SCHEMAS = {
  'interaction:update': { scope: 'interactions', schema: { state: INTERACTION } },
  'danmaku:message': { scope: 'danmaku', schema: { item: DANMAKU_OVERLAY_ITEM } },
  'danmaku:superchat-delete': { scope: 'danmaku', schema: { messageIds: [true] } },
  'gift-catalog:update': { scope: 'gift-feed', schema: {} },
  'gift:frame': {
    scope: 'gift-effects',
    schema: { ...fields('eventId giftName userName avatarUrl num totalPriceCents themeId preview artworkPath startedAt'),
      motion: fields('size durationSeconds angle speed bounce textMode count quantityMultiplier'), styleIds: [true] },
  },
  'gift:guard-thanks': {
    scope: 'gift-effects',
    schema: fields('eventId tier userName months avatarUrl textMode style preview'),
  },
  'gift:effect': {
    scope: 'gift-effects',
    schema: {
      ...fields('eventId source preview'),
      effect: {
        ...fields('mp4Url'),
        layout: { ...fields('videoWidth videoHeight'), rgbFrame: [true], alphaFrame: [true] },
      },
    },
  },
  'game:draw': {
    scope: 'games',
    schema: { ...fields('sessionId eventRevision round'), operation: { ...fields('action clientId revision strokeId color width'), points: [POINT] } },
  },
  'wheel:update': { scope: 'wheel', schema: { state: WHEEL } },
  'lyric-state': { scope: 'lyrics', schema: { state: LYRIC_STATE } },
  'lyric-timeline': { scope: 'lyrics', schema: { timeline: LYRIC_TIMELINE } },
  'now-playing': { scope: 'now-playing', schema: { state: NOW_PLAYING } },
  'overtime:update': {
    scope: 'overtime',
    schema: {
      ...fields('reason'),
      state: OVERTIME,
      adjustment: {
        ...fields('mode aggregate quantity appliedDeltaSeconds netSeconds giftId giftVariantId giftName applicationCount'),
        effect: EFFECT,
      },
    },
  },
};

// Scalars and every nested container are selected separately, so a new owner
// field (or an object placed in a scalar field) cannot silently cross a scope.
function select(value, schema) {
  if (value === null) return null;
  if (schema === true) {
    return ['string', 'boolean'].includes(typeof value) || (typeof value === 'number' && Number.isFinite(value))
      ? value
      : undefined;
  }
  if (Array.isArray(schema)) {
    return Array.isArray(value)
      ? value.map((item) => select(item, schema[0])).filter((item) => item !== undefined)
      : [];
  }
  const result = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return result;
  for (const [key, childSchema] of Object.entries(schema)) {
    if (!Object.hasOwn(value, key)) continue;
    const child = select(value[key], childSchema);
    if (child !== undefined) result[key] = child;
  }
  return result;
}

function projectGameSession(session) {
  if (!session || !Object.hasOwn(GAME_STATES, session.game)) return null;
  const result = select(session, GAME_SESSION);
  result.state = select(session.state, GAME_STATES[session.game]);
  if (session.game === 'draw-guess' && result.state) {
    if (result.state.answerRevealed !== true) result.state.revealedAnswer = '';
  }
  return result;
}

const ROOM_GUARD_SCOPES = new Set(['queue', 'overtime', 'danmaku', 'gift-feed', 'gift-wishes', 'heart-box-collection']);
const ROOM_GUARD_FIELDS = fields('roomId count');

function projectRoomGuard(roomGuard) {
  return roomGuard ? select(roomGuard, ROOM_GUARD_FIELDS) : undefined;
}

function getOverlayStateFields(scope) {
  if (!Object.hasOwn(STATE_SCHEMAS, scope)) return [];
  // Legacy game contexts may still provide this field without a full runtime snapshot.
  if (scope === 'games') return ['games', 'settings'];
  return [
    ...Object.keys(STATE_SCHEMAS[scope]),
    ...(ROOM_GUARD_SCOPES.has(scope) ? ['roomGuard'] : []),
    ...(SETTING_KEYS[scope] ? ['settings'] : []),
  ];
}

function projectOverlayState(scope, state) {
  if (!Object.hasOwn(STATE_SCHEMAS, scope)) return null;
  const result = select(state || {}, STATE_SCHEMAS[scope]);
  if (ROOM_GUARD_SCOPES.has(scope) && state?.roomGuard) {
    result.roomGuard = projectRoomGuard(state.roomGuard);
  }
  if (SETTING_KEYS[scope]) result.settings = select(state?.settings || {}, SETTING_SCHEMAS[scope]);
  // Retain the optional legacy dedicated game snapshot without expanding the
  // global runtime snapshot to include a new domain.
  if (scope === 'games' && Object.hasOwn(state || {}, 'games')) result.games = projectGameSession(state.games);
  return result;
}

function projectInteraction(data) {
  const result = select(data, INTERACTION);
  if (result?.session?.kind === 'rating' && result.session.phase !== 'finished') {
    result.session.average = null;
    delete result.session.participants;
    delete result.session.options;
  }
  return result;
}

function projectOverlayResponse(scope, pathName, data) {
  if (!Object.hasOwn(STATE_SCHEMAS, scope)) return null;
  if (pathName === '/api/state') return projectOverlayState(scope, data);
  if (scope === 'games' && ['/api/games/session', '/api/games/session/move'].includes(pathName))
    return projectGameSession(data);
  if (scope === 'interactions' && pathName === '/api/interactions/session') return projectInteraction(data);
  if (scope === 'clock' && pathName === '/api/clock/config') {
    const result = select(data, RESPONSE_SCHEMAS.clock[pathName]);
    if (data?.styleParameters !== undefined) {
      try { result.styleParameters = normalizeStyleParameters('clock', data.styleParameters); }
      catch { delete result.styleParameters; }
    }
    if (data?.styleOptions !== undefined) {
      try { result.styleOptions = normalizeClockStyleOptions(data.styleOptions); }
      catch { delete result.styleOptions; }
    }
    return result;
  }
  const schema = RESPONSE_SCHEMAS[scope]?.[pathName];
  return schema ? select(data, schema) : null;
}

function projectWebSocketPayload(principal, payload) {
  if (principal?.type === 'admin') return payload;
  if (principal?.type !== 'overlay' || !Object.hasOwn(STATE_SCHEMAS, principal.scope)) return null;
  if (!payload || typeof payload !== 'object') return null;
  const { scope } = principal;
  if (payload.type === 'snapshot') {
    return { ...select(payload, fields('type reason')), state: projectOverlayState(scope, payload.state) };
  }
  if (payload.type === 'shutdown') return select(payload, fields('type reason'));
  if (payload.type === 'game:update') {
    return scope === 'games' ? { type: 'game:update', session: projectGameSession(payload.session) } : null;
  }
  if (payload.type === 'game:patch') {
    if (scope !== 'games') return null;
    const result = select(payload, GAME_PATCH);
    if (payload.state) {
      const { canvas, ...stateSchema } = DRAW_STATE;
      result.state = select(payload.state, stateSchema);
      if (result.state.answerRevealed !== true) result.state.revealedAnswer = '';
    }
    return result;
  }
  if (payload.type === 'interaction:update')
    return scope === 'interactions' ? { type: payload.type, state: projectInteraction(payload.state) } : null;
  const event = EVENT_SCHEMAS[payload.type];
  return event?.scope === scope ? { type: payload.type, ...select(payload, event.schema) } : null;
}

module.exports = { getOverlayStateFields, projectRoomGuard, projectOverlayState, projectOverlayResponse, projectWebSocketPayload };
