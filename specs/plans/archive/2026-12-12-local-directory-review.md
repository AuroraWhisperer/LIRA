# 本地目录与旧更新包复核

Status: Completed

## 目标与边界

核实 `npm start` 与开发桌面的目录冲突、根目录空的 `NVIDIA Corporation/umdlogs` 的来源，以及旧安装遗留的 `pending/lira-setup-6.2.7.exe`。已安装用户继续使用原设备根与账号工作区。只修正已证实的问题，不搬迁旧库，不更改账号、安装器或更新协议，不处理个人 `tmp/`、用户成品及真实安装数据。

## 实施与验证

1. 以隔离目录复现桌面初始化后独立 Node 启动的结果。仅在独立调试入口解决默认路径冲突，保留显式数据目录、内嵌服务和 v2 降级保护；核对运行配置及启动回归。仅对可证实的空目录来源做局部修正，不改全局显卡设置。
2. 按 `desktop-user-data`、`account-workspace` 与迁移入口校正存储参考。用 `node --test test/storage/account-workspace-migration-device.test.js test/storage/account-workspace-migration.test.js test/desktop/account-workspace.test.js` 验证新旧工作区及来源保留。
3. 由 `src/electron/update-manager.js` 在 Windows 正式版更新器初始化时识别已过期的下载。只处理自身 `pending` 中有下载记录和内容证据的旧包，保留增量基包、新包、未知文件和链接；与更新检查互斥，失败不影响更新。同步更新参考，用 `node --test test/desktop/update-manager.test.js test/desktop/desktop-update-controller.test.js` 和隔离副本核实删除范围、失败处理及保留项。
4. NVIDIA Direct3D 实测：缺少 `ProgramData` 时在当前目录建空树。仅为缺少该变量的 Windows 测试子进程指定隔离目录。用 `node --test test/engineering/run-tests.test.js` 与单独的浏览器、Electron 夹具验证。
5. 执行 `npm run verify:architecture`、`npm run verify:docs`、`git diff --check` 和 `git status --short`，检查本次差异；不修改并行工作。没有发布或全仓行为变更，不运行全量安装、发布流程。

## 验证结果与回退

- 隔离复现：桌面初始化后，原 `npm start` 因 `Invalid migration journal` 退出。修正后默认调试目录和显式独立目录均能启动，显式指定桌面设备根仍拒绝降级。
- 以 6.4.3 的旧库验证账号升级，原库内容不变。同步了数据目录文档和应用内说明，未改动迁移规则或用户数据。
- 在 6.5.1 更新缓存副本上回收 6.2.7 下载和配套文件共 120.34 MiB，重复执行不再删除文件，增量基包校验值不变。更新器回归覆盖同版、新版、内容不符、链接、占用和下载中断。未替换已安装客户端。
- Direct3D 探针复现了缺少 `ProgramData` 时驱动在工作目录建空树的行为，无法追溯原始创建进程。移除项目根下已确认的空树后，用缺少该变量的浏览器和 Electron 夹具复测，项目根未再生成该目录。
- 定向回归、架构及文档检查通过。回退仅需撤销本次入口与回收逻辑，不恢复已过期下载、不迁移或删除任何用户工作区。
