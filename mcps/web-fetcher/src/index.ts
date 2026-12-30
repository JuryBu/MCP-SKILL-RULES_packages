#!/usr/bin/env node
/**
 * MCP Web Fetcher Server v7.7.3
 *
 * 使用带 Cookie 的浏览器抓取网页内容，支持需要登录态的网站。
 * 通过 Playwright persistent context 复用专用 profile 中的 Cookie。
 *
 * v7.7.3: 本地 Markdown 离线渲染、parse5 严格白名单净化与显式授权静态插图预览
 *   - 构建期将锁定版 marked 独立 ESM 与 MIT 许可证复制到 dist/vendor/marked/（按需懒加载、编译版缺副本明确报错、零生产根 node_modules 改动、不进冷启动），彻底脱离外网 CDN 并通过已锁定 parse5 做有界深度的严格白名单重建与离线 CSP
 *   - 默认维持本地 Markdown 隔离，不自动读取文档同目录或父目录图片、不放宽浏览器安全开关；仅 web_fetch_screenshot 直接 file:// 单文档 .md/.markdown 在传入非空 allowedLocalImages（最多 32 文件、总引用 ≤256 次、单文件 ≤4 MiB、总内联 ≤12 MiB、单图 ≤1600 万像素且任意边长 ≤8192 / 合计 ≤3200 万像素，PNG/JPEG/GIF/WebP/SVG，不与 page/pages/diff/sessionId 共用）时内联授权静态图并禁远程图
 *
 * v7.7.2: 本地预览服务器支持 HTTP Range / 206 / 416 / HEAD 与流式媒体响应
 *   - 修复本地多文件 HTML 项目经临时 localhost 预览服务加载相对音视频时缺少 Accept-Ranges / Range 处理导致 media.seekable 退化为 [0, 0]、跳转回零的问题；支持标准单段 Range 206 Partial Content、越界 416、HEAD 与流式传输，并保持普通预览行为不变、目录越界防护与空闲自动关闭
 *
 * v7.7.1: 专用资料目录路径校验兼容 Windows 8.3 短名并前置拦截链接目录
 *   - Windows 使用 8.3 短名时不再将正常目录误判为链接；长短名和大小写不同的路径只要指向同一目录即共用一把锁；发现符号链接或目录联接时，在创建下级目录之前停止
 *
 * v7.7.0: 专用系统 Chrome 独立持久资料目录安全复用 + X 2026 结构化推文正文提取升级
 *   - web_login_browser / web_human_browser_open 新增可选 dedicatedProfile="google"（须配显式非 global 稳定 ownerId、与 restoreState=true 互斥、仅限严格白名单 HTTPS Google 入口），首次登录返回本机私有 profileRef 与 reopen 参数，重开与增补须持同一 profileRef；专用重开默认无头（显式 headless=false 才显示窗口，普通入口默认不变）；pages[].landing 仅报告域名类别不读正文，专用页禁止自动回落普通人机验证窗（需本人验证时关掉自有会话并用同一引用经专用登录处理）；专用页注册另返随机 pageOwnerId 并在 web_list_sessions 脱敏，与通用备份物理隔离，关窗保留目录、冲突拒绝、明确退出有效
 *   - 新增 src/x-extractor.ts 卡片级结构化提取，兼容旧版 data-testid 与 2026 无 data-testid/<time> 新版 X 前端，分离作者/链接/独立正文/引用帖/配图，滤除头像/内嵌回复框/互动栏噪音与长作者名空壳误判
 *
 * v7.6.1: 大 Cookie 池按需目标恢复防 Chromium 3300 驱逐、过期基线隔离与同时间戳内容指纹校验
 *   - 超过 2800 条的大 Cookie 池按导航/下载/录制目标 URL 及站族按需增量导入，避免全量 addCookies 触发 Chromium 全局 3300 上限静默驱逐核心登录态；同时保留未导入项的 list_cookies 视图与不删磁盘语义
 *   - 分离磁盘全量基线与未过期加载集，修正过期键自然补回保存冲突及同时间戳等长快速改写缓存命中；Cookie 保存失败时阻止单独覆写 localStorage 另一半
 *
 * v7.6.0: 登录流程全场景稳定化、复杂页与 B 站深度提取/视频直下、速度与内存性能优化
 *   - 根治人工登录 Cookie/localStorage 保存 deletion-unresolved 粘死与关窗丢会话问题；web_login_browser 取消 600s 硬限时改为短返回 taskId，双人工登录入口支持 restoreState 按 startUrl 安全预载
 *   - 新增只读有界限通用 Open Shadow DOM 穿透与严格主内容 iframe 识别，完整提取 B 站新版 Shadow DOM 评论区、分P/合集与推荐视频，并扩展 X/小红书/抖音/YouTube 平台配置
 *   - 升级 web_download 支持自动防盗链 Referer、原生流式写盘与 B 站视频页 DASH 流直下 + ffmpeg 无损封装 MP4，常规业务错误返回脱敏 Markdown + structuredContent
 *   - 新增 JSDOM 前置 <style>/<script>/大装饰 SVG 预剥离、就绪等待扣除、同页重复访问校验去重、3 分钟默认/低物理内存 45s 自适应关闭无头浏览器与孤儿 -bare profile 清理
 *
 * v7.5.2: 原生导航防死锁与防重放、慢 SPA 就绪与内嵌滚动容器兼容、4MB CDP 夹具清账
 *   - 普通 HTTP(S) 导航交由 Chromium 原生网络栈处理，消除跨站 301/302 拦截回填死锁与工具层回退/就绪失败重试引发的非幂等请求二次发出（传输层沿用浏览器原生语义）
 *   - 升级内容就绪检测识别重型 SPA 空壳/水合/进度条且不拖慢静态页；新增内嵌主滚动容器识别、滚动与全页零侵入拼接截图
 *   - 改造 CDP 桥测试夹具为原生 Socket 透传消除 Node v24.16.0 下 4MB 帧误断，保留全套保护断言与 0 新增依赖
 *
 * v7.5.1: 兼容 Chrome M144+/159 内置远程调试（chrome://inspect/#remote-debugging）与单连接受控附着
 *   - 支持通过 browser="chrome"/msedge、userDataDir 或 port 自动解析 DevToolsActivePort（/json/version 404 自动回退）
 *   - 单上游原生 WebSocket 物理可控传输 + 一次性 loopback 适配桥，根治休眠/忙标签页卡死与 closeAndWait 死锁
 *   - 外部日常浏览器附着默认不同步整浏览器存储、保护下载设置、强制显式 pageId，且业务错误输出脱敏 Markdown + structuredContent
 *
 * v7.5.0: 冷启动极速化 + 全功能延迟与内存深度精进
 *   - 33 工具轻量 Zod Schema 注册 + 首次调用按需懒加载，空载零加载 playwright/jsdom/sharp/turndown/readability
 *   - 零重依赖运行时注册表，按需自注册清理钩子、池状态与 20m 空闲释放
 *   - 临时目录/文件清理与宿主环境探测全面移出 stdio 握手关键路径
 *   - localstorage-backup.json 256KB 分块流式字节偏移索引 + 分级止损
 *
 * v7.0: 视觉检查与 AI Review
 *   - web_inspect 支持 DOM/PDF/PPTX 的 structure/detect/ai_review/all
 *   - 检测 overlap/overflow/readability/alignment
 *   - AI Review 打包截图 + 结构树 + 几何检测结果，支持后台批量与三链路模型调用
 *
 * v6.4: Stealth 自适应降级系统
 * v6.3.1: UAV 反复弹窗修复 + 截图分片阈值放宽
 * v6.3: Stealth 一致性修复 + 延迟优化
 * v6.1: 多实例隔离 + UAV + 截图视觉就绪
 * v5.1: AI Summary + LS 通信层
 * v5.0: 14 个工具 / 5 级质量 / 临时文件缓存 / Cookie 持久化
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { getIdleTime, logStdinEvent, isParentAlive, checkParentAliveWithTolerance, isAntigravityLS, hasNewerSiblingInstance } from "./lifecycle.js";
import fs from "fs";
import path from "path";
import os from "os";
import { installToolConcurrency } from "./tool-concurrency.js";
import { getActiveRequestCount } from "./request-context.js";
import { initializeRuntimeLifecycle, shouldExitForIdle } from "./runtime-status.js";
import { runIdleBrowserCheck, runRegisteredCleanups } from "./runtime-registry.js";
import { registerAllLazyTools } from "./tool-schemas.js";

const SERVER_VERSION = "7.7.3";
const runtimeLifecycle = initializeRuntimeLifecycle();

// 创建 MCP Server 实例
const server = new McpServer({
    name: "web-fetcher-mcp-server",
    version: SERVER_VERSION,
});

// 注册所有工具（零重依赖懒加载）
installToolConcurrency(server);
registerAllLazyTools(server);

// === Resource 注册 ===
server.registerResource(
    "web-fetcher-guide",
    "web-fetcher://guide",
    {
        description: "web-fetcher 工具指南，包含 AI Summary 与 web_inspect AI Review 的三链路说明",
        mimeType: "text/markdown",
    },
    async () => {
        const { getModelBridgeStatus } = await import("./model-bridge.js");
        const status = await getModelBridgeStatus();
        const guide = [
            "# MCP Web Fetcher Guide",
            "",
            "## AI Summary / AI Review 三链路",
            "",
            "- `web_fetch_page(outputMode=\"ai_summary\")` 与 `web_fetch_rich(compact=\"ai_summary\")` 支持 `modelChain` 参数，并兼容旧 `chain` 参数。",
            "- `web_fetch_page(outputMode=\"ai_summary\", background=true)` 可把 Codex 链路摘要转入后台任务，再用 `taskId` 查询。",
            "- Codex 侧长网页 AI Summary 建议使用后台模式：`web_fetch_page(url=\"...\", outputMode=\"ai_summary\", modelChain=\"codex\", background=true)`，随后 `web_fetch_page(taskId=\"...\", waitSeconds=30-45)`。",
            "- `web_inspect(mode=\"ai_review\")` 的图片请求使用 Antigravity CLI 图片能力或 Codex `-i`；纯文字 GetModelResponse 不接收图片，不把截图路径当成像素输入。",
            "- `modelChain=\"auto\"`：按 `antigravity -> codex` 尝试；只有 `WEB_FETCHER_CLAUDE_CODE_AUTO_FALLBACK=1` 时才把 `claude-code` 作为最后 fallback，避免隐性消耗 Claude Code 额度。",
            "- `modelChain=\"antigravity\"`：固定反重力平台，纯文字优先有效 App LS（新旧版本均支持）；App 不在线时，结构化摘要使用隔离 CLI 代理，普通轻量文字使用 CLI LS，有图片时使用 CLI 原生图片入口。",
            "- `modelChain=\"codex\"`：强制走 Codex CLI 模型桥。",
            "- `modelChain=\"claude-code\"`：强制走 Claude Code CLI `claude -p` provider。",
            "- `modelChain` 未填写时使用 `chain`，两者都未填写时使用 `auto`；两参数只控制模型调用，web-fetcher 的网页内容仍从指定 URL 获取。",
            "- Codex 默认从24小时内的本机models_cache.json可见目录按优先序选型，无有效目录则交CLI自身默认；不再固定退役型号。推理默认max、速度standard（service_tier=default、fast_mode=false）；可用WEB_FETCHER_CODEX_MODEL／REASONING／SPEED覆盖，modelCall保留实际型号与modelSource。",
            "- Claude Code CLI 默认值：`sonnet` + `--effort low`；可用 `WEB_FETCHER_CLAUDE_CODE_MODEL`、`WEB_FETCHER_CLAUDE_CODE_EFFORT`、`WEB_FETCHER_CLAUDE_CODE_TIMEOUT_MS`、`WEB_FETCHER_CLAUDE_CODE_MAX_BUDGET_USD` 覆盖。",
            "- 现代Antigravity按当前GetUserStatus目录选型：普通材料Hydrogen XHigh→Hydrogen High→Carbon High，视觉Carbon High；只按明确容量拒绝推进获准候选，认证／额度／未知结果停止。旧目录接口明确不支持时保留原兼容表；显式Claude等已有选项继续可用。",
            "- page／rich／inspect的可选model固定本次模型，支持对应链路的slug、显示名或M编号；不明确的型号须同时指定modelChain。请求和链路环境指定型号都不自动替换或跨平台。Codex结构化model_not_found为明确拒绝，不标结果未知。",
            "- 只读状态不启动 CLI，也不生成模型请求；CLI 随实际调用启动，正常结束后退出。GetModelResponse 是单轮纯文字，客户端不附本机 RULES。",
            "- 一次总期限覆盖发现、排队、启动和生成；取消向下传递。已提交后超时、断连或终态缺失会报告结果未知，并停止原请求的自动重发；认证与额度错误同样停止后备。",
            "- 只有 AI Summary 与 AI Review 受 `modelChain` 影响；网页抓取、截图、交互主链不变。",
            "- AI 后台任务带 deadline/timedOut：默认 15 分钟后取消自有模型操作，保留共享 web-fetcher 后端。AI Review 的 modelCalls 记录逐页实际 transport、modelUsed、submitted 与未知结果。",
            "",
            "## Local Document / Ebook",
            "",
            "- `web_fetch_page(file://...epub)` 会在进入 Chromium 前走本地 EPUB adapter，解析 metadata、目录和 spine 章节，并返回 Markdown；不会再触发 `page.goto: Download is starting`。",
            "- v7.7.3 起本地 `file://` `.md` / `.markdown` 预览改走内置离线渲染（锁定版 `marked` + `parse5` 有界白名单与离线 CSP，正文上限 4 MiB），默认严格隔离不读取本地插图；仅 `web_fetch_screenshot` 直接单文档本地 Markdown 在传入非空 `allowedLocalImages`（最多 32 个已选具体静态图，总引用 ≤256 次，单文件 ≤4 MiB、总内联 ≤12 MiB、单图 ≤1600 万像素且任意边长 ≤8192 / 合计 ≤3200 万像素，超限保留占位及提示，PNG/JPEG/GIF/WebP/SVG，禁用目录/通配，不与 `page`/`pages`/`diff`/`sessionId` 共用）时内联授权图并禁远程图。",
            "- `web_inspect(file://...epub, mode=\"structure\")` 返回 `route=\"ebook\"` 的静态结构，包含 metadata、TOC、章节列表、资源统计、warnings 和 truncated。",
            "- `web_fetch_screenshot(file://...epub)` 当前阶段明确返回 `ERR_UNSUPPORTED_SCREENSHOT_ROUTE`；EPUB 不注册 DOM session，也不承诺 selector 交互。",
            "- EPUB 会校验 ZIP magic、`mimetype=application/epub+zip`、`META-INF/container.xml`、OPF spine；DRM 返回 `ERR_DRM_PROTECTED`，Zip Slip 返回 `ERR_ARCHIVE_INVALID_PATH`。`container.xml` / OPF / NCX 严禁 DOCTYPE/ENTITY；章节 XHTML / `nav.xhtml` 允许安全 HTML/XHTML DOCTYPE，但会剥离后再解析。",
            "- `.rst`、`.adoc`、`.org`、`.srt`、`.vtt` 纳入直接文本读取；该本地文件路由只影响 `file://`，不改变 `http/https`、Human Browser、Desktop Target 或旧 PDF/PPTX 链路。",
            "",
            "## web_inspect",
            "",
            "- `mode=\"structure\"`：提取 DOM/PDF/PPTX/EPUB 结构树。",
            "- `mode=\"detect\"`：检测 overlap/overflow/readability/alignment。",
            "- 规则检测不是视觉验收：issue.metadata 中 confidence/assessment/evidenceKind/reasonCodes 区分已采样覆盖与几何候选。confirmed 只证明相关覆盖/测量事实，不证明设计一定错误；candidate 候选需要结合截图复核。",
            "- DOM 使用直接文字行框、绘制顺序采样与非滚动裁剪区域，正常背景/留白/滚动不再直接当成缺陷；PPTX/PDF 区分背景装饰、绘制顺序与真实内容。structure.metadata.inspectionLimitations 说明扫描、字体、复杂绘制等边界，零 issue 不等于整页已验收；DOM alignment 不跨无关布局组推断。",
            "- `mode=\"ai_review\"`：结合截图、结构树与规则检测结果，截图缺失时不提交模型；Antigravity 图片请求与纯文字 LS 分流，CLI 无图片能力时明确返回错误。当前 Claude Code 桥只提供文字，收到图片会在生成前拒绝。",
            "- EPUB 路线第一阶段只提供静态结构；`ai_review` 返回结构说明，不执行截图型视觉审查。",
            "- ai_review与all均支持background=true，在结构／截图／模型工作前返回taskId；用web_inspect(action=\"check\",taskId=\"...\",waitSeconds=30-45)查询原任务。AGY页按执行位串行，排队受父总期限控制，每页模型期限从取得执行位起计。",
            "",
            "## 页面容量、并发与响应式视口（7.2）",
            "",
            "- Windows 默认页面容量目标为 8，按新鲜的物理/提交内存采样接纳；既有 WEB_FETCHER_MAX_CONCURRENT_PAGES 配置优先，非 Windows 保守上限 5。资源不足时有界排队并返回具体阻断原因，不保证始终能打开 8 页。",
            "- 请求按 ownerId 公平排队，web_interact/web_pipeline 复用 sessionId 时按实际 Page 串行；直接 desktop_* 与同窗口网页 alias 仍需调用方串行。关闭/取消/状态查询使用独立控制通道。返回的 _meta.webFetcherTiming 与 _meta.webFetcherPool 提供耗时和池状态，不能仅用总耗时判断网页加载速度。",
            "- 普通 click 已确认不会下载/开新窗口时，可显式 waitForEvents=false（pipeline 在 click 步骤设置），跳过约 8 秒事件探测；省略仍保留旧下载/弹窗收集。快速点击不等待异步业务更新，需要时追加 wait；截图仍等待视觉资源。web_inspect 仍需 url，不支持用 sessionId 替代。",
            "- web_fetch_page、web_fetch_screenshot、web_fetch_rich、web_interact、web_pipeline、web_inspect 支持可选 viewport={width,height}，宽高为 240–4096 整数、面积最多 8388608 CSS 像素，例如 390×844、1366×768、844×390。",
            "- viewport 在网页导航前设置；省略时保留默认尺寸或已有 session 尺寸，显式传入才调整已有页面。它不是移动设备 UA/触摸模拟，也不改变 Office/PDF/EPUB 或 native 窗口尺寸；这些非网页路线会明确拒绝不适用的 viewport。",
            "- viewport 控制布局宽高，fullPage 控制是否覆盖整页滚动范围，scale/quality 控制输出倍率/清晰度，三者不能互相替代。截图会等待图片、字体与有限的布局稳定；超时/扫描预算/跨域 frame 留下未检查说明，不把 partial 当完整成功。特定业务内容仍应使用 waitFor 等显式就绪条件。",
            "",
            "## 持久会话与登录态",
            "",
            "- `web_interact` / `web_pipeline` 支持 `ownerId`；未传时按 global 兼容旧调用，访问或关闭已有 session 时按 owner 校验。",
            "- `web_list_sessions` 可列出当前 owner 或全部 owner 的保留会话；`web_close_sessions` 可关闭单个 session 或清理指定 owner 的全部 session。",
            "- `web_pipeline` 支持传入已有 `sessionId`，可在登录后的页面、弹窗 session、Electron renderer 注册 session 上继续执行多步操作；不传 `sessionId` 时仍按旧行为用 `url` 新建页面。",
            "- `web_interact(action=\"snapshot\")` / `web_pipeline(steps=[{action:\"snapshot\"}])` 默认一次返回图片、视口可见文本和 DOM 摘要；截图工具统一用 `saveMode=\"file\"` 显式选择旧路径模式。",
            "- 图片默认以 MCP image 内容块与文本一起返回，多页/分片有序排列；每次最多 10 张、图片 base64 总长 12 MiB。超限请缩小 pages/截图范围或显式 file，不会静默漏图或回退路径。web_inspect/desktop_inspect 的 screenshotRef 对应随附图片，后台 check 也可指定 saveMode。",
            "- Cookie/localStorage 是全局共享网页登录态，写入时使用文件锁 + 临时文件 rename 合并，不能按对话隔离。",
            "- 登录/UAV 浏览器使用动态空闲 CDP 端口，只清理自有临时 profile/lockfile 对应的 Chrome。",
            "- 7.3.1 / 7.6.0 关窗恢复只读复制自有已退出 profile；隔离副本启动即阻网，受控空白页按精确 origin 导出 Cookie/localStorage。7.6.0 升级为增量三路 CAS 合并与会话态分离，避免 OAuth 临时键清理或关窗 Session Cookie 消失触发 deletion-unresolved 锁死；范围不完整、写入冲突或退出未确认时保留原件。",
            "- 7.6.0 起 `web_login_browser` 不再以 600 秒硬倒计时强制关闭人工登录窗口，默认短返回 `taskId`（`waitSeconds` 仅控制本次短查询时长，`background=false` 兼容快速同步，支持 `ownerId` 与精确 `cancel`）；`web_login_browser` 与 `web_human_browser_open` 均提供可选 `restoreState`（默认 `false`；传 `true` 时按明确 `startUrl` 先恢复匹配 Cookie 与精确 origin localStorage 再启动监控）。访问中检测到强挑战后仍走 `web_human_verification` 独立后台任务，原工具以 `isError` 和 `pageAccess` 短返回，`humanAssistance=never` 或缺明确 `ownerId` 时不弹窗，后台查询最多 45 秒，人工验证窗口就绪后另保留 600 秒挑战租约。",
            "- 新 Cookie 会同步到已有浏览器上下文，旧状态不能覆盖更新的备份；7.6.1 起超过 2800 条的大 Cookie 池在导航、录像与同源下载前按目标 URL/站族按需增量导入（防止全量导入突破 Chromium 3300 上限驱逐登录态），`web_list_cookies` 合并未导入有效项不灌浏览器；localStorage 按 origin 隔离并在新导航恢复，不自动刷新用户现有页面。纯 localStorage 登录不要求 Cookie 数量大于零。",
            "- 主 context 与 bareContext 在 close/closeBrowser 时都会关闭并清理 profile。",
            "",
            "## 跳转中的安全读取（7.3.3）",
            "",
            "- HTTP重定向由浏览器原生网络栈沿原状态码和Location到达最终地址；相对图片/链接按最终地址解析，工具侧不因拦截回退或就绪重试二次发出已提交请求（传输层沿用浏览器原生语义）。解析空文档在原期限内等待就绪。",
            "- v7.5.2 增强重型 SPA 空壳与水合就绪等待（不拖慢静态页），并在锁定根滚动的应用壳页面上自动识别主内嵌滚动容器以支持滚动、懒图预热及 fullPage 无侵入分段拼接截图。",
            "- 正文、HTML和就绪采样遇到文档切换时，在原请求总期限内最多恢复两次；重新获取当前文档/选择器，文档变化后重置稳定窗口，稳定页不增加固定恢复等待。",
            "- 读取失败的_meta.webFetcherReadFailure包含code、phase、requestedUrl、finalUrl、retries和cause；先核实际阶段和最终页面，挑战与登录状态仍看pageAccess，humanAssistance=never保持不开窗。",
            "- 自动恢复仅用于内部读取，不重放用户点击、输入、提交或任意evaluate；截图继续等待图片、字体和懒加载，partial仍说明未完成范围。",
            "",
            "## 复杂页面提取、B 站视频直下与性能优化（7.6.0）",
            "",
            "- 新增通用只读有界限开放 Shadow DOM 穿透与严格主内容 iframe 判定，支持 B 站视频页新版 Shadow DOM 评论区（含多层楼中楼回复）、分 P/合集、推荐视频及 X/小红书/抖音/YouTube/知乎专栏深度提取；7.7.0 升级 X 卡片级结构化正文提取，兼容旧版 `data-testid` 与 2026 无 `data-testid`/`<time>` 新版前端，分离作者/规范 `/status/<id>` 链接/独立正文/引用帖/媒体图并剥离头像、内嵌回复框与互动计数噪音；`web_interact` / `web_pipeline` 的全页 `content` 同步支持。",
            "- `web_download` 新增防盗链自动 Referer、原生流式落盘（跨站重定向自动隔离 Cookie/Referer、强制校验协议与完整性）与 B 站视频页合法 DASH 流下载 + `ffmpeg` 无损封装 MP4，常规业务错误返回脱敏 Markdown + `structuredContent: { ok: false, error }`。",
            "- JSDOM 解析前以单趟线性状态机预剥离 `<style>`/`<script>`/`<noscript>`/注释与纯装饰大 `<svg>`（保留含 `<text>` 的图表 SVG 与 `<pre>`/`<code>` 代码示例），加载后延迟扣除就绪等待时长。",
            "",
            "## 空闲休眠与自动唤醒（7.3.2 / 7.6.0）",
            "",
            "- 非Antigravity LS后端一小时没有工具调用且没有正在处理的请求时，按现有规则退出释放资源；共享broker收到下一次调用会按需启动。7.6.0 起无头浏览器默认 3 分钟无活动自动关闭释放内存（可用物理内存低于 2.5 GB 时空闲 45 秒主动释放，可通过 `WEB_FETCHER_BROWSER_IDLE_TIMEOUT_MS` 覆盖）。",
            "- web_list_sessions显示当前后端状态和上一次退出原因；web-fetcher://runtime返回结构化诊断及本机stateFile。读取MCP工具/资源会连接后端，休眠期间用npm run runtime:status只读检查，命令不会启动后端或浏览器。",
            "- 诊断区分starting、ready、sleeping、startup-failed、stopped及未知退出，保留时间与原因。仅有明确idle-timeout记录才显示自动唤醒，connected=false/pid=null时先检查原因并尝试正常只读调用。",
            "- 空闲唤醒后的首个成功工具结果附带一次提示，_meta.webFetcherLifecycle保留状态和startupMs；该耗时从后端进程启动计到MCP就绪，不含broker排队和随后网页操作。原content和图片顺序保持。",
            "- Cookie/localStorage备份继续保留；进程内sessionId、后台taskId和桌面附着随原退出清理而失效，重新取得后再操作，禁止自动重播点击、提交或未知结果请求。",
            "",
            "## Human Browser 用户辅助浏览器",
            "",
            "- 7.3新增web_human_verification(action=start/status/cancel/close)，是普通MCP工具，不要求宿主支持额外Tasks协议。auto只对强挑战启动，登录页/无权限/未知状态不能冒充正文成功或认证完成。",
            "- web_human_verification的ready表示原目标同页内容已确认；保留人工窗口，用同一ownerId和返回sessionId调用web_fetch_page/web_fetch_rich/web_fetch_screenshot继续只读任务，不重建浏览器、不复制Cookie代替同页。原有URL/file路径和inline/file图片语义不变。",
            "- 人工600秒租约包含ready后的读取时间，读完action=close；取消/超时先清理自有资源。手动关窗后只报告保存状态，不能保证认证成功。taskId属于当前后端代次，重启后失效，不会自动重开或重播动作。",
            "- `web_human_browser_open` 仍可显式打开可见系统 Chrome，让用户手动完成验证/登录/异常弹窗；7.6.0 新增可选 `restoreState`（默认 `false`；`true` 按明确 `startUrl` 预载匹配 Cookie 与精确 origin localStorage 后再跟踪变化）；7.7.0 在 `web_login_browser` 与 `web_human_browser_open` 新增可选 `dedicatedProfile=\"google\"`（须显式传非 `global` 稳定 `ownerId`、与 `restoreState=true` 互斥、仅限 `mail.google.com` 与 `accounts.google.com` 安全白名单入口，与通用共享备份物理隔离互不读写）：首次经 `web_login_browser` 在原生系统 Chrome 登录终态返回随机私有引用 `profileRef`（仅本机隔离用，非 Google 令牌，切勿写入公共日志）及 `reopen` 参数，后续 `web_human_browser_open(dedicatedProfile=\"google\", ownerId, profileRef)` 仅同引擎重开已有目录且**默认无头**（显式传 `headless=false` 才显示窗口，普通入口默认可见不变），增补登录亦须传同一 `profileRef`，缺引用不弹窗不回退普通浏览器；`web_human_browser_status` 的 `pages[].landing` 仅返回域名类别不读页面内容；专用页禁止自动回落普通人机验证窗，需本人验证时仅提示先关闭自有会话后用同一 `profileRef` 在专用登录处理；经 `web_human_browser_register_page` 用原 `ownerId`+`humanSessionId`+`pageId` 注册专用页后另返随机 `pageOwnerId`（无通用桌面别名且在 `web_list_sessions` 仅计占用数脱敏），后续网页读写交互须传 `sessionId` 与 `ownerId=pageOwnerId`，关窗 `web_human_browser_close` 仍用原 `ownerId` 并保留专用目录。",
            "- `web_human_browser_attach` 支持单连接附着已有本机 CDP 端点，兼容新版 Chrome `chrome://inspect/#remote-debugging`（直接传 `browser=\"chrome\"` 或 `port=9222` 自动解析 `DevToolsActivePort`，公开工具附着默认不同步站点存储、不扫描无关页正文与标题）；`web_human_browser_status` / `web_human_browser_list_pages` 返回页面列表与存活状态。",
            "- `web_human_browser_register_page` 把指定 `pageId`（外部附着 `storageSync=disabled` 时必传）注册为 borrowed `sessionId`，后续可用 `web_fetch_page` / `web_fetch_rich` / `web_fetch_screenshot(sessionId=...)` 只读提取正文截图，或用 `web_interact` / `web_pipeline(sessionId=...)` 操作。",
            "- 注册出的 session 是 borrowed/noop；`web_close_sessions` 只移除 alias，不关闭真实 Chrome 页面。",
            "- `web_human_browser_detach` 只断开 MCP/CDP 引用；`web_human_browser_close` 对受管 Chrome 会终止进程并清理临时 profile，对 attach 外部浏览器只释放引用。",
            "- Codex 侧可用 `web_human_browser_open(background=true)` 后再用 `taskId + waitSeconds=30-45` 轮询；用户手动操作发生在工具调用之外。",
            "- 人机验证 detector 现在识别 Cloudflare challenge-platform、Turnstile、`cf-chl-*` 等强信号；强挑战页不会仅因 Cookie 备份存在而跳过 UAV。Cookie 回灌保留为 best-effort，复杂挑战建议复用 Human Browser live session。",
            "",
            "## 当前状态",
            "",
            `- Antigravity LS 可用: ${status.antigravityAvailable ? "yes" : "no"}`,
            `- Codex 模型桥可用: ${status.codexAvailable ? "yes" : "no"}`,
            `- Claude Code CLI 可用: ${status.claudeCodeAvailable ? "yes" : "no"}`,
            `- Claude Code auto fallback: ${status.claudeCodeAutoFallbackEnabled ? "enabled" : "disabled"}`,
            "",
            "## 默认行为",
            "",
            "- `modelChain=\"auto\"` 按 `antigravity -> codex` 尝试；Claude Code CLI 只在 `WEB_FETCHER_CLAUDE_CODE_AUTO_FALLBACK=1` 时进入自动末跳。",
            "- 显式指定链路失败时，AI Summary 会回退为 compact 模式并明确说明错误摘要。",
        ].join("\n");

        return {
            contents: [
                {
                    uri: "web-fetcher://guide",
                    text: guide,
                    mimeType: "text/markdown",
                },
            ],
        };
    }
);

server.registerResource(
    "web-fetcher-runtime",
    "web-fetcher://runtime",
    { description: "当前后端生命周期、上次退出原因与本机只读诊断位置；读取本资源会连接后端", mimeType: "application/json" },
    async () => ({ contents: [{ uri: "web-fetcher://runtime", mimeType: "application/json", text: JSON.stringify({ ...runtimeLifecycle.status(), stateFile: runtimeLifecycle.stateFile }, null, 2) }] }),
);

server.registerResource(
    "test-resource",
    "web-fetcher://test/hello",
    {
        description: "测试 resource，验证 Antigravity 可通过 read_resource 读取 MCP 注册的资源",
        mimeType: "text/plain",
    },
    async () => ({
        contents: [
            {
                uri: "web-fetcher://test/hello",
                text: `MCP Web Fetcher v${SERVER_VERSION} - Resource 机制正常\n\n可用于将抓取结果存储为 resource，AI 按需读取。`,
                mimeType: "text/plain",
            },
        ],
    })
);

// === 防重复 cleanup 守卫 ===
let isClosing = false;
async function safeCleanupAndExit(reason: string): Promise<void> {
    if (isClosing) return;
    isClosing = true;
    logStdinEvent(reason);
    console.error(`[web-fetcher] ${reason}`);
    await cleanup();
    runtimeLifecycle.exit("unknown");
    process.exit(0);
}

// === stdin 断开检测（含诊断增强） ===
process.stdin.on("end", async () => {
    const parentAlive = isParentAlive();
    logStdinEvent(`stdin END — 父 LS ${parentAlive ? "仍存活（LS 内部重置?）" : "已死亡"}`);
    // 等 3 秒做诊断：区分 LS 真死 vs LS 抖动
    await new Promise(r => setTimeout(r, 3000));
    const parentStillAlive = isParentAlive();
    logStdinEvent(`stdin END 等待3s后 — 父 LS ${parentStillAlive ? "仍存活" : "已死亡"}，退出`);
    await cleanup();
    runtimeLifecycle.exit("stdin-end");
    process.exit(0);
});

process.stdin.on("close", async () => {
    const parentAlive = isParentAlive();
    logStdinEvent(`stdin CLOSE — 父 LS ${parentAlive ? "仍存活" : "已死亡"}`);
    await cleanup();
    runtimeLifecycle.exit("stdin-close");
    process.exit(0);
});

process.stdin.on("error", async (err) => {
    logStdinEvent(`stdin ERROR: ${err.message} — 父 LS ${isParentAlive() ? "仍存活" : "已死亡"}`);
    await cleanup();
    runtimeLifecycle.exit("stdin-error");
    process.exit(0);
});

// === 心跳检测：父 LS 进程存活检测（连续 3 次失败容错）+ 浏览器空闲释放 ===
let heartbeatIntervalMs = 30000;
let heartbeatTimer = setInterval(heartbeatCheck, heartbeatIntervalMs);
heartbeatTimer.unref();
let enableDuplicateRetirement = false;
const DUPLICATE_RETIRE_IDLE_MS = 2 * 60 * 1000;

async function heartbeatCheck(): Promise<void> {
    const status = checkParentAliveWithTolerance();
    if (status === "dead") {
        logStdinEvent(`父 LS (PID=${process.ppid}) 连续3次检测失败，确认死亡，MCP 退出`);
        console.error(`[web-fetcher] 父 LS (PID=${process.ppid}) 连续3次检测失败，自动退出`);
        await cleanup();
        runtimeLifecycle.exit("parent-exit");
        process.exit(0);
    } else if (status === "degraded") {
        // 单次失败，切换快速检测模式（5s 间隔，加速确认）
        if (heartbeatIntervalMs !== 5000) {
            heartbeatIntervalMs = 5000;
            clearInterval(heartbeatTimer);
            heartbeatTimer = setInterval(heartbeatCheck, 5000);
            heartbeatTimer.unref();
            logStdinEvent(`ppid 检测失败，切换快速检测模式 (5s)`);
            console.error(`[web-fetcher] ppid 检测失败，切换快速检测模式 (5s)`);
        }
    } else if (heartbeatIntervalMs !== 30000) {
        // 恢复正常间隔
        heartbeatIntervalMs = 30000;
        clearInterval(heartbeatTimer);
        heartbeatTimer = setInterval(heartbeatCheck, 30000);
        heartbeatTimer.unref();
        logStdinEvent(`ppid 检测恢复正常，切回 30s 间隔`);
        console.error(`[web-fetcher] ppid 检测恢复正常，切回 30s 间隔`);
    }

    if (enableDuplicateRetirement && getActiveRequestCount() === 0 && getIdleTime() > DUPLICATE_RETIRE_IDLE_MS) {
        const hasNewer = await hasNewerSiblingInstance();
        if (hasNewer) {
            logStdinEvent("检测到同父进程下更新的 web-fetcher 实例，当前实例空闲超时，主动让位退出");
            console.error("[web-fetcher] 检测到更新实例，当前实例空闲超时，主动让位退出");
            await cleanup();
            runtimeLifecycle.exit("duplicate-retirement");
            process.exit(0);
        }
    }

    // 浏览器空闲释放：默认 3 分钟无活动（低可用物理内存时 45 秒）关闭无头浏览器释放内存；未加载浏览器时零回调、不拉起 playwright
    const idle = getIdleTime();
    if (getActiveRequestCount() === 0) {
        await runIdleBrowserCheck(idle);
    }
}

// 启动 stdio 传输（保留 <1ms 零重依赖临时目录就绪守门，所有重扫描与外部探测全部异步后置）
async function main(): Promise<void> {
    console.error(`[web-fetcher] MCP Server v${SERVER_VERSION} 启动中... (ppid=${process.ppid})`);
    logStdinEvent("STARTED");

    const { ensureTempDirs } = await import("./temp-store.js");
    ensureTempDirs();

    const transport = new StdioServerTransport();
    await server.connect(transport);
    runtimeLifecycle.ready();

    console.error(`[web-fetcher] MCP Server v${SERVER_VERSION} 已启动，绑定父 LS PID=${process.ppid}`);
    logStdinEvent(`BOUND to parent LS PID=${process.ppid}`);

    // 握手完成后异步后台维护（不阻塞首次 tools/list 与工具调用）
    scheduleDeferredMaintenance();
    void initializeIdleGuard();
}

function scheduleDeferredMaintenance(): void {
    setImmediate(() => {
        void runDeferredMaintenance();
    });
}

async function runDeferredMaintenance(): Promise<void> {
    try {
        await cleanStaleTempDirsAsync();
    } catch { /* 后台清理失败不影响主服务 */ }
    try {
        const { cleanOldTempFilesAsync } = await import("./temp-store.js");
        await cleanOldTempFilesAsync();
    } catch { /* 后台清理失败不影响主服务 */ }
}

async function initializeIdleGuard(): Promise<void> {
    // === 非 LS 环境兜底超时 ===
    const isLS = await isAntigravityLS();
    if (isLS) {
        console.error(`[web-fetcher] 检测到 Antigravity LS 环境，纯 ppid 管理`);
    } else {
        console.error(`[web-fetcher] 非 Antigravity LS 环境，启用 1 小时空闲兜底`);
        logStdinEvent(`非 LS 环境，启用 1 小时空闲超时兜底`);
        enableDuplicateRetirement = process.env.WEB_FETCHER_ENABLE_DUPLICATE_RETIREMENT === "1";
        const idleGuard = setInterval(async () => {
            if (shouldExitForIdle(getIdleTime(), getActiveRequestCount())) {
                logStdinEvent("非 LS 环境空闲超过 1 小时，兜底退出");
                console.error("[web-fetcher] 非 LS 环境空闲超过 1 小时，兜底退出");
                await cleanup();
                runtimeLifecycle.exit("idle-timeout");
                process.exit(0);
            }
        }, 60000); // 每分钟检查一次
        idleGuard.unref();
    }
}

/**
 * 异步分片清理历史遗留的超过 1 小时的 MCP 视频临时目录（%TEMP%/mcp-video-*）
 * 每扫描 256 项让出事件循环，绝不阻塞 stdio 握手与正常请求。
 */
async function cleanStaleTempDirsAsync(): Promise<void> {
    const tmpBase = os.tmpdir();
    const prefixes = ["mcp-video-", "wf-bili-dl-"];
    const maxAge = 60 * 60 * 1000; // 1 小时

    try {
        const dir = await fs.promises.opendir(tmpBase);
        let cleaned = 0;
        let scanned = 0;
        try {
            for await (const entry of dir) {
                scanned++;
                if (scanned % 256 === 0) {
                    await new Promise<void>(resolve => setImmediate(resolve));
                }
                if (!prefixes.some((p) => entry.name.startsWith(p))) continue;
                const fullPath = path.join(tmpBase, entry.name);
                try {
                    const stat = await fs.promises.stat(fullPath);
                    if (stat.isDirectory() && Date.now() - stat.mtimeMs > maxAge) {
                        await fs.promises.rm(fullPath, { recursive: true, force: true });
                        cleaned++;
                    }
                } catch { /* skip */ }
            }
        } finally {
            await dir.close().catch(() => { });
        }
        if (cleaned > 0) {
            console.error(`[web-fetcher] 已清理 ${cleaned} 个遗留临时目录`);
        }
    } catch { /* tmpdir 读取失败不影响启动 */ }
}

main().catch((error) => {
    runtimeLifecycle.exit("startup-error");
    console.error("[web-fetcher] 启动失败:", error);
    process.exit(1);
});

// 优雅关闭（仅关闭实际已加载并自注册的重资源，按优先级严格保序）
let cleanupPromise: Promise<void> | undefined;
const cleanup = (): Promise<void> => {
    cleanupPromise ??= cleanupResources();
    return cleanupPromise;
};

async function cleanupResources(): Promise<void> {
    console.error("[web-fetcher] 正在关闭...");
    clearInterval(heartbeatTimer);
    await runRegisteredCleanups((name, error) => {
        console.error(`[web-fetcher] ${name} 关闭失败: ${error instanceof Error ? error.message : String(error)}`);
    });
}

process.on("SIGINT", async () => {
    await cleanup();
    runtimeLifecycle.exit("signal-int");
    process.exit(0);
});

process.on("SIGTERM", async () => {
    await cleanup();
    runtimeLifecycle.exit("signal-term");
    process.exit(0);
});
