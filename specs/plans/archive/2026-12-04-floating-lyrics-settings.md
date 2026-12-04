# 桌面歌词参数补充与动效核实

Status: Completed

日期：2026-12-04。

## Cancellation

用户已明确取消本轮星星、拖尾及跳跃动效，包括此前的演示方案。独立演示文件已删除，相关实现从未接入产品代码；本记录中的动效研究和演示验收仅为历史过程，不代表待实现需求。保留现有布局中的参数补充和拖动尺寸修复。

## Goal

沿用桌面歌词现有设置布局，补齐截图中尚缺的可用参数；通过网络核实酷狗 PC 桌面歌词真实跳跃动画后再决定对应实现，不把此前被用户否定的演示当成依据。

## Non-goals

不改版设置界面，不修改浏览器源基础/高级歌词，不安装或控制用户正在运行的酷狗，不引入依赖、框架或服务，不提交。

## Current Behavior

桌面已有方向、单双句、交错/居中/左右对齐、字体字号字重、颜色描边、透明度、翻译、缩放和置顶。外观保存在本机 `admin.floatingLyrics.appearance:v1`。共享时间轴已有 `roma`，桌面尚未显示；基础歌词已有字体级繁体字形功能，不是文字转换。桌面目前固定使用屏幕工作区；共享逐字动效存在但不能证明等同酷狗动画。持续拖动导致 DPI 尺寸累计的修复已完成，需保留。

## Ownership And Compatibility

- `public/js/lyrics/floating-lyric-appearance.js`：本机外观规范，新增 `showRoma`、`traditionalMode`、`coverTaskbar` 均默认 false，旧记录兼容；配色预设只批量写现有颜色字段。
- `public/js/admin/floating-lyric-editor.js` 与 `public/pages/admin/song/desktop-lyric-floating.html`：现有分组内增加预设、开关、重置。重置只作用桌面外观，一次保存/发布，不提交广播设置。
- `public/js/lyrics/floating-lyrics.js`、对应 CSS/HTML：音译使用既有 `roma`；繁体模式采用已有字体字形特性，准确标注限制。
- `src/electron/floating-lyrics-window.js`：按音译行数分配固定尺寸；覆盖任务栏显式选择完整屏幕边界，并保持置顶选项的独立含义。沿用既有 appearance 发布通道，无新增 IPC。
- 文档：`docs/reference/desktop/windows.md`、`docs/guides/component-sources.md`、应用配置使用指南。导览无对应参数清单，无需增加重复说明。
- 测试：既有 `test/admin/floating-lyric-editor.test.js`、`test/lyrics/floating-lyric-renderer.test.js`、`test/desktop/floating-lyrics-electron.test.js`。

## Milestones

- [x] 参数：补齐预设、重置、音译、繁体字形、覆盖任务栏。验证本机保存/重载、即时发布、重置隔离；实际 Electron 核对音译布局和窗口边界。
- [x] 动效核实：已通过正常浏览器播放并逐帧检查 [酷狗 PC 实机视频](https://www.youtube.com/watch?v=vDnFgAXA2xg&t=166s) 的 166–175 秒。唱到的字短暂竖向压扁后恢复高度，蓝星沿演唱位置移动，后随小星拖尾；在 174.15、174.22、174.29、174.35 秒看到同一字的压缩/恢复。它是第三方实拍，无法据此确定原程序算法及精确曲线。按用户此前选择，动效只修正可调演示，不直接写入产品。
- [x] 同步：已更新拥有这些字段的技术说明和操作指南，检查最终 diff 并保留其他工作区修改。

## Verification

使用 `node --experimental-vm-modules --test test/admin/floating-lyric-editor.test.js test/lyrics/floating-lyric-renderer.test.js test/desktop/floating-lyrics-electron.test.js`；按新增具体回归风险扩充原有用例，不增加静态控件清单测试。使用仓库隔离 Electron fixture，不接触真实用户数据。执行 `npm run verify:docs`、`git diff --check` 和 `git status --short`。动效只有经过实际观察才算核实；资料文字/静态设置截图不能证明轨迹。

## Failure Handling

只反向修改本任务的具体代码片段，保留已有拖动修复和其他并行工作。没有音译数据时不伪造音译；无法核实动效时保留现有播放行为并报告剩余证据要求。

## Verification Results

- 设置侧既有 2 项测试通过；renderer 既有 8 项测试通过。首次 renderer 命令缺少 `--experimental-vm-modules`，补足运行要求后通过，没有修改测试期望。
- Electron 首轮 6 项中 5 项通过，同时显示两条辅助行暴露字号计算不一致造成裁切。原文与辅助行改为使用同一适配字号；对应横/竖排测试复验通过，并在隔离 Electron 窗口截图核对。
- 演示使用独立模拟时间和自写短句；动画数值为参考实拍的近似拟合，不称为酷狗官方参数。
- 最终相关测试 16/16 通过（设置 2、renderer 8、Windows Electron 6）。Impeccable 定向检查无发现；`git diff --check` 通过。文档门禁首轮发现本计划状态行格式不符合解析规则，改用 `Status:` 后 `npm run verify:docs` 10/10 通过。
- 已核对可调演示的初始压缩、回弹中间帧及恢复状态，逐项操作四个参数、慢放、暂停、拖时间轴、结束后重放与从头播放；760px 与 320px 宽度均无内容裁切或横向溢出，没有脚本错误。演示浏览器和临时服务器已关闭。正式产品动效仍未改动。

## Done When

新增参数按原布局出现、保存并实际生效；重置不影响广播配置；既有拖动和缩放行为保持稳定；相关测试/文档通过并完成 diff 审查。动效研究的结论和证据局限明确，不冒称复刻完成。
