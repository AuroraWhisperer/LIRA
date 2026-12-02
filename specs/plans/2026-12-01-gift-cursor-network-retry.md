# 礼物补拉遇到短时断线

Status: Awaiting Verification

## 目标与现状

线上日志中的提前断开多发生在礼物游标读取。稳定运行时，一个读取超时就会使 `remote-gift-controller` 关闭已校验的实时流，重新探测来源并建立连接。优化目标是让单次传输故障只重试缺失记录，让持续故障仍能进入完整恢复。

## 所有者与边界

桌面礼物控制器持有事件流、游标拉取队列和可取消的退避计时器。稳定期每 10 秒核对一次，HTTP 终页确认同步时间，SQLite 事务提交最终礼物及游标。沿用来源与授权代次校验、服务端 `Retry-After`、既有鉴权和旧协议恢复。变更范围为当前桌面客户端的礼物补拉。

## 实施与验证

- [x] 在 `test/gifts/remote-gift-controller-reconciliation.test.js` 复现一次读取超时即进入 `ERROR`。修正后，等待期间收到的礼物通知和漏推的最终记录经一次游标 GET 各导入一次，全程共用一条流。
- [x] 在 `src/electron/remote-gift-controller.js` 复用现有计时器和串行队列。连续两次读取失败后按下一档退避完整恢复。实时流同时断开时，无论旧读取在新流打开前还是之后失败，都由新流追平游标。
- [x] 同步桌面主进程参考和礼物投影规格。`node --test test/gifts/remote-gift-controller*.test.js test/gifts/remote-gift-owner-isolation.test.js test/gifts/gift-retention.test.js test/transport/client-response-boundaries.test.js` 通过 75 项。文档及差异检查使用 `npm run verify:docs`、`git diff --check`。
- [ ] 含本改动的客户端发布后，用遇到问题的线路核对实际体验。

验收以模拟的 HTTP 次数、实时连接条数、游标、导入的礼物及恢复状态为准。若验证发现越过服务端退避、重复入账或来源串用，撤回本次控制器补丁再检查。正式版本的网络表现随客户端发布验证。
