# 主播工作台跨端同步

Status: Completed

目标：同一主播通过中央主播中心与桌面双向编辑日程、备忘和待办。只改变工作台；不放开本机管理页，不上传粉丝档案、界面选择和提醒历史，不调整 B 站连接。

现有 `streamer-planner.js` 通过 `streamer-planner-storage.js` 写本机 v3 记录，提醒由主进程持有。保留旧数据和原有离线操作，未能确定归属的历史记录先由本人确认合并。旧服务端不可用时不清空本机记录。

1. 服务端按已验证主播在租户库事务中做逐项版本检查，提交后只通知版本；以服务器 `docs/protocol/`、租户测试和浏览器场景验证。不改动三项配置的原有同步规则。
2. 桌面主进程复用已有云连接、生命周期及账号边界，通过受限 IPC 提供工作台读写与变更信号；凭据不出主进程。验证身份切换、重连和资源释放。
3. 工作台控制器分账号持久化进度和待传更改，应用远端数据不回传；与原有提醒、草稿兼容。更新前端参考、主进程协议参考与应用内指南，验证保存、冲突及恢复。

验证：`node --experimental-vm-modules --test --test-concurrency=4 test/admin/streamer-planner*.test.js test/desktop/planner*.test.js test/cloud-sync/*.test.js test/desktop/weekly-schedule-electron.test.js test/admin/frontend-admin-toolbox.test.js test/admin/admin-page-composition.test.js test/admin/frontend-admin-runtime.test.js test/license/remote-license-response-budget.test.js`（Windows 枚举文件传入）、`npm run verify:docs`、两仓 `git diff --check` 和 `git status --short`。用隔离测试数据核对浏览器与客户端同步契约；不访问真实账号。完成条件为相关回归通过、说明本地与未上线范围；失败时停用新增同步接线，保留本机和云端记录，只撤回本任务改动，不覆盖并行修改。

## 2026-12-12 本地验收

- 桌面相关测试 299 项、架构 29 项、文档 10 项、JavaScript 语法检查通过。服务端按影响范围验收 19 个 Node 文件、5 个浏览器文件（58 项）和文档检查；非全量发布验收。
- 修复并回归：回执丢失后已删除的记录被再次提交、连续编辑两条待办时误用远端新标题为编辑基线、备忘截断留下空白、并发转待办产生重复、写入失败仍高频重试、切换到授权界面后旧账号提醒未撤销。
- 隔离 Electron 使用实际管理页、preload、IPC 和设备 HTTP/SSE 客户端；测试授权身份连接本地服务。手机视口通过正常网页登录。桌面添加待办、手机完成、手机新建提醒日程和备忘、桌面转为待办共 5 次操作，两端合计 5 次 PUT，各一条订阅、一次初始读取；版本回声未造成重复请求。只在初始化和日程变更时重建提醒队列。最窄浏览器视口 320×480。
- 未部署、未打包，未使用生产账号、实体手机或实际弹出系统通知。工作台的跨端使用需配套发布服务端和桌面客户端。
