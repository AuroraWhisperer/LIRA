# 城堡计数第三张卡

Status: Completed

城堡计数从最近一次出堡及当前冲刺，扩展为在原有 560px 卡片里按时间排列最近两次已出堡的轮次与当前轮。今天不足两次出堡时，按实际轮次显示。

- [x] 扩展 `src/bilibili/gift/blind-box-analysis.js` 的 `heartBoxProgress`，增加可空的 `previousCastleDraws`。沿用现有来源、日期、时间排序以及同批连续出堡口径。`src/server/overlay-projection.js` 公开同一字段，保留原字段供旧客户端使用。单次、成批出堡以及公开投影通过 `node --experimental-vm-modules --test test/gifts/gift-analysis-service.test.js test/overlays/overlay-projection.test.js` 验证。
- [x] 桌面预览、画布和独立源复用 `public/js/shared/blindbox-castle-card.js`。两张历史卡共用已有样式，引导图与示例展示三张卡。`node --experimental-vm-modules --test test/gifts/blindbox-canvas-preview.test.js test/gifts/frontend-blindbox-admin.test.js` 验证示例和实时投屏。隔离的 `/blindbox` 在 560px 宽卡片上显示 100、224、0 三轮，320px 窗口中换行。切换顺序、文案和颜色后，实测显示 0、224、100，两张历史卡同时应用设置。仅有一轮历史记录的旧数据和当日尚未出堡的数据分别显示两张、一张。
- [x] 隔离 Electron 从「组件 → 盲盒盈亏榜 → 城堡计数 → 示例预览」实测 4、15、7 三张卡在 560px 内等宽并排。独立投屏和画布共用同一渲染器。统计、公开字段、桌面与画布相关的 79 项定向测试通过。统计接口、投屏参考与组件使用说明已同步，使用说明配有三卡实拍。`npm run verify:docs` 通过。

本次沿用本机设置与账本。若需回退，仅撤回本次新增的统计字段和对应展示，保留同工作区已有的城堡计数和其他功能改动。

## 追加 · 总抽数与完成标记

- [x] 在原有遍历中累计 `heartBoxProgress.totalDraws` 并加入公开投影。总数覆盖今天同来源的全部有效抽数，包括已移出三卡的轮次、连开和待确定盈亏的盲盒。统计、投影、客户端、画布与设置的 115 项定向测试通过。
- [x] 桌面与画布的样式名称显示「城堡计数（仅限心动盲盒）」。共用渲染器在倍率旁显示总抽数，已获得文案后显示随状态文字着色的圆圈勾。隔离 Electron 验证了 26 抽的示例和完整样式名。560px 独立源实测原有带勾文案只画一个标记。模拟再出堡后，三卡从 100、224、0 变为 224、1、0，总数从 400 增至 401；当日零抽和缺少总数字段的旧数据也已核对。
- [x] 已同步统计参考、使用说明、桌面设置截图与投屏实拍。如需回退，可撤回追加字段及其显示，保留三卡统计和现有设置。
