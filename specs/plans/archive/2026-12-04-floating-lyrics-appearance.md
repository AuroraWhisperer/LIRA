# 桌面歌词外观参数补齐

Status: Completed

## Goal And Scope

继续用户要求的基础歌词参数研究，补齐能形成不同桌面文字样式的参数：字间距、双句间距、500/800 字重、译文与音译字号及不透明度、描边开关、阴影颜色/强度/模糊/偏移、下一句不透明度。保持现有设置分组，细项随对应开关展开。上轮高亮模式和扩大边距继续保留；此前取消的跳跃动效不纳入，不改播放器或基础/高级歌词。

用户再次明确只取基础歌词参数。已按 `desktop-lyric-parameter-layout.js` 与基础页 `desktop-lyric-appearance.html`、`desktop-lyric-behavior.html` 核对：以上字段均有基础参数对应项，没有引入高级歌词参数。`nextLineOpacity` 将基础的 `desktopLyricBaseOpacity` 限定为桌面双句的下一句；辅助字号和不透明度用于桌面已有的翻译与音译。阴影位置折叠沿用基础页样式，不代表高级歌词。

## Current Behavior And Ownership

目前桌面文字间距、句间距、辅助文字大小、弱化程度和双层阴影均为固定值。`floating-lyric-appearance.js` 管理本机外观；`floating-lyric-editor.js` 保存并通过现有 appearance 发布；悬浮 renderer/CSS 实际绘制；Electron window 模块按内容计算短边。

新增纯共享几何模块供 Electron 和 renderer 共用短边尺寸、文字留白、阴影预留，避免两端分开推算后字号压缩或阴影裁切。沿用已有 Electron require 共享 ESM 的依赖方式，不增加权限、进程、存储或 IPC 通道。

## Compatibility

外观仍保存在 `admin.floatingLyrics.appearance:v1`，缺少新字段时补回原有表现：字间距 0em、句间距 4px、辅助字号 40%、辅助透明度 100%、描边开启、下一句透明度 65%。阴影颜色 #111922、强度 100%、模糊 6px、偏移 0/3px，分别按原双层比例绘制。关闭描边/阴影、隐藏辅助行或改为单句时保留细项。配色预设仍只改变原有颜色；重置仍只重置桌面外观。

范围：字间距 -0.04–0.5em、句间距 0–60px、辅助字号 30–100%、两项文字不透明度和阴影强度 0–100%、阴影模糊 0–30px、偏移 -20–20px。阴影按物理轴计外扩并映射横竖排，布局仍由现有 ResizeObserver 适配长句，不增加逐帧测量。

## Tasks And Checks

- [x] 根代理更新外观规范；UI 分支编辑现有 fragment/editor 并扩展保存/恢复测试，渲染分支更新共享几何、renderer、CSS、窗口尺寸及既有 Electron 可见性用例。
- [x] 验证开关保留细项、默认兼容、百分比保存/恢复与独立外观；横竖排下大辅助字号、大句距和阴影仍完整可见。
- [x] 隔离 Electron 检查清爽文字、描边与彩色阴影等参数组合，检查设置入口；常规播放沿用既有渲染测试。复用上一轮 QA fixture，不接触真实应用或账号。
- [x] 同步 `docs/reference/desktop/windows.md`、`docs/guides/component-sources.md`、应用配置使用指南；导览不重复参数表。
- [x] 执行受影响测试 `node --experimental-vm-modules --test test/lyrics/floating-lyric-renderer.test.js test/admin/floating-lyric-editor.test.js test/desktop/floating-lyrics-electron.test.js`，新增共享边界运行 `npm run verify:architecture`；JS 语法、`npm run verify:docs`、最终 diff、`git diff --check` 和状态检查。

## Verification Results

- 16 项相关测试全部通过：renderer 8、管理设置 2、原生 Electron 6。扩展原有保存/重载用例验证百分比与关闭效果后的值保留，扩展原有横竖排可见性用例验证辅助字号 100%、句间距 60px、字间距 0.5em、最大阴影的组合；没有增加静态控件清单或默认快照。
- 首次极端组合用例在 `ResizeObserver` 尚未写入 `--fit` 时读取矩形而失败。隔离原生夹具复现第一帧宽度 487/947px 超出 302px 可用区、后续帧收敛到 302px；改为等待同一完整可见条件，未放宽边界断言或修改产品行为来迁就测试。
- 真实 Electron 设置页与悬浮窗检查通过：无描边/阴影的单句、65% 辅助字号与 18px 双句间距、75% 彩色阴影、下一句 45% 不透明度，以及横排/竖排组合。确认颜色、强度、偏移和不透明度的实际计算样式，原文与辅助文字完整显示。截图位于根 `tmp/floating-highlight-qa-7deoqA/appearance-*.png`；诊断数据位于根 `tmp/floating-appearance-diagnostic-*`。本任务启动的应用及服务均已关闭。
- 8 个变更 JS 文件语法检查通过；Impeccable 定向机械检测无发现。`npm run verify:docs` 10/10 通过。首轮 `npm run verify:architecture` 28/29 通过，唯一失败为同期 `src/music/kugou-native-player-source.js` 的空 catch 超出既有基线。6.4.11 发布准备将该异常分支改为明确返回空值，保留原有回退行为；原生读取与采集回归 11/11、架构检查 29/29 通过。新共享模块的导入、分层和循环检查通过。
- 窗口技术参考、组件指南及应用配置使用指南已同步。交互导览没有逐项参数列表，本次不增加重复说明。默认双句外观保留；单句或小字号仅增加必要的阴影留白。

## Failure Handling And Completion

仅反向修改本任务拥有的片段，保留上一轮和同期酷狗修改。测试产物保存在仓库 tmp；测试应用/服务由本任务关闭。上一轮临时数据删除曾被策略拒绝，不换工具绕过删除限制。完成条件为参数真实生效且兼容保存、窗口完整显示、聚焦验证通过或说明与本次无关的阻碍、技术及用户说明一致并完成审查。
