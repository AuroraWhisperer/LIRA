# 直播流程审计复核与修复

Status: Completed

## 范围与现状

复核 2026-12-12 审计的九个场景，只修复操作可达、违背现有约定或导致明确错误的行为。基线为 `9a98f2e9` 加已有工作区。合成数据已复现画布把刚结算的 3600 秒写回 60 秒、交接后场景错误条、保留快照漏明细、历史观众未补证和同一队列条目的曲风不一致。另核对桌面切歌、倒计时、遮挡和歌词恢复。排除无指标的性能推测，不改服务端、安装包、已发布数据或无关工作区内容。

## 责任与验收

1. 加班机：管理端与 `src/overtime` 复用修订冲突语义，保护画布重置并校准首次权威读数。旧提交不得抹去加时，同修订迟到摘要不回拨；保留旧请求兼容。核对后端加班机与 API 参考。
2. 播放器：队列显示条目和取流后提交一致；跨全民 K 歌恢复当前曲目的未完成歌词，不重复已就绪请求。复测慢响应、重复条目和换源，核对播放参考。
3. 桌面与输出：待确认操作不拦截 SC 或主导航，复核默认与最小窗口；撤销已播场景后透明，首次失败提示和重新授权恢复不受影响。复测组合与单图层，核对场景规格及指南。
4. 礼物：在现有事务内处理跨首次快照定稿和有效历史观众补证。回放不重复计数或结算，不发布暂存数据，不越过来源和纪元。以保留规格、存储与礼物参考为准。
5. 歌库：手动操作需与所选行及上板统计一致，避免混用停用与启用版本；保留普通点歌、库外策略和原有统计。核对音乐服务、API 及歌库说明。

## 验证与退出

按模块运行 `node --experimental-vm-modules --test` 加对应测试文件；在 `tmp/` 用合成数据和独立 Electron、浏览器源验证交互。复用原报告脚本时区分原故障断言和预期修复结果。合并后运行 `npm run verify:quick`、`git diff --check`、`git status --short`，与修改前差异逐项比对。仅在复测通过、报告与文档一致后结项。异常时按原有文件快照逐块撤回本轮变更，不重置仓库或真实数据；不改变凭证、权限、隔离和已有持久化格式。

## 2026-12-12 验收

九项均复现并修复。隔离 Electron 中，首次进入加班机的偏差从约 132 秒降至 1 秒以内；取流中点击第二行播放该行，切回内置播放器后缺失的歌词恢复；两个窗宽下待确认区不再拦截 SC 和导航。Chromium 组合及单图层源撤销后连续两次 404 仍完全透明。过期重置返回 409，重建后仍余 3,600 秒。主播按歌库行入队时，队列和统计使用同一版本；不传歌曲 ID 的旧调用不变。

跨首次快照定稿的礼物在两种时序下均计 1 笔、20 元，历史与实时盲盒按同一可靠标识归为 1 人、2 盒。旧漏记行只在本机保有可核对的快照、游标和明细时恢复可见，不重复结算，不恢复已清理数据，不按昵称猜测身份。

合并后 556 项定向测试通过，`npm run verify:quick` 和 `git diff --check` 通过。以下是核心回归子集：

```powershell
node --experimental-vm-modules --test test/admin/component-preview-registry.test.js test/transport/component-preview.test.js test/overtime/frontend-overtime.test.js test/overtime/overtime-routes.test.js
node --experimental-vm-modules --test test/playback/playback-stream-recovery.test.js test/playback/playback-state-actions.test.js test/scenes/scene-renderer.test.js
node --experimental-vm-modules --test test/gifts/gift-retention.test.js test/songs/frontend-song-editor.test.js test/songs/queue-service.test.js
```

已同步实现参考、点歌和加班机使用说明及待确认区截图。复核限于本地源码、合成数据和隔离桌面与浏览器源，未运行全仓测试，未连接生产账户或在直播软件内实播。
