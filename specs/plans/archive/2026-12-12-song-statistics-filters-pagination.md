# 歌曲统计筛选与翻页

Status: Completed

## 范围与约束

歌曲统计原先每页 50 条，翻页回顶，日期和渠道单选。改为每页 100 条或组，翻页保留表格位置并清空选择，日期使用双列快捷范围和自选起止日期，渠道多选取并集。保留全部日期默认值、北京时间、单值渠道兼容、当前账号隔离与删除确认。不改数据库、分析口径或礼物页。

## 实施与验收

1. `queue-routes.js`、`song-statistics-filters.js`、`song-statistics-query-store.js` 沿用重复参数和统一页长。用查询、队列与存储测试验证多渠道含未记录、旧单值、分页、100 条删除和超限拒绝，更新 API 参考。
2. `song-statistics.js` 与表单菜单复用现有查询和多选逻辑。明细与分析常显两排筛选，库外榜仅用共享筛选，统计标签和数值同行。验证预设、自选应用与取消、渠道清空、翻页滚动和选择隔离。同步页面参考与使用指南。
3. 分析页星期热力图按北京时间每两小时合并，小时柱仍按小时。验证跨日边界、键盘读数与切换不重查。观众计数和占比按两列成组；检查偏好词条在单项、多项、快速切换及减少动态效果时的呈现。
4. 运行 `npm test -- "--file=test/songs/*song-statistics*.test.js" --file=test/songs/queue-service.test.js --file=test/storage/song-request-statistics-write.test.js --file=test/ui/frontend-select-menu-browser.test.js --file=test/admin/admin-page-composition.test.js --file=test/gifts/frontend-gift-history-selection.test.js`、`npm run verify:docs`，复核桌面交互、`git diff --check` 及状态。通过后归档；异常时只撤回本次修改，保留既有工作区改动。

## 验收结果

- 8 个文件的 100 项相关测试、29 项架构检查及文档检查通过。接口、页面参考和内置使用指南已同步。
- 在隔离 Electron 中，以内存 SQLite 的 205 条合成记录和实际查询模块提供统计响应。前后翻页和跳页保持 1527 像素的表格滚动位置，勾选清空，末页仅 5 条时自然收至可滚动范围。1024 像素宽时，完整自选日期和三渠道均可读，加宽刷新按钮后筛选并全选 100 条仍为单行页头。
- 星期图 84 格，最后一格读作周日 22:00–23:59，小时图仍为 24 根柱。已查看观众两列数据块，实测单项和多项偏好切换、快速连点及系统减少动态效果。切换时段和偏好维度均未新增统计查询。
