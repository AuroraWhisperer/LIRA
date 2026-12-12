# HTTP API 端点注册表

> 涉及文件：[src/server/api-routes.js](../../../src/server/api-routes.js)、[src/server/http-utils.js](../../../src/server/http-utils.js)、[src/server/routes/system-routes.js](../../../src/server/routes/system-routes.js)、[src/server/routes/settings-routes.js](../../../src/server/routes/settings-routes.js)、[src/server/routes/clock-routes.js](../../../src/server/routes/clock-routes.js)、[src/server/routes/opening-routes.js](../../../src/server/routes/opening-routes.js)、[src/server/routes/wesing-routes.js](../../../src/server/routes/wesing-routes.js)、[src/server/routes/music-routes.js](../../../src/server/routes/music-routes.js)、[src/server/routes/playback-routes.js](../../../src/server/routes/playback-routes.js)、[src/server/routes/theme-routes.js](../../../src/server/routes/theme-routes.js)、[src/server/routes/song-routes.js](../../../src/server/routes/song-routes.js)、[src/server/routes/queue-routes.js](../../../src/server/routes/queue-routes.js)、[src/server/routes/superchat-routes.js](../../../src/server/routes/superchat-routes.js)、[src/server/routes/gift-routes.js](../../../src/server/routes/gift-routes.js)、[src/server/routes/overtime-routes.js](../../../src/server/routes/overtime-routes.js)、[src/server/routes/data-routes.js](../../../src/server/routes/data-routes.js)、[src/server/routes/ai-routes.js](../../../src/server/routes/ai-routes.js)、[src/server/routes/game-routes.js](../../../src/server/routes/game-routes.js)、[src/server/routes/bilibili-routes.js](../../../src/server/routes/bilibili-routes.js)

本文档是全部 HTTP API 端点的**单一事实来源**，集中说明每个端点的方法、路径、请求体、响应形态与错误码；其他文档涉及端点清单时统一链接此处。服务进程的端口、凭据机制与请求管线见 [server-core.md](server-core.md)，WebSocket 消息与快照见 [ws.md](ws.md)，数据库与设置见 [storage.md](storage.md)。

## 0. 路由机制与通用约定

管理写请求的归属由主进程注入，不接受客户端指定。请求在读取完请求体及关键异步提交前会复核账号与授权代次（实现见 [请求管线](server-core.md#4-请求管线)）：同账号 token 续期保持有效，账号切换或授权代次变化返回 `409`，授权已撤销返回 `423`，错误体为 `{ok:false,code:"REQUEST_AUTHORIZATION_CHANGED",error}`（其中 423 场景的 `error` 固定为 `LICENSE_REQUIRED`）。该错误不会触发自动重试，调用方需刷新页面确认当前账号后重新提交；切换前已完成的提交不会回滚，专用画布与场景访问凭证沿用各自的失效响应。

### 组件样式库

[component-style-routes.js](../../../src/server/routes/component-style-routes.js) 提供以下入口，响应为 `{ok:true,data}`；失败为 `{ok:false,error}`。管理入口要求桌面管理身份；画布入口要求当前 canvas Bearer 以及查询参数 `id`、`attachmentId`，复用 `authorizeCanvasMedia`，不接受短入口或其他组件能力。写入在读取请求体后再次验证当前权限，上传中撤销或断开不能安装。所有入口拒绝外站及 opaque Origin；库为本机设备共享的素材，不含账号凭据或业务数据。

| 管理端点 | 绑定画布端点 | 请求与结果 |
| --- | --- | --- |
| `POST /api/component-styles/inventory` | `POST /api/component-preview/styles/inventory` | JSON `{}`；返回 `entries[{id,name,version,bytes,state}]`、`totalBytes/reclaimableBytes/pendingBytes/unregisteredBytes`、`integrity{backupCurrent,recovery}`。state 为 installed/referenced/reclaimable/reclaimed，不返回其他账号的场景信息或磁盘路径；引用不可读取时返回 503 |
| `POST /api/component-styles/cleanup` | `POST /api/component-preview/styles/cleanup` | JSON `{ids}`，最多 1000 个不重复包 UUID、请求体至多 64 KiB；重新检查完整引用及当前权限后回收指定的已移除无引用目录，返回 `{freedBytes,failed}`。使用情况变化返回 409，完整性问题返回 503；重复清理已回收项成功且释放字节为 0 |
| `GET /api/component-styles/list` | `GET /api/component-preview/styles/list` | 返回包数组；包含 `id/name/packageId?/version?/bytes/createdAt/styles/isSuite/importTarget`，样式含 `id/type/name/config`；过滤已移除包及样式；套装分类基于完整历史成员，不受逐项移除或新版减少成员影响 |
| `POST /api/component-styles/backup` | `POST /api/component-preview/styles/backup` | JSON `{}`，返回 `application/zip` 下载；包含可见样式库、当前账号已保存/已发布布局所引用的保留素材、最新资源参数和文本框图片；不含凭据、业务数据或未保存草稿，外部浏览器源及本地加班机背景路径排除。备份清单 v1 的包条目可带布尔值 `isSuite` 以保留套装身份。保存布局和发布快照合计超过 1,000 份时，发送 ZIP 前返回 HTTP 400 JSON |
| `POST /api/component-styles/inspect-backup` | `POST /api/component-preview/styles/inspect-backup` | 原始备份 ZIP bytes，至多 2 GiB。记录接收方账号归属和授权代次，校验来包后暂存并返回 `{id,packages,scenes,bytes,warnings}`。预检阶段不创建场景 |
| `POST /api/component-styles/restore-backup` | `POST /api/component-preview/styles/restore-backup` | JSON `{id}`。重验预检时的账号归属、授权代次、权限及来包摘要与引用，恢复新身份的副本并返回 `{created,existing,packages,warnings}`；原场景、输出绑定和直播凭据不变。同一备份在同账号重复恢复复用副本且不覆盖后续修改；发布布局作为未发布预设导入。账号变化返回 409，暂存可用 cancel 清理 |
| `POST /api/component-styles/config` | `POST /api/component-preview/styles/config` | JSON `{id,patch}`（至多 64 KiB），修改已安装资源型样式或带 `giftCaption` 的花环媒体的共享外观。媒体限 `showText/fontSize/textColor/inscription/inscriptionColor/amountColor/palette`。合并后校验并原子保存，返回样式 `{id,type,name,config}`。素材身份固定，已移除样式返回 404，同 ID 的画布及已发布实例读取新值 |
| `POST /api/component-styles/gift-trigger` | 下述画布 `appearance` 接口 | 桌面 JSON `{id,patch}`，按已登记的礼物媒体样式 ID 合并 `enabled`（布尔值）或 `thresholdRmb`（非负人民币金额）。返回该款的 `{enabled,thresholdRmb}`。当前触发设置由客户端设置库持有 |
| `POST /api/component-styles/add` | `POST /api/component-preview/styles/add` | 原始媒体 bytes；查询 `description` 为 URL 编码 JSON `{type,filename,name,width,height,media?}`。校验并安装一个样式，返回包 |
| `POST /api/component-styles/web` | `POST /api/component-preview/styles/web` | 查询 `description` 为 URL 编码 JSON `{type,entry,name?,width?,height?}`；请求体第一行为 UTF-8 JSON 数组 `[{path,size}]` 加换行，随后按顺序拼接各文件 bytes。验证配套资源并原子安装，返回包。示例见[网页素材的配套文件](../../guides/component-style-packages.md#网页素材的配套文件) |
| `POST /api/component-styles/pick-web` | `POST /api/component-preview/styles/pick-web` | JSON `{kind:"auto"或"html"或"css",description:{type,name?,width?,height?}}`；主进程打开文件选择器，HTML/CSS 复制配套目录并返回已安装样式；引用越界时须再明确选择包含入口及全部资源的独立素材根，确认前不读取越界资源。`auto` 选择图片/视频/ZIP 时返回 `application/octet-stream` 与 URL 编码的 `X-Lira-Filename` 文件名，客户端交给已有媒体编辑/ZIP 检查；大小沿用媒体 512 MiB、ZIP 1 GiB 上限。renderer 不提供或接收磁盘路径，读取前复核授权。取消返回 `data:null`；无桌面选择器返回 503 与 `code:"FILE_PICKER_UNAVAILABLE"`，供显式文件/文件夹选择回退 |
| `POST /api/component-styles/inspect` | `POST /api/component-preview/styles/inspect` | 原始 ZIP bytes；必填查询 `target` 为当前组件类型或 `suite`。服务端校验包与入口匹配后暂存，返回临时 `id`、清单、`isSuite` 和 `replaces:[{id,name,version}]`（同 packageId 将被替换的已安装版本）；此时不修改已安装列表、不可用于场景 |
| `POST /api/component-styles/install` | `POST /api/component-preview/styles/install` | JSON `{id,target}`，必填 `target` 为当前组件类型或 `suite`。每次安装前按待安装包及历史成员复核入口，再原子登记样式包或套装并撤下同 `packageId` 的其他版本。返回包及 `replaced` 数量，保留已有场景及资源 |
| `POST /api/component-styles/remove` | `POST /api/component-preview/styles/remove` | JSON `{id}`，此处 id 为样式 ID；从库中移除，返回 `{id}`，保留场景引用文件 |
| `POST /api/component-styles/remove-pack` | `POST /api/component-preview/styles/remove-pack` | JSON `{id}`，此处 id 为安装包 UUID；整包从库中移除，返回 `{id}`；重复删除安全，保留场景引用文件，可用原 ZIP 恢复 |
| `POST /api/component-styles/cancel` | `POST /api/component-preview/styles/cancel` | JSON `{id}`，删除本次暂存包；返回 `{id}`，重复取消安全 |

同一 `packageId` 和 `version` 再次安装时，`install` 会比较 ZIP 摘要。摘要一致且已安装记录无需更新时返回 `alreadyInstalled:true`，恢复已移除的包或成员时返回 `restored:true`。摘要不同则返回 HTTP 409。安装接口只更新本机样式库。导入后如何放置图层、何时发布布局，见[统一画布与本机样式库](../frontend/app.md#62-统一画布与本机样式库)。

ZIP 的 `target` 缺失或无效返回 400 并提示重新选择导入入口；类型不匹配同样返回 400，`code:STYLE_IMPORT_TARGET_MISMATCH`、`importTarget` 与 `importTargetName` 提供服务端确定的正确入口，`error` 指明分类路径。客户端可跳转并复用已选文件，但检查及安装仍必须传入新入口并再次校验。同类多个变体仍是该组件的样式包；历史套装减少成员后仍走套装入口。检查失败清理本次暂存，安装拒绝不修改索引或现有版本，暂存仍可取消。旧调用方需补传 `target`，不能省略入口绕过检查；正在处理的暂存取消返回 409。

备份格式为 `lira-library-backup.json`（`format:lira-component-library-backup, version:1`）及 `packages/<UUID>/…`、`images/<UUID>.<扩展名>` 文件（最多 8192 条目、解压 ≤ 2 GiB、单文件 ≤ 512 MiB、清单 ≤ 16 MiB、包与场景文档各 ≤ 1000 项、文本框图片 ≤ 5 MiB、网页代码 ≤ 4 MiB），拒绝目录条目、符号链接、加密、路径穿越、大小写重复、摘要不符与缺失引用。场景文档按保存布局和发布快照分别计数。预检和恢复仅从接收方场景库取得账号绑定及代次，接收方已有布局超限或草稿损坏时仍可恢复有效备份。原生礼物动效图层保留样式选择（`{}`、`follow`、`gift-drop`、`gift-swing`），播放参数取接收端的礼物设置。展示板与盲盒榜的共享输出字段 `overlayLowPowerMode` 不导入图层配置，备份恢复仍使用严格场景校验，发布后低功耗设置取接收端。导出流与恢复前均复核授权，存储与恢复重映射细则见 [存储合同](storage.md#本地组件样式库)。

网页导入最多 1024 文件、总量 ≤ 512 MiB（HTML/CSS/JS/MJS/JSON 单文件 ≤ 4 MiB，上传清单 ≤ 256 KiB）；入口为 HTML/HTM/CSS，配套允许常见图片、音视频与字体，拒绝路径穿越、符号链接与大小写重复。静态检查覆盖 HTML 的 `src`、`srcset` 等加载属性、CSS 的 `url()`、`@import`，以及脚本直接赋给新建图片 `src` 的路径字面量。缺少本地文件返回 HTTP 400 和具体路径。CSS 属性选择器如 `img[src="placeholder.png"]` 只匹配元素，CSS 正文字符串（如 `content: "url(example.png)"`）和脚本中的示例字符串也跳过。`iframe` 有 `srcdoc` 时检查解码后的内嵌文档，跳过备用 `src`。子文档继承父文档基址，也可用自己的 `<base href>` 指定基址。其外链脚本给图片 `src` 赋值或调用 `fetch()` 时，相对路径字面量按子文档基址解析。HTML 样式记 `type:browser`（`category` 保留原分类），CSS 样式保存原生配置与 `cssStyle`。安装前复核权限（瞬时锁定重试见 [存储合同](storage.md#本地组件样式库)）。

`GET/HEAD /component-web/<包 UUID>/<原相对路径>` 匿名读取已导入网页资源（保留 Host 校验、无目录枚举，按扩展名设 MIME、`nosniff`、CORS `*`、`immutable` 与 `no-referrer`）；HTML/HTM/SVG 强制 `sandbox allow-scripts; object-src 'none'; form-action 'none'`，不注入管理凭据、桌面桥或同源权限；其他方法返回 405，非法或缺失返回 404。

API 响应均为 `no-store`：400 为格式/清单/文件错误，401 为管理身份缺失，403 为权限或 Origin 无效，404 为样式不存在，409 为同版本不同内容或画布接管冲突，410 为会话失效，413 为体积超限，503 为会话暂不可用。未单列 JSON 请求体 ≤ 4 KiB（`inventory`/`cleanup`/`config` 为 64 KiB）；单素材 ≤ 512 MiB，ZIP ≤ 1 GiB（展开 ≤ 2 GiB、256 条目、64 样式，清单与单份说明各 ≤ 256 KiB）。普通媒体限 PNG/JPEG/GIF/WebP/MP4/WebM，ZIP 另允许每份 ≤ 1 MiB 的 SVG/WOFF2、根清单与 TXT/MD 说明；schemaVersion 1 保持兼容，2 允许受信预设资源型样式，不执行包内脚本。

`GET/HEAD /component-media/<包 UUID>/<SHA-256>.<扩展名>` 提供匿名本机媒体读取（保留 Host 门禁，拒绝链接与非普通文件，支持单段 byte Range 206/416、MIME、`nosniff`、`immutable` 与 CORS；SVG 施加 `sandbox; default-src 'none'; style-src 'unsafe-inline'` CSP，WOFF2 为 `font/woff2`，无目录枚举）。持久化见 [存储合同](storage.md#本地组件样式库)，清单格式见 [作者指南](../../guides/component-style-packages.md)。

`GET/HEAD /img/overlays/gift-frame/woodland-bloom/woodland-bloom-v4.webm` 是既有林间花信图层的兼容入口。`gift-frame-resource.js` 优先选取 `lira.woodland-gift-frame` 当前安装版本中的受信 `woodland-gift-frame` 预设。回退到旧版本后，入口随之指向该版本。仅在没有可选安装版本时才使用素材目录仍在的软移除版本。命中返回 `307` 到对应 `/component-media/` 视频（`no-store` + CORS）。没有可用版本时返回 404，其他方法返回 405。

### 画布共享参数

`POST /api/component-preview/appearance?id=…&attachmentId=…` 要求当前已连接 canvas 会话的 Bearer；拒绝管理令牌、其他组件访问凭证、外站及不透明源（`Origin: null`），读取请求体后再次授权。JSON 最大 2 MiB，响应 `{ok:true,data}`，禁止缓存。

- `{action:'read',items:[{type,config}]}`：最多 100 项，逐项按场景配置契约校验，返回以 `sceneAppearanceKey(type,config)` 为键的公共参数。
- `{action:'patch',type,config,patch,base?}` 只写入该样式已公开的公共字段。编辑画布在 `base` 中附上所改字段的上次保存值，省略原本未设置的字段。写入时若同一字段已有另一个值，返回 `409 SCENE_APPEARANCE_CONFLICT` 和该样式当前的公共参数，整笔修改保留为草稿。不同字段仍独立保存。旧请求可以省略 `base`。资源型样式使用样式库校验，滚动礼物按改动字段合并最新礼物显示配置，并校验金额和档位顺序。展示板、歌词、互动、盲盒、开播与感谢语言复用各自的 settings 键。礼物掉落和摇摇乐分别公开本款的启用、金额与动效键。心动收集共享 `showRewards` 和 `backgroundStyle`，榜单共享 `range`、`columns`、`theme`、`fontSize`、`showAvatar` 和 `accent`。服务端校验整批后写入，拒绝其他业务字段及素材身份替换。
- 原生展示板标题、盲盒榜标题和评分说明沿用客户端文本限制。投票及评分的标题和提示按字素计算，分别限 60 和 80 个。场景快照、模板和导入样式按各自的字段长度、金额上限和体积校验。
- 原生歌词公开完整高级视觉字段、轮换及 `advancedLyricSavedPresets`（预设库沿用 settings 校验，仅返回编辑接口，不进入场景配置或直播投影）；资源歌词仍写样式库，`lyricLayer` 保留为实例字段。
- 原生 clock/queue/danmaku/overtime 写入仍经桌面会话控制器；该入口不替代远端弹幕授权。保存广播 `settings` 更新，失败保留客户端草稿。400 参数无效，403 权限或 Origin 无效，404 样式已移除，409 表示接管冲突或同一字段已被修改，410 会话失效，413 体积超限，503 暂不可用。

### 浏览器组件预览

`POST /api/component-preview` 由 [component-preview-routes.js](../../../src/server/routes/component-preview-routes.js) 处理，响应 `{ok:true,data}`。该接口用于客户端与系统默认浏览器之间的临时配置会话。组件保存、绑定场景发布与来源读取由创建会话的客户端控制器调用各自归属模块完成。已连接的画布可带当前 canvas Bearer、`id` 和 `attachmentId` 调用 `songlist`，取得已启用歌曲的 `id/name/artist/category_name/language/name_initial`，与展示板的直播投影字段相同。`blindbox-stats` 读取当前授权来源的今日盲盒统计，需要活动的盲盒预览、匹配的来源代次和 `heartOnly` 筛选，只返回直播画面可见的统计字段。两种读取在本地存储暂时不可用时返回 `503`，调用方可以重试。

场景编辑器为四个已注册组件及直播场景分别创建会话，经 `link` 绑定为短入口 `/c#<22字符base64url访问凭证>`（四位端口下完整地址 46 字符，组件与尺寸不再放入 query）；浏览器经 `resolve` 读取各组件独立访问凭证、最近选中组件及已保存尺寸。短入口映射仅存内存并锚定 canvas 会话（缺少 canvas 时为首个组件），任一成员关闭、替换、撤销或账号/代次变化即失效，不持久化也不授予管理或正式直播源权限。

同控制器及同代次的重复打开复用原会话，同 canvas 会话及成员凭据复用同一入口（组件、实例、尺寸及场景切换仅更新选择元数据）。用于草稿恢复的 `draftKey` 不参与入口身份比较，`resolve` 始终返回当前场景的恢复标识；可选 `selectedItemId` 定位具体场景实例（`link` 校验当前草稿 ID 与类型，`resolve` 遇到已删除实例或其他场景旧选择时回退为空选择，省略时沿用按类型选择）。缺少 canvas 的旧组件入口继续按选择分配兼容访问凭证。

兼容旧 `/component-preview` 页面与 43 字符短入口解析。旧 query `component` 与 fragment `id`/`token` 表示初始组件，`components` 携带 `{component,id,token,draftKey}` 数组，`canvas` 携带独立场景会话；旧 `size` 仍可读。场景编辑仅传递 `{document}` 草稿，客户端适配器固定场景 ID，浏览器不能替换绑定 ID、创建或轮换场景凭据。短入口在同标签 `sessionStorage` 中仅按入口凭证 SHA-256 缓存组件名及恢复用 `draftKey`，不缓存明文凭证或组件 token；已断开页面刷新后仍可只读查看该标签本地恢复草稿。

“保存并应用”先处理资源样式已排队的公共参数写入，再等待当前场景及其共享外观归属模块的浏览器编辑被客户端确认，随后同步预检、冻结并批量保存，最后按修订号（revision）发布组合画面（原生时钟、队列、弹幕与加班机的独立实例同样参与对应公共归属模块保存，无关默认草稿不保存）。全部保存结束后再次核对各参与者的读取、保存、冲突、草稿与账号代次状态，以及本次场景保存的规范化结果与修订号；任一失败或并发修改均中止发布，保留已成功保存的部分，发布请求后的后续编辑留作下次草稿。

资源样式的公共参数一经排入自动保存，移除最后一个图层引用后仍会提交。撤销删除或重新使用同款样式可接续待保存草稿。写入失败时，仍有引用的样式保留草稿供重试，并阻止本次发布。已无引用的样式释放失败状态，其余图层可继续发布。

内置时钟的画布 `edit` 按款式提交改动的外观字段。`styleParameters[款式].patch` 可只含该效果中编辑的字段，效果组取 `null` 表示关闭该组，空 `patch` 表示恢复整款效果。旧格式继续按款替换。桌面自动保存只写本端修改的字段，画布草稿在「保存并应用」后生效。

`publish` / `source` 仅允许 canvas 访问凭证排队，结果经该会话 `display` 的 `{sequence,busy,result?,error?}` 返回。复制整场景时，编辑页从来源结果读取 `canvas` 并拼接 `http://127.0.0.1:<实际端口>/scene?id=<场景ID>#token=<来源访问凭证>`。复制独立实例时取 `itemSizes[itemId]`。仅复制所选共享组件的原始地址时，`source` 命令携带 `change: {itemId}`。桌面核对该 ID 已发布，再按已保存图层的类型读取该组件尺寸。客户端地址目录在首次读取、页签点击、窗口 focus 及 `scene:published` 后刷新（未发布场景提示先保存并应用）。后续正常保存与发布沿用该地址，来源访问凭证不进入文档或模板。

除仅用于解析的短入口凭证外，每个组件请求仅使用目标会话自身凭据且不可互换。多图层同时保留各自渲染器，选中组件仅切换参数面板。客户端再次进入预览时先经管理端 `focus` 请求已连接页面定位组件（保留场景、其他图层与未保存草稿）；当前 `attachment` 确认收到后不再新开标签页，尚无 `attachment` 或 2 秒未确认则打开稳定短入口。网页刷新或离开仅释放当前页面资源，新页面接管后旧页面刷新仍可继续编辑；显式 `close` 时各会话先处理已接受命令再撤销，不提前撤销其他会话待保存操作。

| action | 身份与请求 | data |
| --- | --- | --- |
| `open` | 管理身份；`{component,state,display?}`，`component` 为 `danmaku`/`clock`/`queue`/`overtime`/`canvas` | `{id,token,draftKey}`，256 位随机预览访问凭证；`draftKey` 仅定位本地恢复草稿不授权限；同类型旧会话失效 |
| `link` | 管理身份；`{links:[{id,token}],selectedId?,selectedSize?,selectedItemId?}`（1–5 个不同有效会话，逐项验凭证）；`selectedSize` 为 `{width,height}`（32–7680） | `{key}`，128 位随机凭证的 22 字符 base64url；同 canvas 及成员凭据复用同一 key 并更新选择与尺寸 |
| `resolve` | 短入口 Bearer；`{action:'resolve'}` | `{links:[{component,id,token,draftKey}],selectedId,selectedSize,selectedItemId?}`；不续活闲置租约；未知或失效返回 410 |
| `focus` | 管理身份；`{key}`（复验短入口及全部成员） | `{focused}`；锚定会话当前 `attachment` 经 `read` 确认定位才为 `true`；无页面、2 秒超时、被取代或会话结束为 `false` |
| `exchange` | 管理身份；`{id,state,display?,ack,waitMs?}`；可选 `incremental:true` 省略未变 `state`/`display` | `{commands:[{sequence,action,change?,baseDocument?,baseItemIds?}],closed,attached?,waitMs?}`；按序确认不重放；`closed` 时处理已排队操作后释放会话；无待处理命令时可长轮询等待 |
| `exchange-batch` | 管理身份；`{entries:[{action:"exchange",id,ack,incremental:true}],waitMs?}`；仅合并无 `state`/`display` 的空闲交换 | `{updates:[{id,commands,closed,attached?}],waitMs}`；任一成员有命令或关闭即返回全部成员结果；先校验全部 ACK 再更新回执 |
| `revoke` | 管理身份；`{id}` | `{closed}` |
| `read` | 当前会话 Bearer；`{id,attachmentId?,focusId?,stateRevision?,displayRevision?,ack?,waitMs?}` | `{component,draftKey,state?,display?,stateRevision,displayRevision,ack,sequence,attachmentId,focus?,waitMs?}`；请求修订号相同时省略对应主体；无定位请求且修订号与 ACK 均已知时可长轮询等待 |
| `read-batch` | `{entries:[{action:"read",id,token,attachmentId,stateRevision?,displayRevision?,ack?,focusId?}],waitMs?}` | `{updates:[{id,...单条read结果}],waitMs}`；全部成员通过权限与 `attachment` 校验后才续租或确认定位 |
| `attach` | 当前会话 Bearer；`{id,attachmentId,previousAttachmentId}`（UUID v4） | 同完整 `read`；比对原标识接管，同接管重试幂等，拒绝迟到旧页面接管，保留已接受命令与确认序号 |
| `detach` | 当前会话 Bearer；`{id,attachmentId}`（须匹配最后接管页面） | `{}`；释放页面并结束待确认 `focus`，保留会话、草稿与已接受命令；重复释放幂等，迟到旧页面不能释放新页面 |
| `edit` / `save` / `discard` | 当前会话 Bearer；`{id,attachmentId?,commandId?,change?,baseDocument?,baseItemIds?}`；`clock`/`danmaku` 另允许新增经类型校验的 `styleParameters`（禁原型键）；画布 `edit` 可附编辑前的完整 `baseDocument`（≤ 256 KiB，ID 须与提交文档相同），兼容仅带 `baseItemIds` 的旧命令 | `{sequence}`（仅表示已排队，保存完成以随后 `state` 为准）；桌面按图层 ID 和字段合并基线后的改动，同字段冲突或无法确定叠放顺序时提示重新核对。旧 `baseItemIds` 仅保护额外新增的图层 |
| `publish` / `source` | 仅当前 canvas 会话 Bearer。`{id,attachmentId?,commandId?}`，`source` 可附 `change: {itemId}` 指定要复制原始地址的共享组件 | 返回 `{sequence}`。经后续 `display` 按 `sequence` 读取结果，`publish` 返回 `{publishedVersion}`，`source` 返回 `{id,token,itemIds,canvas,itemSizes,componentSizes}`，`componentSizes` 仅在选定共享组件时填入该类型 |
| `control` | 仅当前 overtime 会话 Bearer；`change:{action:'time',seconds,expectedRevision?}` 或 `{action:'enable'\|'disable'\|'start'\|'pause'\|'reset'}`；画布设置实际时间时传点击时的加班机修订号 | `{sequence}`；由客户端依次调用加班机接口，结果经 `display.operation` 按 `sequence` 返回，重试不重复执行 |
| `preset` | 仅当前 canvas 会话 Bearer；`select`/`create`/`delete`/`refresh` | 操作 `state.presets` 中的预设；`refresh` 仅补入新增预设不覆盖草稿；删除当前输出时切向剩余已保存预设或透明空画面 |
| `favorite` | 仅当前 canvas 会话 Bearer；`change:{style,favorite:boolean}` | `{sequence}`；写入当前账号本机弹幕样式收藏，经 `display.previewData.danmakuStyleFavorites` 同步（排序见 [弹幕姬参考](../frontend/overlays.md#61-弹幕姬)） |
| `blindbox-mode` / `now-playing-mode` | 当前 canvas 会话 Bearer 和 `attachmentId`。`change` 为 `live` 或 `sample` | 返回 `{sequence}`。客户端和画布共用对应组件的预览选择。发布场景与独立来源继续读取实际数据 |
| `close` | 当前会话 Bearer；`{id,attachmentId?}` | `{}`；显式关闭浏览器访问，客户端先处理已接受修改/保存再撤销会话 |

接管后，网页变更与关闭必须携带当前 `attachmentId`，轮询同样校验附带标识；旧页面请求返回 409。画布 `exchange` 与 `exchange-batch` 可携带 `knownAttached`。当该值与服务端的挂接状态不同时，服务器立即返回，客户端可及时启动或停止预览订阅。成员结果中的 `attached` 表示当前状态，仅当网页已 `attach`、未 `detach` 且最近 30 秒内有 `attach`/`read` 活动时为 `true`；`attach`/`detach` 与过期后重读会唤醒管理端等待，该状态仅用于控制实时榜单等预览订阅的启停（正常关闭立即暂停、异常离开在活动租约过期后暂停），不撤销编辑链接、草稿或待保存命令（旧客户端可忽略，新客户端对接旧服务缺该字段时沿用原订阅行为）。

客户端与网页各自将同一编辑器的空闲等待合并为单条批量请求（`entries` 非空、ID 不重复、最多 5 个会话，禁止嵌入 `waitMs`/`state`/`display` 或写入字段），避免占用多条 HTTP/1 长连接阻塞同源脚本；保存、编辑、发布与状态变更继续走单条接口。`waitMs` 可选（0–20000 整数，省略或 0 立即返回），每会话每侧至多一个等待；HTTP handler 完成同步鉴权与中继更新后即释放 in-flight tracker，被动等待不阻塞停机排空，回包前复核授权与运行阶段。

未接管会话兼容无标识旧协议；网页在每次接管内串行递增 `commandId`（重试最近一次返回原 `sequence` 不重复执行，更早编号拒绝）。恢复草稿前等待 `ack === sequence`、`state.saving` 与 `display.busy` 结束，避免重放已接受保存/发布。正常 token 续期保留画布连接，账号与登录生命周期绑定见 [授权生命周期](../desktop/auth.md)。`canvas` 的 `state` 另含 `presets`、`activeSceneId` 与已发布 `activeSceneTitle`；切换预设后 `draftKey` 随当前文档 ID 更新，短链接记录入口所属预设。

中继边界与约束如下：

- **大小与容量限制**：每份场景 `document` ≤ 256 KiB；单个 `saved`/`draft` 配置或 `edit change` ≤ 257 KiB，双份状态封装 ≤ 518 KiB，`display` ≤ 256 KiB；完整 HTTP 请求 ≤ 778 KiB（含 4 KiB 元数据余量）。超限不改变既有会话或命令；每会话最多 64 条待确认命令、每类型最多 1 个会话。
- **租约与失效**：有效网页读取、变更或客户端 `exchange` 续期（`detach` 不续租）；双方连续 2 分钟无有效请求则暂停网页操作并返回可重试 503（保留会话等待原客户端同代次 `exchange` 恢复，网页不能自行续活）。账号归属/登录生命周期变化、控制器代次变化、显式 `close`/`revoke` 或同类型新会话使旧会话永久失效；状态仅存内存，服务关闭时清理。
- **凭据交付与安全边界**：访问凭证仅用于本中继与受限画布文本素材接口，不能访问管理 API、WebSocket 或其他预览；凭据经 URL fragment 交付，单条放 `Authorization` 头，批量读取放同源 POST 请求体 `entries` 中（不写 query、持久存储或 HTML，浏览器不接收管理凭据）；拒绝不透明源（`Origin: null`）与外站 Origin，沿用 loopback/Host 与授权门禁。
- **状态码与页面退出**：401 管理身份缺失，403 凭证或 Origin 无效，409 配置未就绪或页面/操作已被替代，410 会话结束，413 请求过大，429 待处理操作过多，其余非法请求 400。客户端关闭撤销会话；网页 `pagehide` 停轮询并发送带当前 `attachment` 的 keepalive `detach`（异常退出未能发送时保留 2 秒 `focus` 超时回退）；领域保存失败保留原控制器草稿。

### 本地场景

画布文本素材由 [scene-text-media-routes.js](../../../src/server/routes/scene-text-media-routes.js) 共享处理：桌面入口使用管理鉴权；外部画布入口仅接受 canvas 会话的 Bearer 能力，以及查询参数 `id`、`attachmentId`。能力必须属于当前账号、未关闭且在活动租期内，配置已读取，并匹配当前 attachment；读取请求体或目录后再次复核，替代页面及撤销期间的慢请求不能写入文件或返回目录。素材操作不续租、不提交场景，也不授予通用管理或加班接口权限。所有素材 API 拒绝 opaque/外站 Origin，沿用服务 Host 与授权闸门。

| 端点 | 输入 | 输出与行为 |
| --- | --- | --- |
| `POST /api/scenes/text-image` | 管理身份；原始图片 bytes，Content-Type 为 image/png、image/jpeg、image/gif 或 image/webp | `{ok:true,data:{imagePath}}`；最大 5 MiB，校验文件签名，保留动画原字节；不接受客户端文件路径 |
| `GET /api/scenes/text-gifts` | 管理身份；source=room（默认）或 all | `{ok:true,data:{gifts,guards,...目录元数据}}`；只读本房间或全局缓存，不触发同步或读取礼物账本 |
| `POST /api/component-preview/text-image` | canvas Bearer；id、attachmentId 查询；图片 bytes 与 Content-Type 同桌面入口 | 同桌面上传；其他组件或短入口能力不能使用 |
| `GET /api/component-preview/text-gifts` | canvas Bearer；id、attachmentId、source 查询 | 同桌面目录；只开放此受限读取，不能使用通用加班接口 |

素材 API 响应禁止缓存；400 格式或来源参数无效，401 桌面入口未认证，403 能力/Origin 无效，409 attachment 已替换或配置未读取，410 会话已结束，413 超过 5 MiB，503 租期暂停，500 存储或目录暂时不可用。图片通过 `/scene-text-images/<UUID v4>.<png|jpg|gif|webp>` 提供 GET/HEAD，支持匿名浏览器源读取，仍受本地 Host 闸门；严格匹配文件名并拒绝符号链接、非普通文件、超限及签名不符的文件，设置正确 MIME、nosniff 与 immutable 缓存。目录与保留规则见 [存储合同](storage.md#本地场景持久化)。

管理接口沿用管理页鉴权，并由 main 当前授权的 Server origin 与 streamerId 决定归属。管理 DTO 为 `{document,revision,publishedVersion,hasPublication}`。列表和详情按当前账号解密 `document` 草稿中的浏览器源并校验绑定。输出端另行鉴权并校验实际返回的发布文档。普通读写不包含场景输出凭据。领域模型见 [场景规格](../../../specs/component-scenes.md)。

客户端「点歌 → 浏览器源 → 直播场景」与场景编辑器共用同一绑定场景，显式复制时读取 `source`，不会自动保存或发布。复制前未应用时提示先编辑场景并保存应用；账号/在线来源变化清空客户端已显示的地址。

| 端点 | 输入 | 输出与行为 |
| --- | --- | --- |
| `GET /api/scenes/list` | 无 | 管理 DTO 数组，仅当前账号 |
| `GET /api/scenes/canvas` | 无 | `{outputId,activeSceneId,publishedVersion,activeSceneTitle}`，首次绑定原有首个场景，此后输出 ID 固定；首次创建前 outputId/activeSceneId 为 null、版本为 0；删空后保留 outputId，activeSceneId 为 null、标题为空 |
| `GET /api/scenes/document?id=UUID` | 场景 ID | 管理 DTO |
| `POST /api/scenes/validate` | `{document}` | 规范化后的展示文档；模板导入先验证所有独立外观，不写入或创建场景 |
| `POST /api/scenes/create` | `{title,canvas:{width,height}}` | 空场景管理 DTO，凭据仅加密保存 |
| `POST /api/scenes/save` | `{id,expectedRevision,document}` | 更新草稿并递增 revision，不改变已发布版；旧 revision 返回 409 |
| `POST /api/scenes/delete` | `{id,expectedRevision,expectedPublishedVersion?}` | 删除当前账号指定预设，返回 `{id,canvas}`，canvas 同画布绑定 DTO。编辑器携带输出版本，防止确认期间输出变化后误删。当前输出被删除时原子切换到剩余 ID 排序首项的已保存版本；删空则发布透明空画面，固定来源 ID/凭据保留。未应用过的画布不因删除而发布。版本或绑定冲突返回 409，不存在、已删除或跨账号返回 404；其他草稿不变 |
| `POST /api/scenes/publish` | `{id,expectedRevision,expectedDefaults?}` | 原子发布布局、样式选择及场景自有字段，递增 publishedVersion。旧 shared 模式用 `expectedDefaults` 确认外观快照，共享点歌板同时比较已保存的歌名色 `queueRequestSongColor` 和点歌人色 `queueRequestRequesterColor`。默认值已变化或缓存尚未同步时返回 `503 SCENE_DEFAULT_CHANGED`，保留旧版布局，共享参数继续跟随各 owner 已保存值 |
| `POST /api/scenes/canvas-publish` | `{id,expectedRevision,expectedPublishedVersion,expectedDefaults?}` | 将指定预设发布到当前账号绑定的唯一画布来源。事务检查预设 revision 和来源 publishedVersion，冲突返回 409。共享外观按上行 `expectedDefaults` 规则核对。全部通过才提交发布快照、当前预设和共享尺寸 |
| `GET /api/scenes/source?id=UUID` | 场景 ID | `{id,token,itemIds,canvas,itemSizes,sharedTypes}`，取已发布版本。`sharedTypes` 将发布时的共享图层 ID 映射到固定组件类型。其余已发布图层按 `item` 生成独立地址。复制整场景使用 `canvas` 的 `{width,height}`（未发布为 null），复制独立图层使用 `itemSizes[itemId]` 的 `{width,height}` |
| `POST /api/scenes/rotate` | `{id}` | 新 `{id,token}`，旧凭据立即失效 |
| `GET /api/scene/output` | `id,version,epoch,cursor,item?,projection?,dataVersions?,incrementalParts?` 查询；场景 Bearer | `{sceneId,version,projection,document,data,appearances,dataVersions?}`；相同发布版本 document 为 null，appearances 仍按已发布可见 item ID 返回当前共享字段；item 可选 UUID 只投影该发布实例，强制可见、移至原点并使用保存宽高；凭据权限仍属于整个场景 |
| `OPTIONS /api/scene/output` | Origin 为 null，请求方法 GET、请求头 Authorization | 204，精确路径预检不带凭据，实际 GET 必须验凭据 |
| `GET /api/scene/events` | `id,version,item?,projection?` 查询；场景 Bearer | `text/event-stream`，仅通知 `ready` / `change` / `revoked` 与注释心跳；数据仍从 output 读取；本地运行时最多四条连接，超限 429 |
| `OPTIONS /api/scene/events` | Origin 为 null，请求方法 GET、请求头 Authorization | 204，精确路径预检不带凭据，实际 GET 必须验凭据 |
| `GET /api/component/size` | clock/queue/overtime/danmaku 的 overlay 凭据；管理请求使用 type 查询 | `{ok:true,data:{width,height}\|null}`；组件 scope 取自凭据，不能由查询覆盖；当前账号尚无保存尺寸时为 null。画布复制来源时，只有所选共享组件的原始地址使用此查询 |

输出中的 `projection` 是服务进程签发的类型投影令牌，绑定已认证的账号 scope/epoch、`sceneId`、来源访问凭证、可选 `item` 及发布版本；不包含实时数据或来源 token，本身不单独授予访问权限。父页面在整套渲染器成功提交时记录 `version`/`projection`，后续请求携带该有效令牌。服务端仅合并最新文档与已验证令牌的类型集合，新版移除某类组件但准备失败时旧版仍获更新，切换成功后释放旧类型；伪造、跨账号/场景/实例、版本不匹配、轮换或重启后的令牌返回 403，父页清空旧版与令牌后重新读取。省略 `projection` 的旧客户端沿用仅投影最新文档的行为。

这里的展示归属 epoch 取主进程当前授权的生命周期代次（详见 [desktop/auth.md](../desktop/auth.md)）：普通后台 token 续期不改变该值，也不撤销来源、投影令牌或重建云弹幕连接；换账号、换服务器、重新授权、退出及授权失效则终止旧来源。

可选 `dataVersions` 为最长 1024 字符的 JSON 对象，仅接受 `songlist`、`lyricTimeline`、`gift-feed`、`queue`、`wheel`、`games`、`blindbox`、`gift-frame`、`guard-thanks`、`gamesCanvas`、`gamesScores`、`live-rankings` 键及 1–128 字符的字母、数字、下划线或连字符版本值。首次传 `{}`，成功接收后回传响应版本；已确认且未变化的对应类型数据省略，播放状态仍更新。队列、转盘和游戏在对应通知后失效，账号 scope/epoch 变化也重建基线；即使漏通知，版本最多保留 5 秒后重读核对。盲盒核验账本、来源代次与本机日界变更标记；发布版本不匹配时忽略旧确认，非法值返回 `400 SCENE_INVALID_DATA_VERSION`。旧请求不带此参数时始终返回完整数据且不附加 `dataVersions`。

`incrementalParts=1` 声明支持游戏嵌套数据与礼物事件基线的条件输出（须同时携带 `dataVersions`）：你画我猜的 `gamesCanvas` / `gamesScores` 版本匹配时分别省略 `canvas` 或 `correct`/`scores`（同会话同回合内合并，换回合、换账号、断线或重发布补齐）；`gift-frame` / `guard-thanks` 版本绑定账号 epoch 和该类型最近一次新增或被淘汰时的共享序号。两类合计保留 200 条，已确认且该类型窗口未变时省略整段。完整响应仍给出共享序号，父页保留事件游标与待播事件。

上述响应均禁止 HTTP 缓存。场景 Bearer 不属于通用 HTTP/WS principal，不能访问管理 API、旧 overlay API 或其他场景。通知使用 fetch SSE、`Authorization` 头与省略凭据模式（不接受 query token），40 ms 合并突发变化，每次通知与每秒心跳均复核访问与服务许可/生命周期；撤销发送 `revoked` 后关闭，不可用或关闭阶段直接断流，停机在 HTTP 排空前释放所有流。含弹幕的有效来源在成功发送 `ready`/`change` 或心跳时续期同一展示需求（独立 `/api/danmaku/events` 同理）。最后一次活动后，按单调时钟计满 15 秒即释放共享云连接。

客户端输出读取不重叠（至少间隔 100 ms）；通知正常时每 5 秒补读检查，异常或超连接上限回退约 750 ms 轮询并退避重连。云弹幕展示 `epoch` 按授权账号与直播场次隔离（不随同场 SSE 重连改变，短暂断线推进游标并以 `gap`/`reset` 报告，不要求删除已显示弹幕；账号/代次或场次变更则更换展示 `epoch`，确认下播、撤销或授权失败清空画面）。

`data.danmaku.roomProfile` 为 `{roomId,uid,name,avatarUrl}` 或 `null`，仅投影当前授权账号代次下经 B 站解析确认为同一房间的房主资料（`roomId` 始终为标准长号）。有读取需求时每 10 分钟异步复查，同一绑定遇到网络错误会保留最近成功结果，换号或换房立即失效。详见 [server-core.md §4.2](server-core.md#42-api-context-注入)。

`gift-feed` / `gift-wishes` 展示读取通过礼物门面获取 `viewRevision`，缓存按账号、revision 与日期失效；来源未就绪或切换时对应 `data[type]` 为 `null`，不影响整个场景输出。`gift-frame` / `guard-thanks` 返回 `{epoch,sequence,events:[{sequence,payload}]}`（合计保留最近 200 条，按账号 scope/epoch 清空，首读与断线以当前序列为基线不补播旧记录）。

`npm run verify:docs` 的 `GOV-API-001` 从实际 `ROUTE_MODULES` 的 `routes` 映射推导本地方法/路径，并与本文完整的反引号端点条目双向比较（支持 `GET/POST` 与查询参数）。独立服务器接口放在标题含 `LIRA Server` 的章节；其他位置的远端引用须使用 `LIRA Server: METHOD /api/path`，不计入本地注册表。

路由分发由 [api-routes.js](../../../src/server/api-routes.js) 完成（无框架手写路由，模块注册、前缀匹配顺序与 405/404 规则详见 [server-core.md §4.1](server-core.md#41-api-路由分发)）。注意先注册模块优先，因此 `/api/music/wesing/*` 归属 WeSing 模块而非 music 模块。

**认证与通用错误**：仅 `GET /api/health` 匿名可用；其余接口使用管理身份或独立页面访问凭证（Bearer/query 由服务端统一校验，显式 `Authorization` 优先且不回退；overlay 仅允许 §0.0 所列路径、方法与参数；凭据生命周期见 [server-core.md](server-core.md) §4/§7）：

- 401：`{ok:false,error:'未授权访问。请重新打开页面。'}`（缺少或无效凭据）。
- 403：有效访问凭证越过 scope、调用管理接口或 Origin 非法。
- 405/404：管理路由方法不支持或路径不存在（overlay 未列入访问凭证表的请求一律返回 403）。
- 400/413/500：请求解析器产生 `INVALID_JSON_BODY`（400）与 `REQUEST_BODY_TOO_LARGE`（413），XLSX 资源预算超限产生 `XLSX_RESOURCE_LIMIT_EXCEEDED`（413）；其他已标记 `statusCode: 400` 的领域输入错误返回可公开提示，未分类异常由统一边界记录脱敏诊断并返回固定 500 `Internal server error.`（详见 [server-core.md §4.1](server-core.md#41-api-路由分发)）。

**请求体与预算**。常规 JSON 按需读取，空 body 视作 `{}`。默认入站预算 16 MiB，`/api/interactions/` 限 16 KiB，歌曲 `import-preview` 和 `import-apply` 限 65 MiB，可容纳 base64 工作簿及确认令牌。工作簿展开预算仍为单文件 32 MiB、合计 48 MiB。原始文件上传由各路由经 `readRawBody` 独立设限。请求体超限时领域处理器透传 `REQUEST_BODY_TOO_LARGE`，返回 413 和 `Connection: close`。[连接回收](server-core.md#41-api-路由分发)

| 响应类别 | Content-Type / 缓存 | 响应与错误边界 |
| --- | --- | --- |
| 常规 JSON | `application/json; charset=utf-8`，`no-store` | 通常为 `{ok:true,data}`，个别端点按所属表直接返回字段；错误通常为 `{ok:false,error,details?}` |
| 歌库 CSV / XLSX | `text/csv; charset=utf-8`（含 BOM）/ `application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`，`no-store`，`Content-Disposition: attachment` | `sendCsv` / `sendBuffer` 一次性输出下载，不支持 Range；响应开始前失败以 JSON 返回 |
| Bilibili 头像代理 | 经校验的 `image.contentType`，`private, max-age=3600`，`inline`、`nosniff` 与 `Content-Length` | [bilibili-routes.js](../../../src/server/routes/bilibili-routes.js) 返回图片字节；参数错 400，其余失败 502 JSON，不支持 Range |
| QQ 本地解密媒体流 | 已解析 MIME（Q0 默认 `audio/flac`，其余 `audio/ogg`），`no-store`，`Accept-Ranges: bytes` | 仅转发单一 `bytes=start-end?`，透传 206/`Content-Length`/`Content-Range`，上游 416 返回 416 JSON，其余 502/504（上游字节预算与背压见 [音乐服务 §4](music/services.md#4-流解析编排stream-resolverjs--track-contractjs)） |

### 0.0 Overlay HTTP 访问凭证

[access-policy.js](../../../src/server/access-policy.js) 维护精确访问凭证表，[overlay-http.js](../../../src/server/overlay-http.js) 限制输入，[overlay-projection.js](../../../src/server/overlay-projection.js) 对每层响应执行字段白名单。以下范围外的领域 API 默认仅管理身份可用；匿名打开其他展示 HTML 不会授权跨 scope 访问。

| Scope | 允许的本地 API | 附加限制 |
| --- | --- | --- |
| 全部已登记 overlay scope | `GET /api/state` | 仅本页最小状态。无 snapshot 订阅返回 `{}`，也用于旧凭据恢复探测。`blindbox` 和 `gift-effects` 的状态含 `giftSourceEpoch`，见[快照投影](ws.md#21-overlay-scope-投影) |
| `queue` / `overtime` | `GET /api/component/size` | 只读本 scope 的已保存输出尺寸（无保存值返回 `null`），不接受查询参数切换组件 |
| `lyrics` / `gift-sprint` | 无额外 REST | 专用推送与快照字段见 [ws.md](ws.md) |
| `gift-effects` | `GET /api/bilibili/avatar` | 仅经受限头像代理读取送礼头像，无礼物历史或管理接口权限，专用推送见 [ws.md](ws.md) |
| `songlist` | `GET /api/songs` | 服务端强制 `enabledOnly`，仅允许 `category` 过滤；不返回文件路径、禁用歌或导入元数据 |
| `blindbox` | `GET /api/gifts/blind-box-stats` | 可选 `boxName`/`top`/`hideLoss`，仅读取公开汇总和排行 |
| `gift-feed` | `GET /api/gifts/display-settings`、`/api/gifts/history`、`/api/gifts/card-profiles`、`/api/overtime/gifts/catalog`、`/api/bilibili/avatar` | `history` 强制北京时间今日、100 条、`created_at` 升序，仅转发 `cursor`/`viewRevision` 与可选 `conditional`/`contentRevision`/`delta`；`card-profiles` 转发 `viewRevision`/`contentRevision`，禁止选择旧日期、来源或用户过滤 |
| `gift-export` | `GET /api/bilibili/avatar` | 导出数据由主进程注入冻结快照，无历史、selection 或导出 IPC 权限 |
| `gift-wishes` | `GET /api/gifts/wishes` | 心愿展示字段、整数计数、进度及直播窗口；首屏可附带本组件的显示设置。无来源 ID、送礼人或写权限 |
| `heart-box-collection` | `GET /api/gifts/heart-box-collection` | 仅固定每周任务阶段、数量、周期与图片投影，契约见 [礼物域](#10-礼物域gifts) |
| `interactions` | `GET /api/interactions/session` | 只读投票/评分公开结果，禁止写入与 `host-state` |
| `games` | `GET /api/games/session`、`/api/games/winner-profile`、`/api/bilibili/avatar`；`POST /api/games/session`、`/api/games/session/move`、`/api/games/session/draw` | `session` 仅 `stop`/`restart`；`move` 仅接受数字或坐标 `value` 和棋盘所示 `sessionId`；`draw` 仅 `append`/`undo`/`clear`。禁止新开配置、读取 `host-state`/词库/观众或揭晓答案 |
| `danmaku` | `GET /api/bilibili/avatar`、`GET /api/bilibili/room/profile`、`GET /api/danmaku/display`、`GET /api/danmaku/events`、`GET /api/component/size` | `room/profile` 只读当前配置房间四字段投影；`display` 返回当前账号外观及展示投影；`events` 仅发变更通知；`size` 只读本 scope 尺寸 |
| `wheel` | `GET /api/wheel`、`POST /api/wheel/spin` | 只读展示配置与抽取，禁止编辑配置 |
| `opening` | `GET /api/opening/config` | 仅文案、展示参数与当前媒体 URL |
| `now-playing` | `GET /api/now-playing/config` | 仅本机歌曲信息组件外观，无写入权限 |
| `clock` | `GET /api/clock/config`、`GET /api/component/size` | 仅时钟显示参数与本 scope 尺寸 |

HTML sandbox 使展示请求为不透明源（`Origin: null`）。该来源本身无权限：预检仅对上表已知方法/路径开放 `Authorization`/`Content-Type`，实际请求校验有效 scope，管理凭据对该来源一律拒绝；无 `Access-Control-Allow-Credentials`。

`GET /api/overtime/gifts/catalog` 默认返回完整目录；可选 `conditional=1` 时附带 `contentRevision` 与 `unchanged: false`，携带相同 `contentRevision` 时仅返回 `{contentRevision, unchanged: true}`（摘要覆盖目录与图片路径，同版本缺图修复亦更新摘要）。`gift-feed` scope 仅投影展示目录及这两个字段。

`GET /api/danmaku/display?epoch=…&cursor=…` 由 [danmaku-display-routes.js](../../../src/server/routes/danmaku-display-routes.js) 处理，供独立地址 `/danmaku?source=component` 使用。响应 `{ok:true,data:{config,data}}`（`config` 为已保存外观或 `null`，内层 `data` 为云展示缓冲 `{epoch,status,state,nextCursor,reset,gap,events}`）。该查询接口由 `scene-runtime` 复用当前账号的同一弹幕缓冲，不会额外创建场景或第二条上游连接；首次/无效 cursor/切账号按缓冲契约 `reset` 不重放旧消息。每次响应 `no-store`，未就绪返回 503，匿名返回 401，其他 scope、管理凭据配不透明源或写方法均拒绝。

`GET /api/danmaku/events` 仅接受 `danmaku` scope 或管理身份且必须通过 `Authorization` 头传凭据（单独 query token 返回 401，其他 scope 返回 403）。复用 [display-notifications.js](../../../src/server/display-notifications.js)，仅发 `ready`/`change`/`revoked` 与每秒心跳（每本地运行时最多 4 条独立弹幕流，超限 429，40 ms 合并，换账号/撤销关闭，停机释放全部流）。

---

## 本机弹幕外观管理

`GET /api/danmaku/appearance` 与 `POST /api/danmaku/appearance` 由 [danmaku-display-routes.js](../../../src/server/routes/danmaku-display-routes.js) 提供，仅管理身份可调用，overlay 与场景访问凭证无权调用。GET 返回 `{ok:true,data:{binding,config}}`（首次读取按当前授权账号承接旧远端外观，后续直读本地库）；POST 接收 `{binding,config}` 完整校验后原子替换当前账号外观（`config` 仅允许 `style`/`fullscreenDurationSeconds`/`styleOptions`/`styleParameters`/`layout`；`binding` 仅核对主进程当前账号与授权代次，不可选择写入账号）。非法参数返回 400，旧 `binding` 返回 409，未授权返回 423，暂不可用返回 503，失败保留旧值；成功写入经现有场景与弹幕通知刷新共享外观，不改场景版本或事件游标。

## 0.1 LIRA Server 设备授权域（song-page background）

> 远端模块：LIRA Server 设备路由；桌面端经 [remote-license-client.js](../../../src/electron/license/remote-license-client.js) 调用，服务地址由 `LIRA_LICENSE_API_BASE` 配置（发布版默认 `https://api.lirahub.cn`）。

`LIRA_LICENSE_API_BASE` 仅接受使用域名（DNS 主机名）的 HTTPS 根 origin，禁止凭据、子路径、查询参数或片段；HTTP、`localhost` 与 IPv4/IPv6 地址均被拒绝。此处填写服务根地址（切勿填写 `/admin/activations` 等页面路径），客户端会自动请求 `/api/device/*`。

以下端点使用设备 Bearer Token（`Authorization: Bearer <device accessToken>`），响应不套用本地服务的 `data` 包装：

| 端点 | 请求 | 成功响应 | 错误码 |
| --- | --- | --- | --- |
| `GET /api/device/song-page/background` | 无 | `{ok:true, background:null\|{url,bytes,updatedAt}}` | 401 `DEVICE_TOKEN_*`；403 `DEVICE_REVOKED`/`LICENSE_REVOKED`/`STREAMER_DISABLED` |
| `PUT /api/device/song-page/background` | 原始图片字节；`Content-Type` 须为 `image/png`/`image/jpeg`/`image/webp`/`image/gif`；≤ 5 MB | `{ok:true, background:{url,bytes,updatedAt}}` | 400 `BACKGROUND_IMAGE_REQUIRED`；413 `PAYLOAD_TOO_LARGE`；415 `BACKGROUND_FORMAT_UNSUPPORTED`；401/403 同上 |
| `DELETE /api/device/song-page/background` | 无 | `{ok:true, background:null}` | 401/403 同上 |

上传接口校验文件魔数与 `Content-Type` 一致，每个主播仅保留最新一张背景（后写覆盖先写）。服务端返回相对路径 `background.url`，桌面主进程基于已校验 `LIRA_LICENSE_API_BASE` 同源解析为 `background.previewUrl`（附 `?v=<updatedAt>` 破缓存）再交给渲染进程。公开端点匿名可读，删除后返回 404。

---

## 0.2 LIRA Server 全局礼物目录（桌面选择器）

桌面主进程通过 `LIRA_LICENSE_API_BASE`（根 origin 校验同 §0.1）请求公开端点 `GET /api/public/gifts/catalog?schemaVersion=3`（不携带 DeviceBearer）。成功响应为 schema 3 身份快照（`schemaVersion: 3`、`catalog`、`variants[]`、按 `variantId` 引用的 `blindBoxes[]`、`count`、`variantCount`、`updatedAt`、`stale`、`sources`、`versionLabel` 与业务摘要 `version`）；客户端使用 `If-None-Match` 条件请求（304 命中，503 附 `Retry-After: 60`），网络或校验失败保留已有快照。本地缓存、12 小时轮询、图片下载与回退策略见 [overtime.md §1.5](overtime.md#15-服务器全局礼物目录联动)，本地 HTTP 端点见 §11，服务端完整契约见 LIRA Server 的 `docs/protocol/gift-variants.md`。

---

## 0.3 LIRA Server 云端权威主播同步

Electron 主进程经 [remote-license-client.js](../../../src/electron/license/remote-license-client.js) 调用以下固定 DeviceBearer 端点；租户仅由已验证设备会话决定，body 中的 `streamerId` 不参与选择。完整字段、状态码与重试语义以 LIRA Server 的 `docs/protocol/device-api.openapi.json` 与 `docs/protocol/client-server-api.md` 为准。

| 端点 | 主进程用途 |
| --- | --- |
| `GET /api/device/cloud-state` | 一次读取 `settings`、`songs`、`bilibili` 三个 scope 的 `initialized`/`revision` 元数据及完整 `settings` |
| `GET /api/device/cloud-state/events` | 保持 DeviceBearer SSE，仅接收 `cloud-state-changed` 的 scope 修订号失效通知（不含内容或密钥） |
| `PUT /api/device/cloud-settings` | 上传直播间、监听开关及点歌设置的完整 scope |
| `GET /api/device/songs` | 修订号变化后拉取最多 5000 首的完整云端歌库 |
| `PUT /api/device/songs/sync` | 上传本地完整歌库并推进云端 song revision |
| `GET/PUT/DELETE /api/device/bilibili-credentials` | 在主进程与云端间读取、上传或清除 Bilibili 登录凭据（不进入本地 HTTP、预加载脚本或渲染进程） |
| `GET /api/device/gift-history`、`GET /api/device/gift-events`、`GET /api/device/gift-events/stream` | 构建当前认证主播的本地礼物投影，以 epoch/cursor 对账和 SSE 保持连续 |
| `GET /api/device/gift-card-profiles` | 只读获取北京时间今日送礼人 UID 与展示证据（每页 ≤ 200 条，支持 `eventId` cursor、revision 未变确认与 `afterRevision` 追加），供滚动卡片与 PNG 导出使用 |
| `POST /api/device/gift-history/clear` | 以固定 `{confirm:true}` 清空当前认证主播的服务端礼物 ledger/outbox（仅主进程调用） |
| `LIRA Server: GET /api/device/fan-facts?after=&epoch=&limit=200` | 获取粉丝可靠 typed identity 与会员观察（粉丝私人档案不进入本地 HTTP/WS，经 [受限 IPC](../desktop/preload.md) 访问；离线保留本机编辑，旧服务 404 显示同步不可用，契约见 companion Server `docs/protocol/fan-facts.md` 与 [fan-profiles](../../../specs/fan-profiles.md)） |

本地渲染进程仍仅调用本机 `/api/settings`、`/api/songs/*` 与 `/api/database/*`，不持有远端凭据。云端 scope 写入成功后经 `requestCloudSync(scope)` 通知 [cloud-sync-controller.js](../../../src/electron/cloud-sync-controller.js)；云端应用直写本地存储不再发出 dirty 回声。完整同步调度见 [desktop/main.md](../desktop/main.md) §2.2。

---

## 1. 系统域(system)

> 模块文件:[src/server/routes/system-routes.js](../../../src/server/routes/system-routes.js)
> 前缀:`/api/health`、`/api/state`、`/api/system/`

| 端点                        | 请求                                                                                                                                                                      | 响应(data)                                                                                                                    | 错误码               |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| `GET /api/health` | 匿名可用；有效管理 Bearer/query token 可读 ready 诊断详情；可选 `X-Lira-Instance-Challenge` | 匿名 `{serviceId,phase}`；详情与实例证明见 [server-core.md](server-core.md) §2/§7 | 400（Host 不匹配） |
| `GET /api/state` | 管理端可选请求头 `X-Lira-Snapshot: music-events-v1` | 默认返回全量管理状态，歌词为当前输出来源的归一化数据。携带请求头时，`lyricState` 和 `lyricTimeline` 各带发布时的 `timelineGeneration`，与协商后的 WS 连接快照一致。overlay 返回 §0.0 的本页投影。见 [WS 快照](ws.md) | — |
| `GET /api/system/metrics`   | 查询参数 `windowMs`(可选,默认 5000)                                                                                                                                       | `getSystemMetrics` 采样窗口内 CPU/内存/GPU 指标(见 [server-core.md](server-core.md) §8)                                       | —                    |
| `GET /api/system/hardware`  | 查询参数 `includeTemperatures=true`(可选)                                                                                                                                 | 本机操作系统版本、CPU/物理 GPU/内存型号与容量（排除虚拟显示适配器），以及当前显示器配置；仅显式传 `true` 时读取支持的 GPU 温度，结果不含序列号                 | —                    |
| `POST /api/system/shutdown` | body `{confirm: true}`(必须)                                                                                                                                              | `{shuttingDown: true}`,随后延迟 250ms 关闭服务                                                                                | 400 `缺少退出确认。` |

硬件查询的 `operatingSystem` 为 `{name,displayVersion,buildNumber}`，均为字符串：`name` 为系统名称及版本类型，`displayVersion` 为功能版本（如 `25H2`），`buildNumber` 为系统内部版本（如 `26200.6899`）。未知名称为“未知系统”，其余未知字段为空字符串；只知道主 build 时不补造修订号。成功读取的系统和静态硬件信息在进程内缓存。静态硬件查询失败时先返回操作系统可提供的基础信息，下次检测再试。GPU 温度只在型号可唯一对应时返回数值。CPU 采样的 `windowMs` 取单调时钟耗时，`sampledAt` 记录采样结束时刻。

硬件查询的 `displays` 为主屏优先的数组，元素为 `{name,primary,width,height,scalePercent,refreshRate}`；宽高是 Windows 当前显示模式的像素值，不是网页逻辑尺寸或屏幕最大支持分辨率。缩放百分比与刷新率（Hz）未知时为 `null`，Windows 默认频率标记 0/1 不作实际 Hz 展示。显示配置按需读取，从发起采样起 5 秒内复用同一次读取，期满后由下次请求重新采样。系统版本与 CPU/GPU/内存型号使用静态缓存。不支持、读取失败或无可用显示器时返回 `displays:[]` 和 `displayMessage`，不阻断其他硬件信息。性能页打开和开始检测时查询，不后台轮询。

行为文档:[server-core.md](server-core.md) §6(启动/关闭时序)。

## 2. 设置域(settings)

> 模块文件:[src/server/routes/settings-routes.js](../../../src/server/routes/settings-routes.js)、[settings-service.js](../../../src/server/settings-service.js)、[clock-contract.js](../../../src/server/clock-contract.js)
> 前缀:`/api/settings`

| 端点 | 请求 | 响应(data) | 错误 |
| --- | --- | --- | --- |
| `POST /api/settings` | 设置键值 patch，只处理 `settings.defaults` 白名单键，未知键静默忽略。查询参数 `return=minimal` 可请求仅确认保存。下表说明特殊归一化 | 默认返回 `system.getState()` 业务快照。选择 `return=minimal` 时返回 `{ok:true}` | 字段无效 400 `设置 <key> 的值无效。`；WeSing prepare 失败为 400；账号切换后云设置尚未恢复时修改同步字段返回 503 `CLOUD_SETTINGS_NOT_READY`，不落盘；其他未捕获异常走顶层错误映射 |

打开头像选择器时，管理端调用 `GET /api/settings/account-avatar-uploads`，读取当前账号工作区的 `{uploads:[{id,thumbnail}]}`（响应的 `data` 字段）。每项含本地数字 ID 和 WebP 缩略图 data URL，按首次保存时间从新到旧排列。

单独保存 `enableAutoUpdate` 时，桌面页可附 `X-Lira-Update-Edit: <页面 UUID>/<序号>`。UUID 用小写十六进制，序号为页面内递增的正整数（最多 15 位，无前导零）。每个设置存储在内存中保留最近 32 个页面各自成功写入的最大序号。同页重复或更小的序号跳过写入，仍按请求的响应格式返回成功。缺少此头、格式无效或同时写入其他设置时，沿用普通写入流程。

共享外观的桌面保存可在根键值 patch 中附可选 `base` 对象，例如 `{giftWishRibbonHeight:'92',base:{giftWishRibbonHeight:'81'}}`；设置仍位于根层，不使用请求包裹层。不带 `base` 的旧请求保持原行为。`base` 必须且只能覆盖本次归一化后接受的设置键，值为此前读取的存储字符串（包含未设置标记 `'null'`）或尚未读到值的 JSON `null`；格式不符返回 400。服务在异步 prepare 完成并复核授权后、同步写入前逐字段比较：只有当前值既不等于原值也不等于拟保存值时，整批返回 409 `SETTINGS_CONFLICT`，不落盘、不 apply、不广播，`data` 返回与成功响应同范围的 `system.getState()` 快照供用户选择。异字段更新不冲突，目标值已一致可成功确认。该元数据不进入存储，不扩展 `settings.defaults` 白名单，不改变身份验证；`return=minimal` 不省略冲突结果。

归一化由 [settings-contract.js](../../../src/server/settings-contract.js) 的 `normalizeSettingsPatch` 负责；存储默认值与分组见 [storage.md](storage.md) §7。未在下表单独列出的白名单键才会回退为 `String(rawValue)` 写入，不可绕过下表的领域校验规则。

下表的云快照“省略时保留本地值”适用于同账号恢复；跨账号恢复时，缺失的可选同步字段使用新基线的默认值，不沿用上一账号。旧监控总开关及所属账号门禁详见 [云端 scope 的本地落盘](storage.md#8-云端-scope-的本地落盘)。

| 键/组 | 接受输入与存储形态 |
| --- | --- |
| `accountAvatar` | 当前账号的本机头像。接受内置预设 ID 或尺寸、格式与长度均通过校验的 WebP 缩略图 data URL。非法值使整批设置返回 400。[尺寸与存储限制](storage.md#本机账号头像) |
| `danmakuMonitoringEnabled`、`giftMonitoringEnabled`、`enableBilibili`、`paused`、`scSongRequestEnabled`、`songRequestCancelEnabled`、`songRequestNumberEnabled`、`songRequestRequireSpace`、`onlyFromLibrary`、`allowDuplicate`、`guardPriorityEnabled`、`giftEffectDanmakuEnabled` | 仅 boolean、数字 0/1、精确字符串 `'true'/'false'/'0'/'1'`；存为 `'true'/'false'`，不接受任意 truthy 值 |
| `songRequestNumberEnabled` | 默认关闭，随账号同步。开启后本机使用可点歌库的连续编号处理「数字点歌 12」，详见[弹幕处理链](bilibili/danmaku.md#53-handledanmakumessage-处理链)。 |
| `queueLivePinMode`、`queueLivePinModeConfigured` | 点歌队列本机偏好。模式接受字符串 `'pin'`（默认）或 `'keep'`。显式选择标志接受字符串 `'true'` 或 `'false'`（默认）。弹窗和百宝箱在一次保存中写入模式和 `'true'`，模式变更通过 `settings` 广播同步队列顺序。 |
| `songRequestRequireSpace` | 默认关闭；按账号同步的可选 boolean 字段，旧快照省略保留本地值。开启后普通弹幕和已启用的 SC 点歌仅接受「点歌 歌名」，沿用既有空白归一化；紧连格式按非命令忽略，不记录点歌结果、不入队、不消耗冷却。随机点歌和取消点歌格式不变 |
| `queueLimit` / `userCooldownSeconds` | number 或十进制数字字符串（可首尾空白）；整数分别 1–300 / 0–3600，存规范十进制字符串；`userCooldownSeconds` 另接受精确空串并保存为 `0`，界面以空白表示不限；不接受指数/小数/符号形式的字符串 |
| `queueRequestRequesterColor` / `queueRequestSongColor` | 点歌结果提示中的点歌人 / 歌名颜色；仅接受 `#RRGGBB` 字符串，存为小写，不接受透明度或任意 CSS 值；非法批次整体拒绝。仅保存在本机，经 queue 展示白名单和场景共享外观交付；资源样式库不能单独覆盖这两项 |
| `songCooldownMode` / `songCooldownValue` | 模式严格为 `off/hours/days`；数值接受 1–999 的整数或十进制整数字符串，存规范字符串；非法批次不写入。云端同步新增可选字段，旧快照省略时保留本地值 |
| `guardPriorityEnabled` | 默认关闭；按账号同步的可选字段，旧快照省略保留本地值；保存后重排现有等待队列，具体顺序见 [音乐服务](music/services.md#83-handlequeueactioncontext-action-rawidqueue-servicejs) |
| `scSongRequestEnabled` | 默认开启；按账号同步的可选 boolean 字段，旧快照省略保留本地值。关闭时 SC 仅作留言，不解析普通或随机点歌、不入点歌队列和点歌板、不消耗点歌冷却；已有队列不变 |
| `songRequestCancelEnabled` | 默认开启；按账号同步的可选 boolean 字段，旧快照省略保留本地值。关闭时拒绝观众的两种取消点歌指令，已有队列与主播手动删除不受影响 |
| `songRequestMatchMode` | 精确字符串 `unique`（默认）或 `prefix`；保存到现有 settings 并按账号同步，旧快照省略保留本地值。只影响后续点歌；匹配顺序见 [音乐服务](music/services.md#71-歌曲-crud) |
| `userQueueLimit` | 0–300 的整数或十进制整数字符串，默认 0（不限制单人活跃点歌数） |
| `userCooldownCaptainSeconds` / `userCooldownAdmiralSeconds` / `userCooldownGovernorSeconds` | 默认精确空串，表示该身份不限制且不继承其他身份；否则接受 0–3600 的整数或十进制整数字符串，0 同样不限制，纯空白串无效 |
| `userDailyLimit` / `userDailyCaptainLimit` / `userDailyAdmiralLimit` / `userDailyGovernorLimit` | 每种身份各自的每日点歌上限；默认精确空串，或 0 表示不限；接受 0–300 的整数或十进制整数字符串。按账号同步设置，执行及次数只在本机，计数见 [音乐服务](music/services.md#82-addqueueitemcontext-inputqueue-servicejs) |
| `songRequestMinMedalLevel` / `songRequestGuardLevel` / `songRequestGuardMedalBypass` | 粉丝牌要求为 0–100（默认 0 不限）；大航海要求为 0 不限、3 舰长及以上、2 提督及以上、1 总督；前两项接受整数或十进制整数字符串。免牌开关默认 false，接受既有兼容 boolean 标量，只免粉丝牌、不免大航海等级要求 |
| `songRequestUserBlacklist` | 数组或 JSON 数组文本，最多 200 项；每项仅允许 `uid`、`name`、`expiresAt`。uid 必填且为 1–25 位正整数文本、不能重复；name 可省略为空，原始值最多 80 个 Unicode code point，保存去首尾空白；expiresAt 可省略为 0，仅接受 0–253402300799999 的整数毫秒时间，0 永久，到期自动失效。默认 `[]`，不与点歌屏蔽词混用。提交该键会替换整份名单。管理页按 UID 合并已收到的快照，保留提交后继续编辑或删除的草稿。多个客户端并发提交时以最后写入的名单为准 |
| `roomId` | §2.2 的 `normalizeRoomInput`；空值可清空，非空但不能解析的输入失败，不默认为有效空房间 |
| `customReplyRules` | §2.3 的数组/JSON 解析与清洗，结果保存为 JSON 文本；非法 JSON 按该 owner 的既有规则回退空数组 |
| `songRequestBlacklist` | 仅接受字符串；每行一项，将 CRLF/CR 转 LF、按 `cleanText` 合并行内空白并去首尾空白，去掉空行和重复项；存为换行分隔文本。空字符串清空名单；仅保存在本机 |
| `giftBlindBoxConfig` / `giftBlindBoxCustomConfigV2` | 数组或 JSON 文本，交给 [blind-box-config.js](../../../src/bilibili/gift/blind-box-config.js) 校验；失败返回无效字段。V2 特许 `null`/`'null'` 保存为 `'null'`（未确认）；`[]` 是明确空配置，不能混同 |
| 全屏礼物感谢设置 | [frame-config.js](../../../src/bilibili/gift/frame-config.js)：`giftFrameEnabled` / `giftFrameThresholdRmb` 控制林间花信；enabled 仅 boolean/字符串 true/false；阈值用 Number 转换并四舍五入到安全整数分，拒绝空字符串、负数和非有限数，存元数字字符串。门槛比较在服务端按整数分进行；已撤销的缎带设置不再接受写入 |
| 礼物掉落 / 礼物摇摇乐设置 | [motion-config.js](../../../src/bilibili/gift/motion-config.js) 校验各款独立开关、金额和动画参数；数值动效参数接受数字或数字字符串，超出范围直接取对应边界值，处理后须为整数；不会仅因超出范围而拒绝保存。摇摇乐文字模式仅接受定义的字符串枚举；非法值拒绝整次写入。字段、范围与默认值见[本机设置](storage.md#71-关键设置的归属与约束)，保存只影响后续结算 |
| 大航海感谢 | [guard-thanks-config.js](../../../src/bilibili/gift/guard-thanks-config.js)：`guardThanksAuroraEnabled`、`guardThanksClassicEnabled` 仅 boolean/字符串 true/false；对应 `guardThanksAuroraTextMode`、`guardThanksClassicTextMode`=`bilingual/zh/en`。旧 `guardThanksEnabled`、`guardThanksTextMode` 和 `guardThanksStyle`（`aurora/classic`）保留兼容；新键的存储空值仅用于继承旧配置，HTTP 不接受空值 |
| `danmakuOverlayStyle` / `danmakuFullscreenDurationSeconds` | 样式仅 `bubble/signal/minimal/ranked/transparent/identity/outline`；时长为 number 或十进制数字字符串，安全整数 2–30，存字符串 |
| 时钟设置 | [clock-contract.js](../../../src/server/clock-contract.js)：style 为九种已登记样式，hourFormat=`12/24`；日期/秒开关经 trim/lowercase 后仅 true/false/0/1；label 去控制符、合并空白、按 Unicode code point 截取前 16 个，存字符串；clockFlipFrameColor / clockFlipFaceColor / clockFlipTextColor 接受 #RRGGBB / #RRGGBBAA 十六进制颜色（无 Alpha 时完全不透明）并统一小写；clockMoonMode 仅 light/dark/auto，clockMoonIntervalSeconds 仅 1–86400 整数秒，默认 light/30 |
| `openingTrackMotion` | [opening-contract.js](../../../src/server/opening-contract.js) 的 `heart/barber/progress` 枚举 |
| `openingStyle` | [opening-contract.js](../../../src/server/opening-contract.js) 的 `classic/pixel-cassette` 枚举；默认 `classic` |
| 互动外观 | [interaction-appearance.js](../../../public/js/shared/interaction-appearance.js)：标题/提示为字符串且最多 60/80 字素；规则文本转 LF、NFC；显示开关仅 boolean/字符串 true/false；透明度整数 0–100、字号 16–24、圆角 0–32（数字或 1–3 位数字字符串）；颜色接受 `#RRGGBB` / `#RRGGBBAA`（无 Alpha 时完全不透明），存小写；数字/布尔存字符串 |
| `weSingCachePath` / `weSingLyricOffsetMs` | [wesing-cache.js](../../../src/music/wesing-cache.js)：路径转字符串、trim/去外层双引号，必须为绝对路径且末级名为 WeSingCache，长度 ≤1024、无控制字符；保存前还须通过[实际缓存校验](music/wesing.md#71-偏移lyricoffsetms)，不创建空目录；偏移 Number 转换、四舍五入后为 -3000～3000 ms，存字符串 |
| `checkinBlessings` / `fortunePool` | 兼容遗留键；字符串保持原样，其他值 JSON.stringify，null/undefined 按 String 保存；不是云端每日机器人配置入口 |

上述每人配额、身份间隔、资格与用户黑名单通过 `song-request-settings.js` 统一标准化，本地保存字符串；云端为可选字段，响应使用数值、布尔值、数组（身份间隔继承时仍为空串）。旧端省略保留已有值，错误批次整体拒绝；规则按账号同步，名单不进入公开 overlay。启用后的准入语义见 [音乐服务](music/services.md)。

盲盒配置归一化补充约束：旧版与 V2 数组均最多 100 盒，每盒 `outputs` 限 1–200 项，归一化后 JSON 体积 ≤ 64 KiB。旧版格式为 `{name, price, outputs}`（`outputs` 元素可为名称字符串或 `{name, price?}`），名称去空白后 ≤ 100 个 UTF-16 代码单元且禁止 NUL 和换行。V2 格式为 `{customId?, giftId: null | ID, name, price, outputs: [{giftId, name, price?}]}`：`customId` 须为合法 UUID（转小写），`giftId` 为 1–20 位非零开头数字，名称做 NFC 归一化并禁止 Unicode 控制字符（`Cc`）；V2 盒名、`customId` 与非空 `giftId` 不可重复，每盒 output `giftId` 不可重复。价格经 `Number` 转换后须有限、大于 0 且 ≤ 1,000,000 元（保留两位小数后仍大于 0），可选产物价为 `null`/`undefined` 时省略。以上仅定义可同步格式，不在客户端重建服务器收礼判定。

路由仅负责读取请求与返回结果，`settings-service.applySettingsPatch` 通过显式注入的设置、采集、连接及通知端口执行应用逻辑，`clock-contract` 负责旧外观字段到当前时钟样式档案的合并。设置先完整归一化并按需准备 WeSing 采集，再由 `settings.setMany` 提交，随后应用已准备的采集配置并复核授权。实际设置有变更或应用了采集配置时，广播 `settings`。提交后的采集、监听协调或广播失败时，同一授权代次的后续保存可补发当前快照。普通同值保存核对当前房号、监听开关和运行时状态，同房间进行中的连接沿用原凭据会话和完成结果。缺少应启用的监听器时重新建立监听，包括自动凭据重试耗尽后的恢复。任一字段或 prepare 失败均在写库前中止。`setMany` 事务失败回滚全部设置与缓存。云同步按存储层实际标记的变更触发。测试见 [settings-contract.test.js](../../../test/settings/settings-contract.test.js)、[settings-service.test.js](../../../test/settings/settings-service.test.js)、[settings-bootstrap.test.js](../../../test/settings/settings-bootstrap.test.js)。

## 2.1 开播动画域（opening）

> 模块文件：[src/server/routes/opening-routes.js](../../../src/server/routes/opening-routes.js)、[opening-service.js](../../../src/server/opening-service.js)、[opening-media-store.js](../../../src/server/opening-media-store.js)、[opening-upload.js](../../../src/server/opening-upload.js)
> 前缀：`/api/opening`

配置读取、样式媒体槽与保存/清除选择由 `opening-service` 负责，文件路径校验与临时文件原子重命名由 `opening-media-store` 负责。普通路由与画布预览路由共用上传处理器，读完 body 后复核该入口的授权。同一账号、同一媒体槽若已成功清除或提交了更新的上传，较早开始且仍在途的上传返回 409，文件和当前选择保持最近一次成功操作的结果。不同媒体槽独立提交。

`GET /api/opening/config` 的 `style` 标识当前内置样式 `classic`、`pixel-cassette`、`bunny-loading`，保留既有的 `moonlit-fan` 值。缺省或非法值回退 `classic`。`opening` 页面访问凭证的只读投影包含该字段。管理端经设置接口保存 `openingStyle`，非法输入返回 400。

内置样式独立保存参数。经典舞台沿用 `opening*`，像素卡带使用 `openingPixelQuality`、`openingPixelShowNotes`、`openingPixelShowEq`、`openingPixelAudioVolume` 和独立音频文件。两者画质默认与非法回退均为 `high`，`showNotes`、`showEq` 固定返回 `true`，旧布尔键兼容保存。兔耳开播使用 `openingBunny*` 保存选材与名牌坐标、缩放、角度。配置顶层代表当前内置样式，`styles` 按样式名提供清洗后的配置。访问凭证投影只含显示字段和当前媒体 URL。三款共享总开关 `openingEnabled`。

资源开播样式的 `config` 可携带 `title`/`subtitle`/`name`/`footer`/`quality`/`trackMotion`/`showNotes`/`showEq`；`moonlit-opening` 导入时合并默认文案与装饰配置（包内显式 config 优先）。

| 端点 | 请求 | 响应（`data`） | 错误码 |
| --- | --- | --- | --- |
| `GET /api/opening/config` | 无；管理身份或 `opening` 访问凭证 | 已清洗的文案、画质、开关、音量、轨道动效 `trackMotion`（`heart`/`barber`/`progress`）、当前音频与人物图 URL（未上传或文件缺失时对应 URL/名称为空且 `hasUploaded` 为 `false`，非法轨道值回退 `heart`） | — |
| `POST /api/opening/music` | `multipart/form-data`，字段 `file`；≤ 64 MB，限 `.mp3/.flac/.wav/.aac/.ogg/.m4a/.wma` | 保存至 `opening-music/` 并设为当前音频 | 400（缺少/不支持音频文件）、413（超限） |
| `DELETE /api/opening/music` | 无 | 清除当前音乐选择（保留已上传文件） | — |
| `POST /api/opening/character` | `multipart/form-data` 的 `file` 字段。经典和像素支持 PNG、JPEG、WebP。兔耳开播要求 `style=bunny-loading` 且 `slot=logo` 或 `slot=pet`，两槽支持 PNG/APNG、JPEG、GIF、WebP、AVIF、MP4/M4V、WebM。图片 ≤ 16 MiB，视频 ≤ 64 MiB。检查文件签名 | 保存至 `opening-character/`，兔耳开播将对应槽位设为 `custom` | 400（缺少、不支持或签名不匹配）、413（超限） |
| `DELETE /api/opening/character` | 与上传相同的样式和槽位查询参数 | 清除对应的当前文件选择。正在显示自定义名牌时恢复留空，自定义宠物恢复小兔。文件按现有保留规则回收 | — |

上传文件使用随机文件名。`/opening-media/` 和 `/opening-character/` 只提供当前文件。人物图和音乐省略 `style` 时操作经典舞台，像素卡带使用 `style=pixel-cassette`。兔耳两槽分别返回 `bunnyLogoUrl`、`bunnyPetUrl`，管理身份还能读取 `bunnyLogoName`、`bunnyPetName`。文件与显示名由上传及清除操作在同一设置事务内提交后广播，经通用设置接口直接写入返回 400。`/api/opening/*` 写接口仅限管理身份。

画布通过 [opening-preview-routes.js](../../../src/server/routes/opening-preview-routes.js) 操作相同的内置样式设置，全部接口要求 canvas 访问凭证、当前 `id` 与 `attachmentId`，读取请求体/上传完成后复核授权：

| 端点 | 请求与效果 |
| --- | --- |
| `GET /api/component-preview/opening/config` | 返回管理侧开播配置及各样式当前媒体显示名称（不含磁盘路径） |
| `POST /api/component-preview/opening/config` | `style` 指定目标内置样式，JSON 为参数增量。经典支持文案、画质、轨道、装饰及音量，像素卡带支持 `quality/showNotes/showEq/volume`，兔耳开播支持 `bunnyPet/bunnyLogo/bunnyPetGreen/bunnyLogoGreen/bunnyLogoX/bunnyLogoY/bunnyLogoScale/bunnyLogoAngle`。经设置校验器保存并广播 `settings`。总开关和客户端当前样式由客户端单独管理。 |
| `POST/DELETE /api/component-preview/opening/character` | 同人物图上传/清除契约，按 `style` 选择槽位 |
| `POST/DELETE /api/component-preview/opening/music` | 同音乐上传/清除契约，按 `style` 选择槽位 |

画布修改自动保存并同步至同内置样式组件，布局保存或放弃不撤销已保存的共享开播设置；导入资源样式保持图层独立外观，不经过这些写接口。

### 2.2 normalizeRoomInput 实现细节([bilibili/room-input.js](../../../src/bilibili/room-input.js))

`roomId` 值经此函数规范化后再写库，规则按优先级：

| 条件                                                                  | 结果                           |
| --------------------------------------------------------------------- | ------------------------------ |
| 空字符串 / 纯空白                                                     | 返回 `''`                      |
| 纯数字字符串(`/^\d+$/`)                                               | 原样返回                       |
| URL 含 `live.bilibili.com/<数字>` 或 `live.bilibili.com/blanc/<数字>` | 提取路径数字                   |
| URL 含 `?room_id=<数字>` 或 `?id=<数字>`                              | 提取查询参数数字               |
| 其他含 ≥ 3 位连续数字的字符串                                         | 提取第一组连续数字（松散兜底） |
| 均无匹配                                                              | 返回 `''`                      |

在精确模式匹配之前先对输入做 `decodeURIComponent`，因此直接粘贴浏览器地址栏的编码 URL 也能正确解析。畸形百分号编码抛 `INVALID_ROOM_INPUT`（HTTP 400），在设置写入前拒绝。

### 2.3 parseCustomReplyRules 实现细节([bilibili/custom-reply-service.js](../../../src/bilibili/custom-reply-service.js))

`customReplyRules` 设置值存为 JSON 字符串，写入前经此函数校验并清洗：

1. 输入可以是数组或 JSON 字符串；非法 JSON 静默回退为 `[]`
2. 每条规则经 `normalizeCustomReplyRule` 清洗：`keyword` 截 30 字符、`reply` 截 120 字符，均经 `cleanText` 去控制字符；`enabled` 字段透传（`undefined` 时匹配时视为 `true`）
3. 过滤掉 `keyword` 或 `reply` 为空的条目
4. 截取前 `MAX_CUSTOM_REPLY_RULES = 30` 条

写入时 `JSON.stringify(parseCustomReplyRules(rawValue))` 落库；读取时再次 `parseCustomReplyRules(stored)` 反序列化使用。

## 2.4 时钟域(clock)

> 模块文件:[src/server/routes/clock-routes.js](../../../src/server/routes/clock-routes.js)
> 前缀:`/api/clock`

| 端点                    | 请求                                                       | 响应(data)                                                                                               | 错误码 |
| ----------------------- | ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ------ |
| `GET /api/clock/config` | 无；管理身份或 clock 页面能力 | 已清洗的 `style`（九套样式）、`showDate`、`showSeconds`、`hourFormat`、`label`、`flipFrameColor`、`flipFaceColor`、`flipTextColor`、`moonMode`（light/dark/auto）、`moonIntervalSeconds`（1–86400 的整数，默认 30），以及 `styleOptions`（按内置样式保存的白名单外观）和可选对象 `styleParameters`（由已保存的 clockStyleParameters JSON 解析，按 clock 类型校验）；非法存量值回退默认配置 | —      |

## 2.5 世界时钟温度(world-clock)

> 模块文件：[world-clock-routes.js](../../../src/server/routes/world-clock-routes.js)、[world-clock-temperature.js](../../../src/server/world-clock-temperature.js)
> 前缀：`/api/world-clock`

| 端点 | 请求 | 响应(data) | 错误码 |
| --- | --- | --- | --- |
| `GET /api/world-clock/temperature` | 仅管理身份；查询 `latitude`（−90–90）、`longitude`（−180–180），必须为非空有限数值 | `{temperature,condition,validAt,updatedAt,fetchedAt}`：摄氏温度保留一位小数；`condition` 为中文天气描述或 `null`；三个时间均为 ISO 8601，前两项为微软页面当前天气的生成时间，末项为页面获取时间 | 400 坐标无效；401 未认证；403 overlay 无权；503 上游/数据/容量暂不可用 |

每个 server runtime 独立创建、关闭温度服务，通过 API context 注入，不复用 AI 的和风配置。服务固定请求 `https://www.msn.cn/zh-cn/weather/forecast`，以 Base64 JSON `loc` 传最多四位小数的经纬度和语言，`weadegreetype=C`；携带 LIRA 版本和项目联系链接的 User-Agent，无需 Key。禁止重定向，12 秒超时，解压后的页面限 512 KiB；只解析 `redux-data` 脚本标签中的 JSON，不运行网页脚本。取 `WeatherData._@STATE@_.currentCondition.currentRaw.temp/cap/created`，天气描述 `cap` 去除首尾空白后按下表规范化为常见中文天气用语；缺失、非字符串或空白时返回 `condition: null`，不影响有效温度，也不根据昼夜推断晴天。检查摄氏单位、有限温度、目标坐标一致且未回退位置；数据更新超过 24 小时或超前超过一小时均拒绝。网页结构不再匹配时返回暂不可用，不取默认城市代替。

| 来源描述（精确匹配） | `condition` |
| --- | --- |
| 晴朗 | 晴 |
| 以晴为主、大部晴朗 | 晴间多云 |
| 局部晴朗、局部多云、大部多云 | 多云 |

用语参考[和风天气的天气现象表](https://dev.qweather.com/docs/start/icons/)，仅用于本地展示文案，不调用其服务。未列出的描述保留原文，不按子串替换；降水强度、雨雪类型、雷电、局部范围、可能性和天气变化等限定信息保留，例如「小阵雨」「雷阵雨伴有冰雹」「局部阵雨」「可能有雷雨」「多云转晴」。

内存缓存按坐标合并并发请求，成功结果缓存至请求发起时电脑所在时区的下一个整点（最长 1 小时）。例如加尔各答时间 08:50 发起的请求，缓存到 09:00 到期。容量上限 128 项，未过期前不主动淘汰；缓存已满时先清理已过期且无在途请求的条目，仍无空位则返回 503。缓存命中保留原始数据时间与获取时间，跨整点完成的请求不延长缓存期限。错误至少退避 1 分钟并遵守更长的 `Retry-After`，不把旧结果包装为新的成功响应，不回退到收费来源。前端在启动时和此后每个本地整点请求，切页不发起请求；缓存仅在当前 runtime 内共享，不跨主播电脑共享。定时刷新由管理页控制器调度，后端服务本身不做定时抓取或持久化；单个调用方取消不中断共享上游请求，服务关闭时在 HTTP 排空前统一取消并等待在途请求结束。用户可见行为见 [世界地图](../frontend/app.md#世界地图)。

## 2.6 正在播放配置(now-playing)

[now-playing-routes.js](../../../src/server/routes/now-playing-routes.js) 通过本机管理路由提供外观配置，`data` 为规范化配置对象。

| 接口 | 权限与输入 | 结果 |
| --- | --- | --- |
| `GET /api/now-playing/config` | Admin 或 now-playing 页面能力 | 已保存外观；缺失时使用默认黑胶横排 |
| `POST /api/now-playing/config` | 仅 Admin。桌面表单提交 `{patch:{...}}`，可改默认唱片 `style`。`nowPlayingPart` 属于图层，补丁中提交此字段返回 400。旧调用方可直接提交配置对象 | 字段补丁与最新歌曲信息配置合并后校验并保存，直接提交配置对象仍为整体替换。成功返回完整配置并广播 settings 快照，空补丁、未知字段或非法范围返回 400 |

字段、默认值与范围由 [now-playing-appearance.js](../../../public/js/shared/now-playing-appearance.js) 唯一声明；`normalizeSceneExtraConfig` 校验写入，`now-playing-settings.js` 保存本机 `nowPlayingAppearance` JSON。页面不能写外观或选择音乐来源。当前歌曲数据使用独立 `nowPlaying` 快照/消息，见[音乐服务](music/services.md#正在播放展示数据)。

## 3. WeSing 采集域(wesing)

> 模块文件:[src/server/routes/wesing-routes.js](../../../src/server/routes/wesing-routes.js)
> 前缀:`/api/music/wesing/`(注册顺序在 music 模块之前,故该前缀不会落入 §4)

全部端点经 `weSingRoute` 包装:handler 抛错统一回 **400** `{ok:false, error}`。

| 端点                               | 请求                            | 响应(data)                                   | 错误码                                |
| ---------------------------------- | ------------------------------- | -------------------------------------------- | ------------------------------------- |
| `GET /api/music/wesing/status`     | 无                              | 全民K歌采集状态(WS 快照 `weSing` 字段同源)   | 400                                   |
| `POST /api/music/wesing/configure` | `{cachePath}`                   | 配置缓存目录(写回设置 `weSingCachePath`)     | 400                                   |
| `POST /api/music/wesing/offset`    | `{offsetMs}`                    | 设置歌词偏移(写回设置 `weSingLyricOffsetMs`) | 400                                   |
| `POST /api/music/wesing/active`    | `{active: boolean}`(必须为布尔) | true 确保采集已启用并设置 wesing 跟随偏好；false 仅在偏好为 wesing 时恢复 auto，保持后台采集；返回 WeSing 状态 | 400(非布尔时 `active 必须是布尔值。`) |
| `POST /api/music/wesing/refresh`   | 无                              | 立即刷新当前歌词                             | 400                                   |
| `POST /api/music/wesing/diagnose` | 无 | 固定 20 秒的按需播放诊断报告；并发请求共用一次采样，报告结构见 [播放诊断](music/wesing.md#11-按需播放诊断) | 400（未启用采集或非 Windows）；认证失败 401，overlay 凭据 403 |
| `POST /api/music/wesing/diagnose/export` | `{startedAt}`（诊断报告的开始时间） | 将服务器保留的最近一份匹配报告写入 LIRA 日志目录；返回 `{path}`，不接受客户端报告正文或保存路径 | 400（记录过期、日志目录未就绪、文件写入失败或同名冲突）；认证失败 401，overlay 凭据 403 |

行为文档:[music/wesing.md](music/wesing.md)。

## 4. 在线音源域(music)

> 模块文件:[src/server/routes/music-routes.js](../../../src/server/routes/music-routes.js)
> 前缀:`/api/music/`(不含 `/api/music/wesing/`,见 §3)

桌面播放页支持 `qq`、`netease` 和 `kugou`。酷狗支持搜索、首页和歌单读取、歌词、按录音哈希解析音源。 酷狗 `liked` 和 `created-playlists` 在读取公开主页时额外返回 `libraryScope: "public-profile"`。歌单添加和移除适用于 QQ 与网易云。桌面各平台的「最近播放」都从当前工作区的播放历史读取。[音乐服务](music/services.md#33-酷狗桌面音源)

无效音乐平台由归属模块标记为 **400**，登录、参数、播放权益及 Provider 已知业务失败保留 **501** `{ok:false,error}`（仅返回可公开提示）；QQ 加密媒体 URL 或重定向不符合 CDN 白名单时返回 **502**（不回传上游地址）；其余异常走 §0 通用错误映射。`GET /api/music/health` 仍要求 token。

| 端点                                      | 请求                                                                                                                                                                                                                                                                          | 响应(data)                                                                                | 错误码                                                |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| `GET /api/music/health`                   | 查询参数 `platform`(可选,空则全部)                                                                                                                                                                                                                                            | 各音源 Provider 健康状态([provider-registry.js](../../../src/music/provider-registry.js))     | 400（无效平台） |
| `GET /api/music/cache`                    | 无                                                                                                                                                                                                                                                                            | 音乐 API/歌词缓存统计                                                                     | —                                                     |
| `POST /api/music/resolve-stream`          | `{track, forceRefresh?}`(`forceRefresh: true` 跳过缓存)                                                                                                                                                                                                                       | 解析后播放流信息                                                                          | 400/501 |
| `GET /api/music/qq-encrypted-stream`      | `id` + session token;支持浏览器 `Range`                                                                                                                                                                                                                                       | 服务端短期 QMC2 解密的 FLAC/Ogg 播放流                                                    | 404/416/502                                           |
| `POST /api/music/search` | `{platform?`（默认 `netease`）, `keyword \| query \| songName`（必填，截断 120 字符）, `limit`（1–30，默认 20）} | `{source, keyword, tracks}` | 400（无效平台）/501（缺关键词等业务失败） |
| `POST /api/music/home`                    | `{platform?`, `action?`(`personalized`(默认)/`playlist-tracks`/`daily`/`radio`/`liked`/`created-playlists`/`collected-playlists`/`recent`), `limit`(1–5000,默认 100), `offset`, `page`(1–50), `playlistId?`, `refresh?`, `loadingSession?`(仅 liked，同次分页复用，最长100字符), `track?`(仅 `created-playlists` 附带时标注歌单归属)} | 首页/歌单内容(`personalized` 走 5 分钟 API 缓存；歌单详情直接读取 Provider；liked 会话内复用见 [音乐服务](music/services.md)) | 400、501。酷狗目录可返回 401（登录信息失效）、403（读取受限）、409（账号变化）或 502（上游错误） |
| `POST /api/music/playlists/tracks/add` | `{platform \| source?`（默认 `qq`）, `playlist: {id \| tid, dirId?, title \| dirName?`（截断 200）}, `tracks[]`（**≤100 条**，空数组报错）} | `{source, operation:'add', playlist, result}` | 400（无效平台）/501（含空曲目列表） |
| `POST /api/music/playlists/tracks/remove` | 同上(`tracks` ≤ 100)                                                                                                                                                                                                                                                          | `{source, operation:'remove', playlist, result}`                                          | 501、400                                              |
| `POST /api/music/lyrics`                  | `{track}`(经 `normalizeMusicTrackForProvider` 归一化;命中 30 天歌词缓存时附 `cached: true`)                                                                                                                                                                                   | 歌词数据                                                                                  | 400（含 `LYRIC_EXPANSION_LIMIT`）/501 |
| `POST /api/music/lyrics/parse` | `{lyric, translation, wordLyric 或 yrc, roma?}`（每段截取前 524,288 个 UTF-16 代码单元；展开预算见下文） | `{lines: 解析后的时间轴行}` | 400 `LYRIC_EXPANSION_LIMIT` |
| `POST /api/music/match-track` | `{songName \| title`（必填，截断 120）, `artist`（截断 80）, `durationMs?`, `candidates[]`（≤50）} | `{request, threshold: 70, results}` | 400（缺歌名） |
| `POST /api/music/cache/clear`             | 无                                                                                                                                                                                                                                                                            | 清空音乐 API/歌词缓存结果                                                                 | —                                                     |

目录查询与歌单写入的校验由 [music-catalog-service.js](../../../src/music/music-catalog-service.js) 拥有；歌词获取/解析见 [lyrics-service.js](../../../src/music/lyrics-service.js)，候选匹配见 [song-matcher.js](../../../src/music/song-matcher.js)。

在线歌词与手动解析均在昂贵消费者之前检查[解析展开预算](music/services.md#14-歌词解析器srcmusiclyric-parserjs)：最多 4096 行、累计文本 524,288 个 UTF-16 代码单元。超预算返回 HTTP 400，`{ok:false,code:"LYRIC_EXPANSION_LIMIT",error:固定错误提示}`，不返回截断歌词。

行为文档:[music/services.md](music/services.md)(在线音源、播放器领域)。

## 5. 播放器持久化域（playback）

管理页实际 GET 的 HTML 启动信息携带服务端分配的 `writerId`/`generation`，保存的 `payload.snapshotVersion` 包含 `{writerId, generation, senderGeneration, sequence}`（HTTP、IPC 与 beacon 共用同一版本）。接受新代次快照后，旧代次、旧序号或无版本降级返回 `{saved:false, reason:'stale-snapshot'}`；同一版本重放返回 `{saved:true, duplicate:true, bytes}` 且不写库。高水位事务与清库撤销机制见 [storage.md](storage.md) §3.4。

队列快照的曲目字段、试听起点与 `currentTime` 恢复语义由[播放状态持久化](../frontend/playback.md#6-状态持久化play_queue_state)维护。歌词时间轴 POST 在归一化前读取 JSON，请求体沿用本地服务的 16 MiB 字节上限，超限返回 HTTP 413；归一化后的预载预算、可选截断边界与展示投影限制见[音乐服务 §13.2](music/services.md#132-差异)。

> 模块文件：[src/server/routes/playback-routes.js](../../../src/server/routes/playback-routes.js)
> 前缀：`/api/playback/`

全部端点经 `storeRoute` 包装：store 标记的输入校验失败返回 **400** 及可公开提示，其余走 §0 通用错误映射。`clientId` 取值优先级：`body.clientId` → query `clientId` → `'default'`（历史与队列态按 `clientId` 隔离，收藏与歌单为全局）。

| 端点                                         | 请求                                                                       | 响应(data)                                                        | 错误码 |
| -------------------------------------------- | -------------------------------------------------------------------------- | ----------------------------------------------------------------- | ------ |
| `GET /api/playback/lyric-source` | 无 | 当前 `{source, selection, playingSources, qqClient, neteaseClient, weSing, kugouClient}`。字段与选择规则见[音乐服务 §13](music/services.md#13-歌词状态与时间轴lyric-statejs--lyric-timelinejs) | 401 |
| `POST /api/playback/lyric-source` | `{source}`：auto、internal、qq-client、netease-client、wesing 或 kugou-client | 修改跟随偏好并返回完整来源状态；只有一个播放器播放时仍自动跟随它；外部采集仅 Windows，偏好不持久化，不控制音频或启停采集 | 400/401 |
| `POST /api/playback/lyric-source/refresh` | `{source?}`：qq-client、netease-client、wesing 或 kugou-client | 重检指定采集器；省略 source 时重检当前外部来源，当前为 internal 时重检全部受支持采集器；返回来源状态，不修改偏好 | 400/401 |
| `POST /api/playback/lyric-state` | 归一化内置歌词状态；可选 `generation/sequence`；`coverUrl` 仅用于 now-playing 元数据 | 接受为 internal 候选后重新选择输出来源，仅实际输出 internal 时广播；旧版本返回最后接受的内置状态及 `nextGeneration`，歌词响应不含封面 | 400 |
| `POST /api/playback/lyric-timeline` | 内置歌词时间轴 JSON，由服务端归一化；`coverUrl` 仅用于 now-playing 元数据 | 返回受预载预算限制的时间轴并缓存 internal 候选；仅实际输出 internal 时广播，歌词响应不含封面 | 400/413 |
| `GET /api/playback/history`                  | 查询参数 `clientId?`、`limit?`(默认 500)                                   | `{tracks}`                                                        | 400    |
| `POST /api/playback/history`                 | `{track, clientId?, origin?, requesterName?, playedAt?}`                   | `recordPlay` 结果                                                 | 400    |
| `POST /api/playback/history/remove`          | `{trackKey, clientId?}`                                                    | `{removed: boolean}`                                              | 400    |
| `POST /api/playback/history/clear`           | `{clientId?}`                                                              | 清空结果                                                          | 400    |
| `GET /api/playback/queue-state`              | 查询参数 `clientId?`                                                       | `{payload, updatedAt}`(无记录时 `{payload: null, updatedAt: ''}`) | 400    |
| `POST /api/playback/queue-state`             | `{payload, clientId?}`                                                     | 保存队列快照结果                                                  | 400    |
| `POST /api/playback/queue-state/clear`       | `{clientId?}`                                                              | 清空结果                                                          | 400    |
| `GET /api/playback/favorites`                | 无                                                                         | `{tracks}`                                                        | 400    |
| `POST /api/playback/favorites`               | `{track}`                                                                  | 添加收藏结果                                                      | 400    |
| `POST /api/playback/favorites/remove`        | `{trackKey}`                                                               | 移除收藏结果                                                      | 400    |
| `GET /api/playback/playlists`                | 查询参数 `id?`:带 `id` 返回 `{id, tracks}`;否则 `{playlists}`              | 歌单列表/歌单曲目                                                 | 400    |
| `POST /api/playback/playlists`               | body(歌单结构,`createPlaylist`)                                            | 新建歌单                                                          | 400    |
| `POST /api/playback/playlists/delete`        | `{id}`                                                                     | 删除歌单                                                          | 400    |
| `POST /api/playback/playlists/tracks`        | `{id, tracks[]}`(兼容 `track` 单曲)                                        | 向歌单加曲                                                        | 400    |
| `POST /api/playback/playlists/tracks/remove` | `{id, trackKey}`                                                           | 从歌单移除                                                        | 400    |

行为文档:[music/services.md](music/services.md)(播放器持久化、歌词状态)。

## 6. 主题预设域(theme)

> 模块文件:[src/server/routes/theme-routes.js](../../../src/server/routes/theme-routes.js)
> 前缀:`/api/theme/`

全部端点经 `themeRoute` 包装:抛错统一回 **400**。应用预设只提取其 scope 允许的键，在同一设置事务中写回 settings；任一写入失败则整体回滚，成功后才附带快照广播。

| 端点                             | 请求                                                                                | 响应(data)                                          | 错误码                                                  |
| -------------------------------- | ----------------------------------------------------------------------------------- | --------------------------------------------------- | ------------------------------------------------------- |
| `GET /api/theme/presets`         | 无                                                                                  | `{presets}`                                         | 400                                                     |
| `POST /api/theme/presets`        | `{name`(必填,截断 60 字符), `scope?}`;把**当前** settings 外观收成一套预设,同名覆盖 | `{preset}`                                          | 400(`缺少预设名称。`/`内置预设不能覆盖,请换一个名称。`) |
| `POST /api/theme/presets/apply`  | `{id}`                                                                              | `{preset, appliedKeys}`;广播 `theme:preset-applied` | 400(`预设不存在。`)                                     |
| `POST /api/theme/presets/rename` | `{id, name}`                                                                        | `{preset}`                                          | 400                                                     |
| `POST /api/theme/presets/delete` | `{id}`                                                                              | `{removed, id, name}`                               | 400(`内置预设不能删除。`)                               |

校验规则见 [theme-store.js:79-128](../../../src/storage/theme-store.js#L79-L128)。

行为文档:[storage.md](storage.md) §7(主题设置键)。

## 7. 歌库域(songs)

> 模块文件:[src/server/routes/song-routes.js](../../../src/server/routes/song-routes.js)
> 前缀:`/api/songs`、`/api/categories`

CSV/XLSX 端点走 `sendCsv`/`sendBuffer` 下载(带 BOM / `Content-Disposition`),其余为 JSON。下表列出各路由错误；未单独映射的异常经顶层 500 返回。

账号切换后当前歌库尚未恢复时，歌曲保存、删除、启停、导入及清空事务返回 HTTP 503 `CLOUD_SONGS_NOT_READY`，原内容与待传记录保留。普通路由返回 `{ok:false,code:'CLOUD_SONGS_NOT_READY',error:'当前账号的歌库尚未恢复，请联网后稍候重试。'}`；`import-apply` 沿用导入错误体，将代码放在 `error`、提示放在 `message`。同账号离线编辑仍可写入。

歌曲保存接受可选 `requestPrice` / `songClip`（兼容 `request_price` / `song_clip`）；省略保留已有值，显式空值清空。这两项保留内部空格与换行，规范化 CRLF、控制字符及首尾空白。客户端价格表单超过 1000 UTF-16 code unit 阻止提交，但历史超长值回填不截断；本地 API 不新增截断行为。

导入价格额外接受「点歌条件 / 点歌说明」。同一行各价格列有不同非空文本时该行失败，相同值或单非空值可导入。价格表头重名时，文件解析器在行对象的 `requestPriceColumns` 字符串数组中保留全部原始价格格，与命名字段一起校验。默认 `import` / `import-xlsx` 以 HTTP 200 返回统计和 `failures: [{row, reason}]`（`row` 从 1 起），合法行继续导入，已有同歌名同歌手跳过。模板 5 首各带价格文本，导出保持 10 列，CSV 防公式注入（详见 [点歌资料规范](../../../specs/song-request-metadata.md)）。

整份替换与兼容更新沿用本机鉴权与 Origin 边界，不改变云端传输契约：

| 端点 | 请求 | 成功响应 `data` | 错误 |
| --- | --- | --- | --- |
| `POST /api/songs/import-preview` | `{rows?,base64?,replaceAll?:boolean,allowEmptyClear?:boolean}`，XLSX 用 base64，否则提供保留实际列的原始行对象，1–5000 行 | `{previewToken,counts:{inserted,updated,unchanged,conflict,invalid,deleted?},rows:[{row,name,artist,status,differences:[{field,before,after}],reason?}],canApply}` | 400 `SONG_IMPORT_INPUT_INVALID`，500 `SONG_IMPORT_FAILED` |
| `POST /api/songs/import-apply` | 同一原始输入和导入选项，加 `previewToken`；客户端不传执行计划 | `{total,inserted,updated,unchanged,conflict,invalid,deleted?,createdCategories}` | 409 `SONG_IMPORT_PREVIEW_STALE`，422 `SONG_IMPORT_PREVIEW_INVALID`，400 输入无效，500 `SONG_IMPORT_FAILED`。保存、后续广播或请求同步失败时均可能返回此错误，重试前需核对歌库 |

错误体 `{ok:false,error,message}`；请求体须为对象。`null`、数组、同时传 `rows`/`base64` 或 XLSX 含无效共享字符串索引时，预览和应用均返回 400 `SONG_IMPORT_INPUT_INVALID`。预览纯读取；应用在本地事务内重读全部歌曲与曲风，重算变更并核对绑定输入与快照的 SHA-256 令牌（任一冲突/无效行或零变更不可应用）。管理页固定传 `replaceAll: true`：以表格为完整歌库，删除未匹配旧歌曲并覆盖匹配歌曲字段（空白/缺列用默认值），替换预览额外返回 `deleted` 计数与删除明细；令牌同时绑定 `replaceAll` 选项，成功广播 `songs:import` 并请求一次 `songs` 云同步。

| 端点                           | 请求                                                                                                                                       | 响应(data)                                                             | 错误码                                                                                                                      |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/categories`          | 无                                                                                                                                         | 曲风列表(`sort_order,name COLLATE NOCASE` 排序,`is_enabled` 布尔化)    | —                                                                                                                           |
| `GET /api/songs`               | 查询参数:`query?`、`category`(**可重复**,`getAll`)、`language?`、`artist?`、`tag`(**可重复**)/`tags?`、`enabledOnly?`(`'true'` 时只列启用) | `{songs}`(LIKE 模糊检索 name/artist/tags/曲风名)                       | —                                                                                                                           |
| `GET /api/songs/template.csv`  | 无                                                                                                                                         | CSV 导入模板(UTF-8 BOM,文件名 `song-import-template.csv`)              | —                                                                                                                           |
| `GET /api/songs/template.xlsx` | 无                                                                                                                                         | XLSX 导入模板(文件名 `song-import-template.xlsx`)                      | —                                                                                                                           |
| `GET /api/songs/export.csv`    | 无                                                                                                                                         | 全量曲库 CSV(文件名 `songs-export.csv`)                                | —                                                                                                                           |
| `GET /api/songs/export.xlsx`   | 无                                                                                                                                         | 全量曲库 XLSX(文件名 `songs-export.xlsx`)                              | —                                                                                                                           |
| `POST /api/songs/save` | `{id?}`（有则更新，无则新建）、`name`/`songName`（必填）、`artist?`、`categoryName`/`category?`（默认“默认”，不存在自动建）、`isEnabled?`、`note?`、`tags?`、`language?`、`sourcePlatform?`，自动生成拼音/首字母。按 ID 更新可附 `editedFields` 字段名数组，事务只改写列出的可编辑字段。省略数组沿用整表单保存规则 | 保存结果，广播 `songs:save` | 422 `SONG_IMPORT_LIMIT_EXCEEDED`，500（歌曲名为空/歌曲不存在） |
| `POST /api/songs/delete`       | `{id}`                                                                                                                                     | `{id}`;广播 `songs:delete`                                             | 500                                                                                                                         |
| `POST /api/songs/toggle`       | `{id}`                                                                                                                                     | `{id}`;广播 `songs:toggle`                                             | **404**(`Song not found.`)、500                                                                                             |
| `POST /api/songs/import`       | `{rows[]}`(歌曲对象数组,结构与 save 一致)                                                                                                  | 导入统计 `{total, inserted, duplicate, failed, …}`;广播 `songs:import` | 422 `SONG_IMPORT_LIMIT_EXCEEDED` / 500 |
| `POST /api/songs/import-xlsx`  | `{base64}`(XLSX 文件 Base64)                                                                                                               | 同 import(先 `parseSongsFromXlsx`);广播 `songs:import-xlsx`            | 422 `SONG_IMPORT_LIMIT_EXCEEDED` / 500 |

**通用约束（5000 首上限与组合筛选）**：完整歌库上限 5000 首（含停用歌曲），手动新增与非替换导入超限时拒绝写入并返回 HTTP 422 `SONG_IMPORT_LIMIT_EXCEEDED`（附整理提示，不自动删歌或截断）；历史超限库仍可按 ID 编辑、同名同歌手更新、删除或经 `replaceAll: true` 显式替换为上限内歌库。`GET /api/songs` 的 `category` 多值取并集（OR），`tag` 多值取并集，曲风/标签/搜索/语言/歌手/状态各组间取交集（AND）。行为文档见 [music/services.md](music/services.md)。

## 8. 播放队列域(queue)

> 模块文件:[src/server/routes/queue-routes.js](../../../src/server/routes/queue-routes.js)
> 前缀:`/api/queue/`

`GET /api/queue/song-statistics` 供授权管理页查询本机当前账号的歌曲统计。`range` 接受 `all`（默认）、`today`、`yesterday`、`24h`、`7d`、`14d`、`30d`、`month`、`lastMonth` 和 `custom`。自定义日期 `from`、`to` 取北京时间 `YYYY-MM-DD`，含首尾两天。`q` 搜索歌曲、歌手、点歌人或身份值，`method` 支持 `named`、`number`、`random`、`manual`、`unknown`，`library` 支持 `in`、`out`、`unknown`，`category` 和 `tag` 匹配单项。`group` 可取 `day`、`user`、`artist`、`song`、`initial`。查看组内明细时，保留 `group`，将所选组的 `key` 作为 `groupKey` 传回。`page` 从 1 起，每页 100 条记录或 100 个分组。参数无效返回 400，账号未就绪返回 403。

`channel` 支持 `sc`（SC 点歌）、`nonSc`（普通点歌）和 `unknown`（渠道未记录）。`method`、`library` 和 `channel` 都接受单值或重复的同名参数，省略时不限。同一参数匹配任一值，与其他筛选条件取交集，明细、分组和分析使用相同范围。例如 `channel=sc&channel=unknown&library=in` 查询歌库内的 SC 点歌和渠道未记录的点歌。

`facets=1` 额外返回 `facets.categories`、`facets.tags`（拆分去重后的曲风和标签）和 `facets.hasUnknownChannel`（是否有 `isSc` 为 `null` 的明细）。候选取当前账号全部留存记录，不随本次筛选或分页缩小；省略或传 `0` 不查询候选。

排行项的 `key` 与对应分组键相同，歌曲项还包含 `songName` 和 `artist`。将 `rank`（`song`、`artist` 或 `user`）与 `rankKey` 成对传入即可查看该项的逐笔明细。不按展示名反查，已有的 `group` 和 `groupKey` 仍限定范围。例如在日期组内点开歌手时，返回该日包含该歌手署名的记录。

响应 `data` 包含 `total`（历史累计，含已手动删除的记录）、`matched`（留存明细中符合筛选的条数）、`songs`（不同歌名和署名组合）、`viewers`（可识别观众）、`trackingSince`（开始连续记录的时间，Unix 毫秒）、`hasLegacy`、`page`、`pageSize`、`totalPages`。逐笔 `rows` 包含 `stableId`、`createdAt`（UTC ISO 时间）、`songName`、`artist`、`categoryName`、`tags`、`requestPrice`、`inLibrary`、`requesterName`、`requestMethod` 和 `isSc`。`requestPrice` 是上板时歌库的点歌价格文本。分组结果在 `groups` 中提供 `key`、`label`、`count`。

分析页使用 `insights=only`，跳过分页，返回上述六项汇总字段和 `insights`，按需附加 `facets`。需要同时取得当页明细或分组和分析时使用 `insights=1`。

传 `insights=1` 时，`data.insights` 提供当前账号全部匹配留存记录的分析。`trend` 含北京时间的 `unit`（`hour`、`day`、`month`、`year`）与按时间升序的 `buckets`（`key`、`count`），最多 60 项。超长区间的 `step` 表示每项合并的年数，`key` 为该项的起始年份。`channels` 含 `sc`、`nonSc`、`unknown` 的上板次数，三者之和为 `matched`。`methods` 提供 `key` 和 `count`。`categories` 与 `prices` 各取次数最高的五项（`label`、`count`），曲风按记录内不同曲风分别计次，歌库标价仅统计歌库内已填标价的原文。省略 `insights` 或传 `0` 时跳过聚合。

趋势时间段在所选范围内早于连续记录起点或跨过起点时带 `partial: true`。`count` 仍为可核实的留存数，此时 `0` 不代表确定没有上板。若无匹配且指定范围开始早于起点，`trend.buckets` 为空且 `trend.incomplete` 为 `true`。

近 7、14、30 个自然日从北京时间首日零点统计至查询时刻。相应的 `trend.comparison` 含 `days` 和 `previousCount`，将起止时刻整体前移对应天数后，用同一账号和筛选条件计算上期留存次数。上期开始早于连续记录起点时 `previousCount` 为 `null`。

`insights.weekdayHours` 的七行对应北京时间周一至周日，每行 24 项对应 0 至 23 时。`insights.hours` 是各列之和，全部格子的次数之和为 `matched`。

`insights.rankings` 的 `songs`、`artists`、`viewers` 分别返回上板次数最高的五首歌、五位歌手和五位可识别点歌人，每项含 `label` 和 `count`。歌曲按歌名和署名组合分组，另含 `viewerCount`。`songsByViewers` 在全部匹配歌曲中取可识别点歌人数最高的五首，人数为零的歌曲只参与次数排行。人数相同时按上板次数、显示名称及歌曲键排序。合唱歌曲在每位有署名的歌手名下各计一次。点歌人按观众身份分组，显示最近一次记录的昵称和账号标识。

`insights.audience.once` 与 `repeat` 分别包含筛选范围内点过一次和点过至少两次的可识别观众。两组各自返回人数 `viewers` 和贡献的上板次数 `requests`，均使用非主播观众的已核实身份类型与身份值。

`POST /api/queue/song-statistics/delete` 接收 `{stableIds: [...]}`，仅授权管理端可删除当前账号的点歌统计明细。每次提交 1 至 100 个非空字符串，列表或标识无效时整批返回 400。响应 `data.deleted` 是实际删除的行数。重复标识、已删除或属于其他账号的标识不会增加该值。提交成功后重新查询，以返回的 `page` 定位有效页。

`add` 和 `random` 的已知点歌规则拒绝返回 **400**。`action` 的 LIVE 目标无效时返回 **409** 并跳过广播。未分类异常沿用顶层 **500** 脱敏处理。请求结果通知使用 snapshot 的 `queue:request-result` reason，成功入队使用 `queue:add`，不能将两者混同。

| 端点                     | 请求                                                                                                                                                                                                                                                                                                                                 | 响应(data)                                          | 错误码                                                                                     |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `POST /api/queue/add`    | `{songName`(必填), `songId?`, `artist?`, `categoryName?`, `requesterName?`(默认 `'主播'`), `requesterUid?`(默认 `'admin'`), `requesterGuardLevel?`, `requesterMedalName?`, `requesterMedalLevel?`, `source?`(默认 `'admin'`), `message?`(默认 `''`), `isPinned?`}; `songId` 为歌库行的正安全整数 ID，提供时校验歌名、歌手并使用该行曲风（含停用行）；省略时沿用文本匹配。命中歌库时关联 `song_id`，同时写点歌流水 `requests` | 新队列项;广播 `queue:add` | 400：`SONG_NAME_REQUIRED`（空歌名）、`QUEUE_FULL`（队列上限）、`SONG_ALREADY_QUEUED`（重复歌曲）、`SONG_NOT_IN_LIBRARY`（仅歌库规则或所选行无效、已变更）、`SONG_COOLDOWN`（冷却）；响应含 `code` 与原提示；拒绝时记录临时结果并广播 `queue:request-result`，不发 `queue:add` |
| `POST /api/queue/action` | `{action, id?}`：`next` 完成显示队首，`clear` 清空队列。`pin`/`unpin`/`live`/`unlive`/`delete`/`done`/`skip` 按 `id` 操作；`live` 可切换到任意活跃项，`unlive` 只取消指定项 | 队列快照 `{current, waiting}`；广播 `queue:<action>` | 409（`QUEUE_LIVE_ITEM_NOT_FOUND`，LIVE 目标已离队或 ID 无效）；500（`缺少队列 ID。`/`未知队列操作。`） |
| `POST /api/queue/random` | 无；忽略客户端提供的身份或指令，以服务端当前已登录 Bilibili 账号 UID 和用户信息门面中的昵称、可用房间身份调用现有“随机点歌”处理器；昵称不可用时显示 `UID <uid>` | 新队列项；来源为 `random`，广播既有 `queue:add`；不发送直播弹幕 | 401（缺少会话 token）；400（未登录直播账号、在途账号或房间变化、暂停点歌、用户冷却、无可随机歌曲、重复歌曲、队列上限）；其他异常沿用顶层 500 脱敏处理 |

随机点歌还执行新观众规则，业务拒绝返回 400 及 `REQUESTER_IDENTITY_REQUIRED`（缺少所需可验证身份）、`REQUESTER_BLACKLISTED`（有效 UID 名单）、`REQUESTER_GUARD_REQUIRED`（大航海门槛）、`REQUESTER_MEDAL_REQUIRED`（本直播间粉丝牌）、`USER_QUEUE_FULL`（个人活跃配额）、`USER_DAILY_LIMIT`（当天成功点歌额度）。配置短房间号时，使用当前配置对应客户端已解析的标准房间身份；不读取其他配置房间留下的身份。规则同样作用于普通弹幕与 SC；歌库手动 `/api/queue/add` 保留管理员权限，HTTP body 不能传入内部 `viewerRequest` 或核验标志来授予观众资格。

随机点歌在昵称等异步读取完成后、同步入队前复核 Bilibili 登录身份与配置房间。账号切换、退出后重登或房间切换（包括切走再切回）使旧请求返回 400、`{ok:false,error:'直播账号或房间已变更，已取消本次随机点歌，请重试。'}`，不入队也不消耗点歌冷却。正常 token 续期、同账号打开登录窗口／替换 Cookie、同房间重连不取消；已经成功入队的歌曲保持不变。身份变化由桌面认证 owner 的私有读取能力提供，见 [登录与会话](../desktop/auth.md#71-登录退出与替换竞争)。

校验与动作语义见 [queue-service.js](../../../src/music/queue-service.js) 的 `addQueueItem` / `handleQueueAction`(队列上限取自设置 `queueLimit`,`allowDuplicate`/`onlyFromLibrary` 开关生效)。

行为文档:[music/services.md](music/services.md)(点歌队列)。

## 9. 醒目留言域(superchats)

> 模块文件:[src/server/routes/superchat-routes.js](../../../src/server/routes/superchat-routes.js)
> 前缀:`/api/superchats/`

普通参数错误由通用边界返回 400，未知错误返回 500；撤销失效由本域返回 409。

| 端点                          | 请求                                                                                          | 响应(data)                                    | 错误码                |
| ----------------------------- | --------------------------------------------------------------------------------------------- | --------------------------------------------- | --------------------- |
| `POST /api/superchats/action` | `{action, id}`:`delete`(删除正文并保留去重凭证，不创建撤销批次)、`assist`(状态 `assisted`)、`unassist`(状态 `active`) | SC 快照(按价格降序);广播 `superchat:<action>` | 400（未知操作 `INVALID_SUPERCHAT_ACTION` 或无效 ID `INVALID_SUPERCHAT_ID` 经通用参数错误响应映射） |
| `POST /api/superchats/delete` | `{id}`，正整数 SC ID | 顶层 `undo:{token,count,expiresAt}` 或 `null`；广播 `superchat:delete` | 400 |
| `POST /api/superchats/undo` | `{token}`，删除接口返回的当前批次 token | `{ok:true}`；广播 `superchat:undo` | 409 `SUPERCHAT_UNDO_EXPIRED` |

新删除接口的连续操作合并一批，最后一次真实删除后 10 秒失效。恢复行由服务器短期内存
保存，不接收客户端提交的 SC 内容。旧 action 接口行为保持不变。清空、平台撤回涉及
该批次、账号/房间变更、保留清理或运行时退出后不可恢复；不改变 SC 防重规则。

行为文档:[bilibili/gift.md](bilibili/gift.md)(醒目留言)。

## 10. 礼物域(gifts)

> 模块文件:[src/server/routes/gift-routes.js](../../../src/server/routes/gift-routes.js)
> 前缀:`/api/gifts/`

礼物许愿接口由 `routes/gift-wish-routes.js` 合并到礼物路由。`GET /api/gifts/wishes` 返回当前授权来源的 `viewRevision/asOf/day/partial/session/items`；管理页额外取得内置舰队选择项。`POST /api/gifts/wishes/save` 接收 `viewRevision`、整数 `target`（1–999999999）、`label`（最多 40 字）；新建另需 `period`（`long/day/session`）及目录 `giftKey`（variantId 优先，舰队使用 guard ID），编辑只需 `id`，不改变礼物和起算时间。每个来源最多 30 条。`POST /api/gifts/wishes/delete` 接收 `viewRevision/id`。非法参数返回 400，来源未就绪或版本变化返回 409，客户端禁止选择 sourceId。保存/删除广播 `gift:wishes` 快照刷新通知。单条许愿的 `displayStyle` 接受 `card`、`text`、`circle`、`ribbon`，并保留 `moonlit` 兼容值。彩带参数和列表显示设置通过客户端本机设置或已授权的画布外观接口逐字段保存。计数与时间窗口合同见 [礼物许愿](bilibili/gift.md#礼物许愿)。

管理端和已授权的 `gift-wishes` 展示端均可使用 `GET /api/gifts/wishes?includeSession=0`。当前授权来源没有本场心愿时，该请求返回 `session: null`。有本场心愿，或省略此参数时，接口返回完整直播窗口。展示端首屏可附加 `includeAppearance=1`，在同一响应的 `settings` 中取得该展示端已获准读取的许愿显示设置。

保存支持以下可选外观字段（切换样式不改变礼物、创建时间或已收数量；所有字段及服务端计算的 `todayCount` 均返回给管理端与 overlay，图片与动态标记展示规则见 [前端页面](../frontend/pages.md)）：

- **展示样式与图片**：`displayStyle`（`card` / `text` / `circle` / `ribbon` / `moonlit`，新建默认 `card`）、`textTemplate`（≤ 240 个 Unicode 码点，含标记，去首尾空白）、`textImagePosition`（`none` / `before` / `after` / `inline`，新建默认 `none`；当前编辑器统一将图片写入模板 `{图片}` 标记并保存 `none`，旧配置读取时自动转换，显式 `{图片}` 优先）与 `textImageFormat`（`animated` / `static`，默认 `animated`）。编辑省略字段时保留已保存值，非法枚举返回 400。
- **文字颜色**：`textPendingColor` / `textReceivedColor`（`#RRGGBB` / `#RRGGBBAA`，无 Alpha 时完全不透明，存小写；空串使用默认色，编辑省略保留旧值，非法返回 400），仅作用于文字版，随每条许愿保存并投影给管理端与 overlay。
- **富文本分段 `textRuns`**：最多 240 项（空数组沿用纯模板）；每项仅允许非空 `text` 及可选 `bold`/`italic`/`underline`/`stroke`/`shadow` 布尔值、`fontSize`（8–240 整数）、`fontFamily`（非空，≤ 200 UTF-16 代码单元，禁控制符及 `;{}<>`）与 `color`（6/8 位十六进制）。合并正文 ≤ 240 码点且去首尾空白后须与同提交的 `textTemplate` 一致，已知模板标记不可跨片段拆分（非法或错配返回 400）。同时省略模板与格式时保留两者；仅提交模板的旧请求清空旧格式以防错配。

| 端点                                | 请求                                                                                                                          | 响应(data)                                          | 错误码                              |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- | ----------------------------------- |
| `POST /api/gifts/sprint/reset`      | 无                                                                                                                            | 重置礼物冲刺进度;广播 `gift:sprint:reset`           | —                                   |
| `GET /api/gifts/effects/resolve` | 查询参数 `giftId`（1–12 位正整数） | 解析可播放的 MP4 全屏特效，返回 `{giftId,effect}` | 400（ID 无效）、404（无可播放特效） |
| `POST /api/gifts/effects/preview` | `{giftId}`（1–12 位正整数） | 返回 `{giftId,effect}`，并广播 `gift:effect` 预览（`eventId:0,preview:true`） | 400（ID 无效）、404（无可播放特效） |
| `GET /api/gifts/history`            | 查询参数:`query?`(非空时规范化后 **1–100 个 Unicode code point**)、`range?`(`7d\|30d\|90d\|all\|today`,默认 `30d`)、`limit?`(**1–100**,默认 50)、`cursor?`(opaque keyset)、`sortField?`(`created_at\|gift_name\|price\|remarks`)、`sortDirection?`(`asc\|desc`)；`startDate/endDate`(北京时间 YYYY-MM-DD)、`userQuery/giftQuery`(独立名称交集)、`amountAbove?`(人民币元，非负且精确到分；单条总金额严格大于该值，留空不限；与其他条件取交集并绑定游标)、`viewRevision`(来源投影版本)；可选 `conditional=1/contentRevision` 用于完整扫描后的内容确认；`created_at asc` 可另选 `delta=1` 获取有界变动行及排序标识；禁止 `sourceId/source_id` | 默认返回当前授权 source 的付费礼物分页、`total/totalPages` 及同步完整性状态。条件读取增加 contentRevision，匹配时只返回 unchanged、空 items/nextCursor 与同步状态；增量响应提供 delta/items/removedEventIds，不重复全量计数，详见 [礼物参考](bilibili/gift.md) | 400(参数/排序/来源选择器无效)、409(来源未就绪) |
| `POST /api/gifts/selection` | `viewRevision`、可选 `eventIds`（最多 10000）及与 history 相同的筛选/排序 | 固定记录快照，不合并；无 eventIds 时选择全部筛选结果，保留 partial 状态 | 400(无效参数/超限)、409(来源变化或记录失效) |
| `GET /api/gifts/card-profiles` | 可选 `viewRevision/contentRevision`；来源由当前授权决定，日期固定北京时间今日 | 返回 `viewRevision/day/items/partial/contentRevision`；匹配内容版本时返回空 items 和 `unchanged:true`。完整 items 仅含 eventId、senderId、userName、avatarUrl、guardLevel、createdAt。运行时验证服务端分页的来源、日期和同步代次，支持版本的服务端只在变化时重新翻页；不可用时只复用同来源/日期缓存，否则返回空资料及 partial，不猜测身份 | 409(来源或日期变化/来源未就绪) |
| `GET/POST /api/gifts/display-settings` | POST 固定 palette、三个严格递增正整数分 thresholds、visibleRows(1–10)、scrollSpeed(1–50)，后两者须为整数；minGiftAmountCents 为非负安全整数分且是 10 的倍数（界面金额最多一位小数），省略默认 0；独立字符串枚举 tailStyle（`slant\|swallowtail\|ribbon\|capsule`，默认 `slant`）与 textureStyle（`solid\|satin\|starlight\|facets\|argyle\|polka\|ripple\|lace\|petals\|foil`，默认 `solid`）；sheen 为独立布尔开关，省略默认 false，非布尔值无效 | 读取/保存本地礼物展示配置，保存后广播刷新；条带外形与内部纹理独立组合，用于设置预览、画布、滚动画面及选择跟随样式的 PNG 导出。白色扫光适用于所有外形和纹理，不受金额限制，仅用于动态展示；导出预览和 PNG 显式关闭扫光。缺外观字段的旧配置/请求补原样默认且保留原金额、行数及速度。速率线性对应每行 5–0.1 秒，默认 12（每行 3.9 秒）。最小金额 0 不过滤，正数仅让当天合并后累计金额严格大于门槛的卡片进入滚动，不影响历史或导出。旧配置/请求缺金额字段补 0；合法 intervalSeconds、paused/lowPower 兼容读入为速率 1，保留配色和行数，返回与保存仅使用新字段 | 400(设置无效) |
| `GET /api/gifts/statistics`         | 查询参数:`query?`、`range?` 同 history;禁止 `sourceId/source_id`                                                          | 当前授权 source 的 8 项整数分 summary、`topGifts`(≤50)、`timeSeries`(≤240)及同步完整性状态 | 400(参数/来源选择器无效)、409(来源未就绪) |
| `GET /api/gifts/blind-box-stats`    | 查询参数 `boxName?`、`top?`（-1 全榜、0 汇总、1–10 前 N）、`hideLoss?`（0/1，默认 0）、`includeRecords?`（0/1，默认 1） | 管理请求返回今日汇总、排行及 `heartBoxProgress`。省略 `includeRecords` 或传 `1` 时附 `records`（最多 500 条开盒明细），传 `0` 时省略该字段。`hideLoss` 先过滤非盈利用户，再取前 N 名。`includeRecords` 的其他值及非法筛选参数返回 `400 INVALID_GIFT_STATS_OPTIONS` | — |
| `GET /api/gifts/blind-box-analysis` | 查询参数:`viewer?`、`box?`、`view?`(默认 `users`)、`page?`(默认 `1`)、`limit?`(默认 `25`)、`sort?`、`direction?`(默认 `desc`)、`startDate?/endDate?`(本机日期 YYYY-MM-DD，含首尾两天；只给一端为单日，都省略为今天) | 当前授权来源的盲盒开盒分析；`dateRange` 返回生效日期，`today` 仍为本机当天零点 | 400(日期无效或逆序) |
| `GET /api/gifts/search`             | 查询参数:`from?`、`to?`、`limit?`(**1–500**,默认 100)                                                                         | 时间范围检索结果                                    | —                                   |
| `POST /api/gifts/frame/preview`     | `{userName?, giftName?, num?, themeId?}`；themeId 仅支持 `woodland-bloom`（默认），num 默认 1 | 广播 `gift:frame` 预览事件，不读取实时开关/阈值；不再需要金额（内部占位 1 分且不展示），旧金额若提供仍须大于 0，旧 motionMode 忽略 | 400(数量、主题或显式旧金额无效) |
| `POST /api/gifts/guard-thanks/preview` | `{tier, userName?, months?, textMode?}`；tier 为 `captain/admiral/governor`，months 为 1–999 整数（默认 1），textMode 为 `bilingual/zh/en`（默认 `bilingual`） | 广播独立 `gift:guard-thanks` 预览事件（`preview:true`，不带头像），不读取实时开关 | 400(等级、月数或文字模式无效) |
| `POST /api/gifts/clear-recent`      | `{confirm: true}`(必须)                                                                                                       | 清空最近礼物;广播 `gift:clear-recent`               | 400(`缺少清空确认。`)               |

`POST /api/gifts/display-settings` 也接受 `{patch:{...}}`。客户端表单用这个格式提交改动。可改字段为 `tailStyle`、`textureStyle`、`sheen`、`visibleRows`、`scrollSpeed` 和金额字段 `minGiftAmountCents`、`threshold1`、`threshold2`、`threshold3`（单位为分）。服务端读完请求体后，将补丁与最新配置合并，再校验三档金额的顺序和其他字段。成功时一次保存并返回完整配置。空补丁、未知字段或无效组合返回 400。

`GET /api/gifts/blind-box-stats?boxName=心动盲盒` 的 `heartBoxProgress` 包含当前来源今天的总抽数 `totalDraws` 和当前轮抽数 `openedSinceCastle`（均为非负整数）。`lastCastleDraws`、`previousCastleDraws` 分别为最近一次、倒数第二次出堡的抽数（含出堡那一抽，正整数）。当日缺少对应轮次时，该历史字段为 `null`。其他盒型或不筛选时整个 `heartBoxProgress` 为 `null`。身份、未知盈亏和时间顺序规则见[盲盒统计](bilibili/gift.md#4-盲盒服务器结果与客户端展示)。礼物首页取 `top=10&includeRecords=0`。独立盲盒源与场景均按不含明细的模式读取公开汇总、排行和此进度值。

`GET /api/gifts/blind-box-analysis` 在筛选区间包含本地归档时附带 `hasArchivedDetails: true`、`archivePrecision:'day'`、`archiveTimeZones` 及 `hasArchivedTimezoneMismatch`。用户与盒型统计包含同资格日合计，`records` 仅返回实际逐笔记录。归档按记录的民用日期匹配；时区变化时显示精度限制，不能还原跨日逐笔分布。未发布旧归档随一次性基线重置清理，不再产生 `hasLegacyArchivedDates`。

行为文档:[bilibili/gift.md](bilibili/gift.md)(礼物事件、检测账本、冲刺)。礼物分区投影、同步完整性与查询合同见 [gift-ledger-projection-sync_design.md](../../../specs/gift-ledger-projection-sync_design.md) 和 [ADR-0011](../../architecture/adr/0011-source-partitioned-gift-ledger-projection.md)。

盲盒分析的 `viewer` 使用 `filters.viewers[].value` 或今日排行的 `perUser[].viewer`，显示名取自同一时段的最后一次开盒。改名后的归并范围与旧记录补证见[盲盒统计](bilibili/gift.md#4-盲盒服务器结果与客户端展示)。

### 礼物明细期限

`GET /api/gifts/history` 的完整分页结果及 `POST /api/gifts/selection` 响应包含可空的 `retention` 字段：已激活快照时包含 `detailStart`（可信汇总边界减 365 天）、`serverDetailStart`（服务器恢复下界）、`summaryRevision`、`retentionDays: 365`、`coverage: [{start, end}]`（半开区间，跳过未消费 cursor 的重建会撤销旧完整性证明）与 `availability`（按请求日期取 `retained` / `partial` / `expired`，空但覆盖完整的日期仍为 `retained`；当前未结束日须 LIVE、已校验且无 dirty/partial 才完整）。尚无快照时 `retention` 为 `null`，条件式 `unchanged` / `delta` 响应不附该字段。逐笔结果受本机 `detailStart` 下界约束，统计接口合并历史日汇总与未覆盖明细，导出仅处理可用逐笔行，详见 [礼物参考](bilibili/gift.md) 与 [保留期规格](../../../specs/gift-retention.md)。

### 心动盲盒收集任务

`GET /api/gifts/heart-box-collection` 不接受客户端来源选择，来源由当前授权决定；`sourceId/source_id` 返回 400，来源未就绪或切换时返回 `409 GIFT_SOURCE_UNAVAILABLE`。成功 `data` 为 `{viewRevision,asOf,startsAt,endsAt,nextStartsAt,status,partial,count,target,remaining,completed,stages,imagePath,castleImagePath}`：时间为 ISO 字符串，`status` 为 `collecting/ended`，`stages` 每项仅含 `{target,multiplier,castles,unlocked}`。固定阶段、北京时间周界和历史补计规则归 [礼物统计](bilibili/gift.md#心动盲盒每周收集)。

`POST /api/gifts/heart-box-collection/adjust` 仅管理端可用。请求 `{count,expectedCount,startsAt,viewRevision}`：`count` 为校准后的本期总数（0–999999999 整数），其余三个字段取自编辑时的 GET 快照。来源由当前授权决定，拒绝客户端来源字段；数量无效返回 `400 INVALID_HEART_BOX_PROGRESS`，来源不可用或来源/周期/数量已变化返回 `409 GIFT_SOURCE_UNAVAILABLE/GIFT_VIEW_STALE`。成功返回更新后的同形快照，并发布 `gift:heart-box-collection`，使该组件的场景缓存失效。差额按来源与周期持久化，后续自动累计规则见 [礼物统计](bilibili/gift.md#心动盲盒每周收集)。

本组件独立 overlay scope `heart-box-collection` 仅可读取 GET 及自己的公共状态，不可校准进度、选择来源或读取礼物明细；响应不含来源 ID、送礼人或原始事件。

## 11. 加班机域（overtime）

> 模块文件：[src/server/routes/overtime-routes.js](../../../src/server/routes/overtime-routes.js)
> 前缀：`/api/overtime`

全部端点经 `overtimeRoute` 包装：校验或业务失败返回 **400** `{ok:false,error}` 及可公开提示，其余异常走 §0 通用错误映射。校验规则与常量详见 [overtime.md §4–§5](overtime.md#4-规则与时间盲盒)。

| 端点 | 请求 | 响应（`data`） | 错误码 |
| --- | --- | --- | --- |
| `GET /api/overtime` | 无 | 加班机总览（`getSnapshot()`）+ `limits` + `pendingCount` + `quantityLimitedCount` + `settlements` | 400 |
| `GET /api/overtime/gifts` | 无 | 当前直播间礼物目录的最后成功快照（房间面板/配置与在售盲盒展开，不读个人背包；全局目录仅按完整身份补图不覆盖房间成员） | 400 |
| `GET /api/overtime/gifts/catalog` | 无 | 本机付费全局目录完整快照（尚无缓存时为 `null`），按完整身份返回目录元数据与校验通过的 `/overtime-gift-images/<basename>`，不联网 | 400 |
| `POST /api/overtime/gifts/refresh` | `{}` | 手动刷新当前配置直播间礼物目录（同房请求合并，切房旧请求失效不覆盖） | 400（未配置有效房号、切房或上游错误） |
| `POST /api/overtime/gifts/local/search` | `{query}`（trim 后 1–100 字符） | 在本机付费全局目录中按名称/ID 匹配，最多 100 项，不联网 | 400（查询无效或目录不可用） |
| `POST /api/overtime/gifts/server/search` | `{query}`（同上） | 兼容别名，执行与 `/local/search` 相同的纯本地查询 | 400（同上） |
| `POST /api/overtime/time` | `initialSeconds` 与 `remainingSeconds` 至少一项（0–`MAX_OVERTIME_SECONDS`）；设 `remainingSeconds` 强制 `paused`（归零 `finished`）。可传非负安全整数 `expectedRevision` 校验修订号 | 更新后的快照 | 400，修订冲突为 409，不写入 |
| `POST /api/overtime/action` | `action` 可为 `start`、`pause`、`reset`、`enable`、`disable`。`start` 可在同一事务中提交 `enable`、`rules` 和 `initialSeconds`。`start` 替换时长时须携带非负安全整数 `expectedRevision`，`reset` 时可选 | 更新后的快照，`disable` 包含待结算数和最近结算 | 400，修订冲突为 409，不写入 |
| `POST /api/overtime/config` | `{path?, fit?}`（`fit` ∈ `cover`/`contain`/`fill`，`path` 须为内置 `/img/overtime-machine/…`） | 更新后的快照 | 400 |
| `POST /api/overtime/rules` | `{rules: [...]}`（规则数组，整表替换） | 更新后的快照 | 400 |

`rules` 数组中各字段（`giftId`、`giftIdentity`、`giftName`、`imagePath`、`mode`、`quantityMode`、`enabled`、`sortOrder`、`fixedEffect`、`outcomes`、`displayText`）的完整校验规则见 [overtime.md §4–§5](overtime.md#4-规则与时间盲盒)。

**礼物身份扩展**：`/api/overtime/gifts`、`/api/overtime/gifts/catalog` 及搜索响应中的完整礼物携带 `variantId` 与 `giftIdentity: {variantId, priceRaw, coinType, bagGift}`，全局快照另以 `variantBlindBoxes` 提供完整官方关系（`blindBoxes` 保留兼容关系，同 ID 资料不合并）。`/api/overtime/rules` 保存可空 `giftIdentity`，规则快照附带 `bindingStatus`（`bound` / `needs-selection`），同一身份不可重复，旧无身份规则保留等待重选，详见 [礼物身份规格](../../../specs/gift-identity-overtime.md) 与 [overtime.md](overtime.md)。

## 12. 数据清理域(data)

> 模块文件:[src/server/routes/data-routes.js](../../../src/server/routes/data-routes.js)
> 前缀:`/api/database/`

清空类端点统一经 `clearRoute` 包装:body 必须 `{confirm: true}`,否则 **400** `缺少清空确认。`;成功后广播对应快照。清库范围见 [storage.md](storage.md) §6。

| 端点                                  | 请求                                                                                                         | 响应(data)                                                                          | 错误码                          |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------- | ------------------------------- |
| `POST /api/database/clear`            | `{confirm: true}`                                                                                            | 清点歌库(songs/曲风/导入批次,保留 settings 与主题);广播 `database:clear`            | 400、503 `CLOUD_SONGS_NOT_READY` |
| `POST /api/database/clear-superchats` | `{confirm: true}`                                                                                            | 清 SC 库;广播 `database:clear-superchats`                                           | 400                             |
| `POST /api/database/clear-playback`   | `{confirm: true}`                                                                                            | 清播放历史与队列业务快照，保留写入撤销元数据及收藏/歌单；拒绝清空前的迟到保存，重载后可保存；广播 `database:clear-playback` | 400                             |
| `POST /api/database/clear-gifts`      | `{confirm: true}`                                                                                            | 先清当前 Device 认证主播的服务器礼物 ledger/outbox，再清当前本地 source 的礼物事件+结算流水并重建空投影；保留加班机状态/规则；广播 `database:clear-gifts` | 400、502/503(服务器未清理，本地不删除)、500(服务器已清理但本地失败) |
| `POST /api/database/clear-all`        | `{confirm: true}`                                                                                            | **清五库全部业务数据**(见 §12.1);调用前静默异步写入器;成功广播 `database:clear-all` | 400、503 `CLOUD_SONGS_NOT_READY`、**500**(部分失败,见 §12.1) |
| `GET /api/database/stats`             | 无                                                                                                           | `{schemaVersions, tables}`(各库版本 + 保留期统计行数/时间范围/raw_json 字节数)      | —                               |
| `POST /api/database/retention`        | `{dryRun?`, `confirm?`, `policy?}`:`dryRun: true` 只统计不删除(**免 confirm**,不广播);否则需 `confirm: true` | 保留策略执行统计;非 dryRun 广播 `database:retention`                                | 400(`缺少清理确认。`)           |

手动保留期清理在旧本地礼物批次之间让出事件循环，以固定 `policy` 与 `ranAt` 完成全部批次后返回累计计数及 `hasMoreGiftEvents:false`；dry-run 仍只统计全部候选。单批原子性与自动续批见 [存储保留策略](storage.md)。连接断开后不再继续未开始的批次，已提交批次保留，重试可继续清理。

### 12.1 Clear-All 部分失败契约

`POST /api/database/clear-all` 使用两阶段协调，默认曲风和禁用的加班机状态行在提交前、各自库的事务内重建。重建失败且全部回滚成功时返回普通 HTTP 500，业务数据保留；跨库提交、回滚或提交后的运行状态恢复失败时返回结构化部分失败:

歌库归属检查拒绝且全部回滚成功时，透传 HTTP 503 `CLOUD_SONGS_NOT_READY`，保留原数据；若回滚本身失败，仍按下述 partial 500 处理。播放快照清除业务内容并撤销旧 writer，元数据不计入删除条数，详见 [storage.md](storage.md) §3.4。桌面清空成功后重载，使用新启动 writer 保存后续播放。

**成功响应(HTTP 200)**:

```json
{
  "ok": true,
  "data": {
    "cleared": true,
    "scope": "all",
    "committed": ["songDb", "superChatDb", "giftDb", "musicDb", "checkinDb"],
    "preserved": [
      "settings",
      "ai_configuration",
      "theme_presets",
      "overtime_machine_state",
      "overtime_gift_rules",
      "favorites",
      "playlists",
      "playlist_tracks"
    ],
    "deletedCounts": {
      "songs": 100,
      "categories": 5,
      "queue": 10,
      "requests": 200,
      "importBatches": 3,
      "userCooldowns": 50,
      "aiRequestLogs": 1000,
      "aiApiUsage": 12,
      "aiViewerContext": 5,
      "aiQueryCache": 20,
      "aiBlacklist": 2,
      "sc": 30,
      "gifts": 500,
      "overtimeSettlements": 10,
      "playHistory": 300,
      "playQueueState": 1,
      "checkins": 80
    },
    "totalDeleted": 2328,
    "recreated": ["song_categories", "overtime_machine_state"]
  }
}
```

**部分失败响应结构示意(HTTP 500，JSONC 注释说明统计字段)**:

```jsonc
{
  "ok": false,
  "partial": true,
  "error": "Commit failed at giftDb",
  "data": {
    "ok": false,
    "partial": true,
    "committed": ["songDb", "superChatDb"],
    "failed": ["giftDb"],
    "deletedCounts": {/* 各表统计,包括失败库的预统计 */},
    "results": [
      { "db": "songDb", "status": "committed" },
      { "db": "superChatDb", "status": "committed" },
      { "db": "giftDb", "status": "failed", "error": "database is locked" }
    ]
  }
}
```

**部分失败处理要求**:

- 前端检测 `response.partial === true` 时**强制刷新页面**并提示用户数据库不一致,需手动检查
- 部分失败后异步写入器(礼物检测/加班机恢复)**不恢复**,避免向不一致数据库写入
- `committed` 数组列出已清空的库,`failed` 列出失败的库
- 回滚失败附带 `data.phase: 'pre-commit'`、`committed: []` 和 `rollbackFailed`；提交后的状态重载/写入恢复失败分别附带 `data.phase: 'runtime-reset'`/`'resume'`、`cleared: false`、实际 `committed` 与 `failed: []`，表示数据库提交完成但运行状态尚未恢复
- 数据库处于不一致状态,建议用户手动清理或恢复备份

**静默协调（Quiesce）**：清空全部由 [data-maintenance-runtime.js](../../../src/server/data-maintenance-runtime.js) 的同步 `runClearAll` 协调（先暂停礼物检测与加班机恢复，清库后再按序恢复，部分失败时保持暂停），详见 [storage.md §6.3](storage.md#63-并发写入静默quiesce) 与 [server-core.md](server-core.md) §5。

## 13. AI 域（ai）

> 模块文件：[src/server/routes/ai-routes.js](../../../src/server/routes/ai-routes.js)
> 前缀：`/api/ai`

`ALLOWED_KEYS`（[ai-routes.js:7-15](../../../src/server/routes/ai-routes.js#L7-L15)）：`enabled, autoReplyEnabled, autoReplyMentionEnabled, autoReplyProbabilityPercent, trigger, modelProvider, modelAuthMode, deepseekResponsesUrl, modelApiProtocol, deepseekApiKey, model, webSearchEnabled, functionCallingEnabled, reasoningEnabled, reasoningEffort, qweatherApiHost, qweatherApiKey, amapApiHost, amapApiKey, weatherEnabled, placesEnabled, routesEnabled, replyMaxChars, generationConcurrency, queueLimit, sendIntervalMs, userCooldownSeconds, roomLimitPerMinute, requestTimeoutMs, maxToolCalls, cacheTtlSeconds, contextTtlSeconds, systemPrompt, personaId, personaPacks`。`modelProvider` 枚举为 `auto, deepseek, kimi, openai, anthropic, gemini, custom, doubao`（官方预设地址与协议由服务端强制），`modelAuthMode` 为 `api`/`subscription`（仅 OpenAI 接受 `subscription`）；自动接话字段 `autoReplyEnabled`（默认 `false`）、`autoReplyMentionEnabled`（默认 `false`，仅控制单人自动接话是否 `@`）与 `autoReplyProbabilityPercent`（0–100，默认 100）均在 GET/PUT 中读写（未传保留现值，内部时序与静默规则见 [ai.md §3.4](ai.md#34-自动接话)）。密钥键 `SECRET_KEYS = {deepseekApiKey, qweatherApiKey, amapApiKey}` 隔离存于 `ai_configuration` 表（见 [storage.md](storage.md) §3.1）。

**密钥安全与跨 origin 校验**：GET 与 PUT 响应均不回显密钥明文（返回 `has*ApiKey` 与掩码预览，见 [ai.md §7.2](ai.md#72-密钥加密与访问控制)）；PUT 传 `''` 或旧遮罩 `'********'` 跳过更新、传非空字符串更新、传 `null` 清空。更换有效 origin（含切换官方预设或恢复旧自定义地址）而复用既有 `deepseekApiKey` 时，PUT 与 `POST /api/ai/models`（未显式提供 `apiKey`）均返回 400 且不落库/不请求上游。

| 端点                         | 请求                                                                                                     | 响应(data)                                                                                                                                 | 错误码                                      |
| ---------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------- |
| `GET /api/ai/config`         | 无                                                                                                       | AI 配置(`getPublicConfig()`):完整密钥及原始 `personaPacks` 不出现，角色通过 `personas` 列表返回；包含 `has*ApiKey`、只读 `deepseekApiKeyPreview` / `qweatherApiKeyPreview` / `amapApiKeyPreview`（前 6 位加掩码，短密钥全掩码，见 [AI 密钥契约](ai.md#72-密钥加密与访问控制)）、只读 `providerPersonaIds`（各平台上次人格 ID）与无密钥 `modelEndpoint {protocol, provider, webSearchMode, reasoningMode, reasoningEfforts?, defaultReasoningEffort?, reasoningState?}` | —                                           |
| `PUT /api/ai/config`         | body:仅 `ALLOWED_KEYS` 子集生效(其余忽略);密钥键传 `''` 跳过、传 `null` 置空                             | 更新后的配置(同 GET,密钥不回显)                                                                                                            | 400(`AI 配置无效。`)                        |
| `GET /api/ai/status`         | 无                                                                                                       | AI 运行状态                                                                                                                                | —                                           |
| `POST /api/ai/models`        | `{apiKey?, apiUrl?, modelProvider?, modelApiProtocol?, modelAuthMode?}`；Key ≤ 512、URL ≤ 2048、三个枚举字段各 ≤ 32 字符 | `{models: string[], modelNames?: Record<string, string>, modelReasoning?: Record<string, {efforts: string[], defaultEffort?: string}>}`：当前 API／订阅的调用 ID、上游显示名及官方思考能力映射；未确认默认档时省略 `defaultEffort`，详见[模型能力契约](ai.md#42-响应归一化与错误)；订阅不使用 apiKey，官方供应商忽略 `apiUrl`/协议覆盖 | 400(字段、枚举或上游响应无效)               |
| `POST /api/ai/test`          | 无                                                                                                       | 当前模型服务连通性测试                                                                                                                        | **502**(`{ok:false, error}`)                |
| `POST /api/ai/test/deepseek` | 无                                                                                                       | 该 Provider 连接测试                                                                                                                       | **502** `{ok:false, code(≤80 字符), error}` |
| `POST /api/ai/test/qweather` | 无                                                                                                       | 同上(和风天气)                                                                                                                             | 502                                         |
| `POST /api/ai/test/amap`     | 无                                                                                                       | 同上(高德地图)                                                                                                                             | 502                                         |

ChatGPT 订阅端点沿用现有 AI 管理授权。不接受 URL、Cookie、access/refresh token；登录参数仅传账号 ID 和是否新建。公开状态为 `{available,pending,activeId,loggedIn,ready,profiles:[{id,label,loggedIn}],lastError}`，`GET /api/ai/status` 的 chatgpt 字段也使用此形状，不暴露注册 ID、subject 或令牌。详见 [AI 订阅契约](ai.md#45-chatgpt-订阅与-kimi-api)。

| 端点 | 请求 | 响应(data) | 错误 |
| --- | --- | --- | --- |
| `GET /api/ai/chatgpt/status` | 无 | 公开账号状态 | — |
| `POST /api/ai/chatgpt/login` | `{profileId?,newAccount?}`；ID 为字符串 ≤80，newAccount 为布尔 | 系统浏览器发起授权后的状态；异步等待回调，轮询状态获取结果 | 400 |
| `POST /api/ai/chatgpt/cancel` | 无 | 取消本次登录后的状态 | — |
| `POST /api/ai/chatgpt/select` | `{profileId}`，字符串 ≤80 | 切换当前账号，旧请求失效 | 400 |
| `POST /api/ai/chatgpt/logout` | 可选 `profileId`（桌面传入所显示的账号 ID） | 与活动账号一致时清除凭据并请求远端撤销。省略时按原契约退出活动账号 | 400；目标已变更时 409 `CHATGPT_ACCOUNT_CHANGED` |

订阅连接测试复用 `POST /api/ai/test/deepseek`。失败使用安全的 CHATGPT_* 错误码，额度不足和授权失效都不切到 API；退出/切换不会改变已保存 API Key。订阅令牌和内部存储键不通过配置接口读写。

豆包账号端点沿用现有 AI 管理授权，不接受 URL、脚本或 Cookie。状态只包含四个 boolean：`available`、`loggedIn`、`needsVerification`、`encryptionAvailable`；`GET /api/ai/status` 的 `doubao` 字段也使用此形状。账号不可用等错误使用安全的 `DOUBAO_*` 错误码，不回传底层异常或凭据。

| 端点 | 请求 | 响应(data) | 错误 |
| --- | --- | --- | --- |
| `GET /api/ai/doubao/status` | 无 | 公开账号状态 | — |
| `POST /api/ai/doubao/login` | 无 | 打开官网登录/验证窗口后的状态 | 503 `{ok:false,code,error}` |
| `POST /api/ai/doubao/logout` | 无 | 取消请求、清除账号分区和快照后的状态 | 503 `{ok:false,code,error}` |

豆包继续使用现有模型连接测试端点，测试回复不会发到直播间；需要验证时只有用户主动测试允许探测恢复，详见 [ai.md](ai.md#44-豆包个人账号实验性)。

角色包格式、数量和兼容规则见 [ai.md](ai.md) §7.3；以下端点均沿用 AI 管理权限，写操作失败不改动现有角色包：

| 端点 | 请求 | 响应(data) | 错误 |
| --- | --- | --- | --- |
| `POST /api/ai/personas/create` | `{name,description?,prompt}` | 创建并选中角色后的公开配置 | 400（名称、说明、人设、数量无效） |
| `POST /api/ai/personas/update` | `{id,name,description?,prompt}`；恢复内置为 `{id,reset:true}` | 更新后的公开配置，保留角色 ID 与当前选择；内置名称固定 | 400（不存在、内容无效、非内置恢复） |
| `POST /api/ai/personas/import` | 完整 LIRA 角色包 JSON | 导入并选中角色后的公开配置 | 400（格式、版本、重复 ID、数量无效） |
| `POST /api/ai/personas/delete` | `{id}` | 删除后的公开配置；当前包被删除时切回通用助手 | 400（不存在或为内置角色） |
| `GET /api/ai/personas/export` | 无 | 当前角色包 JSON；不含 API 配置、凭据或聊天记录 | — |

行为文档:[ai.md](ai.md)。

## 14. Bilibili 域(bilibili)

### 实时四榜

`GET /api/bilibili/live-rankings?version=<上次版本>` 仅接受本机管理身份，返回 `{ok:true,data}` 并设置 `Cache-Control: no-store`。房间取当前授权账号保存的配置，不接受客户端指定房间。首次返回 `{version,room,intervalMs:500,status,message,boards,serverNow}`。榜单服务在单榜数据或状态更新时发布新的 `boards[].version`，其他榜保留各自版本。各榜完成刷新即发布新的快照版本，其他榜可继续在途。客户端提交当前版本时只返回 `{unchanged:true,serverNow}`，仍续期消费需求。

`boards` 的 ID 为 `hot`、`hot-new`、`popular`、`popular-area`，分别对应热门全站 / 新人 TOP50、人气全站 / 当前房间推荐分区 TOP100。分区来自 B 站 `getRankTabConfigWithList`，不是全站列表的筛选结果。每榜包含 `title,unit,limit,rows,current,eligible,status,message,updatedAt,requestMs,endsAt`；失败重试时可附 `retryAt`。行字段为 `roomId,uid,name,avatarUrl,rank,score,supporters,areaName,distance`，未知数值为 `null`，不附带播放地址或凭据。时间为本机毫秒时间戳；`endsAt` 根据上游剩余秒数和请求中点估算，不能作为 B 站权威结榜时刻。

[live-rank-provider.js](../../../src/bilibili/live-rank-provider.js) 只读官方接口并投影字段。[live-rank-service.js](../../../src/bilibili/live-rank-service.js) 由 `scene-runtime.js` 持有。管理页、编辑器和场景输出共享四榜调度，以 500ms 为目标间隔，每榜最多一个请求在途。刷新、退避、房间分区上下文的一分钟有效期和三秒观看租约均按单调时钟计时。租约从最后一次读取或续期起算，到期停止刷新并取消在途请求，系统时间回拨也按时释放。同一已解析房间复查时暂缺 UID，保留最近成功的排名并标为延迟。确认账号、房间或 UID 变化后清空旧榜。推荐分区配置到期时独立复查，分区变更后清除旧分区排名。分区列表遇到限流时，新分区沿用该列表接口的冷却期限，全站三榜继续各自刷新。每榜错误独立退避 1–30 秒，HTTP Retry-After 最多采用 60 秒。恢复后回到 500ms。上游建议的 15 秒不替代用户选择的查询间隔，也不保证每次查询有新分值。

浏览器源通过场景访问凭证读取同一快照，并以 `dataVersions['live-rankings']` 确认版本。管理页、画布预览与场景共用榜单服务发布的单榜版本。场景凭证不能访问管理端点。配置与呈现见 [榜单展示](../frontend/overlays.md#实时榜单)。画布预览的实时订阅启停由 `exchange`/`exchange-batch` 返回的 `attached` 状态控制，详见 [浏览器组件预览](#浏览器组件预览)。

> 模块文件：[src/server/routes/bilibili-routes.js](../../../src/server/routes/bilibili-routes.js)
> 前缀：`/api/bilibili/`

| 端点 | 请求 | 响应（`data`） | 错误码 |
| --- | --- | --- | --- |
| `GET /api/bilibili/avatar?url={https图片地址}` | 仅接受 `https://*.hdslb.com/*`，沿用 session token | Node 后端代取头像或弹幕表情并以内联图片返回，浏览器缓存 1 小时 | 400、502 |
| `GET /api/bilibili/auth/state` | 无 | 登录状态 `{loggedIn, uid, message}`；非 Electron 环境返回 `{loggedIn:false, uid:0, message:'Bilibili 登录仅在 Electron 桌面环境中可用。'}` | 500 |
| `GET /api/bilibili/room/profile` | 无；只查询当前已保存直播间（管理身份或 `danmaku` overlay 凭据可读，后者禁止指定房间/主播） | 房主资料 `{roomId, uid, name, avatarUrl}`（`roomId` 为解析后标准长号；管理请求另含下文房间详情，overlay 仅含四字段） | 502（房间解析失败；可选详情不可用保留已知身份） |
| `GET /api/bilibili/likes/state` | 无；仅本机管理身份 | `{roomId,count,updatedAt,connected}`：最近收到的房间累计点赞数及本机 ISO 时间（未连接或未收到为 `null`）；仅读内存 | 通用认证/授权错误 |
| `POST /api/bilibili/reconnect` | 无 | `data.liveStatus` 与全量状态和广播共用本机运行时内递增的 `revision`，可区分同一毫秒内的多次连接状态变化。失败时也更新直播状态 | **500** `{ok:false, error, detail, data:{liveStatus}}` |
| `GET /api/bilibili/danmaku/state` | 无 | 弹幕发送器状态（含 `sendSession: string`）+ 设置 `checkinBlessings`/`fortunePool`/`customReplyRules` | 500 |
| `POST /api/bilibili/danmaku/send` | `{message`（**必填**，去空格后非空，否则 400 `弹幕内容不能为空。`），`mentionRequester?`（`true` 时 `@` 点歌观众），`sendSession?`（自动批次传入状态接口返回的非空字符串）`}` | 发送结果 | 400、**502**（`{ok:false, error, detail}`，友好错误提示覆盖频率限制、未登录、房间错误、风控、网络异常及自动发送会话失效） |

行为文档：[bilibili/danmaku.md](bilibili/danmaku.md)。

管理房间资料附加字段为 `title`、`liveStatus`（0 未开播、1 直播中、2 轮播中，独立于 LIRA 监听状态）、`parentAreaName`、`areaName`、`level`、`followers`、`medalName`、`announcement`（标题及分区未知为空串，其余未知为 `null`，明确无粉丝牌/公告为空串）。场景和 overlay 不触发附加详情读取，四字段兼容契约保持不变。

`sendSession` 绑定发送账号与房间的当前运行代次，用于防止自动批次在上下文切换后向新目标续发（不替代管理鉴权）；失效或无效时触发内部 `DANMAKU_SESSION_CHANGED`，HTTP 返回 502 `{ok:false,error,detail}`，详见 [bilibili/danmaku.md](bilibili/danmaku.md)。

### 动态抽奖

动态抽奖路由模块沿用管理端鉴权，不进入公开白名单。专用账号凭据仅由 Electron 主进程注入后端，HTTP 接口拒绝客户端传入 `streamerId`、作者 UID、候选顺序或中奖 UID；当前仅提供客户端简化流程，不含独立公示会话。

| 端点 | 输入 | 输出与行为 |
| --- | --- | --- |
| `GET /api/bilibili/dynamic-lottery/state` | 可选 `taskId` 查询参数 | `{ok:true,data:{tasks,task,result,job,error}}`；当前授权账号最近 50 个活动、选中活动的进度、错误和获奖者（不返回 Cookie、内部游标或随机顺序，不触发上游请求） |
| `POST /api/bilibili/dynamic-lottery/tasks` | `{url,winnerCount,requireLike,requireRepost,requireFollow,requestId,submittedAtMs?}` | 中奖人数 1–100，三个开关须为 boolean；`submittedAtMs` 为点击时的正整数毫秒值，同一次创建重试时复用。截止取点击与服务接收两者较早者，旧调用省略时取接收时刻。平台评论时间精确到秒，截止所在秒的评论可以入围。作者检查与采集后台执行，返回同形状态；同 `requestId` 同参数幂等，异参冲突 |
| `POST /api/bilibili/dynamic-lottery/tasks/action` | `{taskId,revision,action:'pause'\|'resume'\|'draw'}` | 校验受信 scope 归属，继续/开奖须匹配 `revision`；`pause` 可省略 `taskId` 取消正在解析的链接；继续不重新随机，已结束活动不重抽 |

`result.winners[]` 包含 `uid`、`position`、`verification`、`drawnAtMs` 及可空的 `displayName`（≤ 256 字符）与 `commentText`（均来自本轮冻结成员指向的评论证据，不可信纯文本，旧记录缺失返回 `null`）。响应均为 `Cache-Control: no-store`；错误为 `{ok:false,error:LOTTERY_*}`（401 通用鉴权、403 `LOTTERY_IDENTITY_UNAVAILABLE`、404 `LOTTERY_TASK_NOT_FOUND`、409 `LOTTERY_BUSY`/`LOTTERY_DRAW_CONFLICT`、其余 400）。

`task.requestId` 返回该活动持久化的创建请求标识。管理页提交新活动后，只自动选中与本次标识相同的任务（含幂等重试）；提交响应首次带回的旧历史、创建失败后的默认任务及其他提交均不能自动启用开奖。历史仍可由用户显式选择。旧客户端可忽略此附加字段；新页面连接不返回该字段的旧后端时，须显式选择历史任务，不能用“未见过的任务 ID”猜测创建成功。

## 15. 小游戏域（games）

观众候选与胜者资料由 `src/server/game-runtime.js` 的 `createGameAudience()` 提供；游戏服务排除 `isStreamer: true` 的弹幕（含主播账号自动回复）参与观众候选、数字炸弹/五子棋观众回合与画猜计分（画猜仍显示该弹幕）。游戏、转盘与投票/评分的已知参数错误返回 **400**，会话冲突返回 **409**，其余走 §0 通用错误映射；沿用 `{ok, data}` 统一响应格式，展示页访问凭证遵循 §0.0 限制。

| 端点 | 请求 | 响应（`data`）与行为 | 错误码 |
| --- | --- | --- | --- |
| `GET /api/games/viewers` | 无（仅管理身份） | 合并 B 站在线榜贡献值/进房时间（各 ≤ 100 人，见 [danmaku.md §3](bilibili/danmaku.md#3-轮询器与缓存全部间隔速查)）与本连接最近 10 分钟弹幕观众，按 UID 去重保留最近时间。成功响应的顶层 `roomId` 是名单所属的已连接房号（字符串，未连接为空串）。刷新期间房号改变返回 409，无候选且在线榜失败返回 503 | 409、503 |
| `GET /api/games/draw-guess/categories` | 无（仅管理身份） | 固定题库分类摘要 `[{id,label,count}]`（内置 9 类 × 100 词 = 900 词，不返回具体词条） | — |
| `GET /api/games/session` | 无（管理身份或 `games` 访问凭证） | 当前公开游戏状态（不含炸弹位置或未公布题词/词表；胜利后附临时 `winner:{role,uid,name}`）；始终读取最新完整结果，不等待比分合批 | — |
| `GET /api/games/host-state` | 无（仅管理身份，拒绝 `games` 访问凭证） | 你画我猜主持状态 `{sessionId,game,word,category,categoryIds,phase,round,totalRounds,choices}`。`sessionId` 对应公开场次。`choosing` 阶段 `word` 为空，`choices` 含本场分类内未用题词 | 403 |
| `GET /api/games/winner-profile` | 无（管理身份或 `games` 访问凭证） | 按当前 `winner` 临时查 B 站头像 `{avatarUrl,name}`（不入库，前端经 `GET /api/bilibili/avatar` 代取） | — |
| `POST /api/games/session` | `{game, mode, targetUid, targetName, viewerRoomId?}`（`game` 为 `number-bomb\|gomoku\|draw-guess`；画猜另支持 `totalRounds` 1–12 默认 5、`roundDurationSeconds` 15–300 默认 90、`categoryIds`）；或 `{action:"stop", sessionId}` / `{action:"restart", sessionId}`（仅数字炸弹、五子棋结算后可重开） | 创建（画猜先入 `choosing` 等待选词）、结束或原子重开会话；已有会话时普通开始返回 409。指定观众开局时传名单返回的 `viewerRoomId`，与当前房号不符返回 409，旧调用省略时跳过此检查。结束和重开必须传操作者看到的 `sessionId`。缺失、过期或当前无会话均返回 409，不修改游戏 | 400、409 |
| `POST /api/games/session/move` | 五子棋落子或数字炸弹选数 `{value,sessionId}`；画猜主持动作（仅管理身份）：`{value:{action:'choose-word',word,sessionId,round}}` 或 `{value:{action:'finish-round'\|'reveal-answer'\|'next-round',sessionId,round}}` | 两种棋盘操作都要携带点击时所见场次。画猜主持动作校验内层的场次和局次。缺少或过期返回 400，请刷新游戏状态后操作。选词进入 `drawing` 并启动本局倒计时；`next-round` 清画布入 `choosing` 并保留总分；`reveal-answer` 前不暴露答案 | 400 |
| `POST /api/games/session/draw` | `{action:'append',clientId,strokeId,color,width,points:[{x,y}],sessionId,round}`、`clear` 或 `undo`（固定颜色/笔宽、1–32 归一化坐标、≤ 160 笔与 6000 坐标；三类画布操作均须携带匹配的 `sessionId` 和 `round`） | 返回 `{revision}` 并广播 `game:draw`（撤销带回 `strokeId`，无笔画返回 400） | 400 |

游戏页的旧签名访问凭据会在鉴权时返回 401（包括 `/api/state`），由已加载的 bootstrap 确认失效后重载页面并取得新凭据。当前凭据仍不能免除 `sessionId` 检查：缺少或过期的落子请求返回 400，游戏不变；自建调用方必须携带当前快照的场次。凭据代次与旧页恢复见 [WS scope 契约](ws.md#21-overlay-scope-投影) 和 [前端通信](../frontend/comms.md)。

**内存会话与推送补充**：你画我猜为内存会话（题库位于 `src/games/draw-guess-words.js`，等价答案以 `|` 分隔），每局保留本局开始后最多 500 条弹幕，同一 UID 每局仅计分一次（第 1/2/3 位 10/7/5 分，其余 3 分）。`game:patch` 40 ms 比分合批、`game:draw` 与断线增量恢复协议见 [ws.md §3](ws.md#3-消息类型全集)。内部场景经 `getDisplaySession` 按版本选择公开字段，云菜单经 `getMenuState` 只读最小摘要；画笔追加仅复制当前修改笔画的坐标数组，未变笔画复用原状态。

## 独立转盘 API

`GET /api/wheel` 返回当前内存中的转盘配置、总份数、最近结果、活动抽取动画和服务端 `limits:{minEntries,maxEntries,maxLabelLength,minWeight,maxWeight,maxTotalWeight}`；`POST /api/wheel/config` 接受 `{entries:[{label,weight}]}`（2–12 个不重复内容、每项 1–100 份、总份数 ≤ 300）；`POST /api/wheel/spin` 按服务端权重抽取并广播 `wheel:update`。转盘服务独立于 `/api/games/session`，不参与小游戏单会话互斥；沿用 `{ok, data}` 统一响应格式，展示页访问凭证遵循 §0.0 限制。

管理页从 HTTP 回执与 `wheel:update` 读取 `runtimeId` 和 `revision`，据此合并重连读取与在途回执。停转后保存配置时，若归一化后的选项名称、顺序和份数均相同，服务直接返回当前状态，保留最近结果和版本号。配置实际变化时清空最近结果，推进版本并广播。开始和完成抽取也各推进一次版本。

## 投票与评分（类别 3）

归属模块：`src/games/interaction-session-service.js`；路由：`src/server/routes/interaction-routes.js`；装配：`src/server/game-runtime.js`。全部状态仅存于本地内存。

| 方法 / 路径 | 调用方 | 契约 |
| --- | --- | --- |
| `GET /api/interactions/session` | 管理端、`interactions` scope | `{ok:true,data:{runtimeId,revision,session}}`。投票的 `session.remainingMs` 为服务端按单调时钟计算的剩余毫秒，`session.serverNowMs` 为生成该快照的本机时间戳。管理页及浏览器源用本机墙钟与单调时钟的采样估算首包传输耗时，避免把向前校时算作传输延迟。后续推送只能缩短同场截止时间，带请求起止采样的 HTTP 快照可重新校准。空场 `session=null`，不启动收集 |
| `GET /api/interactions/host-state` | 管理端 | 公开外层结构附加 `ready`、`blockedReason`、`participants`（无 UID 或未公布总分） |
| `POST /api/interactions/session` | 管理端 | `{kind:'poll'\|'rating',title?,options?,durationSeconds?}`；`poll` 1–6 项（每项 1–10 字素），时长 1–3600 秒 |
| `POST /api/interactions/session/finish` | 管理端 | `{sessionId}`；立即退订并冻结结果，对同一已完成场次幂等 |
| `POST /api/interactions/session/clear` | 管理端 | `{sessionId}`；取消或关闭结果，推送带新 `revision` 的 `null` |

配置请求体上限 16 KiB、最坏公开快照 64 KiB、主题最多 60 字素（trim + NFC，共享 `public/js/shared/interaction-rules.js`，拒绝隐藏字符，保留完整 RGI emoji）。配置错误返回 400，未就绪/活动冲突/过期 `sessionId` 返回 409。类别 1 未结束时不可启动类别 3，类别 3 `collecting` 时不可开始/重开类别 1（`finished`/`interrupted` 不占跨类资格，本类结果须先 `clear`）。

`interactions` 访问凭证仅可 GET 本类公开 session，通用 `/api/state` 与 WS snapshot 仅投影本页外观设置（键与默认值见 [storage.md](storage.md) §7）；外观参数由管理端通过 `POST /api/settings` 更新，字段校验规则见 [§2 设置域](#2-设置域settings) 的“互动外观”条目。评分未结束时仅返回 `average: null`（主持人数由 `host-state` 提供），结束后才公开均分与人数；数字炸弹/五子棋结果附带可选 `restartBlocked` 供旧展示页禁用下一局。

## 到期同步的云端接口边界

设置页新增大航海到期账号后，不增加本地 HTTP 凭据路由。Electron main 经现有授权请求器调用远端 `/api/device/guard-expiry/account` 的 GET/PUT/DELETE；PUT 只在 main 登录完成后可附 Cookie。状态由[专用 preload 桥](../desktop/preload.md#大航海到期同步桥)安全投影，生命周期由[登录说明](../desktop/auth.md#16-可选的大航海到期账号)维护。

## 共享礼物图片

[gift-image-http.js](../../../src/server/gift-image-http.js) 提供 `GET/HEAD /overtime-gift-images/<basename>`，保留既有公开图片地址；只允许安全文件名、普通文件、最多 5 MiB 且后缀与位图签名匹配。命中缓存返回真实 MIME、Content-Length、CORS、nosniff 与一年 `immutable`；不读取账户或礼物账本。

GET 缺图时，正常授权的本地运行时可调用目录 `imageResources.ensureImage(path)` 等待已登记资源的共享下载。未知路径和请求查询参数不能指定下载来源；未授权运行时或 HEAD 不发起下载，未找到/下载失败返回 404 且 `no-store`。若来源唯一对应的 variant 新图下载失败但有有效旧图，302 到旧本地图片地址并设置 `no-store`，不把旧内容缓存在新图的 immutable URL 下。其他方法返回 405。登记、限流、失败冷却和磁盘复用由[礼物资源 owner](overtime.md#15-服务器全局礼物目录联动)维护。

## 共享字体资源

[font-assets.js](../../../src/server/font-assets.js) 在本地 HTTP 提供 `GET/HEAD /css/shared/display-fonts.css`、`GET/HEAD /font-library/<id>` 和 `GET/HEAD /font-library/status`。它们是公开、只读的非敏感资源，允许 CORS；不接受磁盘路径或外部 URL，不启动下载。CSS 只声明已可用的字体，旧字体 ID 缓存缺失立即 404，未知 ID 返回 404，非 GET/HEAD 返回 405。旧字体文件按真实格式返回 `font/ttf` 或 `font/woff2`，ETag 为已验证的 SHA-256。`?v=` 与摘要相符时允许一年私有缓存，其他成功响应每次复验。HEAD 只返回元数据，`If-None-Match` 命中返回 304。CSS、状态及错误响应使用 `no-store`。状态保持 `{status,completed,completedAt}`，无路径、账号或下载地址。

`GET /font-library/status` 可携带 `after` 查询参数，值为上次状态的 `status:completed:completedAt`（缺省完成数为 `0`、完成时间为空串）。该签名未变化时订阅本地资源状态，最多等待 30 秒后返回当前三个字段；签名已变化立即返回。状态变化、超时或连接关闭均释放本次订阅和计时器，不触发 CDN 请求。无 `after` 的 GET 和所有 HEAD 保持立即响应。

[resource-assets.js](../../../src/server/resource-assets.js) 保留资源清单中 `/fonts/...`、世界地图与三张旧航海旗帜的原 URL，通过本机公共缓存响应 GET/HEAD，设置真实 MIME、Content-Length、CORS 和 nosniff。经验证的摘要 URL 可私有缓存一年，普通 URL 每次使用 ETag 复验，错误响应使用 `no-store`。旗帜 URL 只兼容已有资源，当前样式使用导入 ZIP 的 `component-media` 地址，启动不再下载或更新这三张公共图片。字体 CSS 的 `?v=<SHA-256>` 选择指定内容。受管路径可以复用相同扩展名、摘要匹配的已发布对象，包括旧客户端留下的历史版本。不带摘要时读取该路径已就绪的当前版本。准备期间的 GET/HEAD 可在目标文件校验可用后返回，其他包继续准备。HTTP 请求共用本轮任务，不另查 CDN。资源仍不可用时返回 404，非 GET/HEAD 返回 405。共享完整字体与大图不进入安装包，两个固定标题裁剪字体随安装包提供；CDN 下载及进度见[桌面主进程](../desktop/main.md#共享字体初始化)，缓存见[存储](storage.md#公共资源缓存)。
