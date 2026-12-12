# 世界地图渐进显示

Status: Completed

## 目标与边界

首次进入后先用随包日夜图绘制可操作的地球，支持 8K 的设备再平滑提升日图清晰度。保持城市、视角、缩放、旋转、节能和销毁行为。只调整管理页渲染，不改资源下载清单、本地服务、天气、偏好或其他面板。

## 现状与分工

`public/js/admin/world-clock/globe.js` 在首帧前等待 8K 日图解码与上传。隔离 Electron 窗口三次从展开面板到首次提交绘制为 753–978 ms，随包日图对照为 140–161 ms。单次整图上传会阻塞交互，分成 128 行的样本中单次耗时最高约 12 ms。

1. `index.js` 接入入口悬停预热；地球模块复用小图加载，先绘制再升级。复用 `test/admin/world-clock-browser.test.js` 验证慢高清图不阻塞操作、预热不重复请求、资源缺失时的显示。
2. 复用地球的可见性和销毁边界，分帧准备独立纹理，完整后再替换；异常时保留可用日图。隔离 Electron 使用本地真实图片对比首帧、升级前后视角、切页恢复和 GPU 资源释放。
3. 同步 `docs/reference/frontend/app.md` 及影像说明。用户入口与操作不变。执行 `node --experimental-vm-modules --test test/admin/world-clock*.test.js`、`npm run verify:docs`、`git diff --check`，核对改动和 `git status --short`。

## 2026-12-12 验收

- `globe-textures.js` 按 128 行分帧翻转和上传。整图翻转对照有约 60 ms 的帧间隔，分块后六轮测量未观察到首帧之后大于 26 ms 的帧间隔。
- 同一台机器的隔离 Electron 组件页用真实本地图片、模拟天气。三轮直接打开到首次绘制为 106–107 ms，三轮悬停后打开为 73–79 ms，切回为 30–31 ms；8K 在 863–903 ms 完成。最终显式调用 `window.createImageBitmap` 后复测直接打开 132 ms、切回 33 ms。计时到 WebGL 提交绘制，不是安装版整机启动时间。
- 悬停只读取两张随包图，打开补一张高清图，切回无重复读取。拖动和滚轮缩放后第 18 块切走，恢复后传完 32 块，选中城市屏幕坐标保持不变。普通窗口原生截图与离屏连续输出均可见地球。低纹理上限和解码失败时仍能缩放；上传中销毁删除两张活动纹理和一张临时纹理。
- `node --experimental-vm-modules --test test/admin/world-clock*.test.js test/engineering/esm-module-boundaries.test.js` 40 项通过。测试先用方向键接管默认城市定位动画，再核对替换前后的坐标。

## 完成和回退

首帧不等高清图，悬停不创建 WebGL 实例，升级不重置交互，切回不重读，失败或销毁不遗留待提交纹理；定向验证和文档检查通过后归档。异常时仅撤回本次地图实现、用例和文档对应片段，不回退工作区其他修改。
