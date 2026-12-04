# 微信与腾讯文档组合 MCP

这是面向本机 Agent 的可选协作基础设施：通过微信 4.1+ 本地数据库读取获准会话的新消息，以 SQLite 作为唯一权威账本，并把腾讯文档能力治理后转发到官方腾讯文档 MCP。公开源码不包含真实账号、聊天名称、route binding、Token、消息、授权引用或私有路径。

## 当前能力

- route 表示一个由 `ownerAccountKey + username + chat_type` 精确识别的微信会话；显示标题不参与身份判定。
- private binding 可按 route 登记当前账号的 `ownerSenderUsername`。消息作者命中该精确身份时一律按 self-sent/outbound 静默入账；数据库方向不可信时只隔离入账，不向 subscription fan-out。
- 新账号只在私有 enrollment 明确给出当前 owner identity 哈希后才允许短时扫描图片密钥；账号不明或与 route 不符时保持 `WAITING_FOR_KEY`，不会覆盖其他账号缓存。
- route 与本机 Codex、Antigravity 对话是 M:N。每个 subscription 绑定固定的 `target_host`、`route_id`、`conversation_id` 与 `generation`；默认宿主仍为 Codex。同一条事件只按 route 入账一次，再向所有 active subscription 独立投递。
- 历史上下文读取是独立的、默认关闭的 `context_read_capability`，不会由监听权限自动继承。获准的 subscription 只能按已投递事件或已签名消息锚点读取同一精确 route 的有限双向切片，读取不会创建 delivery/wake，也不会改变 baseline、pending 或 ACK。
- 每个 subscription 有独立 pending、稳定 logical wake、通知 attempt、ACK、暂停、关闭和能力策略；旧 pending 不会永久压住之后的新消息提醒，一个订阅 ACK 也不影响其它订阅。
- 两个宿主的微信与腾讯文档提醒分别运行，传的都是编号，不包含消息或文档正文。Codex 沿用本机代理及 hidden 选项；Antigravity 用随包固定版本的本机桥，只支持 visible，既可在下一处理边界送入，也可设成 `when_idle`。结果不明时只按原编号查回，不把未查到当成未送达。
- 微信发送与腾讯文档写入都使用不可变草稿、非空 `owner_authorization_refs`、TTL 和 `dedupe_key`。批准只消费一次，`UNKNOWN` 不自动重试。
- 文件、普通图片和表情先只入账元数据，并生成不可伪造的 `attachment_ref`；按需下载时才解析实体，记录来源事件、实际字节、SHA-256、MIME 和可得尺寸，不自动 OCR、解析、执行或解压。
- 腾讯文档资源使用独立 monitor 与 M:N subscription，不复用微信 route 身份。首次登记只保存成功只读轮询得到的当前 baseline；变化按 quiet window 5 分钟、max batch 15 分钟合并，同 fingerprint 全局去重。
- 官方 MCP 的网络错误、JSON-RPC error、tool-level `isError=true` 或分页未完整结果都不会推进文档 baseline。可见 wake 只含 monitor/subscription/generation/wake 和批次数，不含文档正文。

## Antigravity 调用约定

本机两端通过同一个 Streamable HTTP MCP 地址使用这 51 个工具。创建微信或文档订阅时传 `target_host="antigravity"`，两个宿主分别用自己的 `subscription_id` 读取和确认；同一身份字符串发生碰撞时，另选未用的 generation，不复用旧订阅。Codex 旧绑定省略宿主仍有效。不把客户端自报宿主当成授权证明。

反重力侧可以用 `wechat_events_list(compact=True)` 去掉重复的 JSON 字符串；读取图片、文档页或人工辅助预览时传 `include_image_blocks=False`，以 `rendered_path` 或 `preview_path` 交给本机文件查看工具。原件哈希、预览标记、分页游标及预算不变。路径只来自通过授权的附件或派生图，不接受任意文件路径；派生文件会过期，需长期使用时另按原件下载合同处理。

反重力的出站批准与附件收件确认必须能核到对应宿主的真人原件。批准者在原生对话输入独立一行 `APPROVE_WECHAT_DOCS_DRAFT <draft_id> <content_sha256>`；附件接收后用 `CONFIRM_WECHAT_DOCS_ATTACHMENT <draft_id> <content_sha256> <receiver_status>`。用该条原始消息的引用，不用转发、提醒或任何模拟引用。对未绑定微信订阅的腾讯文档草稿，反重力授权引用标记 `host="antigravity"`。这些检查不代替私有策略，微信出站开关仍默认关闭。

共享本机 broker 不鉴别调用方来自哪个宿主，只供本机可信客户端使用，不应暴露给不可信进程或远程机器。微信草稿的宿主由订阅决定；未绑定订阅的腾讯文档草稿没有这一身份来源，因此反重力调用方必须明确标记引用的宿主，再由服务校验原生批准。不能把调用方自报的宿主当成访问控制。

## 微信监听路线

微信 4.1+ 使用 SQLCipher 4 加密本地数据库。本项目调用本机私有层提供的密钥工具，只读解密数据库副本，再轮询获准 route 的消息表。`DbWatcher` 只在完整轮询成功后推进文件快照，`DbObserver` 使用连续基线和 `source_fingerprint` 避免漏读与重复入账。方向判定优先使用 private binding 中已验证的 owner sender identity；只有可信 `inbound` 才建立 delivery，`unknown` 保留在账本中供诊断但不会唤醒 Codex。

## MCP 工具分组

| 分组 | 主要工具 | 作用 |
|---|---|---|
| 状态与轮询 | `wechat_status`、`wechat_poll*` | 检查各层状态，手动或后台轮询 |
| 订阅与事件 | `wechat_subscriptions_*`、`wechat_events_*`、`wechat_wake_info` | M:N 建链、独立读取与精确 ACK |
| 局部上下文 | `wechat_message_context_read` | 按发送时间只读恢复同订阅会话的局部上下文、手机同步历史与合并转发摘要 |
| Outbound 治理 | `outbound_prepare/approve/status/recover/verify`、`wechat_outbound_capabilities` | 草稿审批、状态恢复和严格数据库确认 |
| 附件 | `wechat_attachment_*`、`wechat_read_attachments`、`wechat_read_image`、`wechat_capture_visible_image_preview` | 精确下载、图片/PDF/Office 可视读取、人工辅助视窗预览、上传草稿、受控执行与数据库确认 |
| 腾讯文档 | `tdocs_*`、`tdocs_monitor_*` | 高频读、官方完整能力入口、allowlist 监视、M:N 批次投递与精确 ACK |

上下文按源记录的发送时间排列，同秒用本地消息编号固定次序；编号同时限制续读使用的源快照，不能当发送时间。默认能看到已识别的手机同步历史，方向不能判定时仍为 `unknown`；显式填方向就严格筛选。这不产生新投递或提醒。旧版续读游标若使用不同的排序，应从同一锚点重新读取第一页。

合并转发摘要按既有条目和字符预算展开。能从源卡唯一核对 MD5、大小的图片或普通文件会得到 `attctx_` 引用。它只绑定当前订阅、父卡和卡内序号路径；签发引用不代表文件已找到。用 `wechat_read_image` 或 `wechat_read_attachments` 读取，用 `wechat_attachment_download(event_id="")` 下载原件。仅有校验通过的缩略图时，`auto` 可返回 `quality=preview`；`original` 模式和下载不会用预览代替原件。其它媒体和元数据不足的条目只列摘要。

转发子项默认复用本机微信已缓存的 `Rec` 附件（经现有本地只读解密与 MD5/大小校验链路，仅使用本机已缓存账号密钥，不自动打开微信客户端，也不访问转发卡中的外部链接）；本机尚未缓存时会明确报错。可选地，维护者也可通过 `WECHAT_DOCS_MCP_FORWARDED_EXPORT_ROOT` 指定已获准明文导出目录（`<owner_account_key_sha256>/<route_identity_sha256>/<kind>-<md5>-<byte_count>`）。旧的普通消息附件入口不变。

腾讯文档的 `tdocs_list_nodes` 用 `space_id` 选空间；只在令牌能看见唯一、完整的空间时可省略，旧 `parent_id/page` 用法不变。`tdocs_search` 保留 `pattern/page`，续读可把官方返回的 `next`（数字或数字字符串）直接传为 `offset`。默认按标题搜索，也包括令牌可见的个人文档；只查空间时传 `only_space=true`，会员允许时可显式搜正文。

当前源码包含默认关闭的 Windows 文字与附件发送后端。文字发送不读取或替换剪贴板：目标标题必须先在本地联系人库唯一，执行器以可见窗口完成导航并由 `SessionDraft` 证明空草稿属于精确微信 username，之后才允许隐藏该窗口，通过有超时的同步窗口字符消息写入和发送；草稿写入、清理以及发送后的消息数据库确认都有明确截止时间。完全不做可见导航的隐藏发送仍未启用，正文也不能超过 512 个 UTF-16 单元。附件的产品首选候选是使用标准 20 字节 `CF_HDROP` 的严格无窗口路径，但当前仍为 `candidate=true/enabled=false`：尚未同时证明隐藏状态下的精确 route 身份、整个执行期可见窗口数为零、复杂剪贴板语义恢复和接收端真实可下载。当前执行器仅提供标准 `#32770` 文件选择器这一低打扰回退，以控件身份填写一个已校验的普通文件路径且不替换剪贴板；复杂 OLE、多 TYMED、延迟渲染和 helper 退出后的剪贴板恢复均未获证明，因此不会启用隐藏附件路径。附件开关与文字总开关独立；任一开关缺失、损坏或非布尔时均保持关闭。

每次 UI 执行都记录微信可见时长、执行前后可见窗口数、前台焦点、鼠标和剪贴板语义恢复结果；检测到用户在执行期间移动鼠标、切换焦点或更改剪贴板时，恢复会保守停止，避免覆盖用户的新状态。这些前后观测与累计可见时长用于审计，但在没有独立全程采样器时不能单独证明严格无窗口。

`wechat_read_attachments` 接受两类不可伪造引用：当前 subscription 已投递事件生成的 `att_...`，以及 `wechat_message_context_read` 为同一 subscription 的历史来源行签发的短期 `attctx_...`。后者不会把历史消息写入 event/delivery/PENDING，只在读取时重新核对 route、账号、消息身份、类型、MD5、大小和 source cutoff；篡改、过期、账号切换或来源漂移都会拒绝。图片和表情返回 MCP `ImageContent`；PDF 按页渲染；DOCX/PPTX 先在私有派生目录中用禁宏、隔离配置的 LibreOffice 转成 PDF，再复用同一分页合同。微信 V2 普通图片按 owner account identity 分区使用本机私有 key；旧无归属 key 只有通过精确 DAT 的大小、MD5 和格式验证后才会迁入该账号。解密后的 wxgf 原件完整保留，HEVC 只在私有派生目录中用无窗口 ffmpeg 转成可视 PNG。响应受图片数、总像素和总返回字节三重预算约束，超出时返回稳定 continuation cursor，不能静默漏图或跳页。原件始终记录 SHA-256；XLSX 只下载原件，不自动分页。

当当前账号没有通过目标 DAT 验证的 key 时，普通图片读取返回 `ATTACHMENT_IMAGE_KEY_WAITING`。适配器只允许在一条新图片事件到达后的短窗口执行有截止时间的只读 Weixin 进程扫描；平时不常驻高频盲扫，也不通过点击、窗口消息或可见预览触发 key。`wechat_capture_visible_image_preview` 仍是单独的人工辅助降级：只有用户已手动打开目标查看器并提供确认引用时才可调用，不能替代原件下载，也不能把预览哈希冒充原件哈希。

若近期图片事件已经入账但 hardlink 索引或精确 DAT 实体尚未到达，按需读取会先触发一次无 UI 的 watcher 刷新，并在固定时间预算内等待解密索引/实体出现。`hardlink/hardlink.db` 的单独变化也会触发解密；超时后返回 `ATTACHMENT_IMAGE_WAITING` 并保留同一引用，不会要求用户缩放、截图或重复发送。历史 `attctx_...` 所指原件若在有界核对时仍不存在，则诚实返回 `ATTACHMENT_IMAGE_NOT_AVAILABLE`，不能把人工打开查看器或视窗预览包装成自主原件读取。

若微信后台只落盘了与该消息精确 hardlink 绑定的本地预览，而事件声明的原件仍不可用，读取工具可以返回该预览，但响应必须标记 `quality=preview`、`matches_event_original=false`，同时保留事件声明的原件大小与 MD5；预览自身仍须通过 hardlink 大小与 MD5 校验，不能被描述为原件。

## 状态合同

Outbound 只使用以下状态：

`PREPARED → APPROVED → EXECUTING → SEND_ATTEMPTED → VERIFIED`

失败分支是 `FAILED` 或 `UNKNOWN`。文字只有可信数据库解析层明确标记为 outbound、`origin_source=1`，且正文匹配不可变草稿时才能进入 `VERIFIED`。附件的本机数据库只能证明发送尝试后出现了唯一的目标 route 文件记录，并匹配 MD5 与字节数；它仍须取得带用户来源引用的接收端可见且可下载或已下载确认，才能进入 `VERIFIED`。UI 只完成到 `SEND_ATTEMPTED`，数据库超时、歧义、窗口恢复失败、缺少接收端确认或结果不明都会进入 `UNKNOWN`，绝不自动重发。

## 私有层与安装层

接收方应把私有配置、Token、SQLite、附件和日志放在 `%USERPROFILE%\.codex-toolkit\wechat-docs-mcp`，把版本化服务放在 `%USERPROFILE%\.codex\services\wechat-docs-bridge\releases`，通过 `current / pointers / releases` 切换。`events.sqlite3` 是唯一真相源；JSONL 只能是由 SQLite 事务生成的审计导出。

`binding.example.json` 只提供脱敏 schema v2 模板。真实 route、conversation、授权引用和策略引用必须写入本机私有覆盖，不得提交。

## 文档索引

| 文档 | 内容 |
|---|---|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | M:N 数据流、表结构、迁移与回滚边界 |
| [docs/EVENT_PROTOCOL.md](docs/EVENT_PROTOCOL.md) | subscription、delivery、wake、ACK、outbound 合同 |
| [docs/OPERATIONS.md](docs/OPERATIONS.md) | 私有配置、运行、备份、发布和恢复 |
| [docs/PRIVATE_POLICY_OVERLAY.md](docs/PRIVATE_POLICY_OVERLAY.md) | 公共规则与本机私有策略的分层方式 |
| [docs/TESTING_AND_TROUBLESHOOTING.md](docs/TESTING_AND_TROUBLESHOOTING.md) | 自动测试、迁移演练与真实验收 |
| [docs/DECISIONS_AND_HISTORY.md](docs/DECISIONS_AND_HISTORY.md) | 已放弃路线与当前决策依据 |

`WINDSURF_HANDOFF_20260809.md` 与 `plans/stage-2-ui-observation.md` 是已被数据库路线取代的历史材料。
