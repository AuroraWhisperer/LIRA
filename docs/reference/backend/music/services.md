# 音乐领域服务:注册表、缓存、曲库、队列与歌词状态

> 涉及文件:[provider-registry.js](../../../../src/music/provider-registry.js)、[stream-resolver.js](../../../../src/music/stream-resolver.js)、[track-contract.js](../../../../src/music/track-contract.js)、[music-cache.js](../../../../src/music/music-cache.js)、[music-catalog-service.js](../../../../src/music/music-catalog-service.js)、[lyrics-service.js](../../../../src/music/lyrics-service.js)、[song-service.js](../../../../src/music/song-service.js)、[song-store.js](../../../../src/storage/song-store.js)、[queue-service.js](../../../../src/music/queue-service.js)、[song-matcher.js](../../../../src/music/song-matcher.js)、[random-song-filter.js](../../../../src/music/random-song-filter.js)、[tag-aliases.js](../../../../src/music/tag-aliases.js)、[requester-target-store.js](../../../../src/storage/requester-target-store.js)、[song-import-schema.js](../../../../src/music/song-import-schema.js)、[song-file-codec.js](../../../../src/music/song-file-codec.js)、[lyric-state.js](../../../../src/music/lyric-state.js)、[lyric-timeline.js](../../../../src/music/lyric-timeline.js)

本文档是 `src/music/` 下**非 Provider、非 WeSing** 模块的单一事实来源，涵盖模块职责、导出签名、关键算法与常量。上游 Provider 逆向实现见 [qq-provider.md](qq-provider.md) / [netease-provider.md](netease-provider.md)；全民 K 歌采集见 [wesing.md](wesing.md)；HTTP 端点见 [api.md](../api.md)（music-routes / song-routes / queue-routes 节）；WebSocket 快照字段与消息见 [ws.md](../ws.md)；DB 表结构见 [storage.md](../storage.md)；领域装配点见 [server-core.md](../server-core.md) §5。

## 1. 模块地图

| 模块                                       | 职责                                                     | 归属 |
| ------------------------------------------ | -------------------------------------------------------- | ---- |
| provider-registry.js                       | Provider 实例注册表 + 平台归一化                         | §3   |
| stream-resolver.js + track-contract.js     | 播放 URL 解析编排与曲目契约                              | §4   |
| music-cache.js                             | API/歌词磁盘缓存(TTL + 容量裁剪)                         | §5   |
| music-catalog-service.js                   | 音乐搜索、首页推荐与歌单读写                             | §6   |
| lyrics-service.js                          | 歌词获取、缓存与文本解析                                 | §6   |
| song-service.js + song-field-utils.js      | 曲库业务规则、字段归一化与解析纯函数；SQL 由 song-store.js 持有 | §7   |
| queue-service.js                           | 点歌队列统一语义                                         | §8   |
| song-cooldown.js                           | 歌曲冷却身份、到期计算与用户可读拦截原因                   | §8   |
| song-matcher.js                            | 曲目匹配输入与打分(自动接受阈值)                               | §9   |
| random-song-filter.js + tag-aliases.js     | 随机点歌纯筛选规则与标签别名                             | §10  |
| song-import-schema.js + song-file-codec.js | 导入导出列契约与 CSV/XLSX 编解码                         | §11  |
| requester-target-store.js                  | 随机点歌请求者定位(弹幕机器人用)                         | §12  |
| lyric-state.js / lyric-timeline.js         | 歌词状态/时间轴归一化(WS 载荷生产者)                     | §13  |
| lyric-source-selection.js                 | 按实际播放状态与手动偏好选择歌词输出                     | §13  |
| qq-client-* / netease-client-* / kugou-client-* | 外部 QQ、网易云和酷狗客户端的只读识别、时钟与歌词采集 | §13 |
| external-client-lyrics.js                 | 外部播放器固定本平台的歌词解析                          | §13  |
| providers/ + lyric-parser.js + wesing-*          | 见各自文档                                               | —    |

## 2. 领域装配(server-core.md §5 的接线详情)

[music-runtime.js](../../../../src/server/music-runtime.js) 的 `buildMusicRuntime` 负责音乐组件装配，`server.js` 负责接线和生命周期管理：

| 组件 | 创建与注入 |
| --- | --- |
| `catalogService` | `createMusicCatalogService({ apiCacheDir: dataDir.apiCacheDir })`；路径从 `runtime-config.js` 传入，对应 `<data>/cache/music-api-cache` |
| `lyricsService` | `createLyricsService({ lyricCacheDir: dataDir.lyricCacheDir })`；路径从 `runtime-config.js` 传入，对应 `<data>/cache/music-lyrics-cache` |
| `musicRegistry` | `createMusicProviderRegistry()`；server 启动时通过 `setMusicRegistry(options.musicAuth \|\| {})` 注入认证适配 |
| `weSingCapture` | `createWeSingCapture({…})`；同一装配模块创建 `createWeSingOnlineLyricResolver({ getRegistry, catalogService, lyricsService, getPreferences })`，见 [wesing.md](wesing.md) |

物理目录的完整清单只在 [storage.md](../storage.md) §2 维护；计算入口是 [data-paths.js](../../../../src/shared/data-paths.js) 的 `resolveDataPaths`，经 [runtime-config.js](../../../../src/server/runtime-config.js) 传入。旧根目录缓存迁移归 [data-directory-migration.js](../../../../src/storage/data-directory-migration.js) 所有，旧目录不是当前写入位置。

[domain-services.js](../../../../src/server/domain-services.js) 的 `createDomainServices` 创建 SongStore 并产出 `songs`、`queue`；[runtime-api-context.js](../../../../src/server/runtime-api-context.js) 将 `registry`、`catalog` 与 `lyrics` 接入 API context；匹配路由直接调用 `song-matcher.js` 的纯函数，领域端口分组见 [server-core.md](../server-core.md) §5。

## 3. Provider 注册表与健康检查

### 3.1 provider-registry.js

| 导出                                   | 签名                                    | 行为                                                                                                            | 出处                                                                               |
| -------------------------------------- | --------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `SUPPORTED_MUSIC_PLATFORMS`            | `Set['qq','netease','kugou']` | 三个内置在线音源 | [provider-registry.js](../../../../src/music/provider-registry.js) |
| `normalizeMusicPlatform`               | `(value) => 'qq'\|'netease'\|'kugou'` | 去除首尾空白并转小写，不支持的平台返回 400 | 同上 |
| `createMusicProviderRegistry(options)` | 工厂                                    | 见下                                                                                                            | [provider-registry.js:21-57](../../../../src/music/provider-registry.js#L21-L57)   |

`createMusicProviderRegistry({ getSessionState, getRequestSession, getAuthState, getCookieHeader })` 返回以下接口。前两个回调可选。

| 方法                                    | 行为                                                                                   |
| --------------------------------------- | -------------------------------------------------------------------------------------- |
| `get(platform)`                         | 归一化后取实例(不存在的平台抛错)                                                       |
| `list()`                                | 返回 QQ、网易云、酷狗的 Provider 实例 |
| `getAuthorizationRevision(platform)`    | 后端内部异步修订号：从 `getCookieHeader` 读取当前 Cookie，在内存比较摘要，变化时递增；不调用 `getAuthState`、读取持久化授权文件或自行发起网络请求，不返回 Cookie 或摘要 |
| `healthCheck(platform?)`                | 传平台只查单个；不传 `Promise.all` 并发查全部                                           |
| `getHealthyFallback(preferredPlatform)` | QQ 与网易云之间可按健康检查结果回退。指定酷狗时返回 `null`，该来源的请求始终留在酷狗。 |

桌面 IPC 与内置服务器的注册表使用同一组认证回调。仅判断登录时调用 `getSessionState(platform)`。需要同时验证登录并发送请求时，`getRequestSession(platform)` 用一次分区读取取得 `{ state, cookieHeader }`，仅交给当前 Provider 调用。健康检查传入第二个参数 `true`，在状态中附加备份元数据，同一次分区读取用于搜索请求。对外只返回经过筛选的状态，包括备份标志和保存时间。旧适配器继续分别读取状态和请求头，仅提供 `getAuthState` 时由它判断登录。参见[桌面登录与会话](../../desktop/auth.md)。

授权修订号仅在当前 registry 生命周期内有效，不落盘、不经 HTTP/IPC 暴露；读取复用 Provider 的 `getSafeCookieHeader()`，并在读取 Cookie 失败时保持匿名回退。WeSing 在线歌词匹配通过该修订号感知登录态变化，及时清除未命中的短期退避。

### 3.2 健康检查路由

`/api/music/health` 直接调用 `registry.healthCheck(platform)`；平台归一化和单个/全部检查由注册表负责，无效平台仍返回 HTTP 400。HTTP 返回契约见 [api.md](../api.md) 的 music-routes 节。

### 3.3 酷狗桌面音源

播放页通过本机音乐模块向酷狗查询曲库、歌单和音源。搜索与外部客户端的歌词匹配共用录音映射，以标准音质文件哈希标识录音。推荐歌单、每日推荐、私人电台各自查询对应的酷狗接口。「我喜欢」定位当前账号的系统红心歌单，「我的歌单」和「收藏歌单」按目录类型区分。「我的歌单」包括电脑版列为自建的「默认收藏」。三项均先读取当前工作区账号的云歌单目录。如果目录返回 20017 或 20018，「我喜欢」和「我的歌单」可读取同一音乐账号的公开主页。完成主页访问与账号状态检查后，按目录中的创建者和系统标记选择歌单，再以访客身份读取公开详情。读取范围以 `libraryScope: public-profile` 返回。公开目录缺少红心时只说明该主页没有可显示的红心歌曲。主页拒绝访问、歌单改为私密或账号切换时终止读取。「收藏歌单」仍需要云目录接受登录。连接检查仅验证公开搜索，歌单在打开时验证。最近播放读 LIRA 工作区的播放历史。[Provider](../../../../src/music/providers/kugou-provider.js) · [首页与电台](../../../../src/music/providers/kugou-home.js) · [个人歌单](../../../../src/music/providers/kugou-home-library.js)

云歌单详情第一页明确返回总数为 0 且歌曲字段为空时，按空列表返回；酷狗的空红心歌单会返回 `count: 0, info: null`。总数非零却缺少歌曲、歌曲字段形态错误或后续页缺少歌曲仍视为无效数据。

搜索会展开目录行内的 `Grp` 发行记录，按录音哈希去重。若首条标为不可播，另一条同哈希记录标为可播，且完整歌名、歌手和已知时长匹配（时差最多 2 秒），就采用可播发行的整条记录。取流沿用该发行的歌曲与专辑 ID，播放范围由当前会话的取流回包确定。[录音映射](../../../../src/music/providers/kugou-recording.js)

取流按现有登录类型选择协议：客户端扫码会话（`authKind: client`）使用 `appid=1005` 的 `/v5/url`，携带该会话的账号、令牌和设备标识；旧网页会话沿用 `appid=1014` 的网页播放接口，游客使用匿名 `/v5/url`。已登录的请求完成后再次核对账号、登录类型和凭据，变化时丢弃结果。游客和已登录账号的试听均要求上游给出安全整数毫秒区间 `0 ≤ start_ms < end_ms`。缺少或无效的区间返回 502，整曲无需区间。上游未授权播放或要求重新验证时，本次播放返回相应错误。[音源解析](../../../../src/music/providers/kugou-streams.js)

酷狗播放页的「为你推荐」首屏与换批均按每页 12 张请求，首屏传 `refresh: true` 以读取当前账号的推荐。「每日推荐」的上游每次返回当天完整列表，LIRA 在该列表内分页并在末页后回到第一页；短列表换批仍保留原有歌曲，每次打开或换批只发送一次上游请求。

酷狗私人电台上游一次通常返回 5 首，不支持页码或数量参数。一次打开或换批最多顺序读取 4 批，按录音哈希去重后提供最多 20 首；后台补歌沿用调用方的 10 首目标。满足目标、空批次或整批没有新增录音时停止读取，错误直接上报，读取期间切换账号会丢弃本次全部结果。

## 4. 流解析编排(stream-resolver.js + track-contract.js)

各平台内部的流解析与 QQ 加密流代理（`qq-encrypted-stream.js`）详见 [qq-provider.md §7.2](qq-provider.md#72-播放-url-解析qq-provider-streamsjs) 与 [netease-provider.md §7.2](netease-provider.md#72-播放-url-解析netease-providerjs)；本节只记录跨平台编排层语义。

### 4.1 normalizeMusicTrackForProvider(track-contract.js)

[track-contract.js:6-37](../../../../src/music/track-contract.js#L6-L37):Provider 入参的唯一清洗点,违反即抛错:

| 字段                                                                  | 规则                                            |
| --------------------------------------------------------------------- | ----------------------------------------------- |
| `id` / `sourceTrackId` / `title`                                      | `cleanText` 后**必填**,缺失抛"歌曲信息不完整。" |
| `source`                                                              | `normalizeMusicPlatform` 归一                   |
| `artists`                                                             | 清洗过滤后 **`slice(0, 8)` 最多 8 位**          |
| `sourceSongId` | `max(0, Number(sourceSongId \|\| songId) \|\| 0)` — 非数值置 0 |
| `sourceSongType`                                                      | 安全非负整数;兼容读取 `songType`,缺失或非法置 0 |
| `playable` / `vip`                                                    | 仅显式 `false` / `true` 生效                    |
| 其余(`album`/`durationMs`/`coverUrl`/`sourceMediaId`/`sourceAlbumId`) | 归一化容错                                      |

### 4.2 resolveMusicStream(stream-resolver.js)

[stream-resolver.js:7-13](../../../../src/music/stream-resolver.js#L7-L13):

```
1. normalizedTrack = normalizeMusicTrackForProvider(track)
2. provider = registry.get(normalizedTrack.source)
3. return provider.resolvePlayableUrl(normalizedTrack, { forceRefresh, quality })
```

- **编排语义**：`forceRefresh` 与 `quality` 由调用链透传给目标 Provider，各平台 TTL 与缓存行为见各自 §7.2（不应假定各平台缓存策略相同）。
- 本模块自身**不做磁盘缓存**（流 URL 生命周期短，磁盘缓存无意义）；歌词与首页内容缓存见 §5。

## 5. 音乐缓存(music-cache.js)

目录容量账本最多跟踪 8 个目录，文件监听调用 `unref()` 不阻塞进程退出，并在目录删除、统计、清空或淘汰时关闭对应监听（无法监听时回退逐次扫描）。应用内写入实时按实际文件字节数更新账本；外部进程原地改写文件时，在下一次写入（收到文件变更事件后）或统计/容量裁剪全量扫描时修正，不保证跨进程实时强一致。

磁盘 JSON 缓存，两目录两 TTL（[storage.md](../storage.md) §2 有目录布局）：

| 常量                       | 值                                | 用途         | 出处                                                          |
| -------------------------- | --------------------------------- | ------------ | ------------------------------------------------------------- |
| `MUSIC_API_CACHE_TTL_MS`   | `5 * 60 * 1000`（5 分钟）           | 首页内容缓存 | [music-cache.js:9](../../../../src/music/music-cache.js#L9)   |
| `MUSIC_LYRIC_CACHE_TTL_MS` | `30 * 24 * 60 * 60 * 1000`（30 天） | 歌词缓存     | [music-cache.js:10](../../../../src/music/music-cache.js#L10) |
| API 目录容量上限           | 50 MB                             | 写缓存后裁剪 | [music-cache.js:36](../../../../src/music/music-cache.js#L36) |
| 歌词目录容量上限           | 300 MB                            | 同上         | 同上                                                          |

| 函数                                   | 行为                                                                                                                                                              |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `musicCacheKey(scope, payload)`        | `sha1(<scope>:<JSON.stringify(payload)>)` 十六进制（[music-cache.js:12-16](../../../../src/music/music-cache.js#L12-L16)）                                          |
| `readMusicJsonCache(dir, key, ttlMs)`  | 读 `<key>.json`；`mtimeMs` 超 TTL 视为未命中；文件为 `{savedAt, data}` 外层结构，返回 `data`（[music-cache.js:18-27](../../../../src/music/music-cache.js#L18-L27)）       |
| `writeMusicJsonCache(dir, key, data)`  | 写入 JSON 并更新目录账本，超额时全量核对 `mtime` / 容量并从旧到新裁剪；缓存失败不影响播放（[music-cache.js](../../../../src/music/music-cache.js)） |
| `clearMusicCache(apiDir, lyricDir)`    | 删两目录重建，返回 `{clearedBytes, clearedFiles, after}`（[music-cache.js:66-77](../../../../src/music/music-cache.js#L66-L77)）                                     |
| `getMusicCacheStats(apiDir, lyricDir)` | `{api, lyrics, totalBytes, totalFiles}`（[music-cache.js:79-86](../../../../src/music/music-cache.js#L79-L86)）                                                     |

## 6. 音乐目录与歌词服务

`music-cache.js` 的 `directoryIndexes` 记录文件路径、大小、修改时间和目录字节总量，用于配额核对与淘汰。歌词内容命中时仍异步读取并解析 JSON。`lyrics-service.js` 按账号合并同一首歌的在途请求，请求结束后释放在途记录。

### 6.1 工厂与职责

[music-catalog-service.js](../../../../src/music/music-catalog-service.js) 的 `createMusicCatalogService({ apiCacheDir })` 提供搜索、首页和歌单写入；[lyrics-service.js](../../../../src/music/lyrics-service.js) 的 `createLyricsService({ lyricCacheDir })` 只提供歌词获取与解析。运行时通过工厂绑定各自缓存目录，不维护全局可变单例；两模块同时保留具名函数导出，直接调用 `getMusicHomeContent(registry, body, apiCacheDir = '')` 或 `getMusicTrackLyrics(registry, body, lyricCacheDir = '')` 时可显式传入缓存目录。

| 所属服务 | 方法 | 行为 |
| --- | --- | --- |
| catalog | `searchMusicTracks(registry, body)` | 平台缺省 `netease`；关键词取 `keyword/query/songName`，**截 120 字符**，空抛错；`limit` clamp 1–30 默认 20；返回 `{source, keyword, tracks}` |
| catalog | `getMusicHomeContent(registry, body)` | 首页内容及推荐缓存，见 §6.2 |
| catalog | `writeMusicPlaylistTracks(registry, body, operation)` | 歌单写入及加载会话失效，见 §6.4 |
| lyrics | `getMusicTrackLyrics(registry, body)` | 歌词及缓存，见 §6.3 |
| lyrics | `parseLyricPayload(body)` | `lyric/translation/wordLyric(yrc)/roma` 各**截取前 524,288 个 UTF-16 代码单元**；`cleanTextPreserveLines` 保留换行后交给 `parseLyricResult`；超出 §14 展开预算时报 `LYRIC_EXPANSION_LIMIT` |

曲目匹配输入门面归 `song-matcher.js`（§9），Provider 曲目归一化直接使用 `track-contract.js`（§4.1）。

### 6.2 首页内容(`getMusicHomeContent`,[music-catalog-service.js](../../../../src/music/music-catalog-service.js))

`action` 八选一:

| action                | 行为                                                          | 缓存                                                                                           |
| --------------------- | ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `personalized`        | 推荐歌单。网易云在最多 30 项中按 `page` 分批，播放器每批最多 12 项                        | **缓存**(key 含 platform/action/limit/playlistId 及当前授权凭证派生的作用域，**page 不入 key**，故 `page > 1` 必须绕过缓存) |
| `playlist-tracks`     | 歌单详情,`playlistId` 必填                                    | **不缓存**，直接读取 Provider；由播放器内容缓存及后台刷新负责                                                                       |
| `daily`               | 每日推荐。QQ 的 `nextPage` 指示下一批起始页，见 [QQ 每日推荐](qq-provider.md#75-每日推荐qq-providerjs) | 不缓存 |
| `radio`               | 电台                                                          | 不缓存                                                                                         |
| `liked`               | 我喜欢。`nextOffset` 指向下一页的原始位置，末页为 `null`。分页规则见 [QQ「我喜欢」](qq-provider.md#77-我喜欢qq-providerjs) 和 [网易云「我喜欢」](netease-provider.md#77-我喜欢netease-providerjs) | 不缓存 |
| `created-playlists`   | 我的歌单;`body.track` 存在时并发标注 `containsTrack`(见 §6.5) | 不缓存                                                                                         |
| `collected-playlists` | 收藏歌单                                                      | 不缓存                                                                                         |
| `recent`              | 最近播放                                                      | 不缓存                                                                                         |
| 其他                  | 抛"未知音乐首页动作。"                                        | —                                                                                              |

缓存规则:仅 `personalized` 可缓存;`refresh === true` 或 `page > 1` **绕过缓存**;命中时返回 `{...cached, cached: true}`。`limit` clamp 1-5000 默认 100,`offset` ≥ 0,`page` clamp 1-50。

推荐缓存会将 Provider `getSafeCookieHeader()` 返回的当前凭据纳入 `musicCacheKey` 哈希，磁盘文件名与内容均不保存原始凭据。账号切换、退出登录或服务重建后自动隔离缓存，同一凭据下复用 5 分钟缓存。同一服务、Provider 注册表和缓存键的并发首页读取使用发起时的凭据，共用一次上游请求。每个调用在返回前再次比对凭据，匹配时最多写入一次缓存。请求失败后可重试。

`liked` 可携带一次加载专用的 `loadingSession`（最长 100 字符）。Provider 仅在同一会话中复用喜欢歌单定位。QQ 客户端接口返回完整歌单时复用该次结果分页，公开接口和网易云仍读取实际分页。加载会话用当前完整 Cookie 的 SHA-256 摘要识别账号或凭证变化。凭证改变或成功写歌单会清除会话。每个 Provider 在内存中最多保留 8 个会话、最长 5 分钟，每次刷新使用新的会话。

### 6.3 歌词(`getMusicTrackLyrics`,[lyrics-service.js](../../../../src/music/lyrics-service.js))

- 入参先过 `normalizeMusicTrackForProvider`(强制完整契约)
- 三个平台使用 `musicCacheKey('lyrics-v8', { source, sourceTrackId })` 缓存已解析的行；酷狗的键另含录音匹配信息。网易云仅在返回无结束时间、无逐字信息的 LRC 末句时按调用方曲长估算。
- 30 天内命中时异步读盘并返回 `cached: true`。未命中时，同一服务实例按 registry、授权修订和曲目合并在途请求。网易云调用 `provider.getLyrics(normalizedTrack, {deferFinalTiming: true})`，不同曲长可共享读取。QQ 调用 `provider.getLyrics(normalizedTrack)`，另按曲长和数值歌曲 ID 区分请求，缺少该 ID 时还区分歌名和首位歌手。
- 升级后按需重新取词。遇到连接故障时，QQ 与网易云优先使用有效的 v7 缓存，保留其中已有的逐字时间。v7 缺失时，QQ 依次尝试 v6、v5，网易云尝试 v6。这些更早的记录只恢复正文、行起点、译文和罗马音，网易云按本次请求的曲长设置末行终点。旧缓存响应带 `cached: true` 和 `retryable: true`，播放器下次加载时再取原始歌词，恢复独立计时空格和各声部的注音。
- 酷狗升级后重新获取 KRC；连接故障时可临时读取具有同一录音匹配键的旧 v7 行歌词，并标记 `retryable: true`。只有 LRC 的回退结果同样允许下次重新请求，不写入长期缓存。
- 有效歌词行非空、未标为 `retryable` 且授权修订仍匹配时，异步暂存结果，随后原子替换缓存文件并更新 §5 的容量账本。空结果与失败均允许下次重试。

### 6.4 歌单写入([music-catalog-service.js](../../../../src/music/music-catalog-service.js))

- 平台缺省 `qq`;playlist 从 `body.playlist` 归一(纯数字 `id`/`tid` 双取,title 截 200);`tracks` 截 100 首,空抛"缺少要修改的音乐歌曲。"
- `operation === 'remove'` → `removeTracksFromPlaylist`,否则 `addTracksToPlaylist`;Provider 缺方法抛"当前音乐 Provider 不支持修改歌单。"
- Provider 写入成功后调用 `clearLikedTracksSessions(provider)` 清除喜欢歌单加载会话，再返回 `{ source, operation, playlist, result }`

### 6.5 成员标注([music-catalog-service.js](../../../../src/music/music-catalog-service.js))

`annotatePlaylistMembership` 以最多 6 个并发调用 `provider.playlistContainsTrack`，读取失败标 `containsTrack: null`。网易云优先比对上游返回的曲目 ID 索引。QQ 在详情的原始行中检查最多 5000 首，优先比较数值 `sourceSongId`，仅有 mid 时比较 mid。[网易云歌单详情](netease-provider.md#79-歌单详情netease-providerjs) · [QQ 歌单详情](qq-provider.md#710-歌单详情qq-providerjs)

## 7. 曲库服务(song-service.js)

手输搜索及歌名、歌手、语言、曲风、标签的文本匹配对双方采用简繁等价比较，结果继续返回歌库原文。完整歌名保留原文精确命中优先；没有原文精确值时，仅使用唯一的简繁等价候选。前缀与包含候选在相同比较规则下计数，多候选仍不自动任选。`song-store.js` 使用连接内的确定性 SQLite 函数 `lira_simplified_text` 做比较，保留原有搜索 LIKE 语义，不改写歌曲或新增持久索引/字段。

列表查询将语言和歌手筛选值各转换一次。`listSongs` 把 `simplifiedLanguage` 和 `simplifiedArtist` 传给 `listRows` 构造 SQL 参数，再用这两个值匹配拆分后的语言和歌手。直接向 `listRows` 传入 `language` 或 `artist` 原文时，由存储层转换。

### 7.1 歌曲 CRUD

| 函数                                       | 行为                                                                                                                                                                                                                                                                                    | 出处                                                                       |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `saveSong(store, input)`                   | **upsert 语义**:有 `input.id` 走 UPDATE(不存在抛"歌曲不存在",UNIQUE 冲突翻译成"歌曲名称和艺术家与已有歌曲重复");无 id 时先按 `(name, artist)` 精确查重,存在则 UPDATE 其余字段,否则 INSERT。`name` 必填;曲风缺省"默认"(`ensureCategory`);`name_pinyin = name_initial = getInitial(name)` | [song-service.js](../../../../src/music/song-service.js) |
| `listSongs(store, filters)`                | store 保留关键词/曲风的 SQL LIKE 语义，将曲风候选以 OR 组合后与其他条件取交集；领域层做语言/歌手完整字段及任一完整 tag 匹配，再按 `name_initial` + `name`(`zh-Hans-CN-u-co-pinyin`) 稳定排序并布尔化 `is_enabled` | [song-service.js](../../../../src/music/song-service.js) |
| `findSong(store, songName, artist?)`       | 有 artist 先精确 `(name, artist)`;否则按 name 取 `updated_at` 最新;仅启用歌曲 | [song-service.js](../../../../src/music/song-service.js) |
| `findUniqueSongNameMatch(store, songName, matchMode = 'unique')` | 两种模式都先查完整歌名。`unique` 保留唯一包含匹配；`prefix` 先查唯一歌名开头候选，没有前缀候选时再尝试唯一包含匹配。多候选返回 null，不猜测；只查询启用歌曲并转义 LIKE 字面关键词。领域装配每次读取当前 `songRequestMatchMode` | [song-service.js](../../../../src/music/song-service.js) |
| `deleteSong` / `toggleSong` / `countSongs` | 委托 store 的单曲写操作(删除时在同一事务解除 queue/request 引用);切换启用返回 `{ok}`;总数 | [song-service.js](../../../../src/music/song-service.js) |

### 7.2 曲风与标签

快照通过 `domainServices.songs.getMetadata()` 读取曲风、标签、歌曲总数和可点歌曲数。两项计数来自同一次聚合。`song-metadata.js` 按 SongStore 的 `getChangeToken()` 缓存这些查询结果；连接级 TEMP 触发器只累计 `songs` / `song_categories` 写入，组合 `PRAGMA data_version` 识别其他连接提交。同连接 settings、queue 写入不使歌库缓存失效，直接 SQL、批量导入和清库仍可见；事务内读取不复用，避免回滚后版本复用造成旧快照。TEMP 状态随连接关闭销毁，不改变持久数据库格式。歌曲和标签排序复用相同 locale 的 `Intl.Collator`，排序规则不变。

- `listCategories`:`sort_order ASC, name` 排序,`is_enabled` 布尔化(store 查询)
- `ensureCategory(name)`:`INSERT OR 返回` 语义,新建时 `sort_order=0, is_enabled=1`(store 原子写入)
- `listTags`:领域层扫描 store 提供的非空 tags，使用共用字段解析器切分去重，`zh-Hans-CN` 排序
- `splitSongTags`:兼容全/半角逗号、顿号、分号和竖线；语言字段统一支持全角斜杠。歌手字段保留显式兼容模式：库筛选兼容逗号分隔导入，随机请求保留歌手名内的逗号，不把合法姓名拆碎。

### 7.3 导入(importSongs,[song-service.js](../../../../src/music/song-service.js))

JSON / XLSX 批量导入同样受完整歌库 5000 首容量上限约束，去重与超限原子拒绝由 [SongStore](../storage.md) 执行；失败时不广播也不触发云同步。旧入口不额外限制重复原始行数量，显式更新导入的输入行限制仍按其独立契约执行。

- `normalizeImportedSongRow` 与空歌名/云快照校验由领域层负责（§11）；`store.importRows` 在单事务内写入有效歌曲和新曲风，失败 `ROLLBACK`，不写入 `import_batches` 记录
- 逐行：价格别名冲突或名空计 `failed`（`failures` 返回数据行序号与原因）→ `(name, artist)` 重复计 `duplicate` 跳过（不更新已有价格/歌切）→ 新曲风计数 → `INSERT`；`store.replaceAll` 负责清空并解除历史引用后原子写入云快照
- 返回 `{total, inserted, duplicate, failed, createdCategories, failures}`；导入计数仅通过当次响应返回

云端快照与表格导入分属不同契约：上传边界 [mapSongForSync](../../../../src/shared/cloud-song-snapshot.js) 将本地 `name`/`is_enabled` 等字段映射为唯一的网络 `title`/`enabled` 等 camelCase 字段；下载时由 `replaceCloudSongs` 将规范字段映射回本地模型。同账号拉取相同歌曲内容时保留 SQLite 歌曲 ID 及队列、点歌历史关联；切换账号拉取云端歌库时按新账号快照重建。网络不发送重复别名，本地 SQLite 列名、CRUD 输入及 §11 表格导入别名继续使用各自契约（跨端字段与升级要求见 [歌曲同步规格](../../../../specs/cloud-authoritative-streamer-sync_design.md)）。

表格预览与应用由 [song-import-update.js](../../../../src/music/song-import-update.js) 的 `previewSongImport(store, input)` 和 `applySongImport(store, input)` 负责，按清洗后的「歌名 + 歌手」精确匹配（含停用歌曲）：

- **整库替换（`replaceAll: true`，管理页固定模式）**：覆盖匹配歌曲的全部导入字段，并删除表格未列出的旧歌曲；空值或缺列清空文本，曲风默认「默认」，可点默认「是」。容量按最终表格检查（允许将超限旧库缩减至 5000 首以内，但拒绝空表）。
- **兼容更新（未传 `replaceAll`）**：仅新增和更新，不删除旧记录；缺列和空值默认保留原值，显式传入 `allowEmptyClear` 时清空存在列的文本（曲风置为「默认」，可点状态保持不变）。
- **校验与冲突**：非空「是否可点」值必须明确可识别，新增价格文本不超过 1000 个 UTF-16 码元；同身份且内容一致的重复行自动折叠，内容不一致则整组标为冲突；存在任何冲突或无效行均禁止整批应用。
- **并发一致性**：预览结果返回新增/更新/未改变/冲突/无效（替换模式另附删除）计数及 `previewToken`（绑定当前全部歌曲/曲风与导入选项）；提交时经 `store.applyImportUpdate(buildPlan)` 在单事务内重算校验后落库，匹配歌曲保留原 `song_id`，删除仅解除队列/历史关联并保留文本快照。存储事务细节见 [storage.md](../storage.md#歌库显式更新事务)，HTTP 契约见 [api.md](../api.md#7-歌库域songs)。

### 7.4 随机选歌(pickRandomSong,[song-service.js](../../../../src/music/song-service.js))

1. 每个 store 按变更令牌复用 `is_enabled=1` 的歌曲及曲风启用标记，首次用到相应筛选项时准备匹配字段。令牌改变后重新取数。§10 的组合筛选向调用方返回独立行，个人范围、冷却与随机历史仍按本次请求计算。
2. `song-store.listRecentRandomSongNames()` 从 `random_request_history` 读取最近 10 次随机点歌的歌名，领域层排除它们；历史与入队同事务更新，保留规则见 [存储合同](../storage.md) §3.1。
3. 排除后为空则回退全池;`randomSourceValue(scopeText)` 生成 `source = 'random'` 或 `random:<scope>`(弹幕机器人据此定位请求者,见 §12)

随机点歌未命中时的自动回复只使用输入条件，由 message handler 直接解析 `scopeText`，不再通过 song service 第二次读取整库生成说明。§10 的纯函数 `describeRandomSongScope` 保留独立条件诊断能力。`normalizeRandomScopeText` 会剥掉前导 `+＋:：-—` 符号。

## 8. 点歌队列(queue-service.js)

### 8.1 统一队列语义

单表 `queue` 承载全部状态,状态机取值:**`current` / `waiting` / `done` / `deleted` / `skipped`**(无独立 playing/finished 态;快照 `current` 恒为 null,消费方取 `waiting` 首项作为当前播放):

```
waiting ──(消费方取首项播放,快照 current 恒为 null)
   │
   ├─ next   (服务端)────────▶ done      # 把当前首项标记完成
   ├─ clear  (服务端)────────▶ deleted   # 全部 active 项
   ├─ delete ─────────────────▶ deleted
   ├─ skip   ─────────────────▶ skipped
   └─ done   ─────────────────▶ done
```

`current` 是历史遗留态,`ensureUnifiedQueue`([queue-service.js](../../../../src/music/queue-service.js))在启动/清库修复时把它归位为 `waiting`。

`recordQueueRequestResult(context, {accepted, requesterName, songName, reason})` 在当前队列 context 中保留临时点歌结果，不写入数据库。单条结构为 `{id, accepted, requesterName, songName, reason?, expiresAt}`，其中 `id` 为每次尝试独立生成的 UUID。成功使用已匹配歌名，拒绝使用请求歌名，随机失败没有实际歌名时使用「随机歌曲」。仅失败且有非空说明时附带 `reason`，内容复用已有业务拒绝的用户可读原因，包括个人冷却剩余秒数、歌曲冷却剩余时长或恢复时间，以及其他点歌规则。不包含 UID、意外异常或其他私有元数据；旧结果省略 `reason` 仍可显示失败。

快照的可选 `requestResults` 按发生顺序提供最近 1 分钟、最多 200 条仍有效的结果，`expiresAt` 是接收期限而非前端显示时长。该窗口用于兜底同一微任务合并广播和短时场景补拉；读取时返回副本，已过期条目不再下发。兼容字段 `requestResult` 仍只保留最新一条及原 4 秒有效期。新版展示端以首次快照建立基线，后续按 `id` 顺序接收并逐条播报；已进入前端播放队列的条目不会因 `expiresAt` 到期而中途取消，实际停留时长由[点歌板](../../frontend/overlays.md#2-队列叠加层queue)控制。该缓冲不是持久日志，页面重开不追播旧结果，长时间离线不补发。

观众弹幕、SC 和已登录账号的随机点歌由 `message-application.js` 在消息入口记录结果及已有拒绝原因；普通聊天、取消点歌及关闭 SC 点歌后的 SC 不产生结果。手动添加由 `queue-routes.js` 在领域服务成功或预期拒绝后记录，拒绝说明取已知业务错误的 message。失败不新增队列项、请求历史或冷却；通知沿现有快照与场景链路发送，前端展示与去重规则见[点歌板](../../frontend/overlays.md#2-队列叠加层queue)。

### 8.2 addQueueItem(context, input)([queue-service.js](../../../../src/music/queue-service.js))

每次成功写入活动队列时，同一事务将本机当前账号的点歌写入歌曲统计。一次上板只计一首，完成、跳过、撤歌、重启或清空队列均保留原统计。命令入口保留选歌方式（指定、数字、随机或手动）和 SC 标记。歌库点歌价格与标签随上板记录保存，后续改歌或换歌单不改写该次记录。主播在客户端发起的点歌计入累计，观众人数按已核实的身份类型和身份值去重。手动删除统计明细时，将实际删除的条数计入该账号的历史累计，筛选与分组按留存明细计算。查询与删除参数见[队列接口](../api.md#8-播放队列域queue)。

渠道取自指令入口。醒目留言记为 SC，普通弹幕、历史弹幕、主播随机和手动添加记为普通。随机点歌写入队列的随机范围不改变渠道。来源缺失或无法判定时，统计保留 `isSc: null`，不从队列来源或歌库标价猜测。

分析使用当前账号全部匹配的留存明细。每次上板只计一种点歌方式、一个渠道，可计入多个曲风。各渠道占比的分母为筛选结果总次数，包含渠道未记录的明细。歌库标价排行取上板快照里填写的价格原文，保留「免费」「舰长」和混合条件等不同写法。点歌时段按上板时的北京时间累加到 24 个小时。热门歌曲按歌名及完整署名区分版本，歌手榜给同一首合唱的每位署名歌手各计一次，点歌人榜按可识别的观众账号统计。

校验链（顺序即语义）：

1. `songName` 必填
2. **观众资格**：仅内部入口标记 `viewerRequest: true` 时由 [song-request-policy.js](../../../../src/music/song-request-policy.js) 检查有效 UID 黑名单、配额所需身份、大航海与粉丝牌门槛。默认均不限，已过期名单忽略；名单启用但无法核验 UID 时拒绝，不能把 `open_id` 当 UID。粉丝牌与大航海分别依赖当前房间已核验证据；免牌只豁免粉丝牌，不豁免大航海门槛。
3. **队列上限**：`queueLimit` 设置（defaults 兜底），统计 `status IN ('current','waiting')` 的活跃数，满则抛「点歌队列已达到上限。」
4. **曲库校验**：主播从歌库行手动入队时，按 `songId` 读取所选版本（含停用行），核对歌名与歌手，队列与统计均用该行曲风。行已删除或名称、歌手不符时拒绝，不回退到简繁等价歌曲或库外歌曲。未传 ID 的文本点歌仍只匹配启用版本，显式给出歌手时精确限定歌手，`artist: ''` 匹配空歌手。仅省略歌手时按歌名匹配。`onlyFromLibrary === 'true'` 且 `findSong` 未命中 → 抛「歌库里没有这首歌。」
5. **单首歌曲冷却**：按匹配后的规范歌名＋歌手（NFKC、小写、空白清洗）与请求归属检查最近成功入队时间；比较时简繁等价，历史 `song_key` 格式和原值不变，同一作用域的等价记录取最近接受时间。事务内复查及随机候选过滤沿用相同规则。小时为滚动时长，自然日按北京时间零点加设定天数计算。未到期抛 `SONG_COOLDOWN`，带用户可读原因和 `availableAt`。
6. **重复检查**：沿用 `allowDuplicate`（默认 `'true'`），界面以「禁止同名点歌」呈现，默认关闭；开启时保存 `'false'`。`allowDuplicate !== 'true'` 时，活跃队列内歌名文本相同（仅比较 `song_name`、不区分歌手，简繁歌名视为相同歌曲）即抛 `SONG_ALREADY_QUEUED`。普通点歌、随机抽中的歌曲、SC 和手动入队均经过此检查；拒绝沿用点歌板红色失败提示，随机点歌不会另抽一首规避拒绝。完成、跳过、删除或清空后不再占用同名名额，歌曲冷却仍独立生效；开启规则不会移除已有重复项。

**并发配额、每日上限与冷却通用规则：**

- **每人同时排队上限**：在 `queue-store.insertRequest` 的 `BEGIN IMMEDIATE` 事务内检查，按 `requests.identity_type` 与 `queue.requester_uid` 统计活跃队列（含 LIVE）；改昵称不释放配额，完成、删除、跳过或清空后释放，重启仍从已存队列统计。超限抛 `USER_QUEUE_FULL`，不写入流水、歌曲冷却或队列。资格与配额约束普通弹幕、随机点歌（含桌面随机按钮）及 SC（SC 置顶不豁免，歌库手动入队保留管理员能力）；保存新规则不删已有队列。
- **每日上限**：由同一 policy 按本直播间已核验身份选取 `userDailyLimit` 或对应大航海上限，空串及 0 均不限、各身份互不继承。监听器将捕获的 LIRA 账号传给随机候选过滤、单曲预查和入队事务：捕获账号与当前账号一致时，事务内按账号、北京时间日期、身份类型和稳定 UID 检查并递增成功次数（切号后到达的旧请求跳过每日次数、歌曲冷却与粉丝归档；无账号运行使用既有本地账目）。普通、随机和 SC 共用当日次数，切换身份不重置，手动入队不计入；超限抛 `USER_DAILY_LIMIT` 并提示次日零点。
- **计时与持久一致性**　歌曲冷却与每日上限均使用实际入队时刻，在存储事务内执行已启用的检查，与队列和流水一起提交或回滚。关闭歌曲冷却时仍记录成功接受时间。开启后，遇到同名重复或已配置请求者配额时先预查，以维持冷却拒绝的优先级。已有接受记录在规则变更、完成、取消、删除、清空及重启后继续有效。账号作用域取自组合根。升级前历史不回填，记录仅保存在本机。观众分身份冷却间隔由弹幕桥接层在入队前检查并持久化。[弹幕处理链](../bilibili/danmaku.md#53-handledanmakumessage-处理链)

空歌名、队列已满、仅限歌库、重复点歌与冷却等业务拒绝统一由队列服务标记稳定错误码 `code`（见 [HTTP 队列契约](../api.md)）；弹幕桥接层按 `enableRandomTagReply` 开关决定是否生成 `@` 原请求者的回复。

观众点歌入队时，弹幕桥接层仅将已核验的本房灯牌名称与等级写入请求快照。即使点歌规则允许无牌观众，历史回补中未经核验的佩戴信息也按空灯牌处理。

入队（与 `requests` 流水、`song_cooldowns` 及 `song_request_daily_counts` **同事务**）：`song_id` / `song_name` / `artist` / `category_name` 在命中曲库时用曲库规范值；`requester_name` 缺省「观众」；`source` 缺省 `admin`；`status = 'waiting'`；`is_pinned` 时 `pinned_at = createdAt`。返回 `normalizeQueueRow`（布尔化 `is_pinned` / `is_live`、归一 guard/medal）。

### 8.3 handleQueueAction(context, action, rawId)([queue-service.js](../../../../src/music/queue-service.js))

| action          | 行为                                                                                                       |
| --------------- | ---------------------------------------------------------------------------------------------------------- |
| `next`          | 按下述统一顺序完成队首；无活跃项则空转 |
| `clear`         | 全部活跃项 → `deleted`                                                                                     |
| `pin` / `unpin` | 置位并更新 `pinned_at` / 清空；连续置顶时间至少递增 1ms，最近置顶最靠前                                                                      |
| `live` / `unlive` | 在同一 SQLite 写事务内确认目标仍活跃。`live` 先清除旧 LIVE，再标记目标；`unlive` 仅清除目标。重复操作幂等。失效目标或无效 ID 返回 HTTP 409 `QUEUE_LIVE_ITEM_NOT_FOUND` 并保留现有标记 |
| `delete`        | → `deleted`                                                                                                |
| `done`          | → `done`                                                                                                   |
| `skip`          | → `skipped`                                                                                                |
| 其他            | 抛"未知队列操作。"                                                                                         |

列表与 `next` 共用排序。手动置顶优先（最近置顶在前），其次是可选的大航海优先（按入队身份，总督、提督、舰长、非大航海），最后按入队时间升序（同毫秒按队列 ID 升序）。`guardPriorityEnabled` 默认关闭。`queueLivePinMode=pin`（默认）将唯一的 LIVE 歌曲临时排到这些顺位之前；`keep` 按原顺位展示 LIVE。切换 LIVE 只更新标记和修改时间，取消后按原排序键归位。两种排序设置保存后立即作用于已有队列。LIVE 由主播标记，独立于播放器。移除、完成或跳过 LIVE 项以及清空队列后，下一首须手动标记。

### 8.4 快照与重启恢复

- `getQueueSnapshot`([queue-service.js](../../../../src/music/queue-service.js)):返回 **`{ current: null, waiting: [...] }`**——`current` 恒为 null,前端自行消费(与 WS 快照 `queue` 字段一一对应,见 [ws.md](../ws.md) §2);waiting 排序同 `next`,并 LEFT JOIN `requests.message AS request_message`
- 启动调用 `ensureUnifiedQueue`([queue-service.js](../../../../src/music/queue-service.js))，仅将历史 `current` 态归位为 `waiting`；未完成点歌的 ID、内容、时间、LIVE 与置顶标记保留，已完成/删除/跳过的项不恢复。只有显式完成或清空操作改变相应状态（调用点见 [server-core.md](../server-core.md) §5 启动修复链）。

### 8.5 cancelQueueItem(context, input)

存储层按点歌人的标识值和身份类型取回其活跃请求。队列服务在这些候选中按请求时间选择，指名撤歌按完整歌名简繁等价匹配。

观众取消点歌复用 [song-request-policy.js](../../../../src/music/song-request-policy.js) 的稳定身份校验，同时匹配队列的 `requester_uid` 与 `requester_identity_type`；UID 与 `open_id` 分开，昵称不能证明归属，缺少可识别身份或未找到本人活跃项时返回 `null`。只处理 `current` / `waiting`，包含本人置顶和 LIVE 项。

`songName` 为空时选择本人点歌时间（`created_at`）最新的一首。指定歌名时按清洗后的完整歌名精确匹配，只在本人同名歌曲中选择最新一首。历史回补按平台时间的原始精度和 `admin`、`room` 的列表顺序判断。同秒的先后差异可能改变取消目标时，保留队列。指名取消时，普通点歌按歌库匹配后的歌名判断，其他歌名的先后差异不影响取消，随机点歌可能命中指定歌曲。能确定在取消之前且精确到同一毫秒的请求，缺少列表先后依据时以较大 ID 优先。置顶或身份排序不影响选择。成功复用 `setStatus(id, 'deleted', now())` 原子移除队列与原始点歌记录，返回被移除的项；释放排队名额，保留已有观众间隔、歌曲冷却、随机避重历史与粉丝档案累计结果。不新增数据库字段或 HTTP 入口；弹幕桥接行为见 [danmaku.md](../bilibili/danmaku.md#53-handledanmakumessage-处理链)。

## 9. 歌曲匹配(song-matcher.js)

候选评分的歌名、歌手及现场/伴奏等版本判定支持简繁等价；返回的曲目元数据保留 Provider 原文。

`matchMusicTrackCandidates(body)` 负责匹配请求输入：`songName/title` 截 120 字符且必填、`artist` 截 80 字符、`durationMs` 非负、`candidates` 最多 50 项；调用 `rankTrackCandidates`，返回 `{request, threshold: AUTO_ACCEPT_SCORE, results}`。HTTP `/api/music/match-track` 直接使用该入口。

**打分模型**，用于点歌导入播放器及匹配诊断。WeSing 在线兜底使用独立的版本/时长匹配规则（见 [wesing.md](wesing.md#8-在线兜底wesing-online-lyricsjs)）。

| 常数                | 值  | 出处                                                          |
| ------------------- | --- | ------------------------------------------------------------- |
| `AUTO_ACCEPT_SCORE` | 70  | [song-matcher.js:3](../../../../src/music/song-matcher.js#L3) |

`scoreTrackMatch(request, candidate)`([song-matcher.js](../../../../src/music/song-matcher.js))自行归一化请求，可独立调用。先检查完整歌名是否一致、忽略版本标记后是否一致或仅有单个英文字母误拼；均不满足时返回 `null`，歌手、时长和专辑信息不能单独构成候选。请求明确包含版本类型时，候选的标题或专辑必须包含相应类型，否则也返回 `null`。加分项:

| 条件                                                                           | 加分 |
| ------------------------------------------------------------------------------ | ---- |
| 完整歌名归一后一致(忽略大小写、全半角、标点及空白，保留括号内容)                | +60  |
| 整名命中或斜杠并列的请求歌手全部命中（忽略顺序、大小写、全半角及首尾空白）               | +25  |
| 仅忽略已识别的括号版本标记后歌名一致                                           | +15  |
| 清洗后的完整标题长度相同且至少 5 个字符，仅一个位置的英文字母不同                | +10  |
| 双 durationMs > 0 且差 ≤ 5000ms                                                | +10  |
| 有专辑信息且专辑不含未请求的版本类型                                           | +5   |

误拼容错只比较完整标题，不做子串匹配，不容忍中文替换或多个字母错误；误拼候选即使歌手、时长和专辑都命中也最多 50 分，只进入待确认，不会自动接受。

版本规则集中在 `VERSION_RULES`，由 `findVersionRules` 统一识别标题、专辑及括号标记。英文关键词按完整单词匹配，避免将 `Alive`、`Discover`、`Adjective` 误判为 Live、Cover 或 DJ；中文关键词按子串匹配。仅对请求未指定的版本类型扣分:

| 关键词                                  | 扣分 |
| --------------------------------------- | ---- |
| `live\|现场\|演唱会`                    | -15  |
| `dj\|remix\|混音\|电音`                 | -25  |
| `伴奏\|纯音乐\|instrumental`            | -30  |
| `翻唱\|cover`                           | -20  |
| `加速\|慢速\|speed up\|sped up\|slowed` | -20  |

自动接受要求总分达到 `AUTO_ACCEPT_SCORE`、填写的歌手命中，且候选可播放性未标记为 `playable: false`。按斜杠并列的歌手须全部命中，顺序不限。单人艺名中的标点按整名匹配，例如 `&Echo`。双方均有时长时，误差须在 5 秒内。冲突候选保留待确认并给出原因。仅填写歌名、未提供歌手或时长时，普通完整匹配最高 65 分，仍需确认。

`rankTrackCandidates` 排除 `null` 后按分数降序，同分优先未标记不可播的歌曲，其余保留 Provider 搜索返回的相关性顺序；全部不相关时返回空数组。`normalizeSongKey` 做 NFKC、简繁字形、大小写及标点空白归一化；`stripVersionAnnotations` 只删除包含已知版本类型的括号内容，保留 `Run (To You)` 等有意义的歌名部分。`normalizeCandidate` 兼容 `artists[]` 与 `artist` 按 `/` 切分，并保留同一候选的 Provider 标识、封面及权益字段；评分不会丢失 QQ 的 `sourceSongId/sourceMediaId/sourceSongType` 等播放与歌单元数据。

## 10. 随机点歌筛选(random-song-filter.js + tag-aliases.js)

筛选输入与歌库的歌手、语言、曲风和标签两侧都按简繁等价比较，例如 `國語＋周杰倫＋懷舊`；组合、别名方向和完整词匹配规则不变，来源标记及用户可见条件保留原文。

每次筛选先编译完整条件和空格子条件，语言/曲风别名组只在模块初始化时归一化；标签查询词的归一化和单向别名查询也在条件编译时完成，由该次扫描复用。每首歌曲的歌手、语言、曲风字段只准备一次，再与所有条件比对；标签仍在前面维度未命中时按需比对。`describeRandomSongScope` 在同次扫描中累计各条件是否出现及是否由同一首歌满足全部条件，不再次筛选整份歌曲。

`lookupSongNumber` 与随机点歌共用按 `getChangeToken()` 更新的可点歌曲数组。开启数字点歌时，网页按与本机相同的 SQLite `BINARY` 歌名、歌手顺序显示。按号命中直接取数组的第 `N-1` 项，原曲连同歌手进入普通点歌流程。资格、排队和歌曲冷却在选曲后检查。

随机抽取按输入条件匹配歌库，启用冷却时通过 `queueService.getSongCooldownFilter` 排除冷却项，再避开最近点过的歌。关闭冷却时仅复制选中的一首，公开的候选列表和传给筛选回调的行仍可独立修改。条件无匹配返回空，有匹配但全部冷却抛 `SONG_COOLDOWN`，点歌桥生成专门回复。最终入队仍校验冷却。

### 10.1 词法

- `parseRandomSongTerms(scopeText)`:`+`(全/半角)分隔为 AND 条件,空片段忽略([random-song-filter.js:30-35](../../../../src/music/random-song-filter.js#L30-L35))
- `filterRandomSongCandidates(songs, scopeText)`:**每个词必须命中同一首歌**(不是多首歌各满足一条)([random-song-filter.js:41-45](../../../../src/music/random-song-filter.js#L41-L45))
- `songMatchesScopeTerm`([random-song-filter.js:61-66](../../../../src/music/random-song-filter.js#L61-L66)):先整词匹配;未中且词含空格时按空格拆 AND——兼容 `"说唱 苦情"` 直接输入,同时保留 `"A1 TRIP"` 这类带空格的完整歌手名
- `describeRandomSongScope`:`{ terms, unmatchedTerms, hasCandidates }`

### 10.2 单条件命中(`songMatchesTerm`,[random-song-filter.js:68-85](../../../../src/music/random-song-filter.js#L68-L85))

四路 OR:

| 维度 | 匹配方式                                                                                                                                                                                                                                             |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 歌手 | 整串或通过 `splitSongArtists(value, {preservePunctuation:true})` 按 `/`、`／`、`&`、`＆` 切分后逐段 `normalizeComparable` 相等；分隔规则由 [song-field-utils.js](../../../../src/music/song-field-utils.js) 维护 |
| 语言 | `randomLanguageAliases(term)` 命中组内任一别名(`LANGUAGE_ALIAS_GROUPS`:[random-song-filter.js:8-14](../../../../src/music/random-song-filter.js#L8-L14):日语/韩语/英语/粤语/国语组,含 ja/jp/ko/en/chinese 等码),歌曲 language 按 `/、，,` 切分后比对 |
| 曲风 | 曲风启用(`category_is_enabled !== 0`)且 `randomCategoryAliases` 命中(`CATEGORY_ALIAS_GROUPS`:[random-song-filter.js:16-24](../../../../src/music/random-song-filter.js#L16-L24):流行/R&B/说唱/摇滚/民谣/舞曲/影视原声)                           |
| 标签 | `splitSongTags`（分隔符 `[,，、;；\|]`，**整项匹配**避免"情"误中"抒情"）逐项使用编译后的标签条件 |

### 10.3 标签别名(tag-aliases.js)

`LIBRARY_TAG_ALIASES` 将观众叫法单向映射到歌库标准标签（抒情、治愈、怀旧、国风、小甜歌、影视OST、K-Pop）。`matchesLibraryTag` 接受原文，批量筛选的 `createNormalizedTagMatcher` 接受已归一化的歌库标签。两者都比较标签与观众用词或其对应标准标签。歌库中的非标准标签只参与自身匹配。归一化包括压缩空白、简繁字形等价和 `toLocaleLowerCase('zh-Hans-CN')`。[标签实现](../../../../src/music/tag-aliases.js)

## 11. 导入导出契约(song-import-schema.js + song-file-codec.js)

### 11.1 列契约(song-import-schema.js)

`SONG_EXPORT_HEADERS` 10 列([song-import-schema.js:5-16](../../../../src/music/song-import-schema.js#L5-L16)):`歌曲名字 / 歌手 / 曲风 / 歌曲标签 / 是否可点 / 语言 / 点歌价格 / 歌切 / 核对平台 / 核对备注`。`点歌价格` 是自由文本说明，例如 `免费`、`心动`、`30元SC`、`舰长`、`冠歌`，多个条件可写为 `30元SC；舰长`；导入、存储及导出保留为同一文本字段，网页按分隔项显示和筛选。`歌切` 是可放链接、BV 号、时间点或其他说明的自由文本。两列均不参与点歌资格或排序判断。

网页、导出及模板统一使用「歌手」「曲风」，这两项导入字段的中文表头仅接受这两个名称；`曲风` 映射到 `categoryName` 字段。

下载模板使用 `SONG_TEMPLATE_HEADERS`，只将标签列表头改为 `歌曲标签（如：怀旧、抒情、治愈）`；其余列名与顺序沿用导出表头。CSV/XLSX 模板仅含表头，不含示例歌曲。XLSX 标签列加宽以容纳提示。后端导入和前端 CSV/TSV/粘贴解析均接受该表头别名，普通歌库导出的表头不变。

CSV、粘贴文本和 XLSX 的已知非价格列遇到相同表头时，保留该行唯一的非空值。价格列的每个原始值都参与冲突校验。

[`SONG_IMPORT_ALIASES`](../../../../public/js/shared/song-import-headers.js) 为前后端导入维护每个字段的中英文别名;`requestPrice` 接受 `requestPrice / request_price / 点歌价格 / 点歌价 / 点歌门槛 / 点歌要求 / 点歌条件 / 点歌说明`;`songClip` 接受 `songClip / song_clip / 歌切 / 歌切链接 / 歌曲切片 / 切片链接`。价格所有非空别名经文本规范化后必须相同，否则该数据行失败；其他字段的 `firstValue` 仍按别名顺序取首个非空，布尔 `false` 和数值 `0` 不当作缺值。`parseEnabled` 识别 `是/可点/启用/true/yes/y/1` 与反向集，原生 `false/0` 与字符串 `false/0` 均表示停用，空值或未识别值回退默认值。`normalizeImportedSongRow` 产出清洗后的行,曲风缺省"默认"，点歌价格与歌切均缺省空字符串。

按 [点歌资料规范](../../../../specs/song-request-metadata.md)，价格和歌切在导入、保存中使用 `cleanTextPreserveLines`，保留内部空格和换行，统一 CRLF、去除控制字符及首尾空白；价格数值 0 变为文本 `0`。显式升级原先的空白折叠和价格首别名规则，其余字段不变。普通保存省略价格/歌切保留旧值，显式空字符串清空。

### 11.2 编解码(song-file-codec.js)

桌面文本文件先严格解码 UTF-8，保留有效的 U+FFFD 字符。仅在字节序列无效时尝试 GB18030。XLSX 共享字符串及内联字符串先按 XML 规则把原始 CRLF/CR 统一为 LF，再单次还原小写 `x` 的 `_xHHHH_` 转义（十六进制数字大小写均可）；大写 `X` 的 `_X0041_` 保持字面量，`_x005F_x000D_` 只还原为字面量 `_x000D_`。导出先保护字面转义标记，再将 CR、XML 禁止的控制字符和 U+FFFE/U+FFFF 写成 SpreadsheetML 转义，避免导入备注中的控制字符使再次导出的工作表无法解析；正常 LF、Tab、中文和有效 Unicode 代理对保留。

CSV、TSV 和 XLSX 共用首行判定。十列外部表可以只提供一个可识别的歌名标题，其余标题可自定义。整列留空的 A 列不影响按标题读取。在混合自定义标题的首行，歌名标题位于前九列、A 列有值且第五列为空或不是启用值时，按歌名标题所在列读取。

第十列也是无表头歌单的备注位。若首行只有第五列和备注与标题重名，第五列的「可点」「启用」按歌曲数据读取，备注「歌名」原样保留。非法启用值留在首行供预览报错。若第五列留空或填了「是」「否」等启用值，而「歌名」既可作备注又可作外部表的列名，解析器会提示补全表头后重新预览。附加列无论为空还是含数据，都不能解除前十列已有的歧义；外部表仅在十列之外包含歌名标题时，仍按该标题所在列读取。

| 函数                         | 行为                                                                                                                                                                                                                                                                    |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `parseSongsFromXlsx(buffer, options?)` | 零依赖 ZIP 解析：有工作簿元数据时按 `workbook.xml` 首个 sheet 与对应关系读取工作表，不依赖 ZIP 条目顺序；拒绝外部、越界或缺失引用。无元数据的兼容输入沿用首个 `xl/worksheets/sheet\d+.xml`。读取该表与 `sharedStrings.xml` 后执行 `parseWorksheetXml`。共享字符串和内联字符串按顺序拼接正文，跳过注音 `rPh`。空单元格读为空值，非空的共享字符串索引无效时拒绝整份文件。优先按歌名列及其别名识别表头，完整十列的无表头歌单中第五列的“可点”“启用”和备注里的“歌名”等表头同文值按歌曲数据读取，默认新增模式无表头按导出列序解析并丢弃空歌名行；`preserveMissing:true` 保留无歌名的非空行供预览报错、保留缺列语义，无表头要求完整十列。 |
| `buildSongsCsv(rows, options?)` | 表头 + `csvCell` 转义逐行；`template:true` 使用模板表头，下载模板传入空 rows |
| `buildSongsWorkbook(rows, options?)` | 手工拼 xlsx(inlineStr 单元格 + 6 个 zip 条目,含 workbook/styles/rels)；`template:true` 使用模板表头及标签列宽，下载模板传入空 rows |
| `songToExportRow(song)`      | 行映射（曲风缺省「默认」、`is_enabled` → 是/否、`request_price` → 点歌价格、`song_clip` → 歌切、`source_platform` → 导出保存的核对平台值） |

管理页上传 `.tsv` 时按 Tab 分列，上传 `.csv` 时按逗号分列，扩展名忽略大小写。粘贴文本时，[song-import-parser.js](../../../../public/js/admin/song-import-parser.js) 按首条有内容的记录中引号外的 Tab 识别 TSV，否则按 CSV 解析。引号外的 CR、LF 或 CRLF 结束一条记录，引号内的 Tab、换行和转义双引号保留在单元格中，支持导出的价格与歌切文本重新导入。

读到文本末尾时若双引号仍未闭合，解析器会拒绝整份输入，包括此前读到的完整行。管理页在每次检查开始时清除上次预览及其 token，整份文本解析成功后才发送预览请求。

## 12. 请求者定位(storage/requester-target-store.js)

`createRequesterTargetStore(songDb).getLatestRandomRequester()`([requester-target-store.js](../../../../src/storage/requester-target-store.js)):查 `random_request_history` 表中 uid 或 name 非空的最近一条随机点歌记录，按 `created_at`、`request_id` 倒序，返回 `{uid, name, source, createdAt}`；供弹幕机器人把随机点歌结果回复给触发者(见 [bilibili/danmaku.md](../bilibili/danmaku.md))。

## 13. 歌词状态与时间轴(lyric-state.js / lyric-timeline.js)

`music-runtime` 分别保存内置播放器、外部 QQ、外部网易云、全民 K 歌和外部酷狗的候选状态与经归一化的时间轴。`selection` 是跟随偏好（`auto / internal / qq-client / netease-client / wesing / kugou-client`），`source` 是当前实际输出来源（不含 auto）。候选的 `playing` 取实际播放状态，不以歌词已加载为前提；未选中的播放器仍持续更新候选。只有实际输出来源向歌词窗口、预览与浏览器源广播，切换时立即发布该来源已缓存的时间轴和状态。

时间轴入口先归一化。内置播放器重复提交相同内容时复用已缓存的时间轴。运行时记住最近比较的引用，时钟更新可以跳过整首歌词的序列化。歌词内容变化或切换来源时发布时间轴并推进广播代次，包括两个来源歌词完全相同的切换。

`getLyricTimeline()` 返回实际发布的归一化时间轴引用。场景 SSE 发出变更通知，随后场景读取展示数据。展示层按时间轴引用缓存投影，已取得该版本的场景在普通时钟更新时只收歌词状态。默认 `GET /api/state` 读取当前输出来源，两条歌词 POST 的回执对应内置播放器的提交。

`music-runtime` 在交付 `lyric-timeline` 和 `lyric-state` 时分别记录各自的 `timelineGeneration`。管理页通过 `music-events-v1` 取得这两份已发布数据，覆盖 WS 首连、重连和 HTTP 刷新。新轴已到、状态仍在途时，快照中的两个代次可以不同。同一轴上的播放、暂停和跳转沿用该轴的代次。悬浮歌词只把代次匹配的逐字词和译文合入时间轴，因此同歌名、同歌手、同句的录音也能分别显示。见 [WS 交付约定](../ws.md#3-消息类型全集)。

[lyric-source-selection.js](../../../../src/music/lyric-source-selection.js) 负责智能播放的选择规则：

- 只有一个来源正在播放时，跟随该来源，包括用户此前选了其他来源的情况。
- 多个来源同时播放时，优先使用正在播放的手动所选来源；否则保持仍在播放的当前来源；再按 `internal → qq-client → netease-client → wesing → kugou-client` 选择。
- 没有来源播放时，保留手动所选来源的等待或暂停状态；智能播放优先保留有曲目的当前来源，再按上述顺序选有曲目的来源，全部不可用时回到 internal。

偏好不持久化，服务重启默认 `selection: 'auto'`，初始 `source: 'internal'`。`selectLyricSource` 只修改偏好，不启停采集或控制音频。Electron 主进程显式传入 `nativeMusicCapture: true`，`server.js` 在音乐注册表就绪后调用 `musicRuntime.start()`，独立启动所有受支持的采集器；独立 server / 测试默认不启动原生采集，可显式启用。服务退出统一停止采集。旧 WeSing active 接口的 true 会确保 WeSing 已启用并设置 wesing 偏好；false 仅在当前偏好为 wesing 时恢复 auto，持续检测保留。

内置播放器的 HTTP 上报版本（`generation` / `sequence`）与全局广播版本分开维护：

- 内置时间轴更新时会推进输入代次，并立即缓存新曲的加载态（清空进度与歌词，防止旧曲继续输出）；在新曲状态到达前暂留候选最后的实际播放标志，空曲目则明确清零。
- 过时状态不会覆盖候选，接口返回最后一次接受的内置状态及 `nextGeneration = max(输入门槛, 广播代次) + 1` 供发送端对齐（`nextGeneration` 不进入快照或 WS 广播）。
- 当前输出来源换轴或切源时推进广播代次并归零 `sequence`。内置播放器在跳转等操作后上报更高的输入代次，输出其状态时广播时钟随之对齐。同一时钟代次内只递增 `sequence`。

管理状态 `lyricSource` 为 `{source, selection, playingSources, qqClient, neteaseClient, weSing, kugouClient}`。`playingSources` 使用上述来源顺序，仅列实际正在播放的来源。`qqClient`、`neteaseClient` 和 `kugouClient` 共有字段为 `active / supported / detected / status / message / trackTitle / artists / currentMs / durationMs / playing / lyricSource`。采集器的 `lyricSource` 表示实际歌词平台（qq、netease、kugou 或空）。WeSing 字段由 [wesing.md](wesing.md) 维护。完整采集诊断仅向 Admin 提供。

来源、偏好、播放集合或采集元数据变化时，`lyric-source` 发布含当前时钟的完整快照。单纯的播放推进与拖动通过 `lyric-state` 更新，全民 K 歌也更新 `wesing-state`。主动读取来源快照可以取得各采集器的最新进度。

### 正在播放展示数据

`music-runtime` 在同一来源仲裁结果上生成 `nowPlaying = { source, trackTitle, artists, coverUrl, playing }`。`playing` 来自候选实际播放状态，歌词缺失或加载失败不阻止歌曲信息展示。仅这些字段变化时发布 `now-playing` 消息并通知场景；歌词进度采样不会重复广播歌曲信息。初始与重连快照带当前值。

内置歌词状态/时间轴发布可携带可选 `coverUrl`，运行时保存为曲目元数据，不改变既有歌词快照/增量字段。QQ / 网易云采集复用当前平台匹配结果中已存在的封面；没有匹配封面、精确 ID 路径没有封面或读取失败时留空，不新增封面搜索/下载轮询。切歌先清空旧封面，迟到的旧解析结果不得覆盖当前曲目。图片地址只接受受支持的 HTTP(S) 地址，不下发本地路径或采集诊断。

展示入口为 `/now-playing` 与场景类型 `now-playing`；后者通过现有场景数据显示接口收到 `{nowPlaying}`。外观保存见[配置接口](../api.md#26-正在播放配置now-playing)，与歌曲数据分开。

### 13.1 归一化规则(共同)

两个模块是 WS `lyric-state` / `lyric-timeline` 载荷的唯一**归一化**入口，上游原始输入一律先经此处再进快照（WS 契约见 [ws.md](../ws.md) §2/§3）：

- 状态枚举 **`idle` / `loading` / `ready` / `empty`**，非法值落 `idle`（[lyric-state.js:7-9](../../../../src/music/lyric-state.js#L7-L9)、[lyric-timeline.js:9-11](../../../../src/music/lyric-timeline.js#L9-L11)）
- 控制字符（0x00–0x1F、0x7F）替换为空格；`trackTitle` 截 120、`artists` 每项截 80 且最多 8 个、`lineText`/`translation` 截 240
- 时间一律 `clampNumber` 到 `[0, MAX_TIME_MS = 24h]`；`progress` clamp 到 `[0, 1]`
- 逐字词：当前句状态与时间轴每行共用 `lyric-normalization.js` 的 `normalizeLyricWords`，最多 120 个，`text` 截 40 且保留有意义的空格，`endMs` 下限取 `startMs`。

上述长度上限均按 UTF-16 码元计算（不按字素簇计数）；若截断位置恰好落在代理对中间，则退回一个码元以免产生半个字符。完整时间轴中的正文、翻译与罗马音沿用相同规则。

### 13.2 差异

| 模块                     | 特有规则                                                                                                                                                       | 出处                                                                         |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `normalizeLyricState`    | 单行语义:`currentMs`/`durationMs`/`progress`/`playing`/`playbackRate`/`locked`/`words[]`;`playbackRate` 接受有限正数并限制为 0.5–2，缺失或非法时为 1；位置仍为歌曲毫秒坐标，速率用于客户端时钟与动画推进。兼容版本字段 `generation`/`sequence` 用于客户端拒绝旧状态回灌 | [lyric-state.js](../../../../src/music/lyric-state.js) |
| `normalizeLyricTimeline` | 预载时间轴最多 **500 行**，各行归一化后的 `text.length + translation.length + roma.length` 累计最多 **48 × 1024 个 UTF-16 码元**；按 `startMs` 稳定排序，行数或文本超预算时截断后续行。每行可选 `words: [{text,startMs,endMs}]`，以各词数组 `JSON.stringify` 的 UTF-8 字节数累计，预算 **512 KiB**；装不下的行仅省略 `words`，保留该行文本，后续行仍可使用剩余逐字预算。 | [lyric-timeline.js](../../../../src/music/lyric-timeline.js) |

这些是归一化后的输出预算；输入 `lines` 先逐行归一化、过滤空正文并排序，超过 500 行不会直接拒绝整个输入。文本预算不等于 UTF-8 字节数，逐字预算也不包含行字段和消息外壳，因此两者都不是整个 HTTP/WS 载荷的字节上限。HTTP 请求体限制见 [API §5](../api.md#5-播放器持久化域playback)，WS 入站与待发送上限见 [WS §1](../ws.md#1-传输层手写-rfc-6455)。

因行数或文本预算截断时，可选数值 `truncatedAtMs` 记录第一条未预载有效行的 `startMs`。输入已带有限数值时钳位到 `[0, 24h]` 并保留；再次截断取更早的边界，因此路由与运行时重复归一化不会丢失它。未截断且输入不带边界时省略该字段；仅省略某行 `words` 不产生行截断边界。消费者的当前句回退与回跳行为见 [播放参考 §3](../../frontend/playback.md#3-歌词链路)。

内置、QQ、网易云和 WeSing 的时间轴均经过同一归一化入口。管理页快照和增量消息保留上述逐字时间及截断边界；歌词浏览器源的 `overlay-projection` 对逐字数据仅允许词文本、起止时间，未知嵌套字段仍剔除。`LYRIC_TIMELINE` 白名单显式保留 `truncatedAtMs`，歌词浏览器源的快照、增量及复用该投影的场景输出均传递同一边界。旧时间轴或预算不足的行不带 `words` 时继续使用 `lyricState.words`；字段不改变消息类型、权限或持久化。

### 13.3 生产者

| 载荷                                                | 生产者                                                                                                                        | 广播点                                                                                                             |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `lyricState`（快照与 `lyric-state` 消息） | 内置 HTTP、QQ / 网易云 / WeSing `onState` 更新各自候选；仅实际输出来源广播 | [music-runtime.js](../../../../src/server/music-runtime.js) 的 `publishCurrentState` |
| `lyricTimeline`（快照与 `lyric-timeline` 消息） | 内置 HTTP、QQ / 网易云 / WeSing `onTimeline` 更新各自候选；仅实际输出来源广播 | [music-runtime.js](../../../../src/server/music-runtime.js) 的 `publishCurrentTimeline` |

场景输出通知在本轮来源仲裁的时间轴与状态更新完成后合并发送一次，避免重复读取或把新时间轴与旧状态组合；未变化的时间轴与被拒绝的状态不触发通知。歌词内容本身的时序消费在下方 §14 的解析器文档。

### 13.4 外部 QQ 音乐

[qq-client-monitor.js](../../../../src/music/qq-client-monitor.js) 在 Windows 上以隐藏的 PowerShell 子进程只读采样系统媒体会话，每 500 ms 检查 QQMusic 会话的歌名、歌手、播放状态、速率及时间轴，兼容 `Tencent.QQMusic`、`QQMusic`、`QQMusic.exe` 和以该可执行文件结尾的路径标识。媒体会话只给出首位歌手时，仅在 QQMusic 进程窗口标题的完整歌名与采样相同、且标题的歌手列表包含该歌手时，使用窗口标题补全合作歌手；其他情况保留媒体会话值。采样不控制客户端、不读取客户端凭据。辅助进程启动失败、error 或退出时按 500 / 1000 / 2000 ms 最多自动重试三次，有效样本重置重试预算；停用或服务退出取消重试并关闭进程，旧进程及已缓冲回调失效。

同一辅助进程内的 [qq-native-track-source.js](../../../../src/music/qq-native-track-source.js) 优先只读 QQ 当前播放记录的数值歌曲 ID，不扫描歌词文件或抓取网络流量。已实测 32 位 QQ 22.82：通过 Toolhelp 的 `SNAPMODULE32` 枚举当前进程模块，只申请 `PROCESS_VM_READ`，在不超过 32 MiB 的 x86 `QQMusic.dll` 中校验 PE 节边界和四个连续字符串初始化指令的唯一匹配，记录须位于 `.data` 内；每进程只定位一次。标题/歌手各最多 1024 字节，拒绝读取中变化的身份、非法字符串、零 ID 或无效曲长。原生标题和完整歌手必须与媒体会话吻合，双方曲长已知时相差不得超过 2 秒，才交付 `sourceSongId`。无唯一 QQ 进程、未知布局或读取失败时保留媒体会话和搜索回退；不注入、写入或执行播放器代码。

[qq-client-capture.js](../../../../src/music/qq-client-capture.js) 管理曲目切换与解析代次。同名同歌手时，已知数值 ID 变化或有效、有序样本中超过 5 秒的已知曲长差异均识别为另一录音。新曲须连续采样 2 次确认。若时间戳和位置都沿用旧曲，则继续等待。时间戳越过换曲时观察到的读数后可采信新位置。若随换曲到达的读数已伴随曲长变化或进度回跳超过 1 秒，也可在曲目稳定后直接采用。以旧曲外推位置判定回跳时，原始读数也须停止前进。遇到无效或倒退时间戳时维持 `loading`。时钟有效期间允许短暂丢失会话 1.5 秒，持续失联、状态明确变为 `Stopped` / `Closed` 或发生采集错误时清空旧曲。

曲目稳定后，有可靠 ID 就立即按 ID 准备歌词，与等待有效进度并行，且不发起目录搜索；歌词提前返回也须等时钟确认后才显示。没有 ID 时只准备一次本平台目录查询，仍以确认后的曲长选录音。搜索开始后新取得 ID，会作废搜索结果并切入直接取词，保留同曲已有的有效时钟；退休的搜索不能再发起歌词请求。单次原生 ID 缺失不使同曲重复加载。请求失败不随进度轮询自动重试，时钟就绪后通过既有错误状态报告。换曲、重新检测或停止采集会丢弃准备结果；迟到结果不能改变当前曲目。同曲暂停、恢复及切换跟随来源复用已取得的结果。

QQ 和网易云共用 SMTC 时钟。`Position` 是 `LastUpdatedTime` 时刻的歌曲位置。播放时按 `PlaybackRate` 推算，位置上限为曲长，速率缺失或无效时取 1，并通过歌词状态的 `playbackRate` 传给渲染器。原始读数未更新时，暂停、恢复或变速均从收到状态变化时已经走到的位置起算。暂停期间收到拖动后的新位置，立即冻结在该读数。恢复后迟到的暂停读数也不会把暂停时长计入进度。仅凭锚点超过 3 秒未更新不会判定失效。[SMTC 时钟](../../../../src/music/smtc-clock.js)

QQ / 网易云采集器都提供 `getStatus()`、`getLyricState()`、`getTimeline()` 快照。采集状态区分 inactive、waiting、loading、ready、empty、error；只有有效时钟和非空歌词同时就绪才 ready。管理状态 `playing` 保留实际播放状态，即使歌词缺失或加载中；歌词状态的 `playing` 只在 ready 时为真。歌词读取错误映射为 overlay idle，清除旧内容；无歌词为 empty。异步歌词结果不能覆盖新曲或停用后的状态；暂停、继续及同曲 seek 不重复解析歌词。手动重新检测会重建该采集器与当前曲目解析，不修改跟随偏好。

### 13.5 外部网易云音乐

[netease-client-monitor.js](../../../../src/music/netease-client-monitor.js) 每 500 ms 优先读取 cloudmusic 的 SMTC 歌曲、播放状态、速率和时钟；没有可用媒体会话时，匹配 cloudmusic 进程的播放窗口标题，先通过 [netease-native-player-source.js](../../../../src/music/netease-native-player-source.js) 读取该进程播放引擎的歌曲 ID、播放/暂停状态、毫秒进度与时长。这条路径不依赖普通页、唱片样式的进度控件。读取仅使用 `PROCESS_VM_READ`，不注入、不写入、不申请调试权限；在 `cloudmusic.dll` 有界 `.text`（最多 32 MiB）中定位两个唯一代码特征，目标必须位于该模块 `.data` 内。每个进程定位一次，后续只读取播放字段；字符串最多 64 字节，拒绝无效 ID、非有限/越界时间、未知状态及读取过程中变化的曲目标识。模块范围、特征或读取不满足条件时保留现有回退。特征与字段布局参考 Music-DiscordRPC，MIT 版权与许可保留在源码中。

引擎读取不可用时，通过 UI Automation 只读获取 `MM:SS / MM:SS` 或 `MM:SS | MM:SS` 进度及附近的播放/暂停按钮。托管 UIA 读不到进度时，回退到 Windows MSAA（`AccessibleObjectFromWindow` / `AccessibleChildren`）读取 Chromium 的无障碍树，兼容网易云 3.x 的空 UIA 容器和小写 `play/pause` 按钮。MSAA 扫描最多 2000 个节点、32 层，只保留进度与附近状态控件，重扫/切歌释放旧 COM 引用，不调用控件或修改客户端。

切换窗口或标题后等待 1.5 秒再扫描 UI 控件。回退采样复用已有引用，每 30 秒重新核对。仅有进度条时继续采样并用进度推断播放，迟到的按钮会在下次核对时生效。进度不可用、已有按钮读不到有效状态、明确处于播放但进度停滞时，最短 2 秒后重新定位。读取前后标题不一致时丢弃混合样本。引擎发布 `clockSource: 'native'` 的毫秒样本，MSAA 与 UIA 发布整数秒的 `clockSource: 'uia'` 样本。辅助进程通过固定命令从 stdin 读取 UTF-8 源码。连续 15 秒无输出会被回收，启动、输入管道失败或退出按 500 / 1000 / 2000 ms 最多重试三次。停用取消计时器并结束辅助进程。目标播放窗口消失时也主动释放句柄。

[netease-client-track.js](../../../../src/music/netease-client-track.js) 只读 `%LOCALAPPDATA%/NetEase/CloudMusic/Library/webdb.dat` 的最新 `historyTracks` 记录；数据库缺失或读取失败时尝试旧版 `webdata/file/history`，旧格式文件限 8 MiB。记录的歌名、歌手必须与当前窗口或媒体元数据一致，两边都提供时长时相差不超过 2 秒，才补充数值 `sourceTrackId`；不能把历史记录中的另一首歌当作当前曲目。引擎 ID 与匹配记录的 ID 不一致时，丢弃混合样本并重读，不能用历史 ID 覆盖当前引擎 ID。未找到可信记录时保留窗口/媒体元数据及引擎 ID，稍后重读，不读取客户端凭据。

文件探测和旧 JSON 读取为异步操作。监视器按主库和 WAL 的身份、大小与时间复用最近一行，读锁失败后仍会重开。未匹配时按 1、2、4、5 秒（上限）重试。切歌或辅助进程退出后丢弃旧读取的迟到结果。

[netease-client-capture.js](../../../../src/music/netease-client-capture.js) 等待曲目稳定且时钟有效后获取歌词。同名同歌手时，首次补得可信 ID 会按该 ID 重取歌词。已知 ID 变为另一可信 ID，或当前样本缺少可信 ID 且曲长与上次匹配相差超过 5 秒时，按换曲处理，等待新曲时钟。SMTC 的换曲、速率与暂停规则见 [§13.4](#134-外部-qq-音乐)。同源 SMTC 样本仍拒绝倒退时间戳，切换时钟来源时不比较不同来源的时间戳。引擎采样按真实毫秒位置及采样时间外推，暂停与 seek 直接采用读数；与 UIA 一样要求样本不超过 2.5 秒，新标题稳定至少 1.5 秒，播放中连续 2.5 秒无进度变化时等待有效读数，不无限外推。

UIA 将整数秒读数视为一秒时间区间：连续播放、同一时钟且读数未回退时，若上次连续位置加经过时间仍落在该区间内，就保留该估计，避免每次轮询发现新秒数时回拉。首次有效读数、暂停/继续、向后跳转和超出区间的估计仍采用采样锚点。UIA 按钮状态未知时，连续两次正常递增（每次相隔 250–2500 ms、递增不超过 2 秒）才推断播放，单次暂停拖动不触发播放，也不把静音或静止读数当暂停。UIA/MSAA 回退仍依赖可访问的控件；客户端改版后若引擎特征与 UI 都不可读，则显示等待/错误，不沿用上一首歌词。不同客户端版本及托盘最小化模式的兼容性存在差异，需分别实测确认。

### 13.6 外部播放器歌词解析

[external-client-lyrics.js](../../../../src/music/external-client-lyrics.js) 的 `createExternalClientLyricResolver({platform, getRegistry, catalogService, lyricsService})` 只接受 qq 或 netease，并返回 `resolveLyrics({title, artists?, artist?, durationMs?, sourceTrackId?, sourceSongId?})`。网易云有可信数值 `sourceTrackId`、QQ 有可信正 uint32 `sourceSongId` 时，直接通过既有歌词服务取该曲歌词，不搜索其他录音；QQ 的歌词专用 track 使用该数值的字符串作为 `sourceTrackId`，并保留数值 `sourceSongId`，由 [QQ Provider](qq-provider.md#73-歌词获取双路径qq-provider-streamsjs) 按数值 ID 请求。没有 ID 时，在本平台按歌名、歌手搜索最多 20 个候选。候选必须属于本平台，且完整歌名规范化后相同，保留 Live、DJ 等版本信息；已知歌手时，按 `/` 拆分并排序后的完整歌手列表也必须相同。歌名与歌手均执行 NFKC 规范化、合并空白、去除首尾空白及忽略大小写。双方时长已知时相差不得超过 5 秒，合格候选按时长距离择近；没有准确候选则返回空，不跨平台兜底。歌词响应声明了其他平台或没有有效行时也返回空；请求失败交给采集器显示错误。

QQ 采集器可调用 `resolveLyrics.prepare({title, artists, sourceSongId?})` 提前取词或查询目录，并将准备结果作为 `resolveLyrics(input, prepared)` 的第二个参数。仅在同一 Provider 注册表且歌曲 ID 相同时复用直接取词；搜索要求注册表和完整查询均相同，录音选择使用本次 `input.durationMs`，不使用准备时尚未确认的曲长。准备结果由当前采集曲目持有，搜索可作废，现有歌词服务继续负责歌词缓存和在途合并。

外部 QQ 始终查询 QQ，外部网易云始终查询网易云，取得的是对应平台的在线歌词，不是直接复制客户端当前渲染的歌词缓存；翻译和版本匹配取决于该平台返回内容。网易云目录匹配成功后优先用客户端采样曲长取词。已有 YRC 时保留真实词时，只有 LRC 时按 [§14.7](#147-estimatewordtimingslines-durationms-deferfinaltimingfalse) 估算。QQ 保持平台逐字数据。`weSingLyricSource / weSingSmartLyricMatch` 仅属于 [WeSing 在线兜底](wesing.md#8-在线兜底wesing-online-lyricsjs)，不参与这里的选择。智能播放只决定跟随哪个播放器，智能匹配歌词只为全民 K 歌本地 QRC 不可用时选择在线歌词。

### 13.7 外部酷狗音乐

Windows 采集器识别酷狗官方客户端的媒体会话（SMTC），并优先配合同进程播放内核的原生时钟。原生读取已核对 64 位酷狗 20.1.61 的代码特征：从 `kugou.dll` 唯一管理器特征定位指针，验证进度回调和 `kgplayer.dll` 媒体信息读取指令，按 100 ns 单位读取位置与总长，换算为毫秒。仅申请 `PROCESS_VM_READ`；不执行或注入客户端代码、不读取账号凭据。模块边界、代码特征、播放标识、指针、时间或整曲范围校验失败时拒绝原生样本；缺少延迟加载的播放模块、连接失败或初次读取异常时，下次采样重新检查。未知代码特征的校验结果仍在同进程内缓存，避免每次采样重复扫描模块。读数须与采样前后稳定的当前曲目窗口标题关联，不依赖播放栏是否显示时间文字。网易云与酷狗共用时钟跟随、换曲和异步歌词作废逻辑。[酷狗采集器](../../../../src/music/kugou-client-monitor.js) · [原生读取](../../../../src/music/kugou-native-player-source.js) · [时钟采集与歌词状态](../../../../src/music/timed-client-capture.js)

迷你模式会移走主窗口的播放子控件；采集器也可通过与 SMTC 当前曲目一致的标题定位同进程的隐藏主窗口。SMTC 提供歌手时，须完整匹配「歌手 - 曲名」；部分试听会话省略歌手，此时按去除首尾空白的完整曲名后缀定位唯一窗口，并从稳定窗口标题补全歌手，不拆分曲名或歌手内部的分隔符。多个候选、已知歌手不符或播放栏明确提供冲突署名时，不采用该补全。原生时钟优先采用同曲播放栏的明确播放/暂停动作，播放栏未提供匹配状态时才沿用 SMTC，以免媒体会话状态延迟导致暂停后丢词或恢复后仍停词。窗口标题仍须在读数前后稳定，换曲期间不接受旧媒体会话与新窗口曲目的组合。

当前歌曲标识由同一个原生读取器提供。只在已核对的 20.1.61.28014 `kugou.dll` 代码指纹一致时启用歌曲记录布局：连接进程时对已读取且不超过 32 MiB 的 `.text` 计算一次 SHA-256，然后沿当前选中的队列及歌曲 ID 读取文件哈希和曲目署名，不枚举整个曲库。支持推荐/电台队列、保留的歌曲记录及「最近播放」对原歌曲的引用；树查找各最多 64 步，曲目署名最多 260 字符。读取前后复核选中项、记录及播放身份，且原生署名须与稳定窗口标题一致，才输出 `sourceTrackId`。未知构建、队列或不一致记录不提供该标识，保留独立验证的时钟与既有元数据回退。

无法读取原生时钟时，沿用 SMTC 和同进程播放栏的 Windows 辅助功能控件（MSAA）。有些布局的播放栏提供曲名、歌手、播放按钮动作和当前时间 / 总长，时间精度为整秒；另一些布局只提供进度百分比，不能据此推算精确时间。仅识别到曲名时可以显示曲目信息，取得有效的同曲时钟后才开始匹配歌词。

酷狗歌词模块优先使用客户端当前歌曲的文件哈希，直接匿名读取该歌曲的 KRC，不再通过同名目录候选决定播放的是哪首歌。为复用内置播放器结果，先按同一哈希及显示元数据读取；若返回有效候选却因歌词署名或时长不同被过滤，则仅对该客户端哈希再读一次，不让歌手别名或 60 秒试听时长推翻已确认的歌曲身份。上游确实没有候选时不会立即重复查询；候选明确带有其他哈希时始终拒绝。没有可信客户端标识时，仍按含版本标记的完整歌名、歌手和已知时长（容差 2 秒）确认唯一目录歌曲。按哈希比对歌词署名时，曲目与候选的歌名均忽略末尾音频扩展名（`.mp3/.flac/.wav/.m4a/.ogg/.ape/.wma/.kgm`，不区分大小写），避免内置曲目的文件名被误判为另一首歌；展示标题与缓存匹配键不改写。目录及内置歌词校验允许省略歌名末尾括号版本，明确不同版本、歌手或时长仍拒绝。[歌曲匹配](../../../../src/music/providers/kugou-recording.js) · [歌词读取](../../../../src/music/providers/kugou-lyrics.js)

KRC 的词时间是行起点后的相对偏移，解析为共享模型中的绝对毫秒起止时间，供连续填充与逐字点亮使用。解压后的内容最多 1 MiB。KRC 不可用时只读取同一候选的 LRC，保留行时间而不估算词时间；超限或取消不触发回退。播放中途打开、暂停和拖动均由客户端位置驱动。缺少可信歌曲标识且目录仍有歧义，或对应歌词为空时，清除歌词。完整逐字结果可在 5 分钟内复用，只有行时间的回退结果允许下次重试。

内置播放器和外部酷狗跟词使用当前工作区同一个酷狗 Provider，能复用同哈希及同元数据的在途和已完成查询。外部采集可单独取消自己发出的请求；同名歌曲的客户端哈希变化也按换曲处理，旧请求即使迟到也不能覆盖新歌歌词。

酷狗播放栏只显示进度和播放按钮时，采集器用窗口标题核对 Windows 媒体会话的「歌手 - 曲名」。吻合时使用会话中的曲名与歌手，并沿用播放栏的进度。媒体会话和播放栏提供的歌曲信息冲突时，采集器清空时钟并等待一致读数。缺少可信客户端标识时，同名曲目的明显时长变化会作废已显示和正在获取的歌词，按新时长重新确认歌曲。

酷狗采集随已授权的桌面工作区启动和停止。存在稳定曲目和有效进度时，暂停中或后台的候选也会预取歌词，以便切换来源时及时显示。已有录音哈希时直接取词。缺哈希时，按曲名和歌手先请求 400 条目录记录；总数在 401–500 之间时，按每页 20 条从第 21 页继续读取，最多补 5 页。全部目录请求共用 8 秒超时和 1.5 MiB 解压响应预算。总数变化、页面不足或总数超过 500 时拒绝匹配；无总数时只接受不足 20 条的结果。读齐后展开分组并按录音哈希去重，曲名、歌手和已知时长只匹配一个录音时，才按其哈希取词。换曲、重检或结束采集会取消在途的目录与歌词请求。

## 14. 歌词解析器(src/music/lyric-parser.js)

`lyric-parser.js` 是 QQ 音乐与网易云音乐**共用**的歌词行模型实现。导出 `parseLyricResult`、`parseLrc`、`parseWordLyric`、`findCurrentLyricLine` 及 `estimateWordTimings`([lyric-parser.js](../../../../src/music/lyric-parser.js))。

解析器在多时间戳展开、逐字行提取和四路文本组合时检查资源预算：每份结果最多 4096 行，累计文本最多 524,288 个 UTF-16 代码单元（组合结果包含正文、翻译、罗马音及词文本）。超预算抛出 `LYRIC_EXPANSION_LIMIT`（`statusCode:400`），不返回截断结果；检查在逐字估算和 HTTP 序列化之前执行。正常同行多时间戳语义不变。HTTP 层将该错误映射为 400（`code: 'LYRIC_EXPANSION_LIMIT'`）并返回统一固定错误提示；QQ 仍保留新版失败回退旧版的逻辑，双路均失败时不丢失该错误码。

### 14.1 parseLyricResult(rawLyric, rawTranslation, rawWordLyric, rawRoma)

组合四路原始文本，产出完整行数组。[实现](../../../../src/music/lyric-parser.js#L41)

可选第五参数 `wordFormat: 'krc'` 用于酷狗 KRC；省略时保留 QQ / 网易云的既有格式。

1. 解析 LRC 正文和逐字行，仅在正文来源上依原文顺序读取假名注音。
2. LRC 非空时取 LRC 作正文，只有逐字歌词时直接保留各行自带的 `words`。
3. 翻译/罗马音各经 `parseTimedText`（先 LRC 后逐字）解析，并构造各自的 `createTimedLineResolver`
4. 每行输出 `{ startMs, endMs, text, translation, roma, words[] }`：
   - `endMs` 缺失时取下一行 `startMs`。
   - `roma` = API 罗马音优先；空则取 `[kana:…]` 假名注音（§14.5）
   - LRC 行的 `words` 按 [§14.4](#144-createtimedlineresolverlines-tolerancems100) 匹配，无法确定对应行时留空。

### 14.2 parseLrc(rawText)([lyric-parser.js:113-137](../../../../src/music/lyric-parser.js#L113-L137))

| 事实         | 值                                                                                                      |
| ------------ | ------------------------------------------------------------------------------------------------------- |
| 行正则       | `/\[(\d{1,2}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g` — 支持 `[mm:ss]`、`[mm:ss.xxx]`、`[mm:ss:xxx]`           |
| 同行多时间戳 | 生成多条记录（卡拉 OK 重复行）                                                                          |
| 空文本行     | 跳过（`if (!lyricText) continue`）                                                                      |
| 分数位处理   | 3 位直接毫秒；不足 3 位 `padEnd(3,'0')`([lyric-parser.js:143-146](../../../../src/music/lyric-parser.js#L143-L146)) |
| 排序         | `startMs` 升序，同值按文本字典序                                                                        |

### 14.3 parseWordLyric(rawText)([lyric-parser.js:149-202](../../../../src/music/lyric-parser.js#L149-L202))

逐字歌词（QQ 音乐 QRC 解密产物 / 网易云 YRC）的行与词提取；可选第三参数 `format: 'krc'` 选择酷狗格式：

| 层级                 | 正则                             | 说明                        |
| -------------------- | -------------------------------- | --------------------------- |
| 行                   | `/\[(\d+),(\d+)\]([/s/S]*)/`     | `[startMs,durationMs,body]` |
| 前缀词（优先）       | `/\((\d+),(\d+),\d*\)/g` | 从时间标记末尾读取到下一个标记或行尾，保留词中文字和括号 |
| 后缀词（仅无前缀时） | `/\((\d+),(\d+)\)/g` | 截取相邻时间标记之间的正文，保留歌词括号。缺少或截断标记时只扫描一次 |
| KRC 前缀词 | `/<(\d+),(\d+),\d+>/g` | 首项是相对行起点的毫秒偏移；无词标记的 KRC 行仅保留正文和行时间，不按 QRC 后缀解析 |

每词输出 `{ startMs, endMs: startMs + max(0, durationMs), text }`。前缀和后缀格式均保留独立计时的空格及其起止时间。行正文取所有词文本拼接后的 `trim()` 结果，拼接后为空的行跳过。

### 14.4 createTimedLineResolver(lines, toleranceMs=100)

QQ 正文优先匹配起点相同的逐字行。起点不同时，正文须相同且两行互为最近邻。任一方向有两个等距起点时，该行的 `words` 留空。同一起点有多个声部时按正文区分，仍有歧义时同样留空。翻译和罗马音按时间匹配，取返回行的 `text`。未命中时翻译为空，罗马音按 [§14.1](#141-parselyricresultrawlyric-rawtranslation-rawwordlyric-rawroma) 回退到假名注音。[逐字行与时间查找](../../../../src/music/lyric-parser.js#L104-L144)

1. 过滤非有限 `startMs`，将其余行按起点升序排列，并建立 `startMs → 行` 索引。
2. 起点精确命中时返回对应行。否则二分查找最近邻，偏差不超过容差（默认 100 ms，含边界）时返回该行，超出时返回 `undefined`。

### 14.5 假名注音

QQ 主歌词的 `[kana:…]` 标签用数字分隔读音。`createKanaReader` 按原文行序为每个汉字取一个读音，将同一行的读音用空格连接。LRC 同行的多个时间戳共用这行读音，同时起唱的不同声部各自保留自己的读音。汉字范围包括基本汉字（U+4E00–9FFF）、扩展 A（U+3400–4DBF）和兼容汉字（U+F900–FAFF）。[假名解析](../../../../src/music/lyric-parser.js#L15)

### 14.6 findCurrentLyricLine(lines, currentMs)([lyric-parser.js:204-223](../../../../src/music/lyric-parser.js#L204-L223))

二分查找**最后一个 `startMs ≤ currentMs` 的行**；`lines` 为空或 `currentMs` 非数字时返回 `null`。是播放页、WeSing 采集与歌词窗口的唯一当前行定位入口。

### 14.7 estimateWordTimings(lines, durationMs, deferFinalTiming=false)

网易云 Provider 在解析后调用。已有 `words` 的行原样保留。传入 `deferFinalTiming: true` 时跳过未定长的 LRC 末句，由歌词服务在返回每个请求前按该请求的曲长调用同一函数补齐。LRC 行按 Unicode 字素切分，连续拉丁字母/数字合为词，标点和空白附到相邻字词以保留原文。每个字权重为 1，拉丁词按长度 / 3 计算且至少为 1，在行的起止时间间按权重连续分配毫秒。末句缺少结束时间时以晚于句首的曲目时长为终点，否则按每权重 300 ms 估算，限制在 1–8 秒。没有正时长或有效字词的行不生成时间。

该算法仅用于展示层估算，不分析音频内容，长间奏或拖腔处可能存在偏差；真实 YRC 不经过重分配。内置音频和外部真实采样仍各自维护播放时钟，估算只补行内 `words`。

## 15. 跨 Provider 的规范结构(Track / Playlist)

两个 Provider 的映射函数（`mapQQSong` / `mapNeteaseSong`，详情见各自文档 §8）产出**同一结构**，是歌词服务、播放器、歌单写入门面与 WS 载荷的公共契约：

| 字段                            | 说明                                                                                                                 |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `id`                            | `qq:<mid>`、`netease:<数字id>` 或 `kugou:<文件哈希>`，用于前端展示与去重 |
| `source`                        | `'qq'` / `'netease'` / `'kugou'` |
| `sourceTrackId`                 | QQ 为 mid，网易云为数字 id，酷狗为 32 位大写十六进制录音哈希 |
| `sourceMediaId`                 | QQ 音频文件 media mid,缺失回退 track mid;网易云缺省空串                                                              |
| `sourceSongId`                  | QQ 的数值 songId 用于歌词与歌单写入。酷狗有 `album_audio_id` 时将其用于音源请求。缺失时为 0。 |
| `sourceSongType`                | **仅 QQ 有意义**:上游 song type,用于付费音质 vkey 请求;缺失或非法为 0                                                |
| `sourceAlbumId`                 | 专辑 mid/id,缺失空串                                                                                                 |
| `title` / `artists[]` / `album` | 清洗后的文本;artists 由 track-contract 限 8 个                                                                       |
| `durationMs`                    | 毫秒,≥ 0(QQ 来自秒字段 ×1000)                                                                                        |
| `coverUrl`                      | 直链或构造 URL(QQ 见 [qq-provider.md](qq-provider.md) §8.4,网易云见 [netease-provider.md](netease-provider.md) §8.1) |
| `playable` / `vip`              | 平台可用性/付费标记(QQ 恒 `playable: true`)                                                                          |

Playlist 结构：`{ id, source, title, description, coverUrl, trackCount, playCount, creatorUserId, dirId?, tid? }`——`dirId` / `tid` 仅 QQ 有（写入目标与「我喜欢」识别，见 [qq-provider.md](qq-provider.md) §7.12）；推荐卡片（`mapRecommendCard`）无 `dirId` / `tid`，不可直接写入。
