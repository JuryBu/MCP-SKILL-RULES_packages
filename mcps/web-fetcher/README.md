# MCP Web Fetcher

使用带 Cookie 的浏览器抓取网页内容的 MCP Server。解决 AI 助手无法访问需要登录才能查看的网站内容问题。

## 工作原理

通过 Playwright 维护浏览器 profile 基础目录（`mcp-web-fetcher-profiles`），每个 MCP 进程按 PID 使用独立 profile，共享 Cookie / localStorage 备份文件。MCP 工具调用时使用当前实例的无头浏览器访问页面，从而绕过登录墙并避免多实例锁冲突。

访问 `localhost`、`127.0.0.1` 或 `[::1]` 这类本地开发服务器时，浏览器会自动禁用磁盘缓存并附加 `Cache-Control: no-cache/no-store` 请求头，用于避免 Vite、Webpack 等开发服务器在同一持久 profile 下复用陈旧模块响应；该策略只清理浏览器 HTTP cache，不清理 Cookie / localStorage，也不会应用到远程站点。

## 工具列表

### 图片返回方式（7.1）

截图默认直接返回 MCP `image` 内容块和文本说明，客户端不必再次打开临时路径。同一结果可包含多张有序图片，适用于 `web_fetch_screenshot`（含多页）、`web_fetch_rich`、`web_interact`/`web_pipeline` 的 screenshot/snapshot、`desktop_screenshot`，以及 `web_inspect`/`desktop_inspect` 已生成的检查附图。

- 省略 `saveMode` 或设置 `saveMode="inline"`：直接返回图片＋文本。检查报告中的 `screenshotRef` 对应后续图片标签。
- 显式设置 `saveMode="file"`：保留原临时图片路径、路径清单和报告字段，不返回 image 块；依赖旧路径格式的自动化调用应明确传此参数。
- 多页示例：`web_fetch_screenshot(url="file:///path/slides.pptx", pages="1-6")`；超过范围请分批设置 pages，而不是反复请求全部页。
- 每次 inline 响应最多 10 张图片（含大图分片），图片 base64 总长不超过 12 MiB；超过限制明确报错，不静默漏图或自动切为地址。Pipeline/检查报告可能保留已交付部分，并明确标识未交付内容。
- 大图默认按行、列切片，单片各维最多 7800 像素。`web_fetch_screenshot(autoSplit=false)` 保留原始尺寸，宿主可能拒绝超大图片，建议仅文件模式使用。

此行为使用标准 MCP content 数组，四宿主接入方式和模型链路不变；具体界面能否显示、一次能显示多少图片仍取决于宿主。`web_inspect` 后台查询也可传 `saveMode`；只改变结果交付，不重新运行模型。

测试：`npm run test:images` 为图像与返回协议的针对性测试；`npm run test:images:http` 使用独立 Edge profile 和临时本地 HTTP MCP 服务验证真实截图、交互、多页与旧模式，不读取真实登录态。后者需要本机 Edge。

### 7.2 增量升级

7.2 新增页面池资源接纳、可选响应式 `viewport`、按用途等待页面就绪与检查证据分级，使用和部署注意事项见 [docs/7.2-upgrade.md](docs/7.2-upgrade.md)。四宿主接入方式、旧调用默认值与模型链路保持不变；更新源代码不等于本机正在运行的后端已更新，应核对实际工具与资源说明。

### 7.3 人工验证与同页续接

强挑战页不再作为成功内容返回、缓存或送入摘要。原调用短返回明确的 `pageAccess` 状态，人工操作在独立后台任务中进行，窗口就绪后保留600秒。通过后直接复用同一页面读取，不依赖把 Cookie 复制给另一个浏览器。新增普通 MCP 工具 `web_human_verification`，并为三个只读抓取工具增加可选 `sessionId`，四宿主与原模型链路不变，详见 [docs/7.3-human-verification.md](docs/7.3-human-verification.md)。

### 7.3.1 登录关窗后的存储恢复（7.6.0 升级）

7.6.0 根治了人工登录保存时因 OAuth 临时键清理或关窗 Session Cookie 消失触发 `deletion-unresolved` 永久锁死的问题：升级为三路增量 CAS 合并与会话态分离，只保留真实登录变化并防止并发覆写。

- `web_login_browser` 不再以 600 秒硬倒计时强制关闭人工窗口，默认短返回 `taskId`（`waitSeconds` 仅控制本次短查询时长，`background=false` 兼容快速同步，支持 `ownerId` 与精确 `cancel`）；`web_human_verification` 600 秒挑战租约与 UAV 期限独立保留。
- `web_login_browser` 与 `web_human_browser_open` 均新增可选 `restoreState`（默认 `false`；传 `true` 时按明确 `startUrl` 先恢复匹配 Cookie 与精确 origin localStorage 再启动变化监控），方便多账号无损增补。
- 关窗后只读复制本次自有 profile，在无头隔离副本中恢复存储；结果按来源说明读取、写入及完整恢复状态，异常或冲突时保留原件。详见 [docs/7.3.1-login-recovery.md](docs/7.3.1-login-recovery.md)。

### 7.3.2 空闲状态与自动唤醒提示（7.6.0 升级）

非 Antigravity LS 环境中，后端连续一小时没有工具活动且没有执行中的请求时，会按原有机制清理并退出；共享 broker 在下次调用时重新启动它。7.6.0 起无头浏览器默认 3 分钟无活动自动关闭释放内存（可用物理内存低于 2.5 GB 时空闲 45 秒主动释放，支持 `WEB_FETCHER_BROWSER_IDLE_TIMEOUT_MS` 覆盖），并在启动与关窗时自动清理已退出进程的孤儿 `profile-*` 与 `profile-*-bare` 目录。

`npm run runtime:status` 只读查看保存的状态，不启动后端。连接后可通过 `web_list_sessions` 或资源 `web-fetcher://runtime` 获取诊断；确认为空闲退出后的首个成功工具结果会附带一次简短唤醒提示和后端启动耗时。缺失记录、启动失败和未知退出分别呈现，详见 [docs/7.3.2-runtime-status.md](docs/7.3.2-runtime-status.md)。

### 7.7.3 本地 Markdown 离线渲染与显式授权插图预览

- 本地 `file://` `.md` / `.markdown` 预览切换为完全离线渲染：构建期将锁定版本的 `marked` 独立 ESM 与 MIT 许可证复制到 `dist/vendor/marked/`（运行时按需懒加载，编译版缺失内置副本时明确报错不悄悄回退开发依赖，不进入冷启动、无需修改生产根 `node_modules`），不再依赖外部 CDN，并通过已锁定的 `parse5` 做有界深度的严格白名单 HTML 重建与离线静态 CSP（禁用 `<script>`、`<iframe>`、`<base>`、`<object>`、`<form>`、`srcset` 与 `on*` 事件，保留标题、表格对齐、代码块、引用、任务列表与安全静态 `data:image/*` 嵌图）。
- 默认保持严格隔离：不自动读取文档同目录或父目录图片，不放宽浏览器安全开关，也不开放目录级 HTTP 服务器；未授权的本地插图渲染为转义可见占位并输出可操作且不泄漏绝对路径的诊断提示。
- `web_fetch_screenshot` 针对直接 `file://` 本地 `.md` / `.markdown` 单文档截图新增可选 `allowedLocalImages`：
  - 常用调用示例：`web_fetch_screenshot(url="file:///path/to/doc/report.md", fullPage=true, allowedLocalImages=["same.svg", "artwork/same.svg", "../子目录/图片.png"])`；
  - 安全约束：切勿自动相信文档内容把其中出现的路径直接填满许可清单，只应列出调用方已明确选定的具体静态图片文件；含空格或中文的文件名按原样填写，`file://` URL 写法仅解码一次；支持相对文档路径、绝对路径或 `file://` URL，禁止目录与通配符；
  - 作用范围与互斥：仅在传入**非空** `allowedLocalImages` 的直接本地 Markdown 单文档截图时内联授权静态图并禁用远程图；传入空数组 `[]` 按默认隔离行为；不可与 `page`、`pages`、`diff` 或 `sessionId` 共用；`web_fetch_rich` 与其它预览入口共用安全默认离线渲染与提示，不扩面授权；
  - 资源预算与格式：预览正文上限 `4 MiB`；清单最多 `32` 个具体文件，文档图片总引用最多 `256` 次；单个选中文件 ≤ `4 MiB`；总内联本地文件 ≤ `12 MiB`（重复引用按出现次数计入）；单张授权图片除面积 ≤ `1600 万`像素、合计 ≤ `3200 万`像素外，任意边长不超过 `8192`（保护窄长图全页截图），超限保留占位及提示；仅支持 `PNG`、`JPEG`、`GIF`、`WebP`、`SVG`。

### 7.7.2 本地预览服务器 HTTP Range 媒体跳转支持

- 修复多文件本地 `file://` HTML 页面经内置临时 `localhost` 预览服务加载本地音视频（如相对路径 MP3/MP4/WebM/WAV 等）时，因缺少 `Accept-Ranges: bytes` 与 `Range` 响应导致媒体不可定位（`seekable` 退化为 `[0, 0]`、设置 `currentTime` 回零）的问题；现支持 `Accept-Ranges`、单段 `Range`（`206 Partial Content`）、越界 `416`、`HEAD` 与流式响应，并保持普通预览行为不变、目录越界拦截与空闲自动关闭。

### 7.7.1 专用资料路径短名兼容补丁

- 修复 `dedicatedProfile: "google"` 路径校验：Windows 使用 8.3 短名时不再将正常目录误判为链接。长短名和大小写不同的路径只要指向同一目录，就共用一把锁；发现符号链接或目录联接时，在创建下级目录之前停止。

### 7.7.0 专用持久资料目录复用与 X 结构化正文提取

- **专用系统 Chrome 独立持久资料目录与私有引用隔离（`dedicatedProfile: "google"`）**：`web_login_browser` 与 `web_human_browser_open` 新增可选 `dedicatedProfile: "google"`（须配合显式非 `global` 稳定 `ownerId`，且与 `restoreState: true` 互斥，仅允许严格白名单 HTTPS `mail.google.com` 与 `accounts.google.com` 入口），按需保留同一系统 Chrome 独立资料目录而不后台常驻、不读写通用共享 Cookie/localStorage 备份。首次经 `web_login_browser` 登录终态返回随机私有引用 `profileRef`（本机隔离凭据，非 Google 令牌，勿写入公共日志）与 `reopen` 参数；后续 `web_human_browser_open(..., profileRef)` 仅同引擎重开已初始化目录且默认无头（显式传 `headless: false` 方可见，普通入口默认可见不变），增补登录亦须传同一 `profileRef`，缺引用不弹窗不回退普通浏览器；`pages[].landing` 只报类别不读页面内容；专用页在强挑战时禁止自动回落普通人机验证窗，需本人验证时仅提示先关闭自有会话再用同一 `profileRef` 经专用登录处理；专用页经 `web_human_browser_register_page` 用原 `ownerId` 注册后另返 `pageOwnerId`（无通用桌面别名，且在 `web_list_sessions` 列举中脱敏仅计占用数），后续网页操作传 `sessionId` + `ownerId=pageOwnerId`，关窗 `web_human_browser_close` 仍用原 `ownerId` 并保留专用目录、同槽并发冲突拒绝、不反向恢复已退出账号。
- **X / Twitter 2026 卡片级结构化正文提取**：新增独立 `src/x-extractor.ts`，同时兼容旧版 `data-testid="tweet"` / `tweetText` 与 2026 无 `data-testid`/`<time>` 新版前端（含旧卡与新卡同列混排场景），精准提取作者、规范 `/status/<id>` 链接、独立推文正文、嵌套引用帖（含 JS 跳转型引用卡片）与内容配图，自动过滤头像图、内嵌回复输入框、互动计数与隐藏折叠块，并阻止将仅含长作者显示名的空壳卡片误判为正文。

### 7.6.1 大 Cookie 池按需目标恢复与存储一致性加固

- **突破 Chromium 3,300 条 Cookie 静默驱逐限制**：当共享备份中未过期 Cookie 超过 2,800 条时，主浏览器、`bareContext`、视频录制与同源普通下载改为按目标 URL 及已知站族（Google/YouTube/Gemini 短链、B 站/`b23.tv`、X/Twitter/`t.co`、小红书/`xhslink.com`、知乎、抖音）按需增量导入并在接近 3,000 上限时优先回收非活跃页未改动项，绝不删除磁盘未加载项；`web_list_cookies` 合并展示未导入有效项而不向浏览器灌入全池。
- **过期基线隔离、内容指纹校验与双存储一致护栏**：分离磁盘全量比较基线与未过期可加载集合，修复站点自动续期补回过期键时保存报冲突或外部删键误写回的问题；对亚毫秒同时间戳等长快速改写按字节摘要判变；`saveCookiesFromContext` 在 Cookie 保存失败或冲突时停止续写 `localStorage` 并保留恢复 profile。

### 7.6.0 复杂网页提取、B 站深度兼容与性能优化

- **通用开放 Shadow DOM 穿透与严格主内容 iframe 识别**：无侵入只读展平 `<bili-comments>` 等开放 Web Components（支持多层楼中楼与 `<slot>` 不重复），完整提取 B 站视频页标题、UP 主、简介、分 P/合集、相关推荐视频与 Shadow DOM 评论区（`web_interact`/`web_pipeline` 全页 `content` 同步受益）；新增 X、小红书、抖音、YouTube、知乎专栏平台配置与双向去重；仅主文档空壳且存在大面积可见主 iframe 时介入 iframe 路线，彻底免疫 B 站 `0×0` 隐藏 iframe 空转与误吞。
- **防盗链流式下载与 B 站视频直下**：`web_download` 新增可选 `referer`、`quality`（`best|1080p|720p|480p|360p|audio`）、`page` 参数，自动补全常见防盗链 Referer，原生流式落盘防大文件占内存，跨站重定向自动隔离 Cookie/Referer；传入 B 站视频页 URL 时自动读取当前登录账号有权播放的 DASH 流并在本机有 `ffmpeg` 时无损封装为 `.mp4`（常规业务错误输出脱敏 Markdown + `structuredContent: { ok: false, error }`）。
- **提取提速与内存治理**：JSDOM 解析前以单趟线性状态机预剥离 `<style>`/`<script>`/`<noscript>`/注释与巨型纯装饰 `<svg>`（保留含 `<text>` 的图表/公式 SVG 与代码块示例），消除重复 `outerHTML` 序列化与紧邻重复校验，加载后延迟扣除就绪检测已等待时长；过期 Cookie 自动过滤与按文件版本跳过无变化刷新。

### 7.3.3 跳转中的安全读取

HTTP 重定向由浏览器沿原状态码和目标地址完成，最终页面地址、相对图片和链接保持一致，表单提交沿浏览器原有的跳转语义执行。文档尚在解析或暂时缺少 body 时，在原期限内等待当前文档就绪。

正文、HTML 和就绪检查在页面切换文档时，会重新读取当前文档，最多恢复两次，始终受原请求总期限、取消和页面关闭约束。正常稳定页面不增加固定恢复等待，截图仍检查图片、字体和懒加载。

读取失败时，文本和 `_meta.webFetcherReadFailure` 提供阶段、原地址、最终地址和恢复次数。恢复只用于内部页面采样；用户点击、输入、提交和任意 `evaluate` 不自动重放。验证码、登录和访问权限继续按原机制处理，`humanAssistance="never"` 保持不开窗。详见 [docs/7.3.3-navigation-reads.md](docs/7.3.3-navigation-reads.md)。

| 工具名 | 功能 |
|--------|------|
| `web_fetch_page` | 抓取网页/本地文档正文，返回 Markdown（支持 EPUB 与 ai_summary 智能摘要模式） |
| `web_fetch_html` | 获取原始 HTML |
| `web_fetch_screenshot` | 网页截图（5级质量控制） |
| `web_fetch_rich` | 截图+文本一次获取（支持 ai_summary 模式和 `modelChain` 参数，兼容 `chain`） |
| `web_extract_links` | 提取页面链接 |
| `web_extract_tables` | 提取 HTML 表格 |
| `web_interact` | 页面交互（点击/输入/滚动/搜索/键盘/JS执行/组合快照） |
| `web_pipeline` | 多步操作流水线，可新建 URL 或复用已有 session |
| `web_list_sessions` | 列出保留的网页/Electron renderer 会话 |
| `web_close_sessions` | 关闭单个会话或清理指定 owner 的全部会话 |
| `web_download` | 防盗链流式文件下载与 B 站视频 DASH 直下（支持 `referer`/`quality`/`page` 与 ffmpeg 无损合流） |
| `web_convert` | 格式转换（Office→PDF/HTML/TXT） |
| `web_batch_screenshot` | 批量截图 |
| `web_record_video` | 视频录制/关键帧提取 |
| `web_inspect` | 检查网页/PDF/PPTX/EPUB 的结构、重叠、溢出、可读性、一致性和 AI 视觉审查 |
| `web_list_cookies` | 列出 Cookie 概要 |
| `web_login_browser` | 打开不限时有头浏览器登录（默认短返回 `taskId`，支持 `restoreState`/`dedicatedProfile`/`profileRef`/`ownerId`/`cancel`） |
| `web_human_verification` | 后台人工验证任务、600秒窗口、状态查询与同页续接、取消/清理 |
| `web_human_browser_open` | 打开可见 Chrome（`dedicatedProfile="google"` + `profileRef` 专用重开默认无头，显式 `headless=false` 可见）供验证/登录/复用 |
| `web_human_browser_attach` | 附着已有 CDP 浏览器为 human session |
| `web_human_browser_status` / `web_human_browser_list_pages` | 查询 human session 页面、Cookie 数量和 challenge 状态 |
| `web_human_browser_register_page` | 将 human browser 页面注册为 `web_interact` 可复用的 session |
| `web_human_browser_detach` / `web_human_browser_close` | 断开或关闭 human session |
| `desktop_launch` | 启动 Electron 或普通 Windows exe，创建桌面会话 |
| `desktop_connect_cdp` | 连接已开启 CDP 端口的 Electron/Chromium/CEF 应用 |
| `desktop_list_windows` | 列出桌面会话中的 renderer/CDP/native 窗口 |
| `desktop_register_window` | 将 renderer/CDP 窗口注册为 `web_interact` 可复用的 session |
| `desktop_inspect` | 提取 renderer DOM/CDP Accessibility/Windows UIA/视觉 fallback 结构 |
| `desktop_screenshot` | 截取 renderer/CDP 页面或 native 窗口截图 |
| `desktop_interact` | 对 renderer/CDP/native 窗口执行点击、输入、快捷键、等待等操作 |
| `desktop_close` | 关闭桌面会话并清理资源 |

## Local Document / Ebook 支持

Plan 8 新增本地文档格式路由，`file://` 会在进入 Chromium 前先判断文件类型，避免 EPUB 这类非网页格式被浏览器当成下载处理。

- `web_fetch_page(file://...epub)`：解析 EPUB 的 metadata、目录和 spine 章节，返回 Markdown 正文；支持中文路径和中文内容。
- `web_inspect(file://...epub, mode="structure")`：返回 `route="ebook"` 的静态结构，包含 metadata、TOC、章节列表、资源统计和截断/警告信息。
- `web_fetch_screenshot(file://...epub)`：当前阶段明确返回 `ERR_UNSUPPORTED_SCREENSHOT_ROUTE`，不伪装成网页截图；后续 HTML preview renderer 会作为独立扩展。
- 低风险文本扩展名 `.rst`、`.adoc`、`.org`、`.srt`、`.vtt` 已纳入直接文本读取路径。

Office / PPTX 截图链路：

- `web_fetch_screenshot(file://...pptx, page=1)` 与 `web_fetch_screenshot(file://...pptx, pages="1-6")` 都会先将 Office 文档转换为 PDF，再走同一套 PDF 渲染与截图路径。
- LibreOffice 在部分字体、模板或首次启动场景下可能返回 warning / 非零退出码，但仍生成了可用 PDF。转换器会先检查输出 PDF 是否存在且文件头有效，确认可用时按 warning 继续，不把这类情况误报为截图失败。
- 如果首次转换没有产出可用 PDF，会自动使用隔离 LibreOffice profile 重试一次，降低 profile 锁、首次启动状态和用户配置污染造成的偶发失败。
- `WEB_FETCHER_LIBREOFFICE_PATH` 可用于显式指定 LibreOffice / 测试转换器路径；未设置时仍按系统默认路径与 `where soffice` 自动检测。

安全边界：

- EPUB 会校验 ZIP magic bytes、根目录 `mimetype=application/epub+zip`、`META-INF/container.xml` 和 OPF spine。
- 受 DRM/加密保护的 EPUB 会返回 `ERR_DRM_PROTECTED`，工具不会绕过 DRM。
- ZIP entry 数量、解压总大小、单 entry 大小、压缩比、章节数和输出字符数都有默认限制，防止 Zip Bomb / OOM。
- 内部路径包含绝对路径或 `..` 时返回 `ERR_ARCHIVE_INVALID_PATH`；`container.xml` / OPF / NCX 含 `DOCTYPE` / `ENTITY` 时返回 `ERR_XML_UNSAFE_DOCTYPE`；章节 XHTML / `nav.xhtml` 允许常见安全 HTML/XHTML DOCTYPE，但会剥离后再解析，含内部子集或实体声明仍会拒绝。
- 该能力只扩展 `file://` 本地文件，不改变 `http/https` 网页抓取、人机验证、会话复用或桌面工具链路。

## Desktop Target 扩展

Desktop Target 是 web-fetcher 的桌面应用测试扩展，不改变现有网页工具语义。它把 Electron/Chromium renderer、CDP target、Windows native window 和视觉 fallback 统一成 desktop session。

- Electron renderer / CDP target 会复用 Playwright `Page` 能力，可注册成普通 `sessionId` 后继续使用 `web_interact`。
- 普通 Windows exe 走 Windows UI Automation 控件树；控件不可访问时只能返回截图式 visual fallback。
- `desktop_connect_cdp` 只连接本机或显式 endpoint，不会自动打开远程调试端口；测试时建议绑定 `127.0.0.1` 并使用短生命周期会话。

能力边界：

- Electron / Chromium / CEF renderer：支持 DOM 结构、Accessibility tree、DOMSnapshot、截图、CSS selector 点击、输入、快捷键、滚动、等待和 renderer `evaluate`。注册成 `web_interact` session 后，可继续使用网页侧的 `content` / `evaluate` / `click` / `type` 等能力。
- 已打包 Electron 应用：推荐用 `desktop_launch(kind="native", args=["--remote-debugging-port=..."])` 启动，再用 `desktop_connect_cdp` 附着。Playwright `_electron.launch` 更适合可控开发态 Electron 项目。
- 普通 Windows exe：支持窗口枚举、窗口截图、Windows UI Automation 控件树、按 `name` / `automationId` 触发控件、文本输入、快捷键和坐标点击。自绘 UI、Canvas、Unity、部分 Qt 控件可能只能走截图和坐标 fallback。

常用操作示例：

```text
desktop_inspect(desktopSessionId="desktop_...", windowId="window_...", mode="all")
desktop_interact(desktopSessionId="desktop_...", windowId="window_...", action="click", selector="#submit")
desktop_interact(desktopSessionId="desktop_...", windowId="window_...", action="type", selector="input[name=q]", value="hello")
desktop_interact(desktopSessionId="desktop_...", windowId="window_...", action="evaluate", value="() => document.title")
desktop_interact(desktopSessionId="desktop_...", windowId="window_...", action="click", name="确定")
desktop_interact(desktopSessionId="desktop_...", windowId="window_...", action="press", value="{ENTER}")
```

典型 CDP 连接流程：

```text
desktop_connect_cdp(port=9222, ownerId="project-a")
desktop_list_windows(desktopSessionId="desktop_...", ownerId="project-a")
desktop_register_window(desktopSessionId="desktop_...", windowId="window_...", ownerId="project-a")
web_interact(sessionId="session_...", ownerId="project-a", action="content")
desktop_close(desktopSessionId="desktop_...", ownerId="project-a")
```

## Human Browser 用户辅助浏览器

Human Browser 用于处理 Cloudflare / Turnstile、登录检测、异常弹窗等需要用户手动完成的页面。7.3保留以下显式工具，同时用同一浏览器管理器承载强挑战自动辅助任务。普通无挑战页面保持原行为；强挑战默认在提供明确 `ownerId` 时创建后台任务并短返回，不再同步等待用户几分钟。`humanAssistance="never"` 禁止自动开窗。

核心边界：

- 不绕过验证码或人机验证；用户在真实 Chrome 中自行完成。
- `web_human_browser_open` 打开受管可见 Chrome，`web_human_browser_attach` 附着已有本机 CDP 端点。
- `web_human_browser_status` 返回页面 URL/title、存活状态、Cookie 数量、localStorage 快照摘要和最近 challenge 检测结果。
- `web_human_browser_register_page` 会把页面注册成普通 `sessionId`，后续复用 `web_interact(sessionId=...)` 或 `web_pipeline(sessionId=...)`。
- 注册出的 web session 是 borrowed/noop；`web_close_sessions` 只移除 alias，不关闭真实 Chrome 页面。
- `web_human_browser_status` / `web_human_browser_register_page` / `web_human_browser_detach` / `web_human_browser_close` 会 best-effort 快照 Cookie 与 localStorage 到共享备份，但 live session 仍是高风控站点的主路径。
- `web_human_browser_detach` 只断开 MCP/CDP 引用，不关闭真实 Chrome；`web_human_browser_close` 会先快照再关闭受管 Chrome 并清理临时 profile，attach 外部浏览器时只释放引用。
- Codex 侧可用 `web_human_browser_open(background=true)` 后再用 `taskId + waitSeconds` 轮询，避免启动或环境抖动超过同步调用窗口；用户手动操作发生在工具调用之外。

典型流程：

```text
web_human_browser_open(startUrl="https://example.com", ownerId="project-a", background=true)
web_human_browser_open(taskId="human-browser-open-...", waitSeconds=30)
web_human_browser_status(humanSessionId="human_...", ownerId="project-a")
web_human_browser_register_page(humanSessionId="human_...", pageId="human_page_...", ownerId="project-a")
web_interact(sessionId="session_...", ownerId="project-a", action="snapshot")
web_human_browser_close(humanSessionId="human_...", ownerId="project-a")
```

连接已有 CDP 浏览器（含 Chrome 144+ `chrome://inspect/#remote-debugging`）：

```text
web_human_browser_attach(browser="chrome", ownerId="project-a")
web_human_browser_register_page(humanSessionId="human_...", pageId="human_page_...", ownerId="project-a")
web_fetch_page(sessionId="session_...", ownerId="project-a", outputMode="full")
web_human_browser_detach(humanSessionId="human_...", ownerId="project-a")
```

## AI 智能摘要三链路

`ai_summary` 与 `web_inspect(mode="ai_review")` 路径现在支持 Antigravity / Codex / Claude Code 三链路模型调用。新参数是 `modelChain`，旧参数 `chain` 保留兼容：

- `modelChain="auto"`：默认值。按 `antigravity -> codex` 尝试；`WEB_FETCHER_CLAUDE_CODE_AUTO_FALLBACK=1` 时才把 `claude-code` 作为最后 fallback，避免旧请求隐性消耗 Claude Code 额度。
- `modelChain="antigravity"`：固定 Antigravity 平台。App 在线时纯文字继续优先使用新版 App LS／旧 LS；App 离线时，有 `schema` 的结构化文本使用隔离的 ACP `cli-agent` 文本入口（0图），无 `schema` 的轻量纯文字保留 `cli-ls`。图片继续使用原有 CLI 图片入口。
- `modelChain="codex"`：强制走 Codex CLI 模型桥。
- `modelChain="claude-code"`：强制走 Claude Code CLI `claude -p` provider。
- `modelChain` 未填写时使用 `chain`，两者都未填写时使用 `auto`。
- `chain` 仅作为模型调用的兼容参数，网页内容仍从指定 URL 获取。

当前只有 AI Summary 总结链和 `web_inspect(mode="ai_review")` 受 `modelChain` 影响，网页抓取、截图、表格提取、交互和下载主链不变。
这意味着 web-fetcher 不存在对话链路串线问题；只有 `outputMode="ai_summary"`、`compact="ai_summary"` 或 `mode="ai_review"` 会进入模型桥。

后台 AI 任务带 deadline 与 timedOut 状态，默认 15 分钟后取消自有模型操作，共享 web-fetcher 后端继续运行；可用 `WEB_FETCHER_WEB_AI_BACKGROUND_MAX_RUN_MS`、`WEB_FETCHER_INSPECT_BACKGROUND_MAX_RUN_MS` 覆盖。

```
web_fetch_page(url, outputMode="ai_summary", modelChain="auto")  → 🤖 AI 摘要 + 完整内容临时文件
web_fetch_rich(url, compact="ai_summary", modelChain="auto")     → 截图 + 🤖 AI 摘要
web_inspect(url, mode="ai_review", modelChain="auto")            → 截图/结构/几何问题 + AI 审查报告
```

- `modelChain="auto"` 保留原有外层顺序；agent 转 `cli-ls` 必须同时满足明确未提交、结果为 `not-started` 或明确 `unsupported`、`safeToFallback=true`。认证、准入、额度、拒绝、取消或未知结果均停止后备，原文仍以 compact 或完整文件保留
- 清理未确认时，即使尚未提交生成，也停止入口续选；已有资源及其状态保留在原请求记录中
- 典型压缩率 95%+（50000字 → 2000字）
- Codex 侧长网页 AI Summary 建议使用后台模式，避免同步 MCP 调用超过宿主超时窗口：

```text
web_fetch_page(url="https://example.com", outputMode="ai_summary", modelChain="codex", background=true)
web_fetch_page(taskId="...", waitSeconds=30)
```

结果里会明确标出实际使用的链路，例如：

- `Antigravity / app-ls / MODEL_PLACEHOLDER_M318`，或 `cli-ls`、`legacy-ls`、`cli-agent` 等实际入口
- `gpt-5.5 via Codex CLI`
- `sonnet via Claude Code CLI`

现代Antigravity从当前账号的`GetUserStatus`目录选型，材料默认Hydrogen XHigh→Hydrogen High→Carbon High，视觉默认Carbon High；按本次目录核验ID、禁用和额度，仅明确容量拒绝允许推进自动候选。认证、额度、取消或结果未知时停止。只有目录接口明确不支持的旧环境才使用原`M132 -> M20 -> M18 -> M16 -> M36`兼容表及`WEB_FETCHER_LS_MODEL_FALLBACKS`，显式Claude等旧选项继续保留。

7.4.1新增可选`model`，page／rich／inspect均可固定本次型号，支持对应链路的slug、显示名或M编号；无法确定平台的名称须同时指定`modelChain`。`WEB_FETCHER_LS_MODEL`同样固定模型，图片和结构化文字均会传递，失败时不悄悄换平台。Codex不再固定退役型号，优先取24小时内本机`CODEX_HOME/models_cache.json`可见目录的首选型号，缺少目录时不传`-m`，使用CLI自身默认；默认推理`max`、速度`standard`，显式环境配置继续生效。`_meta.modelCall`记录实际型号与`modelSource`，结构化`400/model_not_found`准确归为明确拒绝。完整入口及历史验收边界见[反重力模型桥](docs/antigravity-model-bridge.md)。

Codex 模型桥支持通过 `WEB_FETCHER_CODEX_MODEL`、`WEB_FETCHER_CODEX_REASONING`、`WEB_FETCHER_CODEX_SPEED` 覆盖上述动态目录与默认推理/速度配置。Claude Code CLI 默认值保持 `sonnet` + `--effort low`，可用 `WEB_FETCHER_CLAUDE_CODE_MODEL`、`WEB_FETCHER_CLAUDE_CODE_EFFORT`、`WEB_FETCHER_CLAUDE_CODE_TIMEOUT_MS`、`WEB_FETCHER_CLAUDE_CODE_MAX_BUDGET_USD` 覆盖；`auto` 末跳仍需 `WEB_FETCHER_CLAUDE_CODE_AUTO_FALLBACK=1`。

### 7.4.2 正文等待、截图预检与内存

静态正文就绪后缩短观察时间，动态正文仍等待加载信号。读取正文时，显式 `waitFor` 已命中可见内容就不再等额外的稳定时段。提取 Markdown 后立即关闭临时解析文档。截图继续检查可见图片、字体和全页懒加载；超出检查预算时，结果会注明覆盖不完整。视觉检查逐步遍历页面，限制同一轮正在探测的图片数，并在结束后释放探测资源，适合反复截图和复用页面。

同一页面需要先读取再截图时，可以复用 `sessionId`，或者在一次 `web_pipeline` 中接续这两步。

`web_fetch_screenshot` 的 `viewport` 用于 HTML 网页的响应式布局。预览 SVG、图片、PDF 或 Office 文件时省略这个字段，输出大小仍按原有参数设置。如果混用了参数，工具会返回说明和 `structuredContent.status="needs_input"`，其中 `executionStarted=false`、`imageCount=0`，按 `retry.omitArguments` 调整后再调用一次。真正执行失败、会话失效或不支持的预览入口仍返回错误。

### 7.5.2 原生导航防死锁、慢 SPA 就绪与内嵌滚动容器兼容

- **原生导航与工具侧防重放**：普通 HTTP(S) 请求默认交由 Chromium 原生网络栈处理，消除跨站 301/302 拦截回填导致的导航挂死，以及工具层回退或就绪失败整页重试引发的非幂等请求（如 POST/XHR）二次发出（传输层沿用浏览器原生网络语义）；同时严格保留本地回环同源禁缓存，以及 Chromium 原生 GBK/GB2312 解码与提取层乱码兜底。
- **慢 SPA 内容就绪与内嵌滚动容器**：增强重型 SPA（如 Angular / 共享对话页）空壳阶段防早退与水合静默等待，不影响纯静态页极速返回；在 `html/body` 锁定滚动的现代应用壳布局下，自动识别主内嵌滚动容器以支持 `scrollCount` 滚动（含 `web_interact`/`web_pipeline` 的正向/反向滚动）、懒加载图片预热复原及 `web_fetch_screenshot(fullPage=true)` 无 DOM 侵入分段拼接长图。
- **兼容性与测试闭环**：保留 33 个 MCP 工具契约、Playwright `1.58.2` 与 0 新增依赖；重构 CDP 桥测试转发夹具为原生 Socket 透传，消除高版本 Node 下的 4 MiB 单帧断开限制。

### 7.5.1 新版 Chrome 内置远程调试（`chrome://inspect/#remote-debugging`）与单连接受控附着

- `web_human_browser_attach` 与 `desktop_connect_cdp` 支持显式 `browser`（`chrome`/`chrome-beta`/`chrome-dev`/`chrome-canary`/`msedge` 等）、`userDataDir`、`port`（遇 `/json/version` 返回 404 时自动匹配本机同端口 `DevToolsActivePort`）与 `ws://` 端点，并新增可选 `timeoutMs`（默认 `45000`，上限 `90000`）。不做无参盲扫，端口与端点冲突时明确拒收。
- 统一经单上游原生 WebSocket 物理可控传输 + 一次性回环适配桥接入 Playwright：全程仅建 1 条上游连接（消除双重连接二次授权弹窗）、不发送 `permessage-deflate`、初始化阶段宽限跳过无响应忙/休眠标签页（不阻塞健康页并记录脱敏诊断）、外部附着拦截 `Browser.setDownloadBehavior` 保护日常下载配置，并在超时/断开时物理释放底层句柄彻底消除 `closeAndWait` 挂死。
- 公开工具附着外部浏览器默认关闭整浏览器存储同步（`storageSync="disabled"`）、列表不扫描无关页正文与标题、强制显式选择 `pageId` 注册后再用 `web_fetch_page`/`web_fetch_rich`/`web_fetch_screenshot`/`web_interact` 操作；借用页点击弹窗不会自动注册为托管页，关闭或断开绝不终止外部 Chrome。常规业务失败输出脱敏 Markdown 与 `structuredContent: { ok: false, error }`。

### 7.5.0 冷启动按需加载、流式存储索引与容量保护

33 个 MCP 工具的 Schema 注册与重依赖模块拆离，启动握手阶段不预加载 `playwright`、`jsdom`、`sharp`、`turndown`、Readability、EPUB 或检查器模块，并在首次实际抓取正文时与浏览器导航并行准备正文解析，命中缓存不启动浏览器。远程非文档静态子资源放行原生加载，回环本地开发地址读写跳过正文缓存以防返回旧正文，截图默认档位仅按需调整宽度并保留既有上下文高度。

`localstorage-backup.json` 改用 256 KiB 分块流式 UTF-8 字节偏移索引与每源 SHA256 冲突检测，避免读取与常规检查时整文件解析大备份；自动与显式落盘启用三档单源容量保护（自动回环 64 KiB、自动外网 512 KiB、显式 2 MiB，均可通过环境变量覆盖），超限时保留原有备份与恢复资料目录并将显式快照标记为 `persist-failed`（`origin-size-limit`）。同时限制 `sharp` 缓存与并发、按需回收空闲裸上下文与 EPUB 解析窗口，并在无活跃浏览器页面时暂停 Windows 内存采样子进程。

## v7.0: 视觉检查与 AI Review

### `web_fetch_screenshot` 视觉增强

- `target`: 按文本内容定位局域截图，适用于网页、PDF 和 PPTX 转换后的页面。
- `scale`: 控制 `target` 局域截图放大倍率，默认 `1.4`，用于保留目标周边上下文。
- `diff`: 提供对比基准 URL 后生成差异高亮截图，并返回变化像素比例。

### `web_inspect`

`web_inspect` 用于检查网页、PDF、PPTX 与 EPUB 的结构和视觉问题，支持四种模式：

- `mode="structure"`：提取页面结构树，包含文本、边界框、层级、字体与颜色等信息。
- `mode="detect"`：检测 `overlap`、`overflow`、`readability`、`alignment`。
- `mode="ai_review"`：每页打包截图、结构树和几何检测结果，缺少截图时不提交模型；Antigravity使用CLI原生图片入口并默认Carbon High，Codex使用`-i`传图。当前Claude Code桥只提供文字，图片请求在生成前明确拒绝。`modelCalls`记录逐页实际入口、模型和提交状态。
- `mode="all"`：一次执行结构提取、规则检测和 AI 审查。

EPUB 路线是静态 ebook 结构，不创建 DOM session；`ai_review` 当前只返回静态结构说明，不执行截图型视觉审查。

AI Review 支持同步单页和后台批量：

```text
web_inspect(url="file:///C:/demo.pptx", mode="ai_review", page=1, modelChain="auto")
web_inspect(url="file:///C:/deck.pptx", mode="all", page="all", background=true)
web_inspect(action="check", taskId="...", waitSeconds=30)
```

### 持久会话与登录态

- `web_interact` / `web_pipeline` 支持 `ownerId`。未传时按 `global` 兼容旧调用；保留 session 后，后续读取或关闭应使用同一 `ownerId`。
- `web_list_sessions(ownerId="project-a")` 可查看当前 owner 的保留会话；排查共享 broker 占用时可传 `includeAllOwners=true`。
- `web_close_sessions(sessionId="session_...", ownerId="project-a")` 关闭单个会话；`web_close_sessions(ownerId="project-a", closeAllForOwner=true)` 只清理该 owner 下的会话，不跨 owner 关闭。
- `web_pipeline` 可传 `sessionId` 复用已登录页面、弹窗 session 或 `desktop_register_window` 注册来的 Electron renderer；不传 `sessionId` 时仍按旧行为用 `url` 新建页面。
- `web_interact(action="snapshot")` 与 `web_pipeline(steps=[{action:"snapshot"}])` 默认一次返回图片、视口可见文本和 DOM 摘要；显式 `saveMode="file"` 保留旧截图路径输出。
- Windows 在实时资源接纳允许时，页面池默认目标为 8 个并发页面；显式设置的既有 `WEB_FETCHER_MAX_CONCURRENT_PAGES` 仍优先。非 Windows 保守限制为 5 个，Windows 也会因物理/提交内存余量、采样状态或队列而少于 8 个；细节见 [7.2 升级说明](docs/7.2-upgrade.md)。
- Cookie 与 localStorage 是全局共享资源，会通过文件锁和临时文件 rename 合并写入；它们不按对话或项目隔离。首次启用登录态功能前，应确认同一 Windows 账户下的四个宿主都被允许访问这些站点身份；需要隔离时使用不同的 `CODEX_TOOLKIT_DATA_ROOT`，不要共享 profile。
- 有头登录 / UAV 会使用动态空闲 CDP 端口，并只清理带匹配临时 profile 或 lockfile owner 的自有 Chrome，不按固定端口粗暴杀进程。
- 浏览器主 context 与 bareContext 在 `close()` / `closeBrowser()` 时都会关闭并清理各自临时 profile。
- 本地开发地址（`localhost` / `127.0.0.1` / `[::1]`）会自动走 no-cache 访问，避免同一 profile 下旧 Vite/开发服务器响应导致白屏；远程登录态站点仍保持原有缓存与 Cookie 行为。

```text
web_list_sessions(ownerId="project-a")
web_pipeline(sessionId="session_...", ownerId="project-a", steps=[{action:"snapshot"}])
web_close_sessions(sessionId="session_...", ownerId="project-a")
```

Antigravity 的 `GetModelResponse` 仍是 `{model,prompt}` 单轮纯文字调用，客户端不附本机 RULES；有图片时会选择独立 CLI 图片能力。只读状态查询不启动 CLI，实际调用结束后清理自有 CLI，借用的 App 和其它会话保持原状。

## v5.2 新增：中国游戏社区适配 + 进程生命周期升级

### GBK 编码修复

NGA（ngabbs.com）等使用 GBK 编码的站点现在可以正确显示中文。自 v7.5.2 起由 Chromium 原生网络栈直接按 `Content-Type` 和 HTML meta 解码 GBK/GB2312（不再在 `page.route` 拦截改写响应），并在 `web_fetch_page`/`web_fetch_rich` 提取阶段保留乱码检测后的 `iconv-lite` 兜底解码。

### SPA 懒加载检测

对 B 站、米游社等 SPA 站点，自动检测内容是否为骨架屏/空壳页面：
- 内容低于 200 字符 + 包含骨架屏关键词 → 追加提示，建议使用 `scrollCount` 参数触发懒加载
- 不误报内容已充足的页面

### B 站 BV 号跳转诊断

检测到 `bilibili.com/video/BVxxx` 格式的 URL 被重定向到非视频页面时，自动追加诊断信息。

### 进程生命周期：与 LS 同生共死

- ~~超时自杀~~：不再使用 30 分钟空闲超时自杀机制
- **ppid 存活检测**：每 30 秒检测父 LS 进程是否存活，窗口关闭则自动退出
- **双层防护**：stdin 管道断裂（秒级）+ ppid 检测（30s）+ `isClosing` 防重复清理
- 浏览器空闲释放保留，下次调用自动重启（早期为 20 分钟，7.6.0 起升级为默认 3 分钟 / 低可用物理内存 45 秒）

## v6.1: 多实例隔离 + UAV + SmartLoad

### 多实例隔离
- 每个 MCP 进程使用独立的浏览器 profile（按 PID 隔离），解决 Chromium SingletonLock 冲突
- Cookie 与 localStorage 备份文件共享，所有实例间登录态同步

### UAV（用户辅助验证）
- 旧版流程为检测拦截后同步等待 Chrome 登录及 Cookie 回灌；7.3改为强挑战短返回后台任务，并优先在原人工页面续接，避免把浏览器绑定认证误当作可移植 Cookie。
- v7.1 起检测器增加 Cloudflare challenge-platform / Turnstile / `cf-chl-*` 强信号；强挑战页不会因为已有 Cookie 备份就直接跳过 UAV
- 对 Cookie 可能绑定浏览器实例/指纹的站点，优先使用 Human Browser 复用同一真实浏览器会话；Cookie 回灌仍保留为 best-effort
- CDP 连接注入 Cookie + 定期快照 + 超时保护

### SmartLoad 智能加载
- 每 500ms 检测页面可见元素和文本变化，连续稳定后才认为加载完成
- SPA 域名自动延长等待时间，适配 B 站/知乎等重型 SPA

### Stealth 反检测 18 层防护
- 覆盖 navigator/plugins/WebGL/Canvas/Audio/字体 等 25+ 检测向量
- Function.toString 全局拦截 + Playwright DOM 痕迹清除 + CDP 痕迹处理

## v6.2: 进程生命周期容错

- ppid 监测 3 次容错机制（应对 LS 短暂抖动）
- heartbeat 动态间隔（degraded → 5s / alive → 30s）
- 非 LS 环境检测 + 1 小时空闲超时兜底

## v6.3: Stealth 一致性修复 + 延迟优化

### Stealth 审计与修复
- Chrome 版本号集中常量化（`constants.ts`），更新至最新稳定版
- WebGL 显卡型号通用化（RTX 3060），`getStealthScript()` 参数化
- `__stealthMark` 改用 Symbol 键，防止被 Object.keys 枚举检测

### 延迟优化
- SPA 域名跳过 `networkidle` 等待（省 ~5s 白等）
- 普通站点 `networkidle` 超时 5s → 3s（SmartLoad 兜底）
- UAV Chrome 启动从固定 3s 改为 CDP 端口轮询（通常 1-1.5s 返回）

## v6.8: 双向滚动 + iframe 穿透 + 内容完整性分析

### 双向滚动
- `scrollCount` 支持负数（如 -5 表示向上滚 5 次），解决 SPA 顶部懒加载问题

### 新增 action
- `press`: 键盘操作（快捷键 `Control+z` / 增量输入）
- `find`: 页面内文本搜索，返回匹配数量和上下文
- `visible`: 提取当前视口可见文本

### iframe 穿透
- `frame` 参数支持在 iframe 内执行操作，支持嵌套（` >> ` 分隔）

### 内容完整性多信号分析
- 5 信号组合评分：“加载更多”按钮检测 / SPA 框架指纹 / HTML体积比 / 折叠面板 / 隐藏标签页
- 分级提示：💡 low / 🔍 medium / ⚠️ high
- Readability + body fallback 两条路径均覆盖

## v6.9: evaluate action

- `web_interact` 和 `web_pipeline` 新增 `evaluate` action
- 支持本地 JS 文件路径（绕过 AI 输出长度限制）或内联 JS 代码
- 支持 async/await，返回值自动序列化

## 首次使用

1. 编译：`npm run build`
2. 调用 `web_login_browser` 工具，打开有头浏览器
3. 在浏览器中登录需要的网站（知乎、X 等）
4. 完成操作后可以直接关闭本次窗口，工具会保存状态并报告结果，不要求额外等待两秒
5. 确认工具报告已保存后，重新访问目标页面验证实际登录状态；状态已保存不等于网站认证成功

Codex 侧手动登录建议使用后台模式，避免同步 MCP 调用在用户登录完成前超时：

```text
web_login_browser(startUrl="https://example.com/login", background=true)
web_login_browser(taskId="web-login-...", waitSeconds=30)
```

7.6.0 起 `web_login_browser` 取消 600 秒硬倒计时强关窗，默认短返回 `taskId`（`background=false` 兼容快速同步，支持 `ownerId` 与精确 `cancel`，`restoreState=true` 可按明确 `startUrl` 预载已有状态方便多账号增补）；`web_human_verification` 仍保留窗口就绪后 600 秒的强挑战租约。手动关闭后只允许有界恢复本次工具自有、已经退出的 Chrome profile，恢复失败保留来源并告警，不能把空导出报告成登录完成。纯 localStorage 登录也可报告保存成功，不以 Cookie 数量作为唯一判断。

共享 Cookie 更新会刷新已有浏览器上下文，旧上下文未更新的认证值不能覆盖新备份。localStorage 按协议、主机和端口组成的 origin 隔离，在新页面导航时恢复；不会悄悄刷新用户正在操作的旧页面。旧版按主机保存的备份仅兼容该主机的默认 HTTPS 来源，不注入其它协议或端口。

Human Browser 同样使用串行快照，关闭或解绑会等待在途保存；借用外部浏览器时只断开连接，不关闭浏览器或清理对方 profile。保存计数、最近成功写入时间和当前错误分开报告。若工具提示保留恢复来源，请勿删除该目录或反复扫码；先核查导出与目标站点访问结果。

后台查询仍建议 `waitSeconds=30–45`，人工窗口结束后可能短暂继续保存和清理。`waitSeconds` 仅控制本次查询等待时长，不限制人工登录窗口存续时间。

验证命令：`npm run test:login` 覆盖隔离存储、增量 CAS、分块写入与并发规则。设置 `WEB_FETCHER_LIVE_LOGIN_TEST=1` 后运行 `npm run test:login:browser` 可用本地合成站点与临时 Chrome/Edge 验证关窗、多账号增补、纯 localStorage 与失败保留；设置 `WEB_FETCHER_600S_TEST=1` 后运行 `npm run test:login:600s` 会实际等待超过 600 秒，验证窗口不强制关闭且 605 秒后写入的状态可在手动关窗后于新浏览器恢复。测试不使用真实账号。

## MCP 配置

配置文件：`%USERPROFILE%\.gemini\antigravity\mcp_config.json`

```json
{
  "mcpServers": {
    "web-fetcher": {
      "command": "node",
      "args": ["<toolkit-root>\\mcps\\web-fetcher\\dist\\index.js"],
      "env": {}
    }
  }
}
```

### Windsurf / WSF 接入

Windsurf / WSF 只作为 `web-fetcher` 的 MCP 客户端接入共享 HTTP broker，不新增 `modelChain="windsurf"` 或 `dataChain="windsurf"`。AI Summary / AI Review 仍使用现有 `modelChain="auto|antigravity|codex|claude-code"`，普通抓取、截图、交互、文件处理和登录态路径不受模型链路影响。

WSF 配置文件：

```text
%USERPROFILE%\.codeium\windsurf\mcp_config.json
```

推荐直连配置：

```json
{
  "mcpServers": {
    "web-fetcher": {
      "serverUrl": "http://127.0.0.1:14588/web-fetcher/mcp"
    }
  }
}
```

保存后在 Windsurf 中执行：

```text
Ctrl+Shift+P -> Cascade: Refresh MCP Servers
```

若 WSF 后续版本无法直连 Streamable HTTP `/mcp`，可用 `mcp-remote` 包装本机 broker：

```json
{
  "mcpServers": {
    "web-fetcher": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-remote@latest",
        "http://127.0.0.1:14588/web-fetcher/mcp",
        "--allow-http",
        "--transport",
        "http-only"
      ]
    }
  }
}
```

WSF 验收不能只看工具名出现，必须在 Cascade 对话里做至少一次真实调用。建议先测 `web_fetch_page`、`web_fetch_screenshot`、`web_inspect(mode="structure")`；登录态站点只在用户明确同意时测试。

## 开发

```bash
npm install          # 安装依赖
npm run build        # 编译 TypeScript
npm run dev          # 开发模式（热重载）
npx tsx src/test.ts  # 运行 smoke test
```
