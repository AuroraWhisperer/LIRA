# 实施计划与未结项

本目录只保留仍需实施、复核、补验收或明确延期的计划。状态描述当前剩余工作；计划中的历史命令与旧复选框不代表当前缺陷，也不自动授权恢复暂停、部署或账号操作。需求及验收条件仍由 [规格索引](../README.md) 和 Accepted ADR 决定。

当前必要的外部条件和发布门槛见[精简清单](open-items.md)。2026-11-11 已按用户要求剔除过时/可选任务；本索引保留的专项记录不等于全部需要立即实施。跨主题事项见 [未结项台账](open-items.md)；仍有保留价值的历史证据及完成摘要见 [归档索引](archive/README.md)。新计划按 [PLANS.md](../../PLANS.md) 编写，不再放入 docs。

## 实施与条件验收记录

| 计划 | 状态 | 尚需处理 |
| --- | --- | --- |
| [电音助手实现替换](2026-12-04-audio-assistant-implementation.md) | Awaiting Verification | 音频处理、检索与配套交付已替换为此前可用的实现；292 个文件、106 项定向测试、原生合成/状态协议及真实组件离线枚举通过。作为 6.4.13 的实现发布，待安装后实际声卡与歌曲处理验收。 |
| [QQ 首次跟词延迟修复](2026-12-04-qq-first-lyric-latency.md) | Awaiting Verification | 已直接读取 QQ 当前歌曲 ID 并取词，搜索兜底；137 项相关回归通过。独立采集冷缓存 1604 ms、0 次搜索；待含改动的安装版复核实际首次切换。 |
| [酷狗主界面歌词进度修复](2026-12-04-kugou-playback-clock.md) | Awaiting Verification | 已补修 6.4.10 实机暴露的试听缺歌手、状态延迟及首次连接失败恢复；最终代码下 13 个曲目/版本、多入口、各窗口模式和换曲经真实采集及隔离预览验证，78 项定向回归通过。待安装含本轮修正的新版本后复核完整链路。 |
| [客户端双审 35 项修复](2026-12-02-client-audit-repair.md) | Awaiting Verification | 35 项已实现。剩真实音频端点、隔离 Windows 自然结束会话及实体高 DPI 鼠标验收。 |
| [两仓工作区审查修复](2026-12-02-workspace-review-fixes.md) | Awaiting Verification | 两仓专项修复及双模型复核追加的 9 项已处理。待专用包的实体 TPM 验收及真实平台账号和直播采集验收。 |
| [酷狗播放与桌面歌词](2026-12-01-kugou-playback-lyrics.md) | Awaiting Verification | 共用播放页、整曲与试听、推荐与公开歌单、Windows 客户端歌词及短信验证框主备地址已实测。已对照用户电脑版核实公开红心和默认收藏。私密歌单、短信登录、账号推荐和会员音源仍待验证。 |
| [桌面和服务端短时断线恢复核查](2026-12-01-network-recovery-audit.md) | Awaiting Verification | 源码回归与同版双评审通过，待两个版本发布后复核原用户线路。 |
| [礼物补拉遇到短时断线](2026-12-01-gift-cursor-network-retry.md) | Awaiting Verification | 75 项定向回归通过，待客户端发布后复核原线路体验。 |
| [桌面多账号与原机登录](2026-12-01-desktop-account-workspaces.md) | Awaiting Verification | 原机免码登录、重装和换机共用验证码已通过两仓联调及相关回归。硬件登记另待部署信任根及实体双机验收。 |
| [2026-11-24-performance-followup](2026-11-24-performance-followup.md) | Awaiting Verification | 画布通知、快照范围、资料与队列恢复已复测，追加审计的 20 项已按调用次数、字节或实际播放复验。真实直播账号、播放器与外接声卡，以及 OBS 和哔哩哔哩直播姬的整场性能待现场验收。 |
| [2026-11-19-gift-export-avatars](2026-11-19-gift-export-avatars.md) | Awaiting Verification | 已核实两笔历史订单的头像在服务端为空，B 站可返回当前头像。服务端补查及回归通过，待部署后在 6.3.4 重新导出同一批流水。 |
| [2026-11-12-gift-restore-validation](2026-11-12-gift-restore-validation.md) | Awaiting Verification | 已修历史页重复 wire 校验、恢复后的首页展示和刷新；64 项相关回归、文档与语法检查通过。当前运行安装版未替换，待新安装版及原账号恢复验收。 |
| [2026-11-11-known-qa-fixes](2026-11-11-known-qa-fixes.md) | Awaiting Verification | 已修本机任务栏身份冲突和真实空观众名单，按用户要求去掉退出确认；114项定向检查通过。待源码交付、系统通知最终验收及历史首次故障证据；全面测试仍暂停。 |
| [2026-11-11-gift-retention-tiers](2026-11-11-gift-retention-tiers.md) | Awaiting Verification | 服务器90天/凌晨窗口、本地365天、旧投影一次性重置与后台批处理已实现；Server144项、隔离桌面200天查询/导出通过。百万条提交延迟仍超50ms调优门槛，完整规模/发布验收待补；未启用生产删除。 |
| [2026-11-06-gift-frame-independent-styles](2026-11-06-gift-frame-independent-styles.md) | Awaiting Verification | 导入样式独立触发、统一效果卡片及文档已完成；11-11既有canvas-gift-components 3/3通过，消除旧超时。剩真实礼物在直播软件中驱动导入图层的指定环境验收。 |
| [2026-11-06-standalone-component-sources](2026-11-06-standalone-component-sources.md) | Awaiting Verification | 已修复加班机零高度、投票/评分旧正则解析和盲盒高度限制；当前 17 个、6.0.0 的 15 个入口在 Chromium 106 通过，相关检查 40/40 通过；待含修复版本在用户另一台电脑的直播姬实机验收。 |
| [2026-11-06-efficient-client-update](2026-11-06-efficient-client-update.md) | Awaiting Verification | 6.3.2 本地交付及 6.3.1 正式更新器的差分下载已验证。安装、重启和数据保留待隔离实机验收，详见[交付记录](open-items.md#u1-下一次客户端发布的交付与升级验收)。 |
| [2026-11-02-update-install-progress](2026-11-02-update-install-progress.md) | Awaiting Verification | 5.7.8 正式安装包已构建并通过完整资源验包，原生进度、自动关闭、启动意图与数据保护回归通过；旧版客户端触发真实升级的端到端验收待补。 |
| [2026-11-02-client-download-manifest](2026-11-02-client-download-manifest.md) | Awaiting Verification | 2026-11-03 已核实线上 5.7.8 清单禁止缓存、原名安装包完整下载及 SHA-512 匹配、官网 302 正确，本机安装目录为 5.7.8；旧版客户端自动更新端到端验收待补。 |
| [2026-11-02-cdn-client-resources](2026-11-02-cdn-client-resources.md) | Awaiting Verification | 资源交付与构建证据已具备；11-11更新/资源30项覆盖冷暖缓存、离线、完整性和回退。实际安装后资源可用性并入下一次真实升级验收，不重复列为未实现。 |
| [2026-10-31-test-correctness-remediation](2026-10-31-test-correctness-remediation.md) | In Progress | 核对双端测试的规范、预期、夹具、异步隔离和分组，修正确认问题并验证；不以放宽断言获得全绿。 |
| [2026-10-27-song-request-cancel-switch](2026-10-27-song-request-cancel-switch.md) | Awaiting Verification | 开关、默认值、持久化、隔离 Electron 与 116 项相关测试通过，Server 文档 57 项通过；2026-10-28 Live 文档门禁 10/10 通过，原 RIPPLOID 状态阻断已消失。跨设备同步的配套 Server 部署与真实环境验收待核。 |
| [2026-10-25-ai-subscription-kimi](2026-10-25-ai-subscription-kimi.md) | Awaiting Verification | Kimi API、ChatGPT 订阅与 API 共存、加密凭据和界面已实现；359 项相关回归、桌面夹具、语法/架构/文档检查通过。6.2.1 构建目录已核对相关 AI 模块；真实账号授权与模型回复仍待验。 |
| [2026-10-25-danmaku-twitter](2026-10-25-danmaku-twitter.md) | Awaiting Verification | 已按原片 30fps 校正并完整显示表情；客户端与画布新增三个版式开关、四档礼物／SC 配色及不透明度。参数、保存与动效等 83 项聚焦测试及文档门禁通过，连续播放修改保留已有消息；原计划的真实 B 站上游、OBS／哔哩哔哩直播姬及远程服务器验收仍待补。 |
| [2026-10-20-native-playback-outputs](2026-10-20-native-playback-outputs.md) | Awaiting Verification | 实际接口/设备及 ASIO 驱动选择已接入；本机 9 个 Windows 输出、后台时钟及播放操作通过。本机 ASIO 驱动启动失败，6.2.1 构建目录已含客户端接入；独立音频组件的外接声卡/硬件回送与听感待实机。 |
| [2026-10-20-audio-device-inputs](2026-10-20-audio-device-inputs.md) | Awaiting Verification | 已补齐 Windows 录音/回送输入、声道映射、格式适配和独立设备模式；原生及聚焦回归、隔离 Electron 已通过。6.2.1 构建目录已含客户端接入；独立音频组件的外接声卡线路/硬件回送、听感、热拔插与直播软件实播待验。 |
| [2026-10-18-audio-assistant-isolation-diagnostics](2026-10-18-audio-assistant-isolation-diagnostics.md) | Awaiting Evidence | 已收到 Win10 + ROUTIST 的 v5 报告：枚举、静音及路由读回通过，播放器实际迁移未通过，停止恢复成功。待确认网易云默认/非独占输出后复测及实际播放验收；此前验证和安装版状态见计划。 |
| [2026-10-18-audio-assistant-win10](2026-10-18-audio-assistant-win10.md) | Awaiting Verification | 已将实时采集下限修正为 Win10 2004，同步提示和说明；原生构建/回归与前端及指南 21 项通过。6.2.1 构建目录已含系统提示与组件准备接入；独立音频组件的 Win10 实机验证仍待补。 |
| [2026-10-15-ai-conversation-continuity](2026-10-15-ai-conversation-continuity.md) | Awaiting Verification | 多轮历史、同观众串行、空闲清理和设置已完成；294 项相关测试、隔离 Electron、子代理验收及 DeepSeek 10 回合真实互动通过。豆包官网可聊天，但 adapter 经实际 207 秒间隔仍被验证拒绝；相关模块已进入 6.2.1 构建目录，真实多轮待网页接入恢复后补验。 |
| [2026-10-15-random-danmaku-entrance](2026-10-15-random-danmaku-entrance.md) | Awaiting Verification | 尺寸、两种入场动画及客户端/画布 UI 已完成，214 项相关测试与隔离 Electron/浏览器验收通过；2026-10-28 Live 文档门禁 10/10、Server 文档与契约门禁 58/58 通过，原 ADR 与计划状态阻断已消失。真实 B 站上游、OBS／哔哩哔哩直播姬及远程服务器验收仍待补，未打包或部署。 |
| [2026-10-15-wesing-audio-diagnostics](2026-10-15-wesing-audio-diagnostics.md) | Awaiting Verification | 已修复非默认输出设备识别，加入播放诊断；报告按英文用途和本机时间命名，导出到日志文件夹。157 项相关回归、隔离 Electron、本机 COM、文档/架构/固定版本契约通过。6.2.1 构建目录已含诊断及跟踪模块；待主播实际版本的持续实播验收。 |
| [2026-10-14-netease-independent-clock](2026-10-14-netease-independent-clock.md) | Awaiting Verification | 实机外置采集、会员完整播放已验收。所有播放器共享的换句首字延迟已修复，91 项相关回归、架构/指南/文档及 Electron 延迟状态对照通过。6.2.1 构建目录已含采集与时钟模块，实际安装后的持续实播与特定模式验收仍待完成。 |
| [2026-10-13-doubao-conversation-isolation](2026-10-13-doubao-conversation-isolation.md) | Awaiting Verification | 观众会话隔离与过期新建已完成本地验证；新增全部预设共享的身份/指令边界、JSON 风格资料及本地拦截，保留正常问题和豆包单次生成。AI/指南 277 项、架构 27 项及语法检查通过；相关模块已进入 6.2.1 构建目录；真实私人对话隔离、模型防护效果及约 1 秒首字仍待实际版本验收。 |
| [2026-10-12-fan-song-retention](2026-10-12-fan-song-retention.md) | Awaiting Verification | 汇总、30 天统计、队列回收及两份恢复点已实现，相关 299 项与指南 16 项通过；隔离桌面工具超时，临时实例清理被策略拦截，桌面验收尚未完成。 |
| [2026-10-12-gift-retention](2026-10-12-gift-retention.md) | Awaiting Verification | 原双端90天实现与隔离验证已有证据；11-11 Live40项、Server64项通过，旧重复扫描已解决，旧锁已包含保留实现。原阶段余项是物理删除前的匹配版本/备份/升级条件；新增分层保留按[11-11计划](2026-11-11-gift-retention-tiers.md)验收，删除默认关闭。 |
| [2026-10-12-guard-expiry-sync](2026-10-12-guard-expiry-sync.md) | Awaiting Verification | 客户端与服务器实现及合成验证完成；真实主播账号上游验收尚未执行。 |
| [2026-10-08-danmaku-prismatic](2026-10-08-danmaku-prismatic.md) | Awaiting Verification | 主题、身份投影及隔离检查已完成；剩真实报文/实播验收及客户端契约版本锁核验。 |
| [2026-10-02-client-themes](2026-10-02-client-themes.md) | Awaiting Verification | 实现、自动化与隔离 Electron 验证完成；原生 100% 缩放及实播/真实密集内容人工验收未覆盖。 |
| [2026-08-18-desktop-lyric-rendering](2026-08-18-desktop-lyric-rendering.md) | Awaiting Verification | 实现与自动化已有记录；剩余硬件加速开/关下 Paint、主线程和帧率对比，没有真实 Electron 性能录制证据。 |
| [2026-08-23-desktop-typography-hierarchy](2026-08-23-desktop-typography-hierarchy.md) | Awaiting Verification | 剩余 Windows 原生 100%/125% 显示缩放实机验收；不能用窗口缩放替代。 |
| [2026-08-28-song-page-background-upload](2026-08-28-song-page-background-upload.md) | Needs Review | 客户端背景桥已存在；原计划五项跨端上传/删除/失败与预览联调未记录结果。先核对当前图片契约并补证，不重新实施已存在的上传功能。 |
| [2026-09-01-gift-ledger-projection-sync](2026-09-01-gift-ledger-projection-sync.md) | Awaiting Verification | 实现已由规格标记Implemented，11-11客户端40项与服务端64项相关检查通过。最大租户性能保留为有受控数据及明确容量/发布目标时的条件，不生成当前新功能任务。 |
| [2026-09-14-bilibili-dynamic-lottery](2026-09-14-bilibili-dynamic-lottery.md) | Draft | 简化客户端流程已有实现；真实上游/受控账号验收待补，旧 M2–M4 增强须重新确认，不按原任务列表自动恢复。 |
| [2026-09-18-cloud-daily-bots](2026-09-18-cloud-daily-bots.md) | Awaiting Verification | 实现与自动化已有记录；E 阶段真实关桌面、服务器重启、跨日及需要时的旧库停写/导入证据待补。 |
| [2026-09-18-fan-profiles](2026-09-18-fan-profiles.md) | Needs Review | 首发功能和隔离桌面验收已有记录；需复核两仓收尾门禁及部署材料。原文所列并行门禁失败是当时结果，本次未证明其仍存在，也未把规格升级为 Implemented。 |
| [2026-09-25-audit-followup](2026-09-25-audit-followup.md) | Awaiting Evidence | 代码及隔离检查已有记录；生产认证 SSE 持续交付、完整恢复与独立备份材料仍缺证据。 |
| [2026-09-25-resource-runtime-secret-audit](2026-09-25-resource-runtime-secret-audit.md) | Blocked | 资源与生产运行时审计已有记录；仅剩历史会话失效/撤销的持有人确认，不探测会话或复制秘密。 |
| [2026-09-26-client-resource-integrity](2026-09-26-client-resource-integrity.md) | Awaiting Verification | 实现和自动化已有记录；待在隔离安装环境验收离线资源检查和桌面交互。 |
| [games-poll-rating](games-poll-rating.md) | Awaiting Verification | 功能代码和隔离界面验证已有记录；C0 真实直播间 UID/时间/计数及端到端验收待补。 |

## 当前不执行的延期与暂停记录

以下仅保留既有决定与恢复条件，不属于本次必须执行清单；Deferred/Paused仍不是Completed。

| 计划 | 状态 | 尚需处理 |
| --- | --- | --- |
| [2026-10-16-audio-assistant-model](2026-10-16-audio-assistant-model.md) | Paused | 10 月 17 日分离模型已更新原入口；15 组 PCM、20 秒静音、17 项路由、8 项歌曲及完整 DSP 检查通过。用户确认 QQ《咏春》和网易云外放正常，耳机按用户要求稍后再测。 |
| [2026-10-16-audio-assistant-output-isolation](2026-10-16-audio-assistant-output-isolation.md) | Paused | QQ / 网易云实际外放已验收，网易云切歌自动恢复原声通过；保留当前使用版与用户设置，剩余新模型耳机输出、设备选择及恢复按用户要求稍后验证。 |
| [2026-08-29-license-p1-hardening](2026-08-29-license-p1-hardening.md) | Deferred | 实现和自动化已有历史记录；真实 HTTP stub E2E 为延期验证，原手工离线续期、配对及同步确认仍未补齐证据。 |
| [2026-09-17-audit-remediation](2026-09-17-audit-remediation.md) | Paused | 保留用户暂停产品修复及规则/兼容裁决的决定；本次仅整理文档，不恢复任何暂停项。 |
| [2026-09-21-client-server-reuse-modularity](2026-09-21-client-server-reuse-modularity.md) | Deferred | 18 项已有完成记录；F07 消息渲染核心已在 10 月 10 日优化中完成，公共样式规则与 S04 仍延期。 |

2026-10-09 已依据后续完整验证关闭三项旧验收阻塞，见[完成摘要](archive/README.md#2026-10-09-补齐的历史验收)。9 月文档分层过程仍见[原整理记录](archive/2026-09-28-documentation-consolidation.md)。

## 打包状态复核（2026-11-11）

只读核对本机 `release/win-unpacked/resources/app.asar`：内含 package.json 的版本为 6.2.1，ASAR SHA-256 为 `f3c4222e71efe98ce6b22609fc7edb8807844839684c3a50917c0e7a2f166163`。以下 22 个相关文件的包内字节与复核时工作树一致，因此不能再把“从未打包这些客户端模块”列为当前统一阻塞：

- AI：`src/ai/{config,model-client,chatgpt-oauth,chatgpt-session,chatgpt-client,ai-reply-generator,conversation-context,doubao-client}.js`，以及 `src/electron/doubao-session.js`。
- 音频接入：`src/electron/{playback-output,audio-assistant,audio-component-manager}.js`、`src/electron/ipc/playback-output-ipc.js`、`src/electron/audio-component-manifest.json`，以及 `public/js/admin/{playback-output-settings,audio-assistant-controls,audio-assistant-feedback}.js`。
- 外部播放器：`src/music/{wesing-diagnostics,wesing-playback-tracker,netease-client-monitor,netease-client-capture,netease-native-player-source}.js`。

这是构建目录的包内容证据，未运行或重新生成安装器，也未证明用户当前运行版本、真实账号、设备、听感或长时实播已验收。原生音频文件现由 [独立组件清单与准备流程](../../docs/reference/desktop/main.md)交付；包内描述的组件 ID 为 `975b86eb68dc4d93c7244890`。描述存在不等于该机器已下载或实际运行该组件。各计划保留其指定的真实验收条件，不因本次内容核对改为 Completed。

## 状态说明

- `Draft`：目标或范围仍需确认。
- `In Progress`：当前实施尚未完成。
- `Needs Review`：已有实现或材料，旧状态不足以证明剩余工作，先复核。
- `Awaiting Verification` / `Awaiting Evidence`：实现或检查已有记录，仍缺指定验收或外部材料。
- `Deferred` / `Paused`：保留明确延期或暂停决定，不自动恢复。
- `Blocked`：依赖明确输入或前置交付；文档整理不等于获得操作授权。

`Completed` 与 `Superseded` 计划退出活动区；按 [PLANS.md](../../PLANS.md#locations-and-lifecycle)选择保留证据、压缩为完成摘要或从维护目录清理。原结果及限制可从 Git 查询，不补写未实际执行的测试，也不将历史代码路径当作当前实现。
