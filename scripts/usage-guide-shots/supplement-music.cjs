'use strict';

async function openLyricGroup(page, control) {
  const group = page.locator('.desktop-lyric-settings-group').filter({ has: page.locator(control) });
  if (!(await group.evaluate((el) => el.open))) await group.locator(':scope > summary').click();
  await group.evaluate((el) => el.scrollIntoView({ block: 'start' }));
}

const SHOTS = [
  { id: 'B1', file: 'song-queue-overview', title: '点歌与 SC 队列总览' },
  {
    id: 'B2',
    file: 'song-queue-live-mode',
    title: '点歌队列的原位 LIVE 与逐行操作',
    license: { state: 'authorized' },
    clip: '.song-queue-panel',
    setup: async (page) => {
      await page.locator('#queueSettingsBtn').click();
      await page.getByRole('button', { name: '标记 LIVE 后的位置' }).click();
      await page.getByRole('option', { name: '保持原位' }).click();
      await page.locator('#queueLiveMode:enabled').waitFor({ state: 'attached' });
      await page.locator('[data-main-page="songAssistantPage"]').click();
      const row = page.locator('#queueList .queue-row').nth(2);
      const live = row.locator('.queue-live-button');
      if (await live.getAttribute('aria-pressed') === 'false') await live.click();
      await row.locator('[aria-pressed="true"]').waitFor();
    },
  },
  { id: 'B3', file: 'song-library-list', title: '歌库列表、搜索与筛选', scroll: '#songSearch' },
  { id: 'B4', file: 'song-library-edit', title: '歌曲编辑状态与取消编辑', clip: '#songForm',
    setup: async (page) => {
      await page.locator('[data-edit-song]').first().evaluate((button) => button.click());
      await page.locator('#songFormTitle').filter({ hasText: '正在编辑' }).waitFor();
    } },
  {
    id: 'B5',
    file: 'song-settings-account',
    title: 'B 站账号登录入口（未登录）',
    tab: 'settingsPage',
    scroll: '#bilibiliLoginBtn',
  },
  {
    id: 'B6',
    file: 'song-settings-room',
    title: '连接 B 站直播间设置（未配置）',
    tab: 'settingsPage',
    clip: '#settingsForm',
  },
  {
    id: 'B7',
    file: 'song-settings-rules',
    title: '点歌规则：接收限制、屏蔽词与保存',
    tab: 'songRequestPage',
    clip: '.song-management-panel',
  },
  { id: 'B8', file: 'song-theme-styles', title: '点歌板六种风格', tab: 'themePage', scroll: '#themePage' },
  { id: 'B9', file: 'song-theme-detail', title: '点歌板文字与滚动设置', tab: 'themePage', clip: '#classicThemeArea' },
  {
    id: 'B10',
    file: 'song-board-settings',
    title: '展示板排序、滚动与主题设置',
    tab: 'displayPage',
    clip: '#displayPage',
  },
  {
    id: 'B11',
    file: 'song-overlay-addresses',
    title: '浏览器源上半页：点歌与音乐',
    tab: 'overlayPage',
    setup: async (page) => {
      await page.locator('#overlayPage').evaluate((el) => {
        const scroller = el.closest('.song-workspace');
        scroller.scrollTop += el.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 60;
      });
    },
    mustShow: ['#queueUrl', '#songsUrl', '#lyricsUrl', '[data-tab="overlayPage"]'],
  },
  {
    id: 'B11b',
    file: 'song-overlay-addresses-scene',
    title: '浏览器源下半页：场景与氛围',
    tab: 'overlayPage',
    scroll: '#sceneOverlayGroupTitle',
    mustShow: ['#liveOvertimeUrl', '#liveClockUrl', '[data-copy-url="liveClockUrl"]'],
  },
  {
    id: 'B12',
    file: 'song-import-export',
    title: '歌单检查结果与确认替换入口',
    tab: 'importPage',
    setup: async (page) => {
      await page.locator('#importText').fill(
        '歌曲名字\t歌手\t曲风\n说明用示例歌曲\t示例歌手\t示例',
      );
      await page.locator('#songImportPreviewBtn').click();
      await page.locator('#songImportApplyBtn:enabled').waitFor();
    },
    clip: '#songImportPreview',
  },
  {
    id: 'B12b',
    file: 'song-import-result',
    title: '粘贴表格后的实际导入结果（隔离歌库）',
    tab: 'importPage',
    setup: async (page) => {
      await page
        .locator('#importText')
        .fill(
          '歌曲名字\t歌手\t曲风\t歌曲标签\t是否可点\t语言\t点歌价格\n说明用示例歌曲\t示例歌手\t示例\t文档\t是\t华语\t免费',
        );
      await page.locator('#songImportPreviewBtn').click();
      await page.locator('#songImportApplyBtn').click();
      await page
        .locator('#importResult')
        .filter({ hasText: /本地歌库已替换/ })
        .waitFor();
    },
    scroll: '#songImportPreviewBtn',
    mustShow: ['#importResult'],
  },
  {
    id: 'B14',
    file: 'song-request-confirmation',
    title: '点歌匹配后的下一首播放与跳过通知（示例请求）',
    keepPending: true,
    wait: '#pendingConfirmPopup.visible',
    clip: '#pendingConfirmPopup',
    annotations: ['#pendingConfirmAcceptBtn', '#pendingConfirmRejectBtn'],
  },
  {
    id: 'B13',
    file: 'desktop-lyric-appearance',
    title: '直播歌词文字排版',
    main: 'liveComponentsPage', feature: 'desktopLyricPage',
    size: [1440, 1040],
    scroll: '[data-parameter-group="basic"]',
  },
  {
    id: 'B13b',
    file: 'desktop-lyric-stroke',
    title: '基础歌词描边与阴影',
    main: 'liveComponentsPage', feature: 'desktopLyricPage',
    setup: (page) => openLyricGroup(page, '#desktopLyricStrokeEnabled'),
  },
  {
    id: 'B13c',
    file: 'desktop-lyric-karaoke',
    title: '直播歌词高亮与配色',
    main: 'liveComponentsPage', feature: 'desktopLyricPage',
    setup: (page) => openLyricGroup(page, '#desktopLyricKaraokeMode'),
  },
  {
    id: 'B13d',
    file: 'desktop-lyric-opacity',
    title: '直播歌词播放与同步',
    main: 'liveComponentsPage', feature: 'desktopLyricPage',
    setup: (page) => openLyricGroup(page, '#desktopLyricTimeOffsetMs'),
    size: [1440, 1040],
  },
  {
    id: 'B13e',
    file: 'desktop-lyric-rendering',
    title: '基础歌词背景与整体透明度',
    main: 'liveComponentsPage', feature: 'desktopLyricPage',
    setup: (page) => openLyricGroup(page, '#desktopLyricGlobalOpacity'),
  },
  {
    id: 'B13f',
    file: 'floating-lyrics-settings',
    title: '桌面歌词外观与窗口控制',
    main: 'liveComponentsPage', feature: 'desktopLyricPage',
    license: { state: 'authorized' },
    click: '#desktopLyricFloatingTab',
    wait: '#floatingLyricWindowStatus[data-open="true"]',
    size: [1440, 1040],
  },
  {
    id: 'C1',
    file: 'playback-platform-tabs',
    title: '四个音乐平台与登录入口（未登录）',
    main: 'playbackAssistantPage',
  },
  {
    id: 'C2',
    file: 'playback-search',
    title: '在线搜索与结果条数',
    main: 'playbackAssistantPage',
    clip: 'section.panel:has(#playbackSearchKeyword)',
  },
  {
    id: 'C3',
    file: 'playback-wesing-cache',
    title: '全民 K 歌缓存目录与歌词时间调整',
    main: 'playbackAssistantPage',
    click: '[data-source="wesing"]',
    scroll: '#weSingCachePath',
  },
  {
    id: 'C4',
    file: 'playback-player-bar',
    title: '播放器控制栏（示例曲目，未播放）',
    main: 'playbackAssistantPage',
    click: '#playerDockToggle',
    clip: '#playbackPlayerBody',
  },
  {
    id: 'C6',
    file: 'playback-queue-drawer',
    title: '播放队列、导入点歌与停止并清空',
    main: 'playbackAssistantPage',
    click: ['#playerDockToggle', '#playbackQueueBtn'],
    clip: '#queuePopup',
    annotations: ['#playbackImportSongQueue', '#playbackClearQueue'],
  },
  {
    id: 'C7',
    file: 'playback-desktop-lyric-preview',
    title: '基础歌词预览与浏览器源（等待播放）',
    main: 'liveComponentsPage', feature: 'desktopLyricPage',
    clip: '#desktopLyricLivePreview',
  },
  {
    id: 'C8',
    file: 'playback-content-drawer',
    title: '最近播放的内容抽屉（登录状态与历史演示）',
    main: 'playbackAssistantPage',
    musicAuth: true,
    click: '[data-playback-home-action="recent"]',
    wait: '#playbackDrawer.open',
    clip: '#playbackDrawer',
    mustShow: ['#playbackDrawerTitle', '#playbackDrawerClose', '#playbackDrawerPlayAll'],
  },
  {
    id: 'C9',
    file: 'playback-match-diagnostic',
    title: '点歌匹配诊断（隔离的候选搜索示例）',
    main: 'playbackAssistantPage',
    click: '.playback-match-panel summary',
    setup: async (page) => {
      await page.route('**/api/music/search', (route) => route.fulfill({
        json: { ok: true, data: { tracks: [{ id: 'guide-match', title: '晴天', artists: ['周杰伦'],
          platform: 'qq', durationMs: 269000 }] } },
      }));
      await page.locator('#playbackMatchSong').fill('晴天');
      await page.locator('#playbackMatchArtist').fill('周杰伦');
      await page.locator('#playbackMatchBtn').click();
      await page.locator('#playbackMatchResults .match-result-row').first().waitFor();
    },
    scroll: '.playback-match-panel',
    mustShow: ['#playbackMatchBtn', '#playbackMatchResults'],
  },
];

module.exports = { SHOTS };
