# 登录与会话：Cookie 分区、加密快照与注入契约

> 涉及文件：[src/electron/music-auth-manager.js](../../../src/electron/music-auth-manager.js)、[src/electron/bilibili-auth.js](../../../src/electron/bilibili-auth.js)、[src/electron/music-login-window.js](../../../src/electron/music-login-window.js)、[src/electron/bilibili-login-window.js](../../../src/electron/bilibili-login-window.js)、[src/electron/main.js](../../../src/electron/main.js)（恢复时序与注入）

本文档是登录会话的**单一事实来源**，集中维护分区模型、登录地址、Cookie 域名与关键 Cookie、快照加密格式、恢复时序和服务端注入契约。辅助窗口行为（尺寸/导航/权限）见 [windows.md](windows.md)，IPC 通道见 [preload.md](preload.md) §2。

## 1. 分区模型

本节及下文的音乐和直播登录规则保持兼容；动态抽奖专用账号使用独立分区和持久化规则（见 §14），不复用直播登录。

`userData` 与 `sessionData` 共用固定的设备目录 `deviceDataDir/browser`。Electron 在此读取 Windows `safeStorage` 所需的 Chromium Local State。主进程在 `ready` 前根据授权索引选择工作区，业务数据写入 `deviceDataDir/account-workspaces/<slot>/data`。`<slot>` 是服务器源与已验证 `streamerId` 的摘要，等待登录时为 `signed-out`。下表列出各主窗口和平台使用的 Chromium 分区。[工作区路径与分区](../../../src/electron/account-workspace.js)

| 平台 | 分区 | 出处 |
| --- | --- | --- |
| 桌面管理页与登录页 | `persist:lira-<slot>-desktop` | [main.js](../../../src/electron/main.js) |
| QQ 音乐 | `persist:lira-<slot>-music-qq` | [music-auth-manager.js](../../../src/electron/music-auth-manager.js) |
| 网易云音乐 | `persist:lira-<slot>-music-netease` | [music-auth-manager.js](../../../src/electron/music-auth-manager.js) |
| 酷狗音乐 | `persist:lira-<slot>-music-kugou` | [kugou-music-auth.js](../../../src/electron/kugou-music-auth.js) |
| Bilibili | `persist:lira-<slot>-bilibili` | [bilibili-auth.js](../../../src/electron/bilibili-auth.js) |
| 豆包持久化会话 | `persist:lira-<slot>-lira-doubao` | [doubao-session.js](../../../src/electron/doubao-session.js) |

## 2. 登录 URL

| 平台 | 登录 URL | 出处 |
| --- | --- | --- |
| QQ 音乐 | `https://y.qq.com/` | [music-auth-manager.js:13](../../../src/electron/music-auth-manager.js#L13) |
| 网易云音乐 | `https://music.163.com/` | [music-auth-manager.js:22](../../../src/electron/music-auth-manager.js#L22) |
| 酷狗音乐 | 本地客户端扫码窗；主进程向 `https://login-user.kugou.com/v2/qrcode` 生成二维码，再轮询 `/v2/get_userinfo_qrcode` | [kugou-client-login.js](../../../src/electron/kugou-client-login.js) |
| Bilibili | `https://live.bilibili.com/` | [bilibili-auth.js:13](../../../src/electron/bilibili-auth.js#L13) |

> 历史文档曾把 Bilibili 登录 URL 误写为 passport 子域下的 `/login` 页面，已纠正。`passport` 子域仍在**允许导航域名**清单内（§3），登录窗口内的实际跳转不受影响。

## 3. 平台配置与 Cookie 过滤

音乐登录与认证模块会先调用 `normalizeMusicPlatform` 校验平台标识（只查配置对象的自有属性），仅接受 `qq`、`netease` 或 `kugou`（忽略首尾空格和大小写）。在创建 `BrowserWindow`、获取 `session` 或读写快照前，就会拒绝 `constructor`、`__proto__` 等原型链属性，且绝不回退到默认 `session`。

平台配置（来源 [music-auth-manager.js:9-27](../../../src/electron/music-auth-manager.js#L9-L27)、[bilibili-auth.js:10-22](../../../src/electron/bilibili-auth.js#L10-L22)）：

| 平台 | 允许 Cookie 域名 | 关键 Cookie（`keyCookies`） | 认证 Cookie（`authCookies`） |
| --- | --- | --- | --- |
| QQ 音乐 | `.qq.com`、`.y.qq.com`、`y.qq.com` | `uin`、`qqmusic_uin`、`qqmusic_key`、`qm_keyst`、`p_skey`、`skey`、`wxuin`、`p_uin`、`pt2gguin`、`superuin` | `qqmusic_key`、`qm_keyst`（任一非空） |
| 网易云 | `.163.com`、`.music.163.com`、`music.163.com` | `MUSIC_U`、`__csrf` | `MUSIC_U`（非空） |
| 酷狗 | 当前工作区音乐分区的本地客户端会话；兼容适用于 `https://www.kugou.com/` 的旧 Cookie | 本地域的 `lira_kugou_client_session`，或旧网页的 `KuGoo` / `kg_mid` / `kg_dfid` | 同一有效客户端会话中的账号 ID、令牌和设备上下文；旧网页会话仍按同一 `KuGoo` 校验 |
| Bilibili | `.bilibili.com`、`bilibili.com`、`.live.bilibili.com`、`live.bilibili.com` | `DedeUserID`、`SESSDATA`、`bili_jct` | 三者缺一不可（§4） |

音乐与 B 站的 Cookie 域名匹配共用 [cookie-details.js](../../../src/electron/cookie-details.js) 的 `matchesCookieDomains`：`domain === allowed`、`domain === hostAllowed`（剥离前导点）或 `domain.endsWith('.' + hostAllowed)`，支持子域名通配。B 站关键 Cookie 名单由 [bilibili-auth-cookies.js](../../../src/shared/bilibili-auth-cookies.js) 统一提供，直播、动态抽奖和大航海到期账号各自保留会话与登录判定。

**允许导航域名**（登录窗内跳转与外链判定，见 [windows.md](windows.md) §1–§2）：

| 平台 | `allowedHosts` |
| --- | --- |
| QQ 音乐 | `y.qq.com`、`i.y.qq.com`、`graph.qq.com`、`ssl.ptlogin2.qq.com`、`xui.ptlogin2.qq.com`、`ui.ptlogin2.qq.com`、`ptlogin2.qq.com`、`qq.com` |
| 网易云 | `music.163.com`、`interface.music.163.com`、`interface3.music.163.com`、`passport.163.com`、`reg.163.com`、`163.com` |
| 酷狗 | 客户端扫码窗只显示本地页面，禁止导航与弹窗；旧网页窗口的固定入口、成功回调和手机号验证限制仍由 [windows.md](windows.md) §1 约束 |
| Bilibili | `bilibili.com`、`www.bilibili.com`、`live.bilibili.com`，以及 `passport`、`api.bilibili.com`、`api.live.bilibili.com`、`space.bilibili.com`、`message.bilibili.com`、`member.bilibili.com`、`account.bilibili.com` 子域（完整清单见 [bilibili-auth.js:14-19](../../../src/electron/bilibili-auth.js#L14-L19)） |

匹配方式为 `host === allowed || host.endsWith('.' + allowed)`，仅接受 `https:`；音乐与 B 站登录窗口共用 [external-url-policy.js](../../../src/electron/external-url-policy.js) 的 `isAllowedLoginNavigation` 域名及协议校验。

## 4. 登录态判断

- **音乐平台** `getMusicAuthState(platform, dataDir)` 使用上表的认证条件。QQ 仅看 `qqmusic_key`、`qm_keyst` 之一，辅助 Cookie `p_skey` / `skey` 供 QQ Provider 使用。网易云仅看 `MUSIC_U`，保留 `__csrf` 用于请求。酷狗验证同一主 Cookie 中的账号 ID 与令牌，供本机 Provider 发起当前账号的请求。[音乐认证](../../../src/electron/music-auth-manager.js)
- **Bilibili** `getBilibiliAuthState(dataDir)`（[bilibili-auth.js:127-163](../../../src/electron/bilibili-auth.js#L127-L163)）：**`DedeUserID`、`SESSDATA`、`bili_jct` 三者全部存在**才判定为 `loggedIn`（比音乐平台严格）；`uid = Number(DedeUserID.value) || 0`，并单独标记 `hasSessdata`。

返回结构只包含登录态与快照元数据（不含 Cookie 值），完整 IPC 返回 DTO 字段见 [preload.md](preload.md) §2.2。

内部 `getMusicSessionState(platform)` 与 `getBilibiliSessionState()` 每次读取当前 Electron 分区中允许的 Cookie 并应用上述登录判断，只返回会话状态字段，不读取或解密 Cookie 快照。完整 `getMusicAuthState` / `getBilibiliAuthState` 复用该判断后，再补充 `encryptedSnapshotExists`、`lastSavedAt` 和 `encryptionAvailable`。

## 5. Cookie 快照加密

### 5.1 持久化

`persistMusicCookieSnapshot(platform, dataDir)`（[music-auth-manager.js](../../../src/electron/music-auth-manager.js)） / `persistBilibiliCookieSnapshot(dataDir)`（[bilibili-auth.js](../../../src/electron/bilibili-auth.js)）先取得并过滤各自分区的 Cookie，再调用 [cookie-snapshot.js](../../../src/electron/cookie-snapshot.js) 共享加密、原子写入与元数据读取：

1. 从平台分区读取全部 Cookie，按 §3 域名清单过滤
2. 通过 [cookie-details.js](../../../src/electron/cookie-details.js) 的 `toSerializableCookie` 构造快照对象 `{platform?, savedAt: ISO时间, cookies:[{name, value, domain, path:'/', secure, httpOnly, expirationDate}]}`，并将 `secure`、`httpOnly` 转为布尔值
3. **加密校验**：若 `safeStorage.isEncryptionAvailable() === false`，直接抛出异常，绝不降级写入明文快照（分区内现有 Cookie 保持不动）
4. 调用 `safeStorage.encryptString(JSON.stringify(payload))` 加密（Windows 底层为 **DPAPI**，按当前用户和本机绑定）
5. 将密文转为 Base64（UTF-8 文本），经 [atomic-file.js](../../../src/electron/atomic-file.js) 在同目录独占新建临时文件（权限 `0600`），写入完成后再原子重命名替换旧快照；仅在写入或替换失败时尝试清理临时文件，清理失败不掩盖原始异常，旧快照保持不变

| 平台 | 快照文件 | 出处 |
| --- | --- | --- |
| QQ 音乐 | `data/music-auth/qq.cookies.enc` | [music-auth-manager.js:41-43](../../../src/electron/music-auth-manager.js#L41-L43) |
| 网易云 | `data/music-auth/netease.cookies.enc` | 同上 |
| 酷狗 | `data/music-auth/kugou.cookies.enc` | 同上，仅保存有效账号会话 |
| Bilibili | `data/bilibili-auth/cookies.enc` | [bilibili-auth.js:28-30](../../../src/electron/bilibili-auth.js#L28-L30) |

完整认证状态在 `safeStorage` 可用时检查快照文件。相同路径、加密服务实例和文件标识（`ino`、大小、修改与状态变更时间）可复用上次成功解密的 `savedAt`。原子写入后清除该缓存。文件存在但解密或解析失败时返回 `encryptedSnapshotExists: true`、`lastSavedAt: ''`，下次读取重试。登录判断始终读取当前分区，B 站资料查询使用同一次域名过滤得到的身份和请求头。

酷狗在当前工作区使用 `kugou.cookies.enc.pending` 记录尚未完成的操作。文件包含旧网页的 `replace`、客户端提交的 `client-replace` 或 `logout`。操作期间，认证状态返回 `encryptedSnapshotExists: false` 和空的 `lastSavedAt`。客户端扫码确认后，主进程先校验账号、令牌和设备上下文，再替换旧网页登录。客户端会话存入当前音乐分区的保留域 `https://lira-music-session.invalid/`，Cookie 使用 `HttpOnly`、`Secure`、`SameSite=Strict`，与快照回执一样不会加载页面或发送到酷狗。令牌只由主进程组装成 Provider 请求所需字段，快照继续由 safeStorage 加密。客户端会话存在但无效时不能退回旧网页账号。保存期间取消会清理半写入的会话；扫码确认前取消不修改原账号。启动遇到 `client-replace` 时只清理未提交会话，不能根据仍存在的 Cookie 自动完成授权。公开认证状态仅增加 `authKind: client | web`，不返回账号 ID、令牌或设备标识。[酷狗快照管理](../../../src/electron/kugou-music-auth.js)

### 5.2 恢复

旧版酷狗网页扫码窗在打开前先为已有快照写入 `replace`，写入失败会阻止开窗。只有本次开窗新建了标记、开窗前和窗口全程都没有可发给官网首页的 `KuGoo` 主记录、正常关闭时分区仍为空账号，并且前后两次核对的是同一份快照摘要和本地回执，才撤销本次标记，保留原备份的恢复资格。中途出现过主记录（即使随后消失）、已有中断标记、回执丢失、读取失败、窗口异常销毁或账号操作取消时，保留原有恢复屏障。客户端扫码窗在确认授权之前不启动账号替换。

酷狗恢复加密快照时同时核对当前音乐分区的本地回执。主进程在专用的本地 Cookie 来源保存快照文件的 SHA-256 摘要，随账号替换和退出一起撤销。只有缺少客户端会话及 `KuGoo` 主记录、实时分区可读、无待处理操作且回执与文件匹配时才恢复。完整清空分区或回执不相符时，由用户重新扫码。实时主记录有效时，以当前账号和令牌更新已有备份。主记录无效（包括 `t=0`）时删除旧备份。改写前先原子写入 `replace`，完成后移除标记。改写中断后重启，有实时主记录就重新处理，主记录已消失就丢弃未确认的备份。读取分区失败时跳过本次恢复。[酷狗会话恢复](../../../src/electron/kugou-music-auth.js)

`replace` 已落盘时，回执的临时 I/O 故障会留下标记。当前可读的账号仍可播放，后续保存或启动恢复时重试备份。若写标记、删除旧快照和截断旧快照均失败，仍尝试撤销分区回执，并锁定此次会话的凭据读取，直到可以安全处理旧备份。

显式退出酷狗时，先原子写入 `logout`，随即停止提供该分区的请求凭据。随后清空分区，等待 Chromium 将 Cookie 变更写入磁盘，删除快照，最后移除退出标记并返回退出结果。清理中断或文件被占用时，退出标记继续生效，再次退出或下次启动会重试清理。[退出与恢复回归测试](../../../test/music/music-auth-manager.test.js)

进入公共恢复流程后，`restoreMusicCookieSnapshot` 与 `restoreBilibiliCookieSnapshot` 解密各自的备份。文件缺失、加密不可用或解密解析失败时返回 `null`。成功后按快照顺序核对当前分区，名称、域、路径、值、`secure`、`httpOnly`、到期时间均相同的条目可跳过，缺失或不同的条目逐条写回。公共恢复器读取现有 Cookie 失败时按完整快照恢复。详见 [公共快照实现](../../../src/electron/cookie-snapshot.js)。

`toElectronCookieDetails`（[cookie-details.js](../../../src/electron/cookie-details.js)）：`url` 由 `protocol(secure ? https : http)://domain(去前导点)+path` 组装，写入时保留 `domain` 前导点；`expirationDate` 仅在 `Number.isFinite` 时设置 — **会话 Cookie（无过期时间）恢复后仍是会话 Cookie，重启后可能丢失**。

## 6. Bilibili 明文导出

完整 Cookie 仅保存在 Electron 持久化分区和 `safeStorage` 加密快照中，不再导出明文。在保存加密快照、启动恢复及退出登出时，会自动删除历史遗留的 `data/bilibili-auth/cookies.txt`，且不读取或迁移其中内容。加密不可用时直接报错，不降级生成明文文件。测试见 [Cookie 存储回归](../../../test/bilibili/bilibili-cookie-storage.test.js)。

## 7. 登出

`logoutMusicAccount(platform, dataDir)`（[music-auth-manager.js:163-169](../../../src/electron/music-auth-manager.js#L163-L169)） / `logoutBilibiliAccount(dataDir)`（[bilibili-auth.js:179-188](../../../src/electron/bilibili-auth.js#L179-L188)）：

1. 清理平台分区存储：`clearStorageData({storages:['cookies','localstorage','indexdb','websql']})`
2. 删除 `.enc` 快照文件
3. Bilibili 额外删除 `cookies.txt`
4. 返回最新认证状态

音乐浏览器缓存清理由 `clearMusicBrowserCache` 负责：依次清除各音乐分区的 HTTP 缓存（`session.clearCache()`）和 CacheStorage（`clearStorageData({storages:['cachestorage']})`），完成后将该平台加入返回的 `cleared` 列表。该操作不会影响登录 Cookie 与加密快照，管理页的「清空歌库及使用记录」通过 `musicAPI.clearCache()` 触发。

### 7.1 登录、退出与替换竞争

[desktop-auth-controller.js](../../../src/electron/desktop-auth-controller.js) 按既有平台分区管理操作顺序：

- 退出、重新登录、云端替换会取消旧登录窗口；先等待窗口关闭及已开始的 Cookie 保存，再清除或替换凭据。
- 恢复、导入、退出按请求顺序串行执行，后一次替换保留完整新账号；交互登录不占住写入队列等待用户，避免阻塞退出。
- 旧登录完成时由代次检查返回 `{cancelled:true,snapshot:null,state:{loggedIn:false}}`，不将云端替换误判为本地登录成功。
- 窗口关闭会等待已触发的 800ms 保存任务；导航失败也等待关闭任务结束。主进程退出先取消并等待这些任务，再关闭后端。

验证见 [真实 Electron 时序测试](../../../test/desktop/desktop-auth-race-electron.test.js) 及 [退出装配测试](../../../test/desktop/electron-shutdown.test.js)。

内部方法 `getBilibiliSessionRevision()` 仅向后端认证适配器只读提供 B 站账号操作代次（由主进程注入为 `getSessionRevision`）。每次账号操作开始时递增代次，使此前已入队的 AI 任务失效；新任务则绑定最新代次和当前 UID。该接口仅供主进程与内嵌后端内部使用，不暴露给渲染进程或 IPC。验证见 [desktop-auth-diagnostics.test.js](../../../test/desktop/desktop-auth-diagnostics.test.js) 和 [AI 会话回归](../../../test/ai/ai-assistant-session.test.js)。

随机点歌通过私有 `getRequestIdentity` / `getIdentityRevision` 注入回调复核真实登录身份：`desktop-auth-controller` 在恢复、导入、退出完成及当前登录窗口的状态读取中记录 UID 与登录状态变化，同账号 Cookie 替换和仅打开登录窗口不推进身份代次。`getBilibiliRequestIdentity()` 等当前非交互写入完成后通过 `getBilibiliSessionState()` 读取当前身份，不读取快照元数据；读取期间账号操作或身份变化则重新读取，避免把 Cookie 替换时的临时空分区误判为退出。窗口内状态读取不等待写队列，旧窗口取消后的读取不再更新身份。随机点歌在异步读取后、入队前检查该代次及独立的房间变化代次，见 [随机点歌 API](../backend/api.md#8-播放队列域queue)。

## 8. 会话恢复时序

`startDesktopApp` 中，快照恢复**先于服务器启动**（保证音乐与弹幕 Provider 首次 API 调用就带 Cookie，见 [main.md](main.md) §2）：

```text
restoreMusicCookieSnapshots()    # Object.keys(MUSIC_LOGIN_CONFIG) → qq → netease → kugou
  └─ restoreBilibiliCookieSnapshot()                                                    [main.js:613-615]
      └─ desktopRuntime.start(serverOptions) → 内嵌 HTTP 服务启动                        [main.js:120-139]
```

顺序约定：三个音乐平台依次为 `qq`、`netease`、`kugou`；音乐整体先于 Bilibili；全部先于服务器启动与主窗口创建（出处 [main.js:117-141](../../../src/electron/main.js#L117-L141)）。

## 9. 登录完成检测与窗口时序

检测语义（窗口形态与权限边界见 [windows.md](windows.md) §1–§2）：

| 机制 | 说明 | 出处 |
| --- | --- | --- |
| Cookie 变更主路径 | `cookies.on('changed')` 在没有进行中认证读取时立即读取当前会话状态；重叠事件合并，并触发 800ms 防抖快照落盘 | [login-window.js](../../../src/electron/login-window.js) |
| 1.5s 轮询兜底 | `setInterval(checkLoginComplete, 1500)` 兜底（防止漏掉 Cookie 事件） | 同上 |
| 自动关闭 | 检测到 `loggedIn` 后登录窗自动调用 `close()` | 同上 |
| 最终快照 | 窗口 `closed` 时等待已有写入，再强制落盘一次（主动取消时跳过），读取含快照元数据的完整认证状态，随 Promise 返回 `{snapshot, state}` | 同上 |

音乐与 Bilibili 均由共享窗口的 `loginCheckInFlight` 保证同一窗口最多存在一个进行中的认证检查，并由 `loginCloseRequested` 防止重复自动关闭；读取失败后释放标记，由后续 Cookie 事件或 1.5s 轮询重试。窗口销毁后不再开启检查；最终关闭快照与状态读取保持独立。音乐与 B 站窗口的写入、状态读取和导航错误经注入的桌面日志统一脱敏，B 站另保留固定认证诊断摘要（见 [windows.md](windows.md) §2–§3）。

完成检测分别调用 §4 的 `getMusicSessionState` / `getBilibiliSessionState`，不因检测重复读取或解密备份。Bilibili 通用窗口兼容仅提供 `getBilibiliAuthState` 的注入适配器；抽奖和到期同步的独立账号适配器只读取各自会话，不调用直播账号的完整状态读取。

## 10. Cookie → API 请求头

头像 CDN 代理 `BilibiliApiClient.fetchAvatarImage` 不携带 Bilibili Cookie，保留 HTTPS/`hdslb` 域名、`Referer` 和图片响应检查；其他需要认证的 Bilibili API 请求头保持不变。

`getMusicCookieHeader(platform)`（[music-auth-manager.js:155-161](../../../src/electron/music-auth-manager.js#L155-L161)） / `getBilibiliCookieHeader()`（[bilibili-auth.js:165-171](../../../src/electron/bilibili-auth.js#L165-L171)）：实时从平台分区读取允许域名内的全部 Cookie，过滤空名称或空值后拼接为 `"name1=value1; name2=value2; ..."`。`getBilibiliUid()`（[bilibili-auth.js:173-177](../../../src/electron/bilibili-auth.js#L173-L177)）返回 `DedeUserID` 数值。

酷狗只取 §3 列出的 Cookie。从同一条认证记录提取账号与令牌后交给本机 Provider。渲染进程收到登录状态和快照元数据，扫码会话取自当前 LIRA 工作区的酷狗分区。

`getBilibiliAccountProfile(dataDir)` 先复用上述登录态判定，再用当前 Cookie 调用 `nav` 接口读取登录账号的昵称和头像，并核对返回 UID 与当前 UID 一致；该查询失败时回退到原有用户卡片接口。正常只请求一次，回退时最多两次，各沿用资料查询的 8 秒超时。仅向渲染进程返回 `{uid, name, avatarUrl}`（头像地址经 `hdslb.com` HTTPS 白名单归一化），不返回 Cookie。资料查询独立于登录态 IPC，两条查询均失败时不会阻塞登录窗口完成或改变登录判定，页面继续显示当前 UID。

调用方：

| 调用方 | 数据 | 文档 |
| --- | --- | --- |
| 音乐 Provider 注册表 | `getSessionState` 检查分区登录态，UI 用 `getAuthState` 读取含备份信息的状态。内部 `getRequestSession` 从同一次分区读取生成状态与请求头，健康检查额外读取备份元数据。后续独立请求通过 `getCookieHeader` 等入口核对当前凭据 | [音乐服务](../backend/music/services.md) |
| Bilibili 弹幕/API 客户端 | `refreshBilibiliAuthCache` 缓存 `cookieHeader` + `uid`，供 WS 握手与 API 请求使用 | [../backend/bilibili/protocol.md](../backend/bilibili/protocol.md) |

## 11. 服务器注入契约

Electron 主进程以适配器形式把认证接口注入 `desktopRuntime.start`（服务器端契约见 [../backend/server-core.md](../backend/server-core.md) §5）：

```js
desktopRuntime.start({
  host: process.env.HOST || '127.0.0.1',
  startPort: 3000,
  musicAuth: desktopAuth.musicProviderAuth,
  bilibiliAuth: {
    getAuthState: () => bilibiliAuth.getBilibiliAuthState(dataDir),
    getCookieHeader: () => bilibiliAuth.getBilibiliCookieHeader(),
    getUid: () => bilibiliAuth.getBilibiliUid(),
    getSessionRevision: () => desktopAuth.getBilibiliSessionRevision(),
    getRequestIdentity: () => desktopAuth.getBilibiliRequestIdentity(),
    getIdentityRevision: () => desktopAuth.getBilibiliIdentityRevision(),
  },
});
```

桌面 IPC 注册表与内置服务器共享 `musicProviderAuth` 的读取回调。带凭据的组合结果限 Provider 内部使用。桌面登录状态页通过 `music:get-auth-state` 调用 `getMusicAuthState` 取得备份信息。独立 Node 调试模式使用降级认证。参见[桌面认证控制器](../../../src/electron/desktop-auth-controller.js)、[服务器启动接线](../../../src/electron/main.js)和[服务端契约 §1](../backend/server-core.md)。

### 11.1 本地管理凭据与展示页隔离

[desktop-request-auth.js](../../../src/electron/desktop-request-auth.js) 从仅限主进程调用的 `runtime.getApiToken()` 获取本地管理 Bearer 令牌，并与媒体规则共用唯一的 `session.defaultSession.webRequest.onBeforeSendHeaders` 监听。凭据不进入 HTML、URL、preload 返回值或渲染进程存储；默认调试入口为 `npm run desktop`，匿名浏览器不获得管理权限。

自动附带认证头同时要求当前主窗口的 `webContentsId`、对象和 `session` 精确匹配，发起请求的 frame 必须存在、未被销毁且没有父级 frame，且 `processId` / `frameToken` 与当前 `mainFrame` 一致。已提交文档必须是精确服务源的 `/`、`/admin`、`/settings`、`/songs`，目标仅限同源 `/api/*` 和对应协议的 `/ws`；初始空文档、`about:blank` 和同源 `/license` 只允许引导上述管理 HTML 的 GET/HEAD。登录分区、隐藏导出窗口、子 frame 和旧文档不能借用管理凭据。Electron 会把部分 Worker 请求归到管理 `mainFrame`，frame 校验无法区分它们；因此管理 HTML 强制声明 `worker-src 'none'`，禁止 Dedicated/Blob/Shared/Service Worker 启动。

重定向每一跳都会重新校验，并按请求 ID 剥离先前附加的管理头；请求完成或失败后清除记录。窗口监听由该模块统一绑定和清理；应用进入关闭终结阶段后撤销自动附带认证头的能力，正常关闭仍先完成播放快照冲刷。已卸载文档的 beacon 不放宽认证，桌面退出继续使用既有 IPC 冲刷握手。

展示页 HTML 使用各自独立的专属访问令牌，并强制启用 `CSP: sandbox allow-scripts`，不保留同源身份。三个管理预览 iframe 同时声明该 sandbox；时钟配置与开场音量仅向绑定的 `contentWindow` 以 `postMessage(..., '*')` 发送展示值，子页面校验父窗口和页面 URL 对应的服务源。这样展示脚本无法通过 `parent.fetch` 或父 DOM 借用主框架权限；服务端按展示权限范围校验 `Origin: null` 请求，不会把不透明源（`Origin: null`）本身当作身份凭据。

验证：[desktop-request-auth.test.js](../../../test/desktop/desktop-request-auth.test.js) 与 [desktop-request-auth-electron.test.js](../../../test/desktop/desktop-request-auth-electron.test.js)。后者在 Windows Electron 环境使用临时配置目录和本地测试服务，覆盖管理引导/重载/许可恢复、HTTP/WS/beacon、重定向、不透明源 iframe、四类 Worker 被 CSP 阻止、真实时钟预览、开场音频及带头像和礼物图片的主进程导出截图；主窗口启用 `sandbox: true`，并验证真实 preload 的许可调用和事件订阅，不使用真实用户数据。

## 12. 安全边界总览

各平台登录与本地管理凭据遵循两项总体约束（分项规则见 §1–§6 及 [windows.md](windows.md)）：

- **凭据不出主进程与受控分区**：明文 Cookie 值、DeviceBearer 令牌与设备私钥不进入渲染进程存储、URL、IPC 返回值或日志。
- **默认拒绝（fail-closed）**：任一平台在加密不可用、来源不匹配或身份代次失效时直接拒绝操作，不降级生成明文凭据文件或放宽权限校验。

## 13. 云端 Bilibili 凭据同步边界

远端网页登录成功后的 Cookie 只通过 DeviceBearer 的 `GET /api/device/bilibili-credentials` 返回给 `licenseManager.getBilibiliCredentialsInternal()`；该方法使用不做响应清洗的 `withAuthorizedSecret`，但仅由 [cloud-sync-controller.js](../../../src/electron/cloud-sync-controller.js) 在 Electron 主进程内调用，不注册 IPC，也不进入 preload、渲染进程、本地 HTTP、URL 或日志。主播网页端只能获得登录状态、UID、修订号和二维码状态。

云端导入调用 `replaceBilibiliCookieHeader(dataDir, cookieHeader)`：先拒绝空值、超过 12000 字符、CR/LF/NUL、非法 Cookie 名或缺少 `DedeUserID` / `SESSDATA` / `bili_jct` 的请求头；再清空当前工作区 Bilibili 分区的 Cookie / localStorage / IndexedDB / WebSQL，把解析出的 Cookie 写到 `.bilibili.com`，最后立即调用 `persistBilibiliCookieSnapshot` 生成 `safeStorage` 加密快照。云端解绑调用 `logoutBilibiliAccount`，清除分区、加密快照和遗留明文文件。如果分区已经改变而快照写入或清理失败，账号操作队列会复读实际分区身份。确认 UID 或登录态变化时发送既有刷新事件，设置页重新读取本机状态，云同步仍收到原始失败以便重试。

本地扫码登录和退出由 `cloud-sync-controller.loginBilibili` / `logoutBilibili` 在发起时绑定当前 LIRA 账号和同步生命周期；切换账号或失去授权时会立即取消旧登录窗口，待其落盘结束后再清理残留分区和快照，过期登录结果不会污染新账号的待同步标记（dirty）。上传时重新枚举当前账号分区，以同一组允许域 Cookie 判断登录态并生成请求头。读取完成后再复核账号、会话代次及待退出意图。退出时会先按账号持久化退出意图，再清空本地登录态；若云端 `DELETE` 失败或客户端重启，会持续重试，且在云端确认前禁止重新导入旧云端 Cookie。同一账号后续主动登录成功会覆盖旧退出意图，其他账号不会受其影响（持久格式见 [存储契约](../backend/storage.md#8-云端-scope-的本地落盘)）。应用云端凭据不会触发本地 IPC，也不会引起反向同步。接口传输格式见 [../backend/api.md](../backend/api.md) §0.3，同步调度见 [main.md](main.md) §2.2。

云端读取捕获桌面会话代次，导入/解绑携带仅限主进程的 `isCurrent` 检查。`desktop-auth-controller.js` 在认证队列实际执行前复核会话、账号、同步生命周期及待同步状态；本地登录/退出进行中直接放弃云写入，不取消交互登录。用户操作入队即推进会话代次，旧 GET 或排队导入不能在退出完成后重新写 Cookie 或快照。主动本地操作仍串行执行并保留原结果，未失效的后续云同步可正常恢复。

凭据正文的修订号低于本轮摘要时，桌面保留当前登录态和已确认的修订号，等待重新读取。退出 DELETE 的回执丢失后，只有账号、待退出操作和本地会话代次仍匹配，且权威凭据已确认退出，才清除待退出意图。

交互认证收尾后立即为当前授权账号再对账，补上旧登录清理期间被认证队列跳过的云端恢复；该对账不会把旧操作标记为新账号待同步，也不必等待 10 分钟兜底轮询。

## 14. 动态抽奖专用账号

[dynamic-lottery-auth.js](../../../src/electron/dynamic-lottery-auth.js) 是抽奖认证模块；[dynamic-lottery-auth-store.js](../../../src/electron/dynamic-lottery-auth-store.js) 只管理其 Chromium Cookie 与加密快照。入口在桌面「百宝箱 → 动态抽奖」，由主进程授权管理器提供可信服务器源、原始 `streamerId` 与 `getAuthorizationGeneration()` 登录生命周期，不接受渲染进程指定账号作用域。服务器源复用 `normalizeRemoteRootOrigin`；本地命名空间为 `lottery-v2:` 加 `sha256(JSON.stringify([origin, 原始streamerId]))`，覆盖登录、活动、结果、回执及账号预算。抽奖私有 `getIdentity().streamerId` 沿用字段名但承载该命名空间，原账号编号另存 `accountId`，两者均不发送给渲染进程或 B 站。内部 `authorizationEpoch` 保存登录生命周期代次：正常令牌续期保留采集及网页会话，重新登录、激活/换账号、阻断清理和退出仍使旧操作失效。

| 项目 | 规则 |
| --- | --- |
| 分区 | `persist:bilibili-dynamic-lottery-lottery-v2-<hash>`，hash 使用上述服务器源/账号二元组；不读取 `persist:bilibili` 或旧单 ID 分区 |
| 登录 URL | `https://passport.bilibili.com/login`，HTTPS Bilibili 域内导航；受限登录窗口无 preload、启用沙箱与上下文隔离 |
| 快照 | `dataDir/dynamic-lottery-auth/lottery-v2-<hash>/cookies.enc`；`safeStorage` 加密 `{version:2,serverOrigin,streamerId:原始账号编号,cookies}`，写盘前复核授权代次并原子替换加密文件。控制器复用关窗时的保存结果与账号状态，保存失败可补试一次，已保存但状态读取失败时只重读状态 |
| 恢复 | 当前可信主体首次使用时按需恢复；完整 Chromium 登录优先，快照主体必须一致，过滤域名/过期/无效 Cookie；失败在本功能报告，不影响其他启动 |
| 展示状态 | API 源下三项有效 Cookie 均非空、UID 是十进制字符串；只供登录展示，不构成动态作者身份或在线有效性证明 |
| 内部读取 | `getIdentity()` 只返回可信 LIRA 作用域；`getContext()` 绑定本专用分区与 `createLotterySession`。桌面组合根将这两个读取回调注入内嵌抽奖运行时，不调用直播 Cookie getter，也不向 preload 导出 |
| 退出/切换 | 等待取消的登录窗口与在途写入，再只清除当前作用域分区和快照；授权变化丢弃旧结果，退出与重新登录使旧 `sessionEpoch` 失效；不删抽奖历史 |
| 退出软件 | 注销 IPC、取消窗口并排空认证操作（完整退出排空顺序见 [main.md](main.md#7-关闭序列与播放状态冲刷)） |
| 网络与同步 | 状态读取不请求 B 站；作者/关注验证仍由 Provider 的受控调度执行。专用凭据不注入直播或云同步，也不暴露给渲染进程 |

`getIdentity()` 的内部 `signal` 由抽奖认证模块维护；切换授权生命周期、专用账号重新登录/退出或释放时取消旧 `signal`，正常令牌续期保留它。领域采集、开奖和请求退避沿用该取消信号；运行时在接纳新操作前只排空已取消的旧任务，再核对命名空间、授权代次与 `signal`，避免旧退避阻塞新账号或在切走再切回时恢复旧操作。该接口不向渲染进程暴露，已消耗预算和限流规则保持不变。

旧单 ID 分区、v1 快照及没有服务器源的业务数据原样保留，不按当前服务器自动认领或删除。发现旧快照且新分区未登录时返回 `LOTTERY_AUTH_RELOGIN_REQUIRED`，IPC 按公开 warning 白名单透传该码，界面提示重新登录并说明旧数据尚未关联；未列入白名单的内部提示不传给渲染进程。仅重新登录不会把旧活动归入新作用域。同服务器源/账号的新快照可跨重启恢复，异服务器源即使账号编号相同也互相隔离。

IPC 与返回字段在 [preload.md](preload.md) §2.3 登记。百宝箱已接入用户主动采集、随机排序和按需关注核验/递补。操作开始、每个出站请求及提交前都会复核会话；预算等待期间定期复核，账号变化使旧工作暂停。当前限制与后续验收见 [实施计划](../../../specs/plans/2026-09-14-bilibili-dynamic-lottery.md)。

## 15. DeviceBearer 请求的主体与生命周期

桌面主进程在 `ready` 前同步读取 `deviceDataDir/license/desktop-accounts.json`。`readStartup()` 返回 `{active, signedOut}`，`active` 是 `{origin, streamerId}` 或 `null`。登记表原子保存活动槽、退出标记、按服务器与主播 ID 隔离的设备身份及待撤销回执。快捷凭据与软件私钥使用当前 Windows 用户的 `safeStorage` 加密。[账号登记表](../../../src/electron/license/desktop-accounts.js)

普通版和硬件登录版都支持本机密码回填。勾选保留密码并成功注册或登录后，登记表在该账号的可选 `savedPassword` 字段保存截止时间和 `safeStorage` 密文。密文内含授权服务器、主播 ID、用户名、密码与截止时间，解密时核对归属及有效期。首次保存或成功更换密码后有效 30 天，重复使用同一已保存密码、重启及续期沿用原期限。过期后停止回填，在读取选择器或下次写登记表时删除密文。退出保留有效密码，忘记账号、取消勾选后成功登录或服务器明确拒绝已保存的密码时清除对应记录。系统加密不可用时可手动填写。[账号登记表](../../../src/electron/license/desktop-accounts.js)

首次覆盖升级从等待登录的工作区读取旧设备根的 `license-state.json`。若一次重绑丢失回包，服务端可能已接受 `device-key.pending.bin` 中的私钥。主进程先用这把待定钥签署原设备的挑战。待定钥不可读，或服务端明确返回 `401 SIGNATURE_INVALID` 时，才尝试与原公钥匹配的 `device-key.bin`。主进程核对会话的 `streamerId`、`deviceId`、`licenseId` 及受保护 `/profile` 的主播 ID 和用户名。验回后把有效钥存入原账号槽，保留两份旧文件。`readVerifiedLegacyIdentity()` 在取得证据前返回 `null`，验回后可读取 `safeStorage` 加密的历史归属。若管理员恢复可能替换服务器上的原钥，主进程先保存已验回的身份。退出或忘记账号后仍可读取这份迁移证据。[账号登记表](../../../src/electron/license/desktop-accounts.js)

如果甲暂时离线而先登录乙，登记表会保留甲的原身份和密钥位置，选择器显示甲为需要密码的账号。再次选甲时，主进程先通过服务端验证密码，再完成上述原钥验证。乙仍在线或已经退出均可走这条路径。乙使用自己的端口，验回的甲保留原浏览器源端口 3000。完成升级后，甲再次主动登录使用登记表中已验回的设备凭据。主动退出会阻止启动、唤醒和「重试」自动登录。网络中断时的自动重连受退避、次数及服务端 `Retry-After` 约束。[授权管理器](../../../src/electron/license/license-manager.js) · [账号端口分配](../../../src/electron/account-workspace-ports.js)

在切换账号页手动输入当前账号时，主进程核对现有授权仍有效、规范化用户名和已提交的工作区归属一致，直接返回当前工作区；直接 IPC 登录调用也执行此规则，不受选择器开关状态影响。这条路径不验证或保存新填的密码、不签发替代会话，因此取消或迟到回包不会使原会话失效；明确取消保存密码时，仍清除该账号的本机密码记录。授权失效、退出后登录、注册和显式设备恢复仍走原验证流程；切到其他账号仍通过对应工作区就绪流程。

原电脑退出或切换后，密码登录调用 `/api/device/login/start`。有已保存的软件设备钥时附原 `deviceId` 和公钥摘要，核对挑战中的三个归属 ID，再签名提交 `/api/device/login/verify`。服务器验回原钥和登记指纹后核发原设备的新会话。指纹不匹配或原钥丢失则提示领码。旧服务明确拒绝新字段时，用原请求格式验密。硬件绑定沿用原硬件挑战，快捷凭据仅由硬件验证签发。硬件登记使用 `key-enrollment/start` 的证明挑战，`activate` 复核证明及管理员码。新电脑和重装均填同一个验证码框，管理台为该账号发码，由服务端匹配设备。旧接口的 `recover_device` 仍按原码授权。软件候选密钥按服务器与提交账号隔离暂存。每次候选认证分别核对返回会话的三个 ID、到期时间和提交代次。[设备登录流程](../../../src/electron/license/desktop-account-login.js)

主进程等待 `prepareWorkspace({origin,streamerId,accountName}, legacyIdentity)` 完成目标工作区准备。跨工作区交接先在本机短暂监听并关闭目标端口，同一工作区可直接准备资料。等待结束后，控制器再次检查提交或恢复代次和会话有效期。取消、导航离开或准备失败时，控制器丢弃候选会话并排队撤销其回执，原账号继续工作。成功时先持久化选择，再关闭原工作区授权并调用 `onWorkspaceSelected({origin,streamerId})`。主进程重启后，新工作区重新验证设备并开放访问。[账号控制器](../../../src/electron/license/desktop-account-controller.js)

用户通过密码和硬件验证、勾选记住登录且系统加密可用时，服务端可签发最长 30 天的 `rememberedGrant:{grantId,token,expiresAt,revokeReceipt}`。主进程用 `safeStorage` 加密令牌和回执。再次选择账号时向 `/api/device/login/remembered/start` 提交 `{accountName,keyId,grantId,token}`，签署专用挑战并通过 `remembered/verify` 轮换凭据。重启、会话续期及快捷凭据轮换均沿用原截止时间。明确缺少原钥或公钥不匹配时，选中的账号展开密码及管理员恢复入口。暂时不可读、忙和帮助程序签名错误保留各自的重试或修复提示。[设备登录流程](../../../src/electron/license/desktop-account-login.js)

同一进程收到联网事件或系统唤醒时，自动验证携带上次会话的 `renewalSessionId` 并遵守服务端等待时间。另一实例已接管时，自动恢复停在 `blocked`。用户点击「重试连接」可主动接管。自动和手动重连共用原会话的等待期限，选择其他账号时则按登录操作的期限等待。切换用户名或返回原账号会保留各自未到期的等待。离线会话过期、登记表仍有活动账号时，主窗口恢复页也可退出。[授权管理器](../../../src/electron/license/license-manager.js)

首次准备页只在设备已授权后出现。授权连接失败的「重试连接」调用 `license:retry`，准备失败的「重试」和从登录页「继续准备」调用 `license:retry-gift-catalog`。两阶段可收到相同的 `NETWORK_UNAVAILABLE` 或 `REQUEST_TIMEOUT`，页面按正在处理的任务提示授权服务器或礼物目录。目录未就绪、格式不兼容及本机保存失败有各自的提示。[准备页](../../../public/js/license-preparation.js)

退出时原子写入退出标记并保留用户名。忘记活动账号会同时退出。切换时排队撤销旧会话的 `sessionRevokeReceipt`，退出时还撤销该账号快捷授权的 `revokeReceipt`。按 `streamerId`、`licenseId`、`deviceId` 和 `sessionId` 确认续用当前槽时，回执归该槽保管，后续 `/profile` 超时仍可自动重连。联网后，主进程向 `/api/device/login/revoke` 提交待撤销的 `{receipt}`。旧设备服务若省略会话回执，本机退出照常生效，远端会话按服务端期限失效。[账号登记表](../../../src/electron/license/desktop-accounts.js)

一次性码已兑换的软件设备可以继续完成验签。即使用户在登记成功回包前取消，主进程仍核对该账号、服务器签发的身份和当前加密暂存钥，只保存匹配的登记结果。用户在选择器重新输入密码后可续办。对明确声明 `legacy-only` 且提供 `/login/start` 的服务器也执行这次验密。缺少该接口的旧服务继续使用管理员码。[登记与恢复](../../../src/electron/license/desktop-account-login.js)

Windows `safeStorage` 不可用时，硬件密码登录先检查回执保护能否使用。主进程用当前 Windows 用户的 DPAPI 保护一把独立的随机密钥，再用 AES-256-GCM 按授权源封存精确撤销回执。等待登录的新进程可在同一 Windows 用户下解封并补送。这个后备通道仅接收撤销字段，快捷登录仍需 `safeStorage`。两种保护都不可用时，返回 `RECEIPT_STORAGE_UNAVAILABLE`。已经用 `safeStorage` 加密的旧回执保留至它恢复后补送。[回执保护](../../../src/electron/license/desktop-receipt-protection.js)

密码登录在尚未识别协议的授权源读取 `GET /api/device/capabilities`。只有同一 HTTPS 源返回 HTTP 200、`schemaVersion:1`、`accountLogin:'legacy-only'`、`newEnrollment:false`、`targetedRecovery:false` 时，才提供旧密码和管理员码入口。登记表记住 `attested-v1` 声明、已验证的现代登录响应和已登记硬件。404 或未知声明继续走现代验证，超时按网络错误处理。普通包和硬件明确不受支持的设备均需管理员码允许软件绑定。已绑定硬件的账号仍需原钥，硬件组件故障时登记中止。已签发设备 ID 的软件登记在暂存区保留身份和加密候选钥，重新验证密码后可继续验签。[设备登录流程](../../../src/electron/license/desktop-account-login.js)

远端 HTTP 响应由 [response-body.js](../../../src/shared/response-body.js) 按流累计字节（普通请求 1 MiB、礼物历史/补拉 512 KiB、歌曲 8 MiB、SSE 错误体 64 KiB），兼容异步迭代与 `getReader()`；超限时停止读取并取消 reader、释放锁；兼容 reader 的取消方法缺失、同步抛错或拒绝均不阻止锁释放。[license-transport.js](../../../src/electron/license/license-transport.js) 另复核解码文本的 UTF-8 字节预算；完整礼物目录的独立容量上限见 [main.md §2.1](main.md#21-设备授权生命周期)。仅提供 `text()` 的注入响应保留测试兼容回退，生产 fetch 统一使用流式读取。

[license-manager.js](../../../src/electron/license/license-manager.js) 在通用 `withAuthorizedToken` 入口捕获可信 `streamerId`、`deviceId`、`licenseId` 与内部生命周期代次（`generation`）；等待授权、首次远端调用、成功提交、失败处理和重试都必须仍属于该上下文。`bootstrap`、`activate` 开始以及会话清理/阻断、`dispose` 均使旧代次失效，因此 A → B → A 即使恢复到相同主体和令牌，也不会接受第一轮 A 的响应或重发其写入。

粉丝档案、每日机器人、大航海到期账号与场景控制器通过 [authorized-identity.js](../../../src/electron/authorized-identity.js) 只读取得 `{origin,streamerId,generation}`。入口要求严格授权状态、非空字符串或安全正整数身份、非负安全整数代次，并按既有远端 URL 策略校验 HTTPS DNS 根地址；无效或读取异常返回 `null`。各控制器仍拥有自己的上下文和取消规则；档案/场景的持久作用域保持 `[origin,String(streamerId)]`，云同步的账号名参与型键与抽奖的授权纪元不由此 helper 改写。

**令牌续期与授权代次统一规则**：

- 主进程内部通过只读的 `getAuthorizationGeneration()` 区分登录生命周期：同一生命周期内的正常令牌续期保持在途请求与会话上下文有效，已失效令牌的调用仍可共享一次重新验证并向同主体重试一次；但重新登录、切换账号或服务器、撤销/阻断清理以及 `dispose` 会使旧代次失效（`getAuthorizationGeneration()` 仅限主进程使用，不暴露给 preload/IPC；公开的授权纪元 `authorization epoch` 仍在每次成功认证时更新，供既有调用方使用）。
- 迟到成功以 `LICENSE_NOT_AUTHORIZED` 拒绝；迟到错误可返回原调用方，但不再清空或阻断新会话。`getProfile` 在通用层校验及敏感字段清洗后同步提交，避免后续异步恢复旧资料。
- **适用模块与各自补充约束**：
  - **弹幕外观、画布预览与本机直播来源**：首次承接与旧地址读取共享同一主体、授权代次下尚未完成的 `getOverlaySettings()` 请求（完成或失败即释放，不缓存结果；带 `AbortSignal` 的事件订阅读取独立执行；写入不合并）。`getSceneOwner` / `getComponentPreviewOwner` 额外校验当前授权、服务器源与 `streamerId`，正常令牌续期不撤销来源、正在编辑的连接或重建云弹幕订阅（预览中继见 [预览 API](../backend/api.md#浏览器组件预览)）。
  - **每日机器人**：正常令牌续期保留页面草稿与待重试回执；动作和错误契约见 [preload.md](preload.md#4-每日机器人-action)。
  - **粉丝档案**：按该登录生命周期与账号作用域绑定页面 `contextId`、事实同步、大航海名单及资料补查；A → B → A 不会恢复旧页面写入资格。大航海导入另行复核发起时的房间，房间变化时不提交旧名单。

携带 `AbortSignal` 的内部业务读取在授权等待、请求执行和重认证等待期间均可取消当前调用；取消不会终止其他调用方共用的续期，也不转为会话撤销。完成、失败和取消都会移除等待监听。

内部凭据读取和 SSE 的完成/失败同样遵循上述约束；流的取消与事件处理仍由云同步、礼物控制器现有的 `AbortSignal` 和主体检查负责。旧续期、心跳的完成或 `finally` 不得替换新生命周期的共享任务引用或维护定时器。回归场景见 [license-manager-identity.test.js](../../../test/license/license-manager-identity.test.js)（使用合成身份、可控 Promise 与隔离管理器，不访问真实服务）。

续租的 challenge 连续过期时，桌面在当前令牌有效期内保留会话并按退避重试。心跳收到服务端指定的等待时间时，定时检查和系统唤醒共用这段冷却，到期后再发请求。

## 16. 可选的大航海到期账号

`guard-expiry-auth.js` 选择 `shared` 时让服务器内部复用原 B 站直播凭据；选择 `separate` 时每次新建非持久化的内存分区 `guard-expiry-<uuid>`，使用 passport 登录页和受限登录窗。只读取能发送给 `api.live.bilibili.com` 的 Cookie，由主进程上传至当前授权租户的专用接口；服务器验证房主后独立加密存储。临时会话结束即清理，无本地 Cookie 快照或主账号恢复。切回 `shared` 会清除云端独立凭据，独立退出不影响原直播账号。

操作绑定发起时的服务器源、`streamerId` 与授权代次（`generation`）；服务器或授权变更、来源切换、退出和应用关闭会取消未完成登录，旧任务不能向新服务器上传凭据。状态仅返回安全元数据，主窗口 IPC 不接受凭据。服务器未支持时显示明确提示。需求与验收见 [到期同步规格](../../../specs/guard-expiry-sync.md)。

## 17. 豆包个人账号

豆包会话独立于音乐、B 站及 LIRA 服务器授权。系统 `safeStorage` 可用时使用 §1 中的工作区持久化分区，加密不可用时使用内存分区 `lira-doubao`。入口固定为 `https://www.doubao.com/chat/`，使用手机豆包扫码。[豆包会话模块](../../../src/electron/doubao-session.js)

登录状态来自官方源下非空的 `sessionid` 或 `sessionid_ss` Cookie；这只表示本地会话存在，实际服务是否接受由文字连接测试确认。Cookie 值仅留在隔离的官方页面和主进程中，管理页只获得四个布尔字段：`available`、`loggedIn`、`needsVerification`、`encryptionAvailable`。会话身份散列仅用于内部代次比较，不对外公开。

豆包域及其子域的 Cookie 经 `toSerializableCookie` 序列化为 `{version:1,cookies}`，用 `safeStorage` 加密后写入 `dataDir/doubao-auth/cookies.enc`。Cookie 变化后 600ms 防抖、临时文件原子替换，不导出明文。初始化仅在当前分区缺少登录 Cookie 时恢复快照，过滤过期 Cookie；无法解密时不降级为明文。官网退出导致登录 Cookie 消失时删除旧快照，避免重新恢复已退出的会话。

显式退出先递增代次并取消全部排队与在途请求，再关闭本窗口、排空账号工作、清理本分区存储和本快照（不影响其他平台账号）。登录变化、验证状态变化、退出及 `dispose` 均使旧请求失效，`whenIdle()` 排空该模块的工作；启动初始化和退出排空顺序见 [main.md](main.md#7-关闭序列与播放状态冲刷)。HTTP 操作沿用现有管理授权（见 [API](../backend/api.md#13-ai-域ai)），文字协议和人工验证后的恢复规则见 [AI](../backend/ai.md#44-豆包个人账号实验性)。

批量恢复期间合并 Cookie 变更事件，结束后从实际分区复核身份与快照。正常运行时登录凭据变化触发身份复核，所有豆包 Cookie 变化仍触发防抖保存。仅当序列化内容的 SHA-256 与上次相同，且对应的加密文件仍是同一版本时才跳过写入。

该模块在内存中按房间/观众/人格/本地会话作用域保留已确认的 `conversation` / `section` 标识与过期时间，连接测试使用独立作用域；不写入 Cookie 快照，也不向管理页公开。身份变化、退出及 `dispose` 清除全部标识；验证码状态变化只取消旧请求，保留有效标识供恢复后复用。首建、过期和上下文切换均由该模块的串行队列管理，未知结果继续全局阻塞；完整规则与实验性验收限制见上述 AI 契约。
