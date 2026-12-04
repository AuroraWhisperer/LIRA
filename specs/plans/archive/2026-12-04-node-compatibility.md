# Node 版本兼容与本机更新实施计划

**Status:** Completed

**Goal:** 放宽没有故障依据的 Node 版本门槛，统一客户端发布说明与服务端兼容范围，并将本机 Node 更新到已核验的稳定 24.x。

**Architecture:** 客户端发布版本政策由 RELEASE_GUIDE.md 维护，构建和测试参考引用它。服务端继续由既有 node-runtime 校验入口执行版本约束，package engines、需求、验收与测试同步，不引入新的运行时管理器。

**Tech Stack:** Windows PowerShell、Node.js 24 LTS、npm、现有 node:test 与 better-sqlite3。

## 约束与当前依据

- 用户已授权子代理并行处理；主代理负责本机更新、计划和整体验证，两名子代理分别负责客户端文档和服务端兼容。
- 客户端兼容基线保留 24.16.0（Windows TCP 原生崩溃修复），取消必须使用最新 24.x、每次联网核对与机械追加全量测试。
- 服务端原先排除 24.19 及以后，是 better-sqlite3 在新 Node headers 构建后的清理钩子原生断言。官方 24.22.0 已包含 Node #63985 与 #65630 修复，故只保留已知故障区间 24.19–24.21。
- 保留已支持的 Node 20/22 区间，不把未知主版本或预发布版本纳入支持。不修改 HTTP/WS/IPC、持久化、鉴权、Electron 内置运行时或线上服务。
- 不提交、暂存、发布，不改变其他任务编辑或其暂存状态。下载、校验及隔离验证材料只放在各仓 tmp/。

## 实施与验证

- [x] 客户端：修改 RELEASE_GUIDE.md、docs/reference/engineering/build.md、docs/reference/engineering/test.md。记录实际 node -v，推荐稳定更新；仅具体不兼容、已知故障或适用安全修复将升级列为发布前置条件。本机构建 Node 的同 24.x 更新按实际影响验证，应用运行时/依赖升级仍按原风险流程。验证：npm run verify:docs、相关差异审查。
- [x] 服务端：在 D:/Work/lira-server 的 package.json、package-lock.json、src/lib/node-runtime.js 及现有所属测试中将范围改为 >=20.19 <21 || >=22.12 <23 || >=24 <24.19 || >=24.22 <25；同步 deployment-runtime、REQ-RUNTIME-001、AC-RUNTIME-001。验证：版本边界与拒绝行为、现有运行时选择/启动/原生数据库/礼物消费者测试、docs:check；隔离依赖的原生 GC 验证和官方修复源码核对。新 headers 源码重编译受本机编译工具限制，见下文。
- [x] 本机：官方 24.23.0 ZIP 与 MSI 通过 SHA-256 和安装包签名校验；MSI 正常安装退出 0，D:/Node.js/node.exe 为 24.23.0。服务端本机专用 runtime/node/node.exe 同步到同一官方二进制，原 24.15.0 已备份到服务端 tmp。npm 全局前缀和缓存配置保留，没有停止用户进程或自动重启。
- [x] 收尾：核对新终端 Node/npm 实际路径和版本；检查两仓任务差异、git diff --check 和 git status --short。记录实际运行证据、权限或验证限制。

## 失败处理与完成条件

先验证下载文件与便携运行时，安装失败时保留原安装并报告可执行的下一步；不以覆盖 MSI 管理文件或结束用户进程规避系统权限/文件占用。服务端新版本验收失败时定位具体原生故障，不删除旧故障保护以求通过。完成须文档一致、服务端新增范围有原生运行证据、本机更新经实际版本核实（或明确报告系统权限阻碍），并完成最终差异检查。

## 进展

- 2026-12-04：确认本机 D:/Node.js/node.exe 为 24.21.0、npm 10.9.0；MSI 安装，npm 全局目录与缓存分别为 D:/Node.js/node_global 和 D:/Node.js/node_cache。当前终端没有管理员令牌。官方最新 24.x 为 24.23.0（2026-11-30）。
- 使用 Windows 正常管理员授权完成 MSI 更新；注册表产品版本与新进程均为 24.23.0，安装后的 node.exe 与已校验官方 ZIP 中的 node.exe SHA-256 一致。npm 命令仍使用既有全局 10.9.0，prefix/cache 与更新前相同。服务端启动器实际选择 runtime/node/node.exe 24.23.0。
- 服务端 Node 24.23 下定向 49/49 通过：`node --require ./test/support/test-mode.cjs --test --test-concurrency=4 test/node-runtime.test.js test/verification-runtime.test.js test/app-lifecycle.test.js test/gift-catalog-store.test.js test/gift-catalog-shutdown.test.js test/gift-sync-cli.test.js`。显式 `LIRA_NODE_BINARY` 指向已校验 24.23 后 `npm run docs:check` 62/62 通过。客户端 `npm run verify:docs` 10/10 通过。
- 隔离安装的 better-sqlite3 12.11.1 通过 300 个内存库、330000 条临时 statement、65 次自然 GC，integrity_check 全部正常。本机没有 MSVC/Windows SDK，没有进行新 headers 的源码重编译；原生验证使用预编译包，另核对官方 24.21/24.22/24.23 hooks.cc，确认新版包含注册表和回调参数缓存修复。服务端证据保存于该仓 tmp/node-compatibility-2026-12-04/。
- 额外运行现有 `verify-song-roundtrip.cjs --working-tree` 时，当前服务端需要的 read_cache_revisions 表不在脚本的手写内存夹具中，5 个场景失败；旧 Node 24.15 同样复现，属于既有夹具与当前服务端漂移。本次未更改歌曲业务、该夹具或历史 server-contract.lock，也未声称跨仓歌库往返通过。
- 两名子代理完成实施与交叉复核；客户端用户手册和交互式引导无 Node 操作说明，服务端 UI 与 wire contract 未变，无需同步。未提交、暂存或部署。
