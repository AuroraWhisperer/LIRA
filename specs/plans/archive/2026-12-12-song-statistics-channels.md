# 歌曲统计渠道与视图

Status: Completed

修复前入队会把缺少的 SC 标记写成普通点歌，界面又用历史标记判断能否筛选未记录渠道。目标是让正常指令保留真实渠道，确实缺失时能查到明细、对齐总数。只在已有 `facets=1` 响应增加账号范围的 `hasUnknownChannel`，不改数据库、已有记录、队列来源、账号边界或其他筛选契约。

1. 在消息与入队入口区分已知来源和缺失标记，查询存储层按留存记录的 `is_sc` 返回候选。用队列与查询测试覆盖普通、SC、随机、手动、缺失和跨账号隔离；同步音乐服务和 API 参考。
2. 歌曲统计菜单、明细和圆环按实际缺失值显示，移除版本推断。调整三视图切换和库外榜排版，同步页面参考与使用指南。在隔离 Electron 查看正常、混合、全部未记录的读数与筛选，检查榜单排序与返回、空榜、快速切换、紧凑窗口、减少动效。
3. 运行 `npm test -- "--file=test/songs/*song-statistics*.test.js" --file=test/songs/queue-service.test.js --file=test/storage/song-request-statistics-write.test.js --file=test/ui/frontend-select-menu-browser.test.js --file=test/admin/admin-page-composition.test.js` 和 `npm run verify:docs`。检查差异、`git diff --check` 和 `git status --short`，以上条件通过后归档。失败时只撤回本任务改动，保留并行工作，不操作用户数据。

验收：新增缺失来源用例先复现了随机点歌被记为普通，修正后连同 SC、随机筛选与客户端消息测试共 139 项通过，文档检查 10 项通过。隔离 Electron 配合内存 SQLite 的模拟记录验证了 4 次普通加 1 次未记录分别为 80% 和 20%，只筛未记录为 100%，缺失清零后隐藏候选。1440×900 和 1024×680 下检查过排序与返回、空榜、滑动选中态、慢查询、快速切换及减少动效。未连接真实直播间。
