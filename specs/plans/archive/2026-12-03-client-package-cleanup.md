# 客户端冗余文件与安装包清理

Status: Completed

**目标**　把已退出客户端的文件移到仓库 `tmp/`，用实际 Windows 安装包核实分发内容。基线取自 6.4.6 的 `release/win-unpacked/resources/app.asar`。

**范围**　`src/bilibili/helpers.js` 的四个调用方只使用诊断记录、命令键、捕获窗口与粉丝榜数组读取。协议解析使用 `user-meta-extractor.js` 的勋章读取函数。`src/shared/utils.js` 的旧布尔解析也已没有调用方。`readAdminFragment` 组合的正式手册已撤下四张截图，历史评审有各自的原图。更新器通过 `builder-util-runtime` 在主进程加载 `debug` 的 Node 入口。

**兼容边界**　保留公开路由、字体兼容入口、动态组件素材、生产依赖入口与许可。验证构建放在 `tmp/client-package-cleanup-20261203/`，沿用现有依赖与安装器校验，保留 `release/` 的正式产物、`output/` 的作品和开发数据。

- [x] 用正式手册和 builder matcher 复现四张无引用截图。生产依赖用例也复现了 `debug/src/browser.js` 进入旧包。
- [x] 按原目录移出四张截图，逐文件校验 SHA-256，同时收起根目录下空的 NVIDIA 日志目录。备份两份 JS 后移除五个无调用的函数实现。截图共 124,912 字节，浏览器版 `debug` 为 6,103 字节，两份 JS 共减少 1,446 字节。
- [x] 定向测试 60 项通过，涵盖打包、安装器资源校验、管理页组合、B 站解析与消息处理。使用本地 Electron 构建普通 x64 NSIS 安装器，分别从原版和验证版 EXE 提取 ASAR 并核对完整性清单。两者均含 23 个生产依赖。验证版 Electron 在 Node 模式从归档加载 `NsisUpdater` 和 Node 版 `debug`，手册的 130 个图片地址经打包后的路由处理均返回 200。

**收尾与恢复**　按 ASAR 成员计，本次清理共减少 132,461 字节。`tmp/client-package-cleanup-20261203/files.json` 记录截图和代码备份的路径及摘要，`installer-audit.json` 保存两份 EXE 内嵌归档的核算。工作区同时含独立功能改动，安装器整体大小受两者共同影响。
