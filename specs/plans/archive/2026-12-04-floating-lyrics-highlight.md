# 桌面歌词高亮模式与边距

Status: Completed

## Goal

桌面悬浮歌词可独立选择连续填充、逐字点亮或整句显示；窗口边界稍离文字远一些，并保持原有字号适配。

## Scope And Current Behavior

悬浮窗已复用共享词时间、播放时钟与 LyricWordAnimator，但固定连续填充。基础歌词的字体、配色、描边、阴影、透明度、翻译和罗马音已存在；不重复添加。多行舞台参数不适用于单/双句悬浮窗。此前取消的跳跃及装饰动效不在本次实现范围。

## Ownership And Compatibility

- 外观规范：`public/js/lyrics/floating-lyric-appearance.js` 在现有 `admin.floatingLyrics.appearance:v1` 内增加 `karaokeMode`，值为 `continuous|discrete|off`，旧记录缺省连续填充。
- 编辑入口：`public/pages/admin/song/desktop-lyric-floating.html` 沿用现有分组和通用字段保存，不新增存储键或 IPC 通道。
- 渲染：`public/js/lyrics/floating-lyrics.js` 使用共享 animator 的离散模式；关闭时恢复整句未唱色，模式切换立即按当前进度重绘，保持暂停与跳转语义。
- 留白：`public/css/lyrics/floating-lyrics.css` 两轴各增加约 8px；`src/electron/floating-lyrics-window.js` 厚度预留同步增加 20px，补偿百分比留白，保持横竖字号空间。不改权限、生命周期或窗口交互。
- 说明拥有者：`docs/reference/desktop/windows.md`、`docs/guides/component-sources.md` 和应用配置使用指南；导览不列这些参数，无需重复说明。

## Milestones And Verification

- [x] 增加高亮模式，扩展现有 renderer 场景验证暂停时切模式和恢复进度；扩展 editor 场景验证本机保存/重载及恢复默认隔离。
- [x] 同步两轴留白及窗口厚度。复用现有隔离 Electron 夹具检查横竖排、译文/音译与缩放，截图检查悬停边界和三种高亮。
- [x] 更新技术及用户说明，执行 `node --experimental-vm-modules --test test/lyrics/floating-lyric-renderer.test.js test/admin/floating-lyric-editor.test.js test/desktop/floating-lyrics-electron.test.js`、`npm run verify:docs`。文档门禁的工作区外部阻碍见下方结果。

## Verification Results

- 相关测试 16/16 通过：renderer 8、管理设置 2、原生 Electron 6。首次扩展场景遇到模拟 DOM 缺少 `classList.toggle`；按同域既有适配补齐后通过，没有改动共享模拟 DOM 或产品行为来迁就测试。
- 隔离 Electron 使用真实预加载和发布链路验证设置操作、暂停切换三种模式、横排左右填充、竖排上下填充、播放推进和回退进度；浏览器源与桌面外观保持独立。正文、译文、罗马音均位于实际窗口内，无页面错误。截图在根 `tmp/floating-highlight-qa-7deoqA/`；测试窗口和服务器已关闭。清理该目录下模拟用户数据的命令被工具策略拒绝（blocked by policy），数据保留在同一临时目录，不进入提交。
- 变更 JS 语法检查通过，Impeccable 定向检测无发现，并行只读审查未发现需修复的问题。
- 文档门禁执行 10 项，其中 9 项通过；另一项正在修改的 `2026-12-04-kugou-playback-clock.md` 与计划索引状态不一致导致全局门禁未通过。本次相对链接等检查通过，保留其他任务修改，不越界修复。
- 技术窗口说明、组件使用说明和应用内配置指南已同步；导览无这些参数的逐项清单，不增加重复文案。

## Failure Handling And Done When

只反向编辑本任务片段，不覆盖用户修改；测试数据和截图位于根 `tmp/`，不操作用户当前应用。所有模式在横竖排可用，旧设置保持连续填充，新设置可恢复；边距增加且正文和辅助行完整可见，相关验证通过、说明一致并完成最终审查后完成。
