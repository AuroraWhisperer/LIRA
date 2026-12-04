# 播放引擎（`playback/`）

> 涉及文件：[js/playback/index.js](../../../public/js/playback/index.js)、[js/playback/controller.js](../../../public/js/playback/controller.js)、[js/playback/core/](../../../public/js/playback/core)、[js/playback/state/](../../../public/js/playback/state)、[js/playback/provider/](../../../public/js/playback/provider)、[js/playback/queue/](../../../public/js/playback/queue)、[js/playback/services/](../../../public/js/playback/services)、[js/playback/features/](../../../public/js/playback/features)、[js/playback/operations/](../../../public/js/playback/operations)、[js/playback/ui/](../../../public/js/playback/ui)、[js/playback/content/](../../../public/js/playback/content)、[js/playback/local/](../../../public/js/playback/local)、[js/playback/cache/](../../../public/js/playback/cache)、[js/playback/config.js](../../../public/js/playback/config.js)、[js/playback/utils.js](../../../public/js/playback/utils.js)、[js/admin/app.js](../../../public/js/admin/app.js)

本文档描述播放引擎（播放助手页，`/admin#playback`）的模块结构与核心流程。音乐平台 Provider 服务端实现见 [qq-music-provider.md](../backend/music/qq-provider.md)、[netease-music-provider.md](../backend/music/netease-provider.md) 与 [api.md](../backend/api.md)；播放数据落库见 [storage.md](../backend/storage.md) §3.4；歌词上报的 WS 契约见 [ws.md](../backend/ws.md) §3；IPC 通道见 [desktop/preload.md](../desktop/preload.md)。

## 1. 入口与模块树

```
admin/app.js           显式导入并初始化播放助手，注入 UI 能力与收起播放器回调
└── playback/index.js  导出 initPlaybackAssistant / closeQueuePopup，维护单一控制器实例
    └── controller.js  编排层 createPlaybackController()：创建全部管理器/服务/功能模块并接线
```

模块树（[controller.js:5-51](../../../public/js/playback/controller.js#L5-L51)）：

| 目录 | 模块 | 职责 |
| --- | --- | --- |
| `core/` | initializer / renderer / event-handlers / queue-coordinator / action-adapters | 初始化时序、渲染与 DOM 事件；队列操作、音频清理和播放/电台协调；把控制器依赖收窄为各功能实际需要的动作适配器 |
| `state/` | manager / actions / storage | 初始状态/校验/恢复与显式状态操作；`StorageManager` 状态恢复（服务端优先 → localStorage v2 → v1 迁移） |
| `provider/` | manager | 平台选择（QQ/网易云/酷狗/WeSing）、健康检查、登录态；桌面走 IPC、Web 回退 HTTP（见 [comms.md](comms.md) §4） |
| `queue/` | manager | `QueueManager`：普通/电台/歌单三种队列、shuffle 顺序、电台自动补量 |
| `services/` | search / stream / lyric / match / import / home / wesing | 业务服务（§4） |
| `features/` | search-handler / match-handler / stream-handler / playback-controls / radio-mode / home-handler / import-handler / pending-handler / output-device | UI 操作处理器与本机音频输出，注入渲染回调与队列回调 |
| `operations/` | provider-operations / state-persistence / playlist-operations / cache-operations | 横切操作：登录登出、状态持久化、收藏/歌单、缓存清理 |
| `ui/` | index / components / playback-bar / queue-popup / drawer / fullscreen | `UIRenderer` 与各 UI 组件（DOM 渲染主控） |
| `content/` | loader | 首页/推荐/每日/电台/歌单内容加载（内存 → localStorage 缓存命中先渲染，后台刷新后回调 `homeService.applyBackgroundUpdate` 静默更新列表） |
| `local/` | manager | 本地音频文件选择、缺失文件重选与授权 URL 解析 |
| `cache/` | manager | QQ 和网易云的「我喜欢」/歌单 24h localStorage 缓存（`playbackCache:` 前缀，内存 → localStorage 两级，过期失效，登录态变化清缓存） |
| — | config.js / utils.js | 配置常量（§2）、曲目归一化与序列化、洗牌、本地判定、URL 可用性、元数据与封面渲染、背景主题选取 `pickBackgroundTheme`。`formatTime` 接受秒，`formatTimeMs` 接受毫秒，全民 K 歌歌词与诊断用后者显示 `mm:ss`，非有限值显示 `00:00` |

**依赖注入方式**：`controller.js` 是播放域的组合根，各功能模块通过 `create*(deps)` 工厂仅接收自身实际使用的字段。`queue-coordinator.js` 统一编排集合启动、清队列、音频重置及保存/播放/电台补充顺序，通过注入的音频访问、`QueueManager` 和 `state actions` 执行，不维护第二套队列或状态；`action-adapters.js` 将控制器能力裁剪为各功能所需动作。播放、渲染和电台之间的初始化顺序由具名委托函数延迟绑定，不使用可变的提前声明或通用的 `sharedDeps` 依赖包，便于直接从源码核对每个模块的依赖范围。

歌词同步委托 `syncPlaybackLyricWindow` 就近位于 `controller.js`，读取当前内部歌曲与 audio 后直接调用 `LyricService.syncWindow`；选中的平台页签及外部歌词展示状态不阻断内部候选发布，最终来源由音乐运行时仲裁。

`initPlaybackAssistant(options)` 首次创建控制器时固定 `toast`、`showError`、`readJsonResponse`（未提供时使用共享 Utils）及 `closeFullscreenPlayer` 回调，在构造子模块之前完成注入；后续初始化不替换依赖。首次提供的 `getWeSingState` 保留为 getter，每次初始化读取当前状态。`closeQueuePopup` 委托既有队列 UI 关闭逻辑，统一更新 DOM、打开状态和焦点；初始化前调用为空操作。Admin 直接导入这两个入口，不依赖全局注册表或模块加载事件。

## 2. 播放主流程

尝试切歌时先保留原曲的在途歌词请求，只有新音源被接受并提交当前曲目后才使旧歌词失效。取流失败时，原曲继续播放，其后返回的歌词仍可写入和同步。

歌词加载由独立歌词请求代次约束，并在返回时复核当前曲目和信源；切歌、清空队列、取消所属平台请求或切入全民 K 歌会使旧歌词请求失效。同曲切音质无论成功或失败都保留进行中的歌词加载，音质流解析阶段捕获的旧曲目快照也不能回写歌词。A → B → A 后旧 A 的失败或成功不能覆盖新 A 的歌词或发布空时间轴；同曲手动刷新也只接受最后一次请求。全民 K 歌偏移编辑使用独立草稿修订号，旧保存确认或失败不清除保存期间的新输入；新输入仍需后续 `change` 提交。

```
搜索/点歌匹配/歌单/电台 ──→ queueManager 入队(startCollection/insertTracksNext/appendTracks)
        │
        ▼
playbackControls.playPlaybackTrack(track, {origin})
        │
        ├─ 本地曲目：musicAPI.resolveLocalMediaUrls(filePath) → local-media:// 或 objectUrl
        └─ 在线曲目：StreamService.getTrackUrl(track)
                └─ hasUsableUrl? 直接复用 : POST /api/music/resolve-stream
                    (服务端解析直链并带 expireAt；前端在过期前 30 秒
                     STREAM_REFRESH_MARGIN_MS 强制刷新；失败重试 STREAM_MAX_RETRIES=1 次)
        │
        ▼
playbackControls → audio.load()/play()
        │
        ├─ timeupdate → renderPlaybackProgress + savePlaybackState + syncPlaybackLyricWindow
        ├─ ended → playbackNext(true)（单曲循环/下一首/列表循环回绕；电台队列自动补量）
        └─ error → streamHandler.handlePlaybackError（刷新 URL 重试，仍失败跳过）
```

关键常量（[config.js](../../../public/js/playback/config.js)）：`STREAM_REFRESH_MARGIN_MS=30s`、`STREAM_MAX_RETRIES=1`、`RADIO_REFILL_THRESHOLD=3`、`RADIO_REFILL_BATCH_SIZE=10`、`HISTORY_MAX_SIZE=50`、`DISPLAY_HISTORY_MAX_SIZE=200`。

**唯一播放实现**：[features/playback-controls.js](../../../public/js/playback/features/playback-controls.js) 处理实际播放命令；全屏歌词组件仅检查歌词时间是否处于可播放区间，并通过初始化器注入的回调提出跳转请求。播放按钮和歌词点击共用控制模块的恢复逻辑，输出设备准备期间切入全民 K 歌或换曲会使旧恢复请求失效；手动恢复仍允许在切音质或下一首解析期间继续播放当前音频。

电音助手的[内部倍速适配](../../../public/js/playback/features/audio-assistant-speed.js)由 `core/initializer.js` 绑定一次，只读取桌面会话状态。主进程确认当前采集来源属于本实例、且当前歌曲正在处理时，将保存的 0.5–2 倍速应用到现有 audio 的 `playbackRate`，保持 `preservesPitch` 开启；不重复请求音源或对实时采集再变速。原声对比、停止、工作程序退出和页面销毁恢复 1×；换曲的 `loadstart` 立即恢复并请求停止，停止完成前不接受旧运行状态重新加速新曲。`ratechange` 更新系统媒体状态并强制发布歌词状态；歌词位置仍使用歌曲时间，`playbackRate` 单独控制时钟与逐字动画的推进。

| 操作 | 行为 |
| --- | --- |
| `playPlaybackTrack` | 解析音源并以播放请求代次防止过期结果覆盖，更新当前曲目和历史后驱动音频播放 |
| `togglePlayback` | 无当前曲目时取下一首，否则在有效音源上切换播放/暂停 |
| `seekPlayback` | 接受全屏歌词的跳转请求，更新进度、歌词同步与保存；全民 K 歌被选中时拒绝操作，恢复音频前复核请求代次、曲目及音源 |
| `playbackPrevious` | 回退可用播放历史或歌单上一首；没有可用前曲时回到当前歌曲开头（详见 §5） |
| `playbackNext` | 自然播完时按单曲循环处理，遇不可播曲目则按上限依次跳过；手动下一首与失败跳过均推进队列，保留列表循环与电台自动补歌 |
| `changePlaybackQuality` | 强制解析目标档位，返回品质与请求一致时才替换当前流并保存选择，并在 `loadedmetadata` 后恢复切换前进度；若返回降级品质、空地址或解析失败，则提示目标不可用并保留原音质、原音频、进度与暂停状态。仅在请求代次仍有效时替换音频；恢复位置和暂停状态在 URL 返回后、替换 `src` 前读取，保留等待期间的播放推进和用户跳转；无当前在线曲目时可直接保存默认档位；冷启动首次播放前使用快照续播位置且切换后保持暂停 |

切歌、音质切换、清空队列与平台退出共用播放控制器维护的请求代次。队列通过内部 `invalidatePlaybackRequests` 回调使全部在途操作失效；播放页切入全民 K 歌标签也使旧请求失效并暂停本页音频，QQ、网易云、酷狗之间切换标签时保留当前播放。Provider 在成功退出后传入平台，仅取消该平台发起的播放请求，包括当前曲目尚属于另一平台的情况。另一个平台的在途请求可继续，保留音频也可继续错误恢复。流解析使用曲目副本，只有当前请求才能合并流元数据、替换音频或恢复进度，晚到的成功或失败结果不能覆盖新状态或在退出后恢复播放。

登录窗口正常结束后，同样取消该平台的在途播放请求，并通过 `forgetProviderStreams` 清除当前曲目、各播放队列、历史与展示历史中的 URL/过期时间；保留正在播放的音频、歌词及其他平台请求。下次选播重新向当前账号申请音源，不能继续复用登录前的试听 URL。登录窗口关闭不等于认证成功，通知仍以重新读取的认证状态为准。

酷狗访客在扫码前关闭窗口，且桌面确认仍为访客时，继续使用进行中的匿名点播和接歌请求。

切歌地址解析期间暂停会撤销自动播放意图。仍有效的晚到结果保留为暂停的当前歌曲，继续播放时复用该音源，后续队列顺序不变；暂停后失败的自动推进不会继续取下一首。结果返回前再次继续播放，则按最新意图播放。全屏空格键复用播放按钮，遵守相同控制与禁用状态。

本机最近播放跨平台共用 `local:recent`，恢复时兼容旧的平台前缀。每日推荐的队列来源还包含平台与有序曲目 ID。旧快照只存有已打乱的歌曲队列时，按歌曲 ID 和各曲出现次数识别同批，按所选歌曲的出现次序定位。成功解析音源后保存此次展示顺序，之后换序即可识别为新批次。点播新批次中的歌曲时，所选音源解析成功后才替换歌单和待确认项。解析失败或结果过期时，该请求保留原音频、游标、待播点歌和请求处理记录。重选当前曲目的同一次出现时保留待播顺序、插队标志和随机进度，不因最近播放或完整歌单入口重新加入已播曲目；每日推荐同样沿用此规则。选择另一位置时，手动插队和观众点歌按既有先后播放，队尾追加的曲目留在末尾。歌单来源条目按同曲出现顺序标识，插队副本使用独立编号。快照以可选曲目字段 `playlistOccurrence` 保留该编号。从同一来源的最近播放重选搜索插入的歌曲时，历史行按实际播放过的条目定位，保留待播点歌、待确认项及导入记录。旧快照缺少出现编号时，若当前游标与该历史行的曲目键和请求人匹配，则优先保留当前出现位置，避免跳回第一次插入的同曲。回退时，旧历史若只有一个匹配的队列键，可直接定位到重新编号的歌单行。若有多个匹配项，则用请求人和曲名区分，仍然相同的行按当前游标向前查找。歌单跳转与上一首在解析音源前捕获所选队列条目，在接受结果时按该条目的当前位置提交游标和剩余队列。解析期间插入下一首不会让旧下标指向其他歌曲；同曲重复条目也不会按歌曲 ID 合并。清空、替换或平台退出仍由现有请求代次使过期结果失效，不改变持久化队列格式。

错误重试通过 `createPlaybackRequestGuard` 捕获当前音频的有效代次，经 `stream-handler` 注入 `StreamService`。重试使用曲目副本、原始来源及 `requestedPlaybackQuality`，刷新后复用该品质的结果，避免先降到标准音质再重复解析。同曲重试在替换 `src` 前读取最新播放位置。元数据尚未就绪时，使用最后一次拖动或存档恢复的位置。新旧试听起点不同时按歌曲时间换算。刷新期间点击暂停，成功后保留该位置供下次继续播放，失败时停在当前曲目并保留剩余队列。入口、URL 解析回调与失败分支均复核当前播放权，已失效的旧任务不能重新播放、跳过新曲或弹出旧错误提示。全民 K 歌被选中时，保留音频也不能触发在线重试；退出该信源后，显式恢复的音频仍可正常重试。新曲仍在解析时，旧音频新触发的错误也不再具备播放权；切换失败后，为保留的原音频建立新的有效代次，允许其后续错误恢复，旧任务仍失效。手动切歌无可用 URL 时保留当前曲目、来源与音频，并沿用地址解析服务的不可播放提示。

手动选曲尚在取流时，如果原曲自然结束，播放器记住这次 `ended` 并等候选结果。选曲成功就播放所选歌曲。选曲失败且仍有播放意图时，按当前播放模式接续原曲的队列一次。

同曲音质替换仍在解析时，当前音频的自然结束保留原有连播行为，并先撤销在途音质请求；即使没有下一首，晚到的音质结果也不能重新装载已结束的歌曲。此例外仅用于自然结束，旧音源 `error` 仍不能抢占音质请求。自然结束后的连播及音频错误恢复后的自动跳歌，在 URL 解析失败或为空时继续取下一首；单曲循环的当前曲目不可播时也可推进。一次自动推进最多检查当时的剩余队列和一轮完整歌单，电台允许再检查一批补歌。普通队列按条目尝试，同一首歌独立排入两次时，前一项失败后仍可播放后一项。歌单和电台在一次推进中按曲目键去重，全部不可播时停止音频。每次异步播放尝试完成后复核请求代次，用户切歌、清空队列、切音质或退出平台后，旧推进任务不能继续取歌。

电台耗尽时，自动推进至多等待一次当前电台会话的补歌 Promise，再检查这一批曲目；后台补量和续播共用请求，不重复发起。补歌失败、超时或返回空批次后结束本次推进，不立即发起第二轮。等待结束仍须核对播放代次、队列身份及全民 K 歌选择；等待中点击播放/暂停、上一首、下一首，或清空/更换队列，会取消旧续播意图，即使已结束的 audio 此时处于暂停状态。

歌单曲目的 URL 可用、媒体却持续解码失败时，播放器刷新一次地址。刷新后仍失败的曲目在本轮跳歌中只检查一次，整轮失败就停止。后续曲目实际连续播放满 1 秒后，本轮结束。即使后续曲目中途失败，也可回到先前已恢复的歌曲。播放器按 `played` 的实际播放区间判断进展。自然播完或手动重播也可重新尝试。

播放与持久化共同读取 `PlaybackConfig` 中的历史上限，不再分别硬编码限制。

**播放历史**：播放器将 `history`/`displayHistory`（各 50/200 条上限）随 `queue-state` 快照保存；快照写入不会调用 `recordPlay` 或累加 `play_count`。独立的 `play_history` 表仅由显式 `POST /api/playback/history` 经 `playback-store.recordPlay` 写入，当前播放器没有调用该写接口（见 [storage.md](../backend/storage.md) §3.4）。

## 3. 歌词链路

| 环节 | 实现 |
| --- | --- |
| 获取 | `LyricService.loadLyrics(track)` 按音源请求 `POST /api/music/lyrics`。本地文件跳过请求，在线曲目复用平台成功返回的歌词（含空歌词）。QQ 和网易云在离线时可沿用 v7 缓存中的逐字时间，v6/v5 缓存按行显示。重试失败保留当前曲目已有的歌词，没有可用正文时才显示空歌词。使用旧缓存、普通歌词回退或临时取词失败时，下次加载同一曲目会重新取词。当前请求完成后立即刷新内置界面并发布歌词时间轴，暂停时也无需等待下一次播放进度事件。 |
| 演唱行与显示行 | 播放服务按 `startMs` 发布最后一条已开唱的原行，同毫秒取末行，首行前为 `null`。桌面时间轴按本地歌词时钟加显示偏移，全屏播放器按音频时间加试听起点，两者在已知句间空档中提前显示下一行，首行前为 `-1`。逐字高亮和点击歌词跳转仍使用演唱时间。见[共享行查找](../../../public/js/shared/lyric-line-index.js) |
| 逐字进度 | `shared/lyric-clock.js` 按 `performance.now()` 计算本地位置；`LyricWordRenderer` 使用 `LyricFrameScheduler` 调度，`LyricWordAnimator` 优先 WAAPI 逐字揭露（调度与降级规则见 §8.2 及 [overlay 性能策略](overlays.md#7-数据消费一览)） |
| **上报** | `publishBrowserState`：`POST /api/playback/lyric-state`（保留毫秒精度 + 180ms 节流 + latest-wins 队列）；每条状态兼容携带 `generation`（代次）/`sequence`，切歌/跳转/时间线变化切代次；`publishBrowserTimeline`：`POST /api/playback/lyric-timeline`（`trackKey` + 歌词引用去重，只发一次）——服务端缓存内置候选，仅实际输出来源为 `internal` 时转 WS 广播（见 [ws.md](../backend/ws.md) §3） |
| 直播歌词浏览器源 | `syncWindow` 仅通过 HTTP 发布状态与完整时间轴。`/lyrics` 经 WebSocket 接收 `lyric-state`/`lyric-timeline` 并复用管理页实时预览渲染。歌词快照和 `lyric-state` 增量都携带 `playbackRate`，桌面预览、独立歌词源和本机场景据此推算两次状态之间的歌曲位置，暂停时冻结。 |

句间空档从上一句尾字结束算到下一句起点。没有可靠的尾字时使用有效的行结束时间。下一行提前 `min(空档 × 90%, 500ms)` 进入阅读位置。同起点的合唱行共用显示时刻，连唱、重叠或只有行起点时按原起点切换。基础和全屏歌词按当前播放速率缩短过渡，给首字前留出约 50ms 静止阅读时间，余量不足一帧时直接切换。全屏播放器保留下一次换句或滚动到位的定时器，跳转、变速或实际到期时间偏移时重新安排。短停顿也能在两次 `timeupdate` 之间换行。

媒体已就绪时，进度条和全屏歌词点击都立即提交跳转目标。同次原生 `seeking`、`timeupdate` 与 `seeked` 共用一次跳转代次。连续不同目标按顺序发布，落点修正使用同代次的新序号。若状态或完整时间轴上报失败，`seeked` 给已暂停的播放器一次补发机会，时间轴恢复后重新上报当前位置。播放、暂停和变速立即提交当前代次的状态。只有存档位置时，拖动先更新进度显示与待恢复位置，媒体实际跳转后再发布歌词时钟。

歌词预览在可视区外继续接收版本、时钟和无障碍行文本，重新显示的首帧按最新状态恢复当前句、译文和逐字进度。播放栏按原有精度推进滑块和媒体会话，已用时间和总时长仅在显示值改变时写回文字。

发送端重建后，不会从 0 版本开始反复覆盖服务端状态。若 `lyric-state` 的 HTTP 响应包含 `data.nextGeneration`，说明本次发送的旧代次已被服务端拒绝；发送队列随即更新代次偏移并立即重试一次（最多一次）。该偏移会在发送时同步应用到后续排队项，保留切歌与跳转的本地顺序；已被更新的强制状态超过的旧待发项直接丢弃，避免因代次抬升而发生旧状态回灌。只有有效成功响应才记录发布成功；服务端旧包过滤仍有效，响应恢复信息不进入 WS 状态。

时间轴发布串行执行，最多保留一份最新待发时间轴。失败后下一次同步可重试。状态先排队再等待所属时间轴。切歌、更换歌词或停止发送会使旧时间轴上的待发状态失效。同一时间轴上的跳转保留提交顺序。时间轴与状态请求使用 10 秒取消期限（状态包括响应体读取），强制状态待发队列最多 64 项，超限完成最旧等待者并保留较新的状态。

状态与时间轴上报中的 `coverUrl` 由路由保留给音乐 runtime，作为 `internal` 候选的 now-playing 封面元数据；它不进入歌词状态、时间轴 DTO 或对应 HTTP 响应。

时间轴的预载预算与可选 `truncatedAtMs` 截断边界由[音乐服务 §13.2](../backend/music/services.md#132-差异)维护。收到边界的基础和高级渲染器在播放位置达到边界时使用实时 `lyric-state` 的当前句及逐字数据，跳回范围内时恢复预载列表；不增加逐帧时间轴请求或扩大载荷预算。实时回退同时跟踪翻译：正文和逐字数据相同而翻译变化或清空时也更新显示；只有播放时钟变化的样本保留现有行。`/lyrics` 的快照、增量与场景歌词数据均通过同一白名单保留边界，复用该渲染器；未预载的上下文不能提前浏览。

歌词跟随与播放页选中的音乐平台分别维护。外部歌词正在输出时，内置播放器继续上报自己的状态与时间轴，服务端将其保留为候选，切回时可立即使用；来源变化不会暂停内置音频、取消 URL 请求或阻止自动下一首。播放页显式切入全民 K 歌标签仍会暂停内置音频，并由 `LyricService.suspendWindow()` 清除旧发送队列；暂停后的状态继续作为内置候选上报。服务端统一决定唯一输出，规则见[歌词状态与时间轴](../backend/music/services.md#13-歌词状态与时间轴lyric-statejs--lyric-timelinejs)；管理页 `lyric-source-controls.js` 的「歌词跟随」控件与外部重检交互见 [app.md](app.md#6-组件与百宝箱)（其中「全民 K 歌在线歌词」选项仅作用于 WeSing 本地 QRC 不可用时的在线兜底，外部 QQ、网易云与酷狗各用本平台歌词）。

官方试听音源从片段零点计时，歌词仍使用原曲时间。`utils.getPlaybackLyricOffsetMs` 只在 `playbackTrial === true` 时取有限、非负的 `playbackTrialStartMs`：`LyricService.syncWindow` 将当前时间与可播放结束时间平移到原曲坐标，全屏歌词使用同一起点选择高亮行；点击歌词反向换算为片段时间，超出音频范围的行不触发跳转。完整音源忽略旧的试听起点。音频进度条、暂停和跳转仍使用原生片段时间。

部分酷狗试听文件保留原曲的 MP3 时长。已知试听起止时间时，播放进度、拖动、续播和歌词按酷狗返回的可播区间限制时间。播放快照同时保留这个区间的终点，重开播放器也能显示可播长度。

切音质在新 URL 返回后保存当前音频对应的原曲位置，错误恢复在重试开始时保存原曲位置；随后按新音源的试听起点换回音频位置，继续使用实际音频时长限制恢复范围；完整音源、试听音源及试听区间改变之间都适用。例如原曲第 30 秒开始的片段播至第 5 秒，换成完整音源后从第 35 秒继续。若原位置早于新的试听起点，则从新片段开头播放。

## 4. 服务层（`services/`）

点歌匹配诊断与自动导入共用 `MatchService.matchQueueItem` 和 `preferredPlatforms`。「设置 → 音乐播放 → 首选搜歌平台」可指定平台。选「自动」时，在线页面沿用当前曲目的平台，其次用所选标签，曲目或标签为酷狗时优先酷狗。全民 K 歌页面沿用最近选择的在线平台，首次用 QQ。首选酷狗时只查酷狗。QQ 与网易云互为备选，首个平台没有可自动接受的结果时查询另一平台，两边都需确认时保留最高分，同分保留先查平台。同一平台优先选择可自动接受的候选。每个平台按歌名和歌手查询最多 10 个候选，有候选时再发送候选及可选时长评分。诊断通过可选观察回调收集查询顺序、选中平台的完整评分和失败原因。

| 服务 | 职责与端点（定义见 [api.md](../backend/api.md)） |
| --- | --- |
| `search-service` | 在线搜索 `POST /api/music/search`（默认 9 条）。当前平台、去除首尾空白的关键词和数量相同的在途提交共用一次请求。只接受最新请求的结果或错误，结束后再次提交会重新搜索。 |
| `stream-service` | 播放流解析 `POST /api/music/resolve-stream`（`forceRefresh` + `quality`），含 URL 缓存、30s 刷新边距与 1 次重试；Provider 返回的实际 `quality` 回写曲目以展示权益降级 |
| `lyric-service` | 歌词加载、行定位、浏览器端 `lyric-state`/`lyric-timeline` 上报（§3） |
| `match-service` | 点歌经 `/api/music/search` 取候选、`POST /api/music/match-track` 评分。搜索顺序由导入偏好决定，见上文。需确认的相关候选进入 `pendingRequests`，查完没有匹配则跳过且可重试 |
| `import-service` | 点歌队列导入：读取 `/api/state` 的 `queue` 快照并按请求键跳过已处理条目。每批最多匹配 30 条，优先处理尚未尝试的请求，剩余名额按上次失败的先后顺序重试。每个请求键在同一批只尝试一次（状态与超时控制见 §6）。 |
| `home-service` | 首页内容 `POST /api/music/home`（推荐/每日/电台/歌单等），`ContentLoader` 提供缓存与后台刷新（命中缓存先渲染，后台更新后静默刷新列表） |
| `wesing-service` | 全民 K 歌适配层：`/api/music/wesing/*`（`active`/`refresh`/`configure`/`offset`/`diagnose`/`diagnose/export`）+ WS `wesing-state` 实时状态 + `LyricWordRenderer` 逐字现场；`wesing-diagnostics` 管理「重新检测」左侧的「播放诊断」、20 秒采样结果面板及手动保存 JSON 至日志目录（英文用途和本机时间命名，成功显示路径），复用当前采集器，收起后晚到结果不重开面板（详见 [backend/music/wesing.md](../backend/music/wesing.md)）；源切换用 `activationQueue` 串行化，避免后端状态错乱 |

首页请求在开始时固定平台、`action`、歌单 ID 和缓存键。`HomeService` 的请求代次决定页面是否接受结果，`ContentLoader` 按缓存键记录当前任务，只有该任务可以写入缓存：切换分类、最近历史、音源或返回历史后，旧成功和旧失败均不能覆盖新页面。后台刷新使用局部结果，不把页面状态当临时工作区；同一平台和账号内重开「我喜欢」、创建或收藏的歌单、歌单详情时，冷读与后台刷新都可复用该键正在执行的任务。显式刷新建立新任务，账号失效或同键任务被替换后，旧任务在已发出的页返回时停止翻页。可缓存 `action` 只由 `ContentLoader` 的 `CACHEABLE_ACTIONS` 定义，`HomeService` 复用该集合。可修改的歌单详情不再使用服务端第二份内容缓存，后台更新和强制刷新直接读取 Provider 当前结果，空歌单也更新播放器缓存。

`HomeHandler` 在平台登录检查之前处理 `recent`，通过 `HomeService.loadLocalRecentHistory` 读取本机播放历史；三个在线平台均可在未登录时打开此抽屉，其他在线入口仍使用原有登录条件。历史的单曲播放、入队和批量操作只对在线曲目调用在线规范化，本地曲目保留 `filePath`、`fileName` 和当前会话的 `objectUrl`。恢复后的历史缺少 `objectUrl` 时，播放前由 `ensureLocalTrackPlayable` 沿用桌面授权 IPC 解析路径；文件不可用时仍提示重新选择，不转为在线歌曲。

三个在线平台的「我喜欢」均按 `nextOffset` 推进原始页，末页为 `null`。每次加载的分页共用一个 `loadingSession`，供服务端复用本次歌单定位（见 [services.md](../backend/music/services.md)）。登录或退出使平台代次失效后，已发出的分页返回即停止后续分页；QQ 和网易云在普通页面导航后仍允许同账号后台加载完成并写缓存。

酷狗「为你推荐」换批最多到第 50 页，即使该页有内容，下次换批也从第 1 页重新读取。网易云推荐遇到短页也回到首页。私人电台使用自己的换批接口。

酷狗「每日推荐」在上游返回的当天完整列表内分页，末页之后回到第一页；前端页码达到接口上限 50 时，下次换批也从第 1 页重新读取。列表不足一页时，换批仍显示当前列表并保留「换一批」「播放全部」操作。已有歌曲时，换批暂时失败或返回空页会单独提示并保留上次列表及操作，允许再次换批；首次读取为空仍显示空态，明确拒绝授权或检测到换号仍清除旧内容。

平台切换的认证请求与健康检查并行，认证结果先独立更新。首次打开在线收藏等内容只等待当前平台的认证，不等待健康检查，也不使用上个平台的登录结果；等待期间关闭抽屉或改选内容会取消该次打开意图。

酷狗抽屉打开或返回歌单时重新读取当前账号的数据。云目录未接受网页会话时，「我喜欢」和「我的歌单」可以显示同一账号公开的歌单，数量旁标注「酷狗公开主页」。接口明确拒绝本次读取或检测到换号时，抽屉清除旧列表并显示原因。

酷狗旧网页会话显示「网页已登录」，同时提供「授权云歌单」按钮，沿用受保护的 `music:login` 进入客户端扫码授权。主进程返回 `authKind: client` 后显示「已登录」，隐藏授权按钮。关闭或取消扫码窗口后重新核对账号状态，不显示登录成功提示。授权成功会清除该平台的旧目录与取流缓存，当前已开始播放的音频继续播放。

歌曲菜单的删除能力由 `HomeService.getPlaylistRemovalTarget` 提供给渲染器，操作入口复用同一校验。QQ 歌单详情缺少有效正整数 `dirId` 时只读，不显示删除项；QQ「我喜欢」及具有目录 ID 的歌单仍使用现有删除流程。

歌单删除以 Provider 写入回执为准。网易云「我喜欢」的回执给出实体 `playlistId`。从数字 ID 歌单删除时，播放器按回执的 `isLikedPlaylist` 核对喜爱入口。确认同一歌单后，两个入口的缓存和在途读取一同失效。仍在查看或正在打开同一歌单时，播放器从当前入口重读一次。读失败会单独提示，并显示上次可见列表中仍保留的曲目。已关闭的抽屉保持关闭，其他歌单沿用自己的读取。

内容抽屉的导航历史由 `HomeService` 唯一维护，渲染器将 `canGoBack()` 传给抽屉组件以显示返回入口；`HomeHandler` 打开顶层分类时清空旧导航历史，返回时恢复上一层，无上一层则关闭抽屉。抽屉在初始及关闭状态设置 `inert`，打开时恢复键盘操作；关闭时若焦点仍在抽屉内或因遮罩点击回到页面主体，则返回仍有效的原触发控件。歌曲「更多」菜单的外部点击监听与延迟绑定定时器由 `HomeHandler` 单一管理；按钮、Escape、Tab、返回、替换或关闭所属抽屉都会释放本次监听，保留正常焦点与 ARIA 行为。

七个首页快捷入口中的曲目列表共用 `renderHomeTrackRow`，本机播放历史也复用此组件；三点触发按钮及菜单项统一由 [ui/track-menu.js](../../../public/js/playback/ui/track-menu.js) 的 `renderTrackMenu` 渲染。按内容保留电台、添加到歌单和删除的适用范围；本地歌曲不提供线上歌单操作。触发按钮带边框，菜单按文字内容及内边距确定宽度，各操作居中并由分隔线区分。菜单依据抽屉内可用空间向下或向上展开，聚焦首项时不滚动列表。抽屉标题与数量同行，列表只保留常规内边距；抽屉按当前播放器底栏高度确定可用高度，批量操作由独立底栏承载。

七个快捷入口都有常显细边框和固定宽度的图标列。QQ 音乐使用绿色 `#31c27c`，网易云音乐使用红色 `#ec4141`，酷狗使用蓝色 `#147ad6` 并复用现有的线框图标。QQ 和网易云的推荐、电台或心动、喜欢、最近播放沿用各自客户端的图形。「每日推荐」在 QQ 音乐使用 LIRA 绘制的线框日历，在网易云音乐使用客户端原生日历，两者均由 [core/event-handlers.js](../../../public/js/playback/core/event-handlers.js) 写入本机当天日期，并在本地零点后更新。三个平台共用 LIRA 的歌单图标，以带音符的列表表示「我的歌单」，带书签的列表表示「收藏歌单」。图标随客户端本地打包，轮廓见 [home-icons.svg](../../../public/img/playback/home-icons.svg)，来源与适配记录见 [home-icons.sources.json](../../../public/img/playback/home-icons.sources.json)。

`CacheManager` 内存层最多保留 64 项，按序列化字符串的 UTF-16 长度估算总预算上限为 8 MiB（并非 V8 实际堆内存上限保证）。读取提升最近使用顺序，写入或回填时回收超过默认 24 小时的内存条目，按最近使用顺序淘汰至预算内。超大单项跳过缓存而不截断歌单数据。持久层仅管理 `playbackCache:v2:` 前缀：构造及写入时清理过期项，最多 64 项、合计 2 MiB（键和值的 UTF-16 估算），超预算按缓存时间回收。修剪后只为预算内的记录保留原文和时间戳。下次修剪逐键核对当前存储值，原文相同就复用时间戳，新增或改写的记录重新解码。配额失败只回收自身缓存并重试一次，不清除其他同源偏好或草稿。QQ 的系统收藏使用独立缓存键 `playbackCache:v2:qq:liked:201`，首次打开时重新向系统目录取数。普通歌单和网易云收藏沿用原缓存。登录或退出还会使对应平台未完成内容请求失去缓存写入权，防止旧账号响应重新填回缓存。

## 5. 队列、电台与歌单

`state/actions.js` 是当前曲目、历史、播放偏好和待确认请求的写入入口；状态恢复时原地复用原状态对象引用，同步变更完成后通过 `commit()` 依次触发保存与渲染。异步流解析和请求代次仍由 `playback-controls` 管理，只在接受结果后提交状态。`queue/manager.js` 独占队列转换、歌单游标和随机顺序；`core/queue-coordinator.js` 编排音频清理、队列操作和后续播放，不再经过单独的 `queue-operations` 转发层。原先未使用的 `StateManager` 订阅包装已移除，初始状态、规范化及校验仍在 `state/manager.js`。

- **三种队列形态**：`normalQueue`（点歌队列/歌单播放）、`radioQueue`（电台）、`normalQueueTracks`（歌单全量，`playlistIndex` 游标）；`queueType` ∈ `queue`/`playlist`/`radio`。待确认请求由 `pendingRequests` 保存，旧 `requestedQueue` 仅兼容读取。`insertTracksNext` 在 `playlist` 模式从 `playlistIndex+1` 处插入，保留当前曲目、音频和游标；`removeTrack` 同步从全量列表剔除；`clearQueue` 复位全部队列与 shuffle 游标。待确认通知的「下一首播放」使用同一插入操作，空闲时等用户按播放开始。
- **播放模式**：UI 经 `getNextMode()` 在 `sequence`/`shuffle`/`repeat-one` 间轮换；服务端快照和本地 v2/v1 恢复均接受 `repeat-one`，旧值 `single` 归一化为 `repeat-one`，保留旧值 `loop` 的兼容接纳。shuffle 用 `shuffleOrder` 曲目键数组 + `shuffleCursor` 游标（`rebuildShuffleOrder` Fisher–Yates，游标越界回退顺序取队首）。普通曲目沿用 ID，导入请求使用 `request:<songRequestKey>`，区分同曲的不同请求。歌单游标按实际取出曲目对齐；相邻曲目键相同时保留顺序位置，避免切回顺序播放后仍高亮随机播放时的位置。明确插入下一首时，活动队列条目标记 `playNext`，快照保留该标记；重新打乱队列后仍先取出这批条目，取出时移除标记，歌单全量副本不保留临时优先级。
- 从搜索结果点「播放」时，接受音源后才把歌曲插入当前歌单并移动游标。若正在听电台，同样等到接受音源后才切换到「历史播放」歌单。
- **电台补量**：`features/radio-mode.js` 在电台队列不足 3 首时按 10 首一批调用 `POST /api/music/home`（`action=radio`）。响应入队时过滤当前曲目、已出队且仍在取流的电台曲目、最近 30 首历史与队列内重复（请求归 `radio-mode`，去重入队和实际新增数量归 `QueueManager.refillRadioQueue`）。平台由当前电台的 `queueSourceKey` 固定；旧快照缺少来源时优先从当前曲目或电台曲目推断，浏览平台标签不改变补歌平台。每次建立电台的队列数组引用自带独立请求锁和失败通知状态；旧响应在入队前校验引用身份，同平台重开也会使旧请求失效，新电台补量不等待旧请求。
- **收藏/歌单**：`playlist-operations.js` 通过 `/api/music/playlists/tracks/add|remove` 修改音乐 Provider 歌单，通过 `/api/music/home` 读取歌单；不调用本地 `/api/playback/favorites`。QQ 和网易云的收藏/歌单展示数据经 `CacheManager` 缓存 24 小时。酷狗每次打开时从当前工作区的账号读取，避免过期账号的私人歌单继续显示。
- **缓存清理**由 `cache-operations.js` 在用户确认后调用 `POST /api/music/cache/clear`。

电台使用 `radioOffset` 记录已读取的上游位置，与剩余队列长度独立。首页首次读取或刷新后开始电台，位置按 Provider 实际请求窗口计算：页码限制在 1–50，每页 50 首；返回不足 50 首也不以返回数量缩小窗口。网易云补量按 10 首窗口计算页码并跳过已读前缀，页码超过 50 后环回；QQ 补量使用 `page: 2`，使 Provider 的 `firstplay` 保持 0，继续获取新歌，不裁剪返回前缀。非空有效响应推进读取窗口，即使全是重复曲目；失败、空响应和旧会话响应不推进。只有实际入队新增曲目才清除失败状态并提示恢复。

电台会话保存正在进行的补歌 Promise，完成后释放；请求与响应体读取共用 30 秒取消期限，避免耗尽后的自动推进无限等待。未补到新歌时不立即循环请求，沿用后续播完触发补量。

歌单的「上一首」由 `QueueManager.getPreviousPlaylistIndex` 定位：顺序及单曲循环模式按列表回退，首曲环绕到末曲；随机模式优先使用实际播放历史，无历史时按列表回退。手动上一首不再按已播放 5 秒区分切歌与重置进度。`playback-controls` 接受有效音源后才读取并回退历史，并通过 `jumpToPlaylistTrack` 同步游标、后续队列和随机顺序；失败或过期请求不提交回退状态。普通队列和电台仍回退实际历史，无历史但有当前歌曲时回到本曲开头。歌单高亮核对当前曲目键，游标不匹配时查找实际歌曲；同键重复条目优先保留匹配的游标位置。已播放条目保持正常显示，不作灰显。

手动点击歌单中的曲目也由 `playback-controls` 接受有效音源后提交目标游标、后续队列和随机顺序。音源解析失败时保留原歌曲和队列；等待解析期间不提前截断队列，被后一次播放取代的请求不再提交跳转状态。

手动点击待播队列同样先取流，成功后才按所选条目的当前引用位置消费队列并清除 `playNext`。失败保留导入请求、优先级和去重记录，可直接重试。上一首无可回退条目时同时清零音频与 `restoredTime`，刷新进度并保存，冷启动首播也从头开始；按歌单顺序回退或无历史环绕属于新的一次播放，会更新最近播放。

## 6. 状态持久化(play_queue_state)

播放页通过 `createStatePersistence` 保存带版本的队列快照；服务端去重、拒绝及重启语义见 [API 合同](../backend/api.md) §5 和 [存储合同](../backend/storage.md) §3.4，本地备份策略参见[播放控制器](../../../public/js/playback/controller.js)与[本地备份策略](../../../specs/plans/open-items.md#b10-播放状态的本地备份策略)。

| 通道 | 触发点 | 说明 |
| --- | --- | --- |
| HTTP `POST /api/playback/queue-state` | 常规保存（静默 1500ms 或本轮满 10 秒）、卸载 `sendBeacon`（带 token）、关机前 `keepalive` fetch | 服务端写 `musicDb.play_queue_state`（`client_id` 主键，见 [storage.md](../backend/storage.md) §3.4） |
| IPC `musicAPI.savePlaybackState` | 卸载时与 HTTP 同发；关机刷新优先 IPC、失败回退 HTTP，两路失败交由主进程等待超时 | 通道见 [desktop/preload.md](../desktop/preload.md)；Electron 关机钩子 `onPrepareShutdown → flushPlaybackStateForShutdown → confirmShutdownFlush`（[initializer.js:117-129](../../../public/js/playback/core/initializer.js#L117-L129)） |
| localStorage `playbackState:v2` | 读取旧数据；v1 迁移时写入 v2，当前未接入常规保存 | 兼容 v1（`songAssistantPlaybackState:v1`）与旧 v2 数据，不作为持续更新的本地备份 |

**写入调度与并发保护**（`state-persistence.js`）：

- **代次初始化与节流**：在执行任何 `await` 之前读取管理页 HTML 的启动代次，并为本次实例分配页内 `senderGeneration`。每次变更通知仅标记待保存并递增 `sequence`，真正发送（1500ms 防抖到期、本轮首次变更后满 10 秒保底定时器到期，或显式 `flush`）时才捕获最新完整快照，并取消本轮剩余计时器。独立调用必须传入 `deps.snapshotWriter`，缺少启动信息时明确提示用户刷新页面。
- **在途快照复用与卸载双通道**：普通 HTTP 请求完成前保留当前最新在途快照；若此时当前曲目为空且没有新一轮待保存修改，卸载或关机显式刷新仍可直接重发这份快照，无需等待原 HTTP 请求结束。定时 HTTP 与卸载 IPC/`sendBeacon`（或 `keepalive`）携带相同 `snapshotVersion`；卸载时双通道同时即发、不等待网络响应，正常桌面关机则优先等待 IPC，失败时改用 `keepalive` HTTP。
- **确认条件、重试与防旧写回**：需要等待结果的 HTTP 保存须同时满足 HTTP 成功、`ok: true` 与 `data.saved: true`；关机 IPC 须返回 `saved: true`。常规保存遇请求异常或 HTTP 5xx 时，按 1.5、3、6 秒间隔重试同一版本（最多 3 次）：首次失败提示「播放队列和进度还没保存成功，先别关闭 LIRA。」，恢复后提示「播放队列和进度已保存。」；重试耗尽或非 `stale-snapshot` 业务拒绝时仍保留当前最新待存快照，新编辑覆盖待重试版本，旧请求结束只能清理自身在途引用。收到 `stale-snapshot` 则丢弃该版本；旧序号的晚到结果不得覆盖较新已完成结果，旧发送端也不自动抬升代次夺回写入权。

**恢复顺序与启动保护**：`StorageManager.restoreState()` 优先请求 `GET /api/playback/queue-state?clientId=default`，再依次回退 localStorage v2 与 v1 迁移（只在迁移 v1 时写入 v2，见 [state/storage.js](../../../public/js/playback/state/storage.js)）。HTTP/IPC 快照保存音频的 `currentTime`，恢复时归一到 `restoredTime`；仅 `StorageManager._doSave` 的 localStorage 写入将 `restoredTime` 置为 0，不影响服务端快照记录播放位置。恢复的本地曲目经 `restoreLocalFileUrls()` 调用 `musicAPI.resolveLocalMediaUrls(paths)` 批量解析为 `local-media://` URL，失败则标记 `fileMissing`。

恢复的曲目有缓存时长时，可在媒体载入前拖动进度条。滑块和快照使用最后一次拖动的位置，首次播放时按实际媒体时长裁剪。等待播放地址或元数据期间继续拖动也以最后一次输入为准。

HTTP/IPC 曲目快照对已解析音源同时保存 `playbackTrial` 和 `playbackTrialStartMs`。恢复取流时先用旧试听起点把快照秒数换为原曲位置，再减去新试听起点，并按新音频时长限制范围；完整音源起点为零。旧快照未记录试听标志时保持原有片段秒数语义，未重新取流就再次保存也保留该缺省状态，无法从缺失的信息推断其原曲位置。

- 服务端明确返回 `ok: true` 且 `data.payload: null` 表示 SQLite 确认无存档，此时读到的旧本地副本会进入常规保存（即使仅有待播歌曲也可在关机时完成迁移）。
- 启动读取失败、响应格式异常或存档校验失败时，展示可用本地副本或初始状态，并记录当前曲目与各队列的成员顺序：若仅调音量、拖动进度、切换播放模式或收到媒体通知，仅本次会话生效，不覆写 SQLite 原存档；入队、移除或切歌实际改变队列或当前曲目后，才保存编辑后的完整快照。启动时成功读取 SQLite 的会话照常保存音量、进度和模式。

**清空与曲目/扩展字段**：

- **全清空撤销**：设置中的「清空歌库及使用记录」成功后清理播放内容缓存及旧 localStorage v1/v2 状态，再重载页面、停止当前音频并领取新的启动 writer。部分提交按 `musicDb` 的结果决定是否清理本机播放数据；若音乐缓存或本机状态清理失败，管理页分别提示数据库结果与本机失败项并留在当前页供核对。服务端全清空保留并推进 writer 撤销元数据，清空前晚到的 HTTP、IPC 和卸载保存均不能复活旧队列。
- **电台与音源字段**：电台读取位置 `radioOffset` 随快照及 localStorage 保存，重启后继续读取后续窗口（旧快照缺失时归零）；开始新电台、清空队列或开始其他集合时归零。QQ 曲目持久化保留 `sourceMediaId`、`sourceSongId`、`sourceSongType`（最后一项必须跨重启送回 Provider，否则 HAR 中 `songtype: 1` 的付费歌曲会被错误降为类型 `0`）。快照保存 `importPlatform`（`auto/qq/netease/kugou`）与 `lastOnlineSource`。旧快照或无效偏好回到自动，最近在线平台从已选在线页恢复，全民 K 歌缺少记录时用 QQ。设置页和播放栏共用 `qualityPreferences` 及换流逻辑。调整当前内部曲目的音质会保留进度，调整其他平台或在全民 K 歌中设置时仅更新该平台偏好。`qualityPreferences` 按 Provider 保存：QQ 为 `standard/high/lossless/premium/immersive`，网易云为 `standard/higher/exhigh/lossless/hires`，酷狗为 `standard`（QQ 臻品/全景声代理边界见 [qq-provider.md](../backend/music/qq-provider.md) §7.2）。
- **点歌导入状态与超时**：点歌导入记录 `importedSongRequestKeys`，曲目与待确认条目均保留 `songRequestKey` 与点歌人；请求键由现有点歌项 `id` 与 `created_at` 组成，避免清理数据后数字 ID 复用误判。实际播放历史以 `getQueueTrackKey()` 区分同曲不同请求，重试同一请求不重复入历史，最近播放展示仍按歌曲去重。记录随现有快照和 localStorage v1/v2 恢复（旧快照缺省为空，不按歌名推测归属）；成功读取点歌队列后只保留仍活跃请求的记录，已播放、忽略或移除的请求在点歌队列仍活跃期间不再重复导入；匹配失败不写处理记录，可重试；仅产生待确认项的导入也会保存快照。
- **导入并发与按钮控制**：`import-handler` 维护导入代次，清空播放队列或开始新歌单/电台集合时使在途导入失效；`import-service` 在读取快照后、每项匹配后及写入待确认前复核，`import-handler` 在最终插队、提交处理键和通知前复核，被取消的未完成导入不重新填回队列。待确认项发布时由 `state/actions.addPending` 同步记录请求键，即使整批未完成就清空，已发布待确认项的处理键仍随快照保留。点歌队列旁「导入播放器」与播放弹窗「导入点歌」共用同一入口，导入期间同步禁用并显示「导入中…」与 `aria-busy`。全民 K 歌可打开内置播放队列、导入和确认点歌，曲目播放仍交给全民 K 歌客户端；读取点歌队列超时 10 秒，各平台搜索与匹配共用 30 秒超时（含响应体读取），切换在线平台不解除在途锁，空队列只提示一次。播放弹窗在仅有 `pendingRequests` 时仍显示待确认区，两处待确认操作统一为「下一首播放 / 跳过」，播放器不自动完成点歌队列。有可清理内容时清空队列需先确认，确认后立即解除导入按钮的占用。清空保留最近播放抽屉（`displayHistory`）、点歌队列及请求处理键；内容抽屉从选中歌曲开始播放整个列表时会提示替换当前播放队列。

## 7. 本地文件与桌面集成

- QQ 音乐、网易云音乐和酷狗音乐共用七张快捷卡、在线搜索、账号控件与内置播放器。桌面主进程管理当前工作区的音乐登录会话，本地音乐 Provider 按平台处理搜索、歌单和音源。「LIRA 本机最近播放」从 `displayHistory` 打开同一抽屉，重放时使用每首歌的原平台。

- 本地文件选择使用桌面 `musicAPI.selectLocalFiles()`。播放历史抽屉通过 `HomeService.loadLocalRecentHistory()` 读取播放记录。桌面桥另提供 `getRecentLocalFiles()` 查询仍获授权的文件。
- 播放：`local-media://media/<base64url-encoded-path>` 协议由 Electron 主进程注册与鉴权（`local-media-access.json` 允许清单，见 [desktop/main.md](../desktop/main.md)）；恢复的 `objectUrl` 仅会话内有效，重启后需重新解析。当前本地文件读取失败时，队列和历史中的同地址失效，下次主动重播可重选文件。
- 桌面检测：统一约定检测 `window.musicAPI` 是否存在及其方法是否为 `function`；本地文件选择与路径恢复需要桌面桥。主播桌面的悬浮歌词通过[专用桌面桥](../desktop/preload.md)接收同一份歌词状态与时间轴。直播歌词的独立页面是浏览器来源 `/lyrics`，其入口和权限见 [歌词展示参考](overlays.md#6-直播歌词页lyrics)。

悬浮窗按时间轴代次合并实时逐字时间与译文。阿拉伯文等需要连写的文字、组合音标及分解韩文沿用基础歌词的整行渲染，保留字形连接。

## 8. UI 与事件

清空搜索、切换音源或当前平台开始登录或退出时，播放器清除搜索结果并使在途提交失效。账号操作期间再次搜索，播放器会等该平台的登录或退出请求结束，再用当时的账号执行最后一次有效提交。普通播放状态刷新沿用当前搜索结果。队列弹窗关闭时暂缓列表渲染，打开时读取最新状态；可见时比较实际展示字段，也能识别数组或曲目的原地修改。完整歌单仅切换播放位置时更新前后两首的行，重复曲目按当前歌单位置标记。这时仍在队列中的失败封面也会重试一次。歌单抽屉的「更多操作」直接收起上次打开的菜单，再聚焦新菜单。

队列空态复用 `lira-content-state` 的标题与说明层级；队列和播放抽屉的遮罩、表面及阴影跟随客户端主题，保留各自遮罩强度与交互。播放器外观的带单位数值框复用 `lira-number-field`，原输入范围和保存流程不变。公共样式归[共享控件](pages.md#5-css-清单)。

音质菜单仅在所属音源或该音源的偏好音质变化时重建选项；暂停、后台状态等无关更新保留按钮节点、焦点和点击目标。手动切换等待解析时保留原选中项。播放条的音质标签仍独立反映实际音源品质，包括普通播放时服务端降级返回的实际档位。

全民 K 歌的进度、歌词推送由其专属面板更新，不触发整个播放器重绘。只有平台检测、支持情况、缓存就绪、健康状态或提示消息变化时才通知编排层；当前选中全民 K 歌时从已接收的状态同步平台信息，不额外请求音质或播放地址，也不刷新 QQ／网易云播放器。

全屏播放器在音频更新时复用相同标题、歌手、缺省封面与空歌词节点；封面按 URL 更新，加载失败后保留无封面状态，不随进度更新反复请求同一 URL，URL 改变后重新加载。当前歌词索引不变时跳过整表高亮遍历，重建歌词后重新应用高亮；翻译/罗马音切换后立即按音频当前位置与歌词偏移恢复高亮和跟随定位，暂停时同样生效，手动浏览期间仍不强制滚动。歌词获取沿既有状态入口替换行数组，播放器按数组引用检测新版歌词：即使歌曲 ID 与行数未变，关闭期间重新获取歌词后再打开也更新文字和点击跳转时间；相同行数组的重复渲染继续复用节点，不逐帧序列化歌词。时间更新、跳转、手动浏览、滚动和唱片动画保持原节奏。

- `ui/index.js` `UIRenderer` 渲染整页；`ui/playback-bar.js` 负责底部控制栏（进度、播放暂停、上下首、音量、模式、队列弹出、歌词）；[ui/fullscreen.js](../../../public/js/playback/ui/fullscreen.js) 负责全屏播放器内容渲染（歌曲、封面、歌词跟随与唱片动画，封面背景按 `pickBackgroundTheme` 30 套轮换）；`ui/drawer.js` 负责首页抽屉（歌单内页与返回栈）；`ui/queue-popup.js` 负责队列弹出窗（收起播放器时联动关闭）。
- **音质菜单**：`ui/playback-bar.js` 对 QQ 显示标准（128kbps）/ HQ（最高 320kbps）/ SQ（FLAC）/ 臻品（Q0 本地解密）/ 全景声（O8 本地解密），对网易云显示五档；选项沿用共享单选样式（`.lira-select-panel` + `.lira-select-option`），当前档位以选中竖条与底色表示，不显示对勾。切换校验、降级回退与代次保护见 §2 `changePlaybackQuality`；QQ 臻品/全景声的代理边界见 [qq-provider.md](../backend/music/qq-provider.md) §7.2。
- **工作区集成**：dock 默认收起、全屏开关、ESC/空格快捷键与联动关闭弹窗由 [admin/player-workspace.js](../../../public/js/admin/player-workspace.js) 的 `PlayerWorkspace` 统一管理（见 [app.md](app.md#2-公共框架shared)）。全屏从关闭切到打开时，播放器立即按当前曲目和音频位置重绘一次。暂停期间换曲后，重开即可看到新曲的高亮行，点击歌词也使用新行的时间。
- `core/event-handlers.js` 绑定播放页 DOM 事件（搜索框、队列操作、抽屉、全屏按钮、媒体会话按键），控制器显式注入其所需回调；`core/renderer.js` 输出渲染函数（进度/全屏/待确认弹窗/搜索结果/首页结果/匹配结果）供控制器组合。
- 播放器状态变化统一走 `onStateChange → renderPlayback() + savePlaybackState()`；系统媒体传输控件（MediaSession）由 `updatePlaybackMediaSession(togglePlayback, playbackPrevious, playbackNext)` 更新（[controller.js](../../../public/js/playback/controller.js) 的 `updatePlaybackMediaSession`）。
- `loadedmetadata` 回写 `durationMs`，`timeupdate` 推进进度条并调度保存。`play`/`pause` 同步 MediaSession 与歌词窗口。`seeking`/`seeked` 按 §3 协调跳转目标。`ended` 触发 `playbackNext(true)`，`error` 走流刷新重试。`pagehide` 时执行 `flushPlaybackStateOnUnload`（sendBeacon/IPC 双通道，见 §6）。[音频事件入口](../../../public/js/playback/core/initializer.js)

### 8.1 大播放器外观

全屏歌词按已排序时间轴二分定位当前行。重建歌词时保存行节点，进度更新只切换旧/新活动行；换曲、空歌词和译文切换重建时刷新节点缓存，手动浏览及原有跟随逻辑不变。翻译/罗马音是否存在按歌词数组引用复用，进度更新不重复扫描整首歌词；同曲替换歌词或切换到空歌词时重新判断，模式按钮的激活状态仍随操作更新。

**顶部切换条与动效**：

- 「播放」页顶部使用单行分组切换条：左侧「音乐播放」选中时展开 QQ 音乐、网易云音乐、全民 K 歌和酷狗音乐四个平台，右侧为「播放器外观」；进入外观后左侧显示「音乐播放」，同一组平台文字移至标题下方，以「·」分隔；返回音乐播放时文字平滑展开为四个选项。
- 切换条宽度取容器的 50%，通常为 560–640px，容器更窄时随容器收缩。左侧四个平台按钮等宽，空间不足时右侧操作作为整组换行并靠右对齐。QQ / 网易云 / 酷狗账号区未登录时显示「登录」，检测到登录后显示「已登录」（酷狗显示「网页已登录」）和「退出登录」；「检查连接」「清理缓存」直接显示在顶部操作栏（不再使用「更多」浮层或常驻连接状态提示），最近检查信息保留在「检查连接」按钮的悬停提示中，点击可查看详细结果。页面顶部留白与操作栏下方到快捷入口的间距均为 8px。
- 平台按钮使用 13px 控件字号，外观页「音乐播放」下方的四个平台名使用 10px 说明字号，保持原有字重与颜色，不缩放字形；选中反馈由背景滑块承担，按下当前平台也不叠加按钮底色。音乐分组与「播放器外观」按 3:1 分配宽度，工作区选中底板由 `.playback-navigation::before` 在两栏间以 260ms 快起慢落跨列滑移伸缩并衔接阴影；切换工作区时，退出内容层先在 90–100ms 内淡出并轻微位移，进入内容层错峰延后淡入并轻滑归位。平台滑块使用 220ms 快起慢落过渡，未选中平台文字与图标保持轻度退让并在悬停/选中时平滑点亮；减弱动态效果时取消全部过渡。
- `core/event-handlers.js` 管理分组显隐与焦点：键盘切回音乐播放时将焦点移至当前平台标签，鼠标点击不强行聚焦以免误触焦点框；平台标签的方向键和 Home/End 只移动焦点，按 Enter/Space 或点击才激活平台，Tab 可到达外观按钮。平台滑块由 `header.css` 跟随既有 `.source-tab.active` 状态，支持减弱动态效果；选中平台复用播放状态中的 `selectedSource` 保存与恢复，首次默认 `qq`，切换外观不修改平台。
- 两个工作区共用同一列。收起的面板保留宽度，高度为零，`inert` 阻止交互；启动遮罩结束后会静默完成一次唱片机底图解码与离屏光栅化预热，静态外观缩略图与收起态面板不保留常驻合成层并暂停预览动效。

**设置页分组与三种布局**：

- 外观片段为 `public/pages/admin/playback/appearance.html`，`ui/appearance.js` 由 `FullscreenPlayer.init` 初始化一次，负责设置规范化、本机保存、控件和示例预览；`css/playback/appearance.css` 负责设置页与样式变体，字体声明复用 `css/shared/display-fonts.css`。
- 设置区由 `FormsService.initTabs` 管理「样式 / 配色 / 歌曲 / 歌词」标签及键盘导航；整页采用一体化双栏工作台（左栏检查器 + 右栏画廊展台，窄窗口 `≤860px` 改为上预览下设置）。左栏顶部使用下划线分类标签，中部按分组独立滚动并在底部固定低干扰的恢复操作栏：样式按播放器布局、封面外观（2×2 橱窗网格、缩放滑块与旋转开关）、文字对齐分段键分组；配色按背景与文字分段键及取色器分组；歌曲区分字体与字号；歌词区分文字、行间排版与折叠的更多设置（含字重分段键）。
- 样式通过示意图单选经典（左封面、右歌曲与歌词）、黑胶（上封面、下歌曲与歌词）或歌词（只显示歌词）布局。经典和黑胶共用默认唱片机、黑胶唱片、专辑封面和唱臂黑胶四种外观缩略图；歌词布局收起封面控件并保留外观偏好。
- 经典布局的歌曲信息位于右侧，与歌词正文同一条起始线；黑胶布局以封面、歌名、歌手和当前一行歌词共用中轴，封面与下方文字间保留留白，文字区域按内容高度排列。黑胶布局固定居中，设置页对齐控件显示居中并禁用（保留其他布局的对齐偏好）；歌名、歌手和歌词均不换行，超宽省略，歌曲信息区域无滚动，无高亮时显示首句，并隐藏译文/罗马音副行、切换按钮、手动浏览按钮与歌词行左侧跳转图标。歌词布局隐藏歌名和歌手，保留手动浏览时的「返回当前歌词」按钮及歌词跳转；纯歌词隐藏滚动条而保留滚轮、键盘和点击浏览，首末行留足居中空间，当前句突出、相邻句淡化、上下边缘渐隐，手动浏览或焦点所在句恢复清晰。

**歌词定位与背景动效**：

- 自动主题背景使用不透明底色与独立模糊装饰层（避免 100% 不透明度下边缘透底），模糊装饰层以 18 秒周期缓慢流动；关闭大播放器时暂停，减弱动态效果时关闭背景动画及平滑滚动。自定义背景禁用装饰层，颜色 alpha 和整体不透明度分别生效。
- 经典布局极大字号下歌曲信息区域最多占右栏 45%，可独立滚动以保留歌词空间；`ui/lyric-layout.js` 为实际播放器和预览共用定位：经典布局正常行在上方 1/3 附近，黑胶布局在固定区域显示单行，纯歌词布局位于中部；过高行定位首字，纯歌词首字避开顶部渐隐区域，跳过巨大行高产生的前置空白，并换算预览缩放。

**右侧示例预览与同步**：

- 固定示例使用 hanser 翻唱的《勾指起誓》。歌词区先列出词曲作者 ilem 和原唱洛天依，再用大播放器的歌词行组件显示开头的三个短句。打开「预览长句与译文」会把短句连成一行，附上示例英译。黑胶布局只显示当前原词，超长时省略。[hanser 的翻唱投稿](https://www.bilibili.com/video/BV1zb411K7re/)
- 预览画面和四个封面缩略图共用一张本地示例插画，便于对照圆形唱片和方形封面的裁切效果。
- 预览复用全屏播放器的内容 DOM/CSS，按实际播放器尺寸等比缩小，跟随尺寸和背景主题变化；右侧仅保留示例画面，画面下方同一行放置「长句与译文」开关和「打开大播放器」，工具栏与画面等宽对齐，不显示预览标题、比例说明或常驻保存文案。
- 预览画面使用 `inert`，移除普通 ID 并为 SVG 资源重命名。当前句的跳播图标仅展示外观。「打开大播放器」复用 `PlayerWorkspace` 的 dock 展开与全屏焦点管理。音频与歌词时钟由实际播放器独占。大播放器收起时，预览也通过已有观察器同步唱片与唱臂的播放状态。旋转开关和专辑封面沿用共用 CSS。
- 排版修改及字体加载完成后，等待现有 300ms 字号过渡结束，再通过 `onTypographyChange` 调用原有歌词跟随定位；保留手动浏览保护，退出页面时清理计时器、字体注册、尺寸及背景监听。

外观只作用于大播放器；底部播放栏和直播歌词组件保持各自设置。字段保存在当前管理页 origin 的 localStorage `playbackAppearance:v1`，不进入队列快照、数据库或云端同步。每次有效修改即时应用并保存，成功时不显示提示；保存失败保留本次画面效果并在左侧控件下显示未保存提示，下一次成功保存后隐藏。缺失、损坏或不可读的数据使用默认值，不在读取时覆盖存储。「恢复本组默认」仅重置当前分类的字段并保留其他分类；「恢复全部默认」先确认再写入本模块默认值，移除自定义字体、字号与文字颜色变量，让客户端配色重新接管。

| 字段 | 默认值与范围 |
| --- | --- |
| `layout` | `classic`（左封面、右歌曲与歌词）、`vinyl`（上封面、下歌曲与歌词）、`lyrics`（仅歌词）；旧记录缺失时为 `classic` |
| `style` | `turntable`（当前唱片机）、`vinyl`（黑胶）、`cover`（专辑封面）、`vinyl-arm`（唱臂黑胶）；独立于布局保存 |
| `artworkSize` / `rotation` | `100`，60–110%；`true`，播放时旋转；封面样式不旋转，保留旋转偏好供切回唱片时使用 |
| `backgroundMode` | `auto`（沿用原主题背景）、`solid`、`gradient` |
| `backgroundColor` / `gradientColor` / `backgroundOpacity` | `#fff1f4` / `#c9dced` / `100`（0–100）；颜色在自定义背景模式下生效 |
| `fontFamily` / `lyricFontFamily` | 歌名与歌手字体默认 `system`（「使用 LIRA 界面字体」）；歌词默认 `inherit`（「与歌名、歌手一致」），也可选择 `system` 直接使用界面字体或独立选字体。均支持 `system`、`sans`、`serif`、`kai`，兼容旧 `maiyuan`（荆南麦圆）、`kuaile`（站酷快乐体）、`smiley`（得意黑）ID，以及共享字库/本机字体产生的单个双引号转义字体族名 |
| `textAlign` | `left`，另支持 `center`；经典及纯歌词布局使用此偏好，黑胶布局固定居中但不改写偏好 |
| `titleSize` / `artistSize` / `lyricSize` | `42`（8–200px）/ `20`（8–120px）/ `32`（8–160px）；默认值沿用各窗口宽度的字号适配，自定义字号优先；副行随自定义歌词基准字号的 0.5625 倍缩放 |
| `lyricLineHeight` | `1.4`，0.8–4 倍，步长 0.1；默认保留正文 1.4、副行 1.5，自定义值同时作用于正文及副行 |
| `lyricLineGap` / `lyricLetterSpacing` | `28`（0–200px，步长 1），在经典及纯歌词布局作为每句上下 padding 各一半，黑胶单行布局不使用句间距；`0`（−2–24px，步长 0.5），作用于正文与副行 |
| `lyricFontWeight` | `700`，另支持字符串 `400`、`500`、`600`；仅控制主歌词，副行仍为 500 |
| `activeLyricScale` | `112.5`（100–300%，步长 0.5）；默认沿用已有响应式强调比例，自定义值相对于当前窗口实际正文大小，100% 为等大 |
| `textColors` | `theme` 跟随客户端配色；`custom` 使用下面四个颜色 |
| `titleColor` / `artistColor` / `lyricColor` / `activeLyricColor` | `#302a27` / `#665b53` / `#796d63` / `#302a27`；分别控制歌名、歌手、普通歌词、当前歌词 |

规范化仅接受已知字段、枚举、布尔值与六位或八位（含 alpha）十六进制颜色；有限数字按字段步长取整并限制范围，其他类型回退默认。旧偏好缺失的新字段补默认值。字体仅允许内置别名或单个双引号包裹的字体族，转义只接受引号和反斜线，拒绝控制字符、任意 CSS 声明和字体栈。示例内容用于看外观，不代表正在播放的歌曲；实际播放器仍由原渲染链更新歌曲、歌词和播放动画。

大播放器的歌词正文、译文与罗马音在显示时，将两个英文字母之间的弯撇号或全角撇号（`‘`、`’`、`＇`）转为窄撇号 `'`，避免中文字体把 `I’m` 等英文缩写中的撇号排成汉字宽度；不改写原始歌词数据，不处理中文引号或词间空格，输出仍经过 HTML 转义。

歌曲与歌词的两个字体入口共用共享字体库与本机字体查询（资产目录见[静态资源](pages.md#6-静态资源)，加载与权限重试机制见 [app.md](app.md#10-共享字体与资源下载)）。本页新选项保存带引号的字体族名，保留 `maiyuan`、`kuaile`、`smiley` 旧 ID 兼容；两个下拉均通过共享 `select-menu.js` 增强搜索与字体预览，支持按名称筛选并隐藏无匹配分组，搜索框固定于顶部，字体效果在选项与右侧预览展示，控件文案保持客户端字体。

排版参数参考 [Better Lyrics](https://github.com/better-lyrics/better-lyrics/blob/master/STYLING.md) 的字体、行高、字重与副行配置，以及 [AMLL](https://amll.dev/en/reference/react/interfacelyricplayerprops.html) 的歌词强调与对齐；本页采用独立选项组合风格，不引入外部播放器运行时。

黑胶选项复用 Grason Chan 的 [Spicetify Turntable](https://github.com/spicetify/spicetify-themes/tree/c432012478e1f2e2ffccca8e943e188af40d6190/Turntable)：使用其 `user.css` 的 `--shine`、`#fad-art::before/after`、封面内阴影和 24 秒转速，将原始封面/唱片/外圈 1 : 1.5 : 1.65 的比例换算为现有播放器容器的百分比。仅适配 LIRA DOM、尺寸和播放状态，不导入 Spotify 页面、脚本、登录或播放逻辑，与上游页面外观保持独立。原始 MIT 声明随 [turntable.LICENSE.txt](../../../public/css/playback/turntable.LICENSE.txt) 分发。默认唱片机与简约封面属于原有视觉及本地样式。唱臂黑胶沿用黑胶封面比例与转速，增加本地唱片纹理和白色唱臂 SVG；复用 `FullscreenPlayer.updateVinylAnimation` 的 `playing` / `paused` 状态驱动落针、抬臂与旋转，不创建额外播放监听器。

### 8.2 歌词动画性能边界

- WAAPI 仅用于动画调度，不保证逐字揭露（reveal）属性由 GPU 合成。慢帧降级、能力回退及减弱动态效果分别由[共享歌词性能策略](overlays.md#7-数据消费一览)定义：慢帧减少装饰但保持连续填充；无 WAAPI 时才手动更新，系统开启减弱动态效果时使用静态点亮。
- 正常播放期间，30fps 定时帧回调不写入 `animation.currentTime`，仅读取 `LyricClock` 并检测时钟偏差；仅在暂停/继续、进度跳转、切歌/时间线变化、明显回跳或偏差超过阈值时才重新校准锚点。
- 调度器只使用 `requestAnimationFrame` + 约 33.3ms 时间门控，不使用 `setInterval`；页面隐藏、暂停或开启 `prefers-reduced-motion` 时停止/暂停循环。

### 8.3 内置播放器输出

「百宝箱 → 设置 → 音乐播放」的「音频输出」分区由 `admin/playback-output-settings.js` 展示；`playback/features/output-device.js` 负责设备枚举、媒体输出切换和本机偏好。设置仅作用于 `#music-player`，不更改 Windows 默认设备或 QQ 音乐、网易云音乐客户端的输出；底部播放器与全屏歌词共用此音频元素。

- 默认与「自动」选项保留 Chromium 输出和旧设备 ID；首次使用原生输出前通过 `HTMLMediaElement.setSinkId` 切换，之后通过同一 Web Audio 图的 `AudioContext.setSinkId` 切换。成功后才保存 `localStorage['playbackOutput:v1']` 的 `deviceId`/`name`；新增 `backend`/`endpointId` 为设备元数据，旧偏好仍可读取。
- 原生组件准备期间仍可从已保存的 ASIO 输出切回系统默认输出。原生选择来自 `PlaybackOutputs` 的实际枚举：WASAPI 活跃端点、DirectSound 枚举与端点 ID 的交集、WaveOut 的稳定端点映射，以及当前进程架构下已安装的 ASIO 驱动。有对应设备才显示接口默认选项；不按固定数量伪造设备。ASIO 驱动初列为「连接待检查」，显式打开成功后按驱动返回的声道名列相邻输出对；仅剩一个声道时下混为单声道。保存非首对后可在下次启动重新连接验证。麦克风、线路与回送属于助手输入，不混入输出菜单。
- `native-output.js` 仍由 `HTMLAudioElement` 解码、控制进度/倍速/音量，Web Audio 按扬声器布局把输入混成双声道，保留多声道音源的中置人声。`output-worklet.js` 再送 48 kHz、32 位浮点、双声道 PCM 至受限原生桥。原生模式的工作线程只向本地音频图输出静音，避免同时外放；最多排队 4 包，每包正常 1024 帧。设备开始读取后才完成打开；暂停或跳转时清空缓冲流、丢弃旧数据包并挂起音频图，自然播完则先等待尾部数据播完。已建的图在原生和浏览器输出间复用，两种输出恢复播放时都会唤醒它。WASAPI 为共享模式，ASIO 按驱动支持自动适配采样率，不提供独占、原码或任意位深/采样率承诺。
- 开始播放、暂停后继续、音质切换后继续、点击全屏歌词和全屏空格快捷键播放，均等待最新输出选择完成。若原生设备准备期间又选择了新输出，播放器会等待这次切换和新通道准备完成，再发出播放命令。已保存的设备缺失或无法恢复时暂停并阻止继续播放，保留原选择，不静默回退到系统默认设备。`devicechange` 与手动「刷新设备」更新设备列表；接回设备后恢复通道，不自动开始播放。
- 同源管理窗口通过 `storage` 事件同步，不重复写回。切换请求串行执行，过期结果不覆盖新偏好；媒体元素复用同一个输出控制器，在 `pagehide` 移除设备、存储和电音助手状态监听。
- 输出控制器接收电音助手的新修订，仅当处理锁或原声恢复状态改变时通知设备设置。实时电平继续由电音助手自己的订阅者消费。
- 电音助手启动先通过 `withPlaybackOutputLocked` 锁住新选择，等已有输出切换完成后才调用桌面启动；启动失败也会释放临时锁。启动、处理内置音乐或仍需恢复内置原声期间，禁止切换输出，并提示先关闭「当前歌曲」或恢复原声；安全延后到下次播放的恢复状态不会锁住选择。若另一窗口同步的新输出设置恰好撞上音频处理中，会先暂停本窗口播放，待处理结束后再切换至新通道。
- 切换失败且旧输出已经释放时暂停并阻止继续播放；不静默改用外放。已生效但无法保存时明确提示只对本次有效。此偏好不进入服务器设置、播放队列快照或云端同步。原生桥与媒体解码权限见 [桌面生命周期](../desktop/main.md#内置播放原生输出)。
- 尚未接入 Web Audio 原生输出图时，自动设备切换失败会核对媒体元素仍在使用的 sink；原选择仍可用则保留播放与后续准备能力。已保存的设备失联或原生通道已释放仍按上述规则暂停。
- 组件复验、就绪通知与工作程序启动的边界见[桌面生命周期](../desktop/main.md#内置播放原生输出)。

## 9. 与点歌业务的关系

- **点歌队列导入**：播放页「导入点歌队列」通过 `import-service` 和 `match-service` 导入当前 `/api/state` 队列，请求键去重、30 条限制、超时与并发控制详见 §6。
- **点歌匹配诊断**：管理页「点歌匹配诊断」区（`match-handler`）将当前队列条目与在线搜索/匹配结果对照，定位匹配失败原因。连续提交通知和结果以最后一次诊断为准，实际选用项置于首位。
