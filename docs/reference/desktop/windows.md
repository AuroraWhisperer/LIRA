# 辅助窗口：登录、全屏取色与桌面悬浮歌词

> 涉及文件：[src/electron/login-window.js](../../../src/electron/login-window.js)、[src/electron/music-login-window.js](../../../src/electron/music-login-window.js)、[src/electron/bilibili-login-window.js](../../../src/electron/bilibili-login-window.js)、[src/electron/doubao-session.js](../../../src/electron/doubao-session.js)、[src/electron/screen-color-picker.js](../../../src/electron/screen-color-picker.js)

主窗口规格见 [main.md](main.md)；登录分区、登录地址、Cookie 快照与登录检测逻辑见 [auth.md](auth.md)（本文档只说明辅助窗口本身的行为）；全部 IPC 通道见 [preload.md](preload.md) §2。

## 1. 音乐平台登录窗（`music-login-window.js`）

`loginMusicAccount(mainWindow, platform, dataDir, {signal, writeLog})`（[music-login-window.js](../../../src/electron/music-login-window.js)）将平台配置与认证操作交给共享的 [login-window.js](../../../src/electron/login-window.js)。平台参数来自 `music-auth-manager.js` 的 `MUSIC_LOGIN_CONFIG`（分区、登录 URL 与允许域名见 [auth.md](auth.md) §1–§3）：

| 项目 | 配置与行为 | 出处 |
| --- | --- | --- |
| 窗口形态 | `1000×720`，父窗口为主窗口，`modal: false` | [login-window.js](../../../src/electron/login-window.js) |
| `webPreferences` | 指定平台的持久化分区（隔离登录态），`nodeIntegration: false`、`contextIsolation: true`、`sandbox: true`，**无预加载脚本** | 同上 |
| 权限 | `setPermissionRequestHandler` 一律拒绝 | 同上 |
| 初始 URL | 对应平台登录 URL（见 [auth.md](auth.md) §2） | 同上 |

**导航白名单**：[login-window.js](../../../src/electron/login-window.js) 的 `setWindowOpenHandler`、`will-navigate` 与主框架 `will-redirect` 共用 `isAllowedLoginNavigation(url, config.allowedHosts)`，仅允许对应音乐平台的 HTTPS 域名及其子域。允许的弹窗目标在当前窗口调用 `loadURL` 打开；显式外部链接仅在通过 `isAllowedExternal` 校验时交由系统浏览器打开。主框架越界重定向一律阻止，不自动打开系统浏览器；子框架重定向不套用顶层页面规则。`setWindowOpenHandler` 始终返回 `{action:'deny'}`，不新建 Electron 窗口。

酷狗的正常登录入口由桌面认证控制器选择客户端扫码窗（`clientAuth: true`），显示官方返回的二维码，主进程最多在三分钟内按两秒间隔轮询。手机确认授权后，先保存当前工作区会话再关闭。关闭窗口、父窗口关闭或账号操作取消会停止请求，并取消未完成的保存；过期或请求失败后停止轮询。窗口不加载远程登录页面，禁用 Node，启用 context isolation 与 sandbox，令牌不会进入渲染进程。[客户端扫码窗口](../../../src/electron/kugou-client-login-window.js)

旧网页窗口实现仍保留固定登录入口与成功回调，以及手机号验证子框架的严格限制；正常桌面登录不再用网页 Cookie 代替客户端授权。[旧网页窗口策略](../../../src/electron/kugou-music-auth.js)

**网页登录的关闭与登录检测联动**：QQ、网易云及旧酷狗网页窗口监听 Cookie 变更并按 1.5s 轮询兜底，检测到登录成功后自动 `close()`；窗口 `closed` 时清理定时器与监听器、执行最终强制落盘并返回 `{platform, snapshot, state}`（防抖落盘、轮询与防重入细则见 [auth.md](auth.md) §9）。

主框架加载失败的 `music-login-load-failure` 日志包含 `platform`、`errorCode` 与 `errorDescription`；其他错误日志保留原始 Error 对象交给桌面日志脱敏，子框架失败不关闭登录窗口。

## 2. B 站登录窗（`bilibili-login-window.js`）

`openBilibiliLoginWindow(options)`（[bilibili-login-window.js](../../../src/electron/bilibili-login-window.js)）接收 `BrowserWindow`、`shell` 和 `auth` 适配器，同样通过 `login-window.js` 管理窗口：

| 项目 | 配置与行为 | 出处 |
| --- | --- | --- |
| 初始 URL | `https://live.bilibili.com/`（见 [auth.md](auth.md) §2） | [bilibili-auth.js](../../../src/electron/bilibili-auth.js) |
| 持久化分区 | Bilibili 持久化登录分区（见 [auth.md](auth.md) §1） | 同上 |
| 默认静音 | 入口传入 `muted: true`，共享窗口调用 `webContents.setAudioMuted(true)`，防止直播首页自动播放带声音的直播流；静音跨页内导航持续生效 | [bilibili-login-window.js](../../../src/electron/bilibili-login-window.js)、[login-window.js](../../../src/electron/login-window.js) |
| 权限 | 拒绝所有权限请求 | [login-window.js](../../../src/electron/login-window.js) |
| 导航 | 与音乐登录窗共用 HTTPS 域名规则；显式外链按外部策略打开，主框架越界重定向仅阻止（域名清单见 [auth.md](auth.md) §3） | 同上 |

入口保留 B 站专用的认证与诊断：

- **登录检测**：优先调用注入的 `getBilibiliSessionState()`（兼容仅提供 `getBilibiliAuthState()` 的适配器）；详细时序与 `closed` 时清理旧 `cookies.txt` 规则见 [auth.md](auth.md) §6、§9。
- **诊断摘要**：通过 `onEvent` 记录打开、加载失败与关闭结果；关闭记录只包含认证摘要、是否自动关闭及快照是否保存，不输出 Cookie。

## 3. 生命周期与 IPC 语义

音乐与 B 站窗口均固定调用方提供的标题，阻止页面修改原生标题；共享的 `loginCheckInFlight` 与 `loginCloseRequested` 防止重复检测和重复自动关闭。初次 `loadURL` 失败时清理监听、销毁窗口并等待关闭后的写入收尾，再将异常抛回调用方（主动取消则返回关闭结果）。音乐入口由 `desktop-auth-controller` 注入桌面 `writeLog`，保存、状态读取和导航异常沿用统一脱敏，不直接输出原始异常到控制台。

抽奖专用登录复用 `openBilibiliLoginWindow`，通过可选 `title` 设置「登录抽奖专用账号」，并通过 `signal` 在退出、授权变化或软件关闭时销毁窗口；`onWindowReady` 仅供抽奖认证模块保存窗口句柄并在重复点击时聚焦窗口。默认标题和直播登录行为不变，分区与登录 URL 见 [auth.md](auth.md) §14。取消监听会与原有定时器、Cookie 监听一并清理，抽奖认证模块等待窗口关闭后的写入排空，且不向渲染进程返回原始快照。

两类登录辅助窗口均由主窗口的 IPC 驱动创建和销毁（通道清单与载荷见 [preload.md](preload.md) §2）；窗口生命周期事件（`create` / `open` / `close`）经 `main.js` 的 `writeLog` 记入 `desktop.log`（见 [main.md](main.md) §8）。

- 登录窗生命周期绑定 `music:login` / `bilibili:login`：处理器 `await` 窗口 `closed` 后向渲染进程返回登录结果（登录态判定与快照返回见 [auth.md](auth.md) §4、§9）。直播歌词已改为 `/lyrics` 浏览器源，不再创建 Electron 辅助窗口。

## 4. 豆包账号与验证窗口

[doubao-session.js](../../../src/electron/doubao-session.js) 管理一个 `1100×820` 的豆包官网窗口，父窗口为 LIRA 主窗口，标题为「LIRA · 豆包账号登录与验证」。窗口无预加载脚本、禁用 Node 集成，启用上下文隔离（`contextIsolation`）与沙箱（`sandbox`），拒绝权限请求、下载及弹窗。顶层导航和重定向仅允许精确官方源；分区与入口见 [auth.md](auth.md#17-豆包个人账号)。

点击扫码或验证按钮时显示并聚焦该窗口，未登录时最多等待 15 秒查找官网「登录」按钮并打开登录面板；扫码确认和验证码由用户完成。普通关窗只隐藏窗口，保留网页运行时供后续文字请求使用；显式退出、请求取消/超时或应用 `dispose` 时销毁窗口。该窗口不加载 LIRA 管理页，也没有管理凭据或任意脚本 IPC。下次需要时重新创建，登录态仍由豆包会话模块统一管理。

## 5. 全屏取色窗口

[screen-color-picker.js](../../../src/electron/screen-color-picker.js) 在用户点击取色时通过 `desktopCapturer` 获取所有显示器的一次快照，以 `display_id` 匹配显示器，再按各自 `bounds` 创建无边框置顶窗口。覆盖窗口外区域及多显示器，截图不落盘。预览与确认分别读取 `pointermove` 和主键 `pointerup` 的分数 CSS 坐标，按截图实际像素尺寸换算，适配显示缩放和负坐标显示器。画面在取色期间保持静止，放大镜显示鼠标所指像素与 HEX 值。单击确认，按 Esc 或右键取消。不透明度由原颜色组件保留。

固定本地 HTML 和独立沙箱预加载脚本运行在内存分区 `lira-screen-color-picker` 中，启用上下文隔离、禁用 Node 集成、禁止外部导航与新窗口，且页面 CSP 不允许脚本或网络资源。同一时刻只允许一次取色操作，截图缺失时整体失败，准备超时 15 秒失败。取色成功、取消、主窗口销毁或主 frame 导航、显示器配置变化、取色窗口关闭/崩溃以及主进程释放注册器时，均会销毁全部临时窗口，并释放图像引用、定时器以及主窗口和显示器变更监听。成功或用户取消后恢复原主窗口焦点。

## 6. 桌面悬浮歌词

Windows 悬浮歌词是独立的透明无边框 `BrowserWindow`。首次打开时，它位于管理窗口所在显示器的工作区靠下位置，默认置顶。解锁时，鼠标进入窗口的空白处或文字上都会显出半透明底色、边框和四角手柄。拖动框内可移动，移动期间固定按下时的宽高，并复用窗口边界的像素取整校正，避免非整数显示缩放下连续移动累积增大窗口。拖动任一角以对角为锚点等比缩放。移出后收起边框。锁定时整窗鼠标穿透。窗口不获取焦点，系统菜单保持禁用。打开、锁定、解锁和关闭都由客户端管理页操作。已打开或加载中的窗口复用同一实例，关闭后再次打开会创建新的未锁定窗口。

`orientation` 缺省为 `horizontal`，沿用横排宽度 `width`（480–1600，默认 680 CSS 像素）。设为 `vertical` 时改用独立的竖排高度 `height`（320–1600，默认 440 CSS 像素）。宽高均为 100% 时的基准。另一边按句数、字号、辅助文字倍率、句间距和阴影预留计算。默认字号 34，横排双句带译文时占用 680 × 158。[floating-lyric-layout.js](../../../public/js/shared/floating-lyric-layout.js) 供主进程与渲染器共用基准长边、短边厚度和四边留白。基础行内留白每侧 32–56px、短边留白每侧 14–24px；再按描边、阴影模糊和物理轴偏移增加必要空间。增加双句间距或阴影留白时同步扩展窗口短边，不挤占正文。原文与辅助行按同一可用字号适配，避免同时显示音译和译文时裁切；长句仍由现有 `ResizeObserver` 适配。`scalePercent` 为 50–200 的整数，旧外观缺省为 100。文字、间距、描边、阴影和状态提示随窗口同比缩放。拖角结束时，所属管理页将比例保存到已有的桌面外观记录。

`coverTaskbar` 缺省为 `false`，通常将窗口约束在当前显示器工作区；为 `true` 时改用完整屏幕边界，允许移入任务栏区域。它与 `alwaysOnTop` 独立；二者同时开启时使用 Electron 的 `pop-up-menu` 置顶层级显示在任务栏上方，普通置顶使用 `floating`。主进程仅接受这两个字段的布尔值。移动结束、显示器移除、工作区变化及外观修改时按所选边界重新适配，小屏幕优先等比保证完整可见。窗口创建和尺寸处理见 [floating-lyrics-window.js](../../../src/electron/floating-lyrics-window.js)。

外观由 [floating-lyric-editor.js](../../../public/js/admin/floating-lyric-editor.js) 保存在本机 `admin.floatingLyrics.appearance:v1`，字段规范见 [floating-lyric-appearance.js](../../../public/js/lyrics/floating-lyric-appearance.js)。`showRoma` 缺省为 `false`，显示时间轴已有的 `roma`，横排位于原文下方、译文上方，竖排跟在原文左侧；没有对应数据时不生成音译，只有当前行采样而没有时间轴音译时也不补造。`traditionalMode` 缺省为 `false`，开启后对原文和译文使用字体的 `traditional` 字形特性，不转换文字。配色预设批量设置既有的已唱、未唱和描边颜色，手改后按三项颜色匹配预设或显示自定义，不额外保存预设键。「恢复默认」仅恢复桌面外观并即时发布到已打开窗口，不改变窗口打开/锁定状态、音乐跟随或基础/高级歌词配置。

桌面外观可独立调整以下参数，旧记录缺少字段时沿用下表默认值：

| 字段 | 范围 / 默认值 | 作用 |
| --- | --- | --- |
| `fontWeight` | 400、500、600、700、800、900；默认 700 | 文字粗细，具体字重取决于字体支持 |
| `letterSpacing` | −0.04–0.5em；默认 0 | 字间距，竖排沿阅读方向生效 |
| `lineGap` | 0–60px；默认 4 | 双句的行距或列距，单句时不占空间 |
| `translationScale` / `translationOpacity` | 0.3–1 / 0–1；默认 0.4 / 1 | 翻译与音译共同使用的字号倍率和不透明度 |
| `strokeEnabled` | 布尔；默认 `true` | 独立启停既有描边，保留颜色和宽度 |
| `shadow` / `shadowColor` | 布尔 / 颜色；默认 `true` / `#111922` | 阴影开关和颜色 |
| `shadowIntensity` / `shadowBlur` | 0–1 / 0–30px；默认 1 / 6 | 阴影强度和模糊半径 |
| `shadowOffsetX` / `shadowOffsetY` | 各 −20–20px；默认 0 / 3 | 阴影沿屏幕水平、垂直方向偏移 |
| `dimNextLine` / `nextLineOpacity` | 布尔 / 0–1；默认 `false` / 0.65 | 双句时弱化下一句，并可调整其不透明度 |

阴影保留近、远双层：近层偏移和模糊为参数的三分之一，透明度为强度乘以 217/255；远层使用完整参数，透明度为强度乘以 168/255。默认值保持原有阴影效果，逐字已唱填色层不重复叠加阴影。设置中的百分比转换为 0–1 保存。关闭描边、阴影、辅助文字或弱化下一句时只收起对应细项，保留其数值；单句时收起双句间距和下一句控制。

`karaokeMode` 为 `continuous|discrete|off`，缺省和旧记录均为 `continuous`。连续填充复用共享逐字时间与 `LyricWordAnimator`，沿横排从左到右、竖排从上到下填色；`discrete` 在词开始时整词点亮，`off` 使用未唱颜色显示整句。没有可用逐字时间或文字需连写时保留完整文本，开启高亮的当前句整句使用已唱颜色。切模式立即按当前播放位置更新，包括暂停状态，不改基础/高级歌词参数或播放时钟。

窗口用 `loadFile` 打开固定的 `public/pages/desktop/floating-lyrics.html`，在专用内存分区 `lira-floating-lyrics` 中启用沙箱、上下文隔离和 `webSecurity`。页面使用随包发布的脚本与样式。专用 preload 加载一次当前本机服务的公共已发布字体样式表，浏览器按需读取其中选用的字体。分区只允许固定页面、发行资源及当前回环服务端口上的字体样式表和目录内字体 GET 请求，拒绝权限请求、外部导航和新窗口。

悬浮窗随管理页文档、授权账号和授权代次一起回收。同一管理文档内切换工具页签或哈希会保留窗口。管理页重载、离开、关闭或崩溃，授权失效或工作区切换时，主进程销毁悬浮窗并释放监听。如果悬浮窗意外销毁或其渲染进程崩溃，仍拥有该窗口的管理页会收到一次关闭状态，可重新打开。见 [floating-lyrics.js](../../../src/electron/floating-lyrics.js) 和[桥协议](preload.md#桌面悬浮歌词)。
