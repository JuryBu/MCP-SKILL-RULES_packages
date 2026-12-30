# NapCat QQ 群协作 MCP（可选）

这是一个固定账号、固定任务群与私有通知目标的窄功能协作服务。AI 可以通过 NapCat OneBot HTTP API 向任务群发送运行状态和文本、读取最近消息、上传或下载群文件，也可以把经过身份校验的结构化任务消息路由回已经登记的 Codex 对话。主人私聊或通知群只能由本机私有 binding 预先命名，调用方不能临时指定任意群号或联系人。

第一次在 Codex Desktop 接入时，请先按 `INSTALL-CODEX.md` 完成 Broker、私有绑定、透明 App Server 代理和重启后验收；本文件继续说明协议、安全边界和维护细节。

本目录只包含 MCP 源码、示例绑定、测试和运维脚本，不包含 NapCat 本体、QQ 登录态、二维码、真实账号、真实群号、访问令牌或运行状态。接收方必须自行安装 NapCat 并在本机完成登录；broker 默认不启用本模块，只有设置 `CODEX_TOOLKIT_ENABLE_NAPCAT_MCP=1` 后才暴露 `/napcat/mcp`。

## 工具

| 工具组 | 代表工具 | 用途 |
|---|---|---|
| 状态与目标 | `napcat_status`、`napcat_discover_target` | 检查 OneBot、登录账号和固定群身份 |
| 消息与文件 | `napcat_read_recent`、`napcat_download_file`、`napcat_send_text`、`napcat_group_file_status`、`napcat_send_file`、`napcat_send_chat_file`、`napcat_send_configured_file`、`napcat_send_configured_chat_file` | 按固定群读取、下载、发送与上传；群文件区上传和聊天区文件气泡是两条独立链路；配置群/私聊目标可按目标键发送文件 |
| 任务账本 | `napcat_task_register`、`napcat_task_update`、`napcat_task_status`、`napcat_task_list` | 维护任务、Codex 对话、角色、可信对端、代次和唤醒冷却 |
| 任务完成 | `napcat_task_ack`、`napcat_task_close` | 处理完明确消息序号后确认，任务结束后关闭路由 |
| 送达与重连 | `napcat_delivery_status`、`napcat_connection_request` | 查询对端机器/对话送达状态，或向已知对端对话提出重新建链请求 |
| 主人通知 | `napcat_owner_route_register`、`napcat_owner_alert`、`napcat_owner_route_close` | 把简短人话提醒发到预配置私聊/群聊，并把引用回复送回指定 Codex 对话 |
| 预览与训练事件 | `napcat_preview_*`、`napcat_send_training_event` | 在发送前预览正文，或发送受去重保护的训练状态 |

## 本机配置

先把 `binding.example.json` 复制到 `%USERPROFILE%\.codex-toolkit\napcat-mcp\binding.json`，再填写收件人自己的 QQ 账号、昵称、目标群和预期成员数。示例中的 `ExampleBot`、`ExampleGroup` 与号码均为假数据。OneBot 地址和 token 通过 broker 私密环境提供：

双机任务需要在双方私有 binding 中填写不同的 `controlPlane.localMachine`、可信对端 `trustedPeerQq`，并把 `enabled` 与 `machineIngressEnabled` 同时设为 `true`。这两个开关控制固定任务群的消息扫描、`machine_received` / `conversation_received` 送达回执和回执索引吸收；`targets` 与 `defaultTargetKey` 只服务主人私聊或通知群，不是双机回执前置条件。可先运行 `ops/enable-napcat-machine-ingress.ps1` 做备份、校验和原子启用，再选择性重载 NapCat backend 与 task router。`napcat_status.controlPlane.machineIngressReady=true` 才表示双机回执链路已真正就绪。

`codexWakeMessageVisibility` 只控制自动唤醒的界面显示，不删除服务端历史，也不改变模型收到的内容或业务确认。`hidden` 的设计语义是空闲时开启一轮的首条提醒可见，运行中追加的提醒隐藏；`visible` 则全部可见。可确定活动轮次时使用 `turn/steer`，否则按现有注入规则处理；当前官方 `turn/start` 本身也可向活动轮次追加输入，不能只凭方法名判断是否新开一轮。省略或设为 `visible` 时会持久化 UUID 格式的 `clientUserMessageId`，`hidden` 不携带该 ID，但省略 ID 不等于所有 Desktop 版本都能实时正确隐藏。

针对 Desktop `26.915.4065.0` 的实时视图与历史重建差异，外层代理提供窄范围显示兼容：只处理本桥预登记并绑定到明确服务端消息的隐藏提醒，保留开头、人工消息、visible 模式和原始历史。未知轮次、无法确认的归属及其它协议消息原样通过。该兼容层的边界、准备和验收见 [隐藏提醒兼容说明](docs/wake-visibility.md)。task router 每次唤醒前重新读取 binding，修改显示偏好无需重启路由器；升级外层代理代码则必须核对实际进程是否加载新版本，不能把复制文件当作运行生效。

| 环境变量 | 示例 | 说明 |
|---|---|---|
| `NAPCAT_HTTP_URL` | `http://127.0.0.1:3010` | 仅回环地址的 OneBot HTTP 服务 |
| `NAPCAT_ACCESS_TOKEN` | 不写进同步包 | OneBot Bearer token |
| `NAPCAT_TASK_REGISTRY_PATH` | data root `state/task-registry.json` | 任务、对话、代次、游标、租约与冷却账本 |
| `NAPCAT_CONTROL_STATE_PATH` | data root `state/control-state.json` | 送达回执、重连请求、主人回复路由与控制消息去重状态 |
| `NAPCAT_TASK_ROUTER_INTERVAL_MS` | `30000` | 固定群任务扫描间隔 |
| `NAPCAT_ROUTER_HISTORY_MAX_PAGES` | `40` | 路由恢复时向前分页补扫的最大页数 |
| `NAPCAT_CONTROL_HISTORY_LOOKBACK_MS` | `900000` | 控制消息首次启用时允许进入处理窗口的时间范围 |
| `NAPCAT_DELIVERY_MACHINE_ALERT_MS` | `120000` | 关键送达缺少 `machine_received` 时触发严重告警的等待时间 |
| `NAPCAT_DELIVERY_CONVERSATION_ALERT_MS` | `300000` | 关键送达缺少 `conversation_received` 时触发严重告警的等待时间 |
| `NAPCAT_MCP_BINDING_PATH` | `%USERPROFILE%\.codex-toolkit\napcat-mcp\binding.json` | 固定账号和群绑定 |
| `NAPCAT_MCP_STATE_PATH` | `%USERPROFILE%\.codex-toolkit\napcat-mcp\state\dedupe.json` | 通知去重状态 |
| `NAPCAT_FILE_UPLOAD_TIMEOUT_MS` | `600000` | 群文件上传最长等待 10 分钟 |
| `NAPCAT_FILE_DOWNLOAD_TIMEOUT_MS` | `600000` | 群文件下载最长等待 10 分钟 |
| `NAPCAT_MAX_FILE_BYTES` | `2147483648` | 单文件默认上限 2 GiB |
| `MCP_SDK_ROOT` | 由 broker 注入 | MCP SDK 的 `dist\esm` 路径 |

`napcat_status` 会分开报告「OneBot HTTP 端口可访问」与「QQ 账号确实在线」。`reachable=true` 只表示本机能访问 OneBot，不能说明 QQ 已登录；只有 `runtimeStatus.online===true`、`runtimeStatus.good===true`、账号身份和所需目标核验都通过时，`ready` 才为 `true`。状态字段缺失、`null` 或明确离线都会按不可发送处理，避免把活着的 HTTP 进程误当成可用 QQ 会话。

缺少 token 时默认拒绝连接。只有测试环境显式设置 `NAPCAT_ALLOW_EMPTY_TOKEN=1` 才允许空 token。

## 去重与未知结果

发送前先把 `dedupe_key` 写成 `pending_send`。收到 NapCat 的 message_id 后立即更新为 `sent_unverified`，随后调用 `get_msg` 验证并更新为 `sent_verified`。

若网络在发送请求后中断、无法判断 QQ 是否已收到，服务保留 `pending_send` 并阻止同一去重键自动重发，避免恢复后重复刷屏。调用者应查看状态并人工决定是否使用新的去重键补发。

跨进程发送锁超过 15 分钟时，服务返回 `STALE_SEND_LOCK` 和锁文件路径，不会自动删锁。先确认旧进程已退出，再检查数据目录中的 `state/dedupe.json`；存在 `pending_send` 时不得自动补发，没有对应状态时可把旧锁改名留证后重试。

## 预配置窗口的近期消息与文件

`napcat_read_configured_recent(target_key, count=20, before_message_id?, include_owner_event_content=true)` 只读查询私有 `binding.controlPlane.targets` 中已获准的群聊或私聊，最多返回50条。普通消息无需@或引用，也无需创建采集绑定；结果保留原消息编号、正文和附件元数据，可下载的文件附件带 `attachment_ref`。当前 `before_message_id` 分页能力尚未验证，传入会返回 `HISTORY_CURSOR_UNVERIFIED`，分页状态为 `unknown`。

`napcat_download_configured_file(target_key, message_id, attachment_ref, destination_dir, name?)` 再次核对登录账号、目标、原消息与附件关系，分别使用群聊或私聊的原生文件接口。`destination_dir` 必须是本机绝对目录，`name` 是可选的单个文件名；不接受URL或裸文件ID，不覆盖已有文件，同名并发只允许一个发布成功。非文件媒体保留元数据并标记 `downloadable=false`；无法核实私聊归属的原消息返回明确错误，且不会改查其它目标。

这两个新入口的内部总期限最多40秒，MCP取消信号贯穿OneBot请求、下载正文和文件管道，旧固定群下载期限保持原行为。结果未知时先核原操作与目标目录，禁止自动重下；文件发布已开始但结果未确认时返回 `outcomeUnknown=true`，清理未完成时带 `cleanupPending` 与临时路径。调用方应保存原结果和文件的大小、SHA256，确认失败与清理完成后再安排显式重试。

## 固定群文件上传

`napcat_send_file` 是「群文件区上传」工具，只接受本机绝对文件路径、可选显示文件名和去重键，不接受群号。上传前会确认文件存在、不是空文件、大小未超限，计算 SHA256，再次校验登录账号和固定绑定群；上传后调用 `get_group_root_files`，按文件名、大小和可用的上传者信息核验。它对应 QQ 群文件窗口里的文件，不等同于聊天消息流里的文件气泡。

群文件上传前默认会调用 `get_group_file_system_info` 检查文件数量，并以 `NAPCAT_GROUP_FILE_COUNT_LIMIT`（默认 1500）作为 QQ 客户端实际数量上限；NapCat 返回的 `limit_count` 只作为诊断参考，因为它可能高于 QQ 客户端真实限制。达到或超过上限时，工具会列出根目录文件，按 `upload_time/modify_time` 从旧到新删除最多 `NAPCAT_GROUP_FILE_CLEANUP_BATCH`（默认 100）个根目录文件，再继续上传。清理只覆盖当前上传目标群，不递归删除文件夹；返回值的 `groupFileCleanup` 会写明检查到的数量、空间字段、删除数量和最多 10 个删除样例。`cleanupNeeded=true`、`deletedCount>0` 且 `failedCount=0` 是已启用数量策略执行成功的正常结果，调用方核对本次上传结果后继续原任务，记录清理摘要。清理失败、目标范围与配置不一致或上传失败时，按实际错误处理对应动作。当前自动维护只按文件数量触发，不按 10GB 容量触发；容量字段曾出现与 QQ 客户端显示不一致的情况，因此只保留为诊断信息，不能作为自动删除依据。

若上传请求超时、连接中断、HTTP 错误或缺少 `file_id`，结果按未知处理，同一去重键不会自动重传。正式训练回包应先完成本地双重验包和外置 SHA256，再上传 ZIP；上传结果、群文件 ID、文件大小和 SHA256 写入回包 manifest。

## 配置目标群文件上传

`napcat_preview_configured_file` 与 `napcat_send_configured_file` 用于把本机文件上传到私有 `binding.controlPlane.targets` 中预先命名的群聊或私聊目标。调用方必须传 `target_key`、本机绝对 `file_path` 和 `dedupe_key`；工具会先校验当前登录账号，群聊目标会校验群名和可选成员数，私聊目标会校验目标在好友列表中。群聊发送使用 NapCat `upload_group_file` 并通过群文件列表回读验证；私聊发送使用 NapCat `upload_private_file`，并尽力从最近私聊历史中回读同名同大小文件。它不会接受临时群号或临时 QQ 号，也不会在配置目标失败时降级到固定 ExampleGroup。

配置目标文件工具不会发送跨机任务文件索引；需要训练机任务回包索引时继续使用固定群的 `napcat_send_file`。原 `napcat_send_file` 仍然只走固定 ExampleGroup/训练群，不会继承 `controlPlane.defaultTargetKey`。

## 聊天区文件气泡

`napcat_preview_chat_file` 与 `napcat_send_chat_file` 使用 OneBot `send_group_msg` 的 file 消息段，把文件显示成固定任务群聊天区里的文件气泡。它与上面的群文件区上传分开命名、分开返回 `fileTransport=chat_attachment`，不会调用 `upload_group_file`，因此不会把群文件区根目录 ID 冒充成聊天附件 ID。带 `task_id/source_machine/target_machine` 时，它会在聊天附件核验成功后追加 `[Codex][TASK_FILE_INDEX]`，索引中写入 `file_transport：chat_attachment`、聊天消息的 `file_id`、`file_message_seq`、`busid`、文件名、大小和 SHA256。

`napcat_preview_configured_chat_file` 与 `napcat_send_configured_chat_file` 面向私有 `controlPlane.targets` 的明确 `target_key`，群聊目标使用 `send_group_msg`，私聊目标使用 `send_private_msg`，都按聊天附件结构核验。配置目标聊天附件工具不会发送跨机任务索引，也不会在目标键失败时退回固定训练群；如需跨机任务索引，应使用固定群 `napcat_send_chat_file`。

媒体消息验证不会再按原始 `[CQ:file,file=本机路径]` 字符串逐字比较，因为 NapCat/OneBot 会把发送态路径改写成接收态的 `file_id/file_size`。MCP 会比较附件结构、文件名、字节数、可用的 `file_id` 与消息身份；`napcat_send_text` 仍只适合文本，调用方不应再手写 CQ 文件段伪装成文字发送。

## 固定群文件读取与下载

`napcat_read_recent` 会从数组消息段或 NapCat 的 `[CQ:file,...]` 文本中提取 `fileId/fileUuid`、文件名、大小和可用的 `busId`。需要取回文件时，把任务文件索引或附件返回的 `fileId` 交给 `napcat_download_file`，同时给出本机绝对保存目录；若索引同时提供 `file_message_seq`、`real_seq`、`busid`、`file_name` 或 `file_bytes`，应一并传入。工具先复核登录账号和固定绑定群，再向 NapCat 获取临时下载地址并流式落盘，返回本地路径、字节数和 SHA256。

下载工具不接受群号或调用方提供的 URL，也不覆盖同名文件。目标文件已存在时应先核对是不是同一份，随后换一个明确文件名或目录，不能静默覆盖已有训练材料。

NapCat 的 `upload_group_file` 返回值和 `get_group_root_files.files[].file_id` 都可能是当前 NapCat 进程内可解码的本地映射，不适合单独当作跨机器下载凭据。任务索引必须同时带文件名、字节数、SHA256 和可定位消息的 `file_message_seq/real_seq`；接收方下载时会先尝试消息附件，再用文件名和大小从群文件根列表解析本机真实可下载 UUID。若只有群文件区记录、没有可见聊天附件，MCP 不再把根文件 ID 发布成已验证的跨机索引。

## 任务账本与 Codex 自动唤醒

`napcat_send_text` 可选传入 `task_id`、`source_machine` 和 `target_machine`，正文会写成 `[Codex][TASK_MESSAGE]` 并包含精确的「任务：<task_id>」行；普通固定群文本也会携带稳定 `delivery_id`，用于区分正文相同的不同发送尝试。`napcat_read_recent` 传同一个 `task_id` 时，只返回扫描范围内匹配该任务的结构化消息，同时给出 `scannedCount` 和 `returnedCount`；没有任务标记的日常聊天不会被当成任务消息。

NapCat 的 `get_group_msg_history` 本来就包含当前账号自己的消息，并把它们解析为 `message_sent/self`；这既可能是真实已发历史，也可能是在 `send_group_msg` 超时后出现的疑似记录。`real_seq` 只是底层 `msgSeq`，不是唯一消息键，单独的消息 ID、`real_seq` 增长或 self 历史记录都不能证明群成员可见。MCP 因此默认从任务读取结果中抑制全部 self 历史记录，并返回 `suppressedSelfHistoryCount` 供诊断；旧字段 `suppressedUnverifiedLocalEchoCount` 暂时保留作兼容别名。

发送结果未知时，原 `dedupe_key` 保持 `pending_send`，后续同 key 调用只分页检查并持久记录群历史线索，绝不自动重发，也绝不因 self 历史出现而升级成功。多条候选、序号复用、缺少序号或没有匹配记录都会保留明确的未决原因；只有独立于本机 self 历史的外部证据才能继续结算。跨机任务以对端 `machine_received` / `conversation_received` 证明真实运输，再以业务回包或 ACK 证明处理完成；普通群消息如需确认用户可见，只能依赖另一个账号观察或人工核对。成功响应后的 `verified` 只表示本机 OneBot 动作与历史字段相互一致，返回中的 `userVisibilityVerified=false` 明确说明它不是群成员可见性回执。

`napcat_send_file` 提供 `task_id`、来源机器和目标机器时，会在文件上传并完成群文件核验后追加 `[Codex][TASK_FILE_INDEX]`，记录文件名、字节数、SHA256 和文件标识。索引发送失败时不会重新上传已核验文件，重试只补索引。

参与任务的发送端和接收端都要调用 `napcat_task_register`，登记相同 `task_id`、本机稳定 `conversation_id`、本机角色、来源/目标机器和可信对端 QQ。`task_id` 应表示长期任务身份，不把每次运行日期当成默认组成；重复实验日期、时间和批次放在 `run_id` 或当前 generation 中。任务路由器每 30 秒读取一次固定群，同一次扫描中的多条合格消息合并成一次唤醒；只有登记任务、可信发送者、正确来源/目标和未确认消息同时满足时才会唤醒对应 Codex 对话。

唤醒提交使用默认 5 分钟的注入租约，防止多个路由进程同时向同一对话写入；存在活动唤醒时，每任务冷却默认 60 秒、最大 120 秒。没有活动唤醒的新 pending 会立即提交，不受历史 `lastWakeAt` 阻塞；已有活动唤醒时，新消息继续写入持久账本并在冷却后合并提醒，精确 ACK 释放旧唤醒后可立即处理下一批。普通消息没有新内容时，已经提醒过但尚未 ACK 的旧消息不会因为计时被反复发送；只有明确登记的双机结构化 task 在 pending 首次持续 12 小时且没有业务 ACK 时，才允许发送一条简短去重提醒，此后每满 12 小时至多再发一条，普通群聊、主人聊天和只读群消息不参与。

每次唤醒携带 `generation`、`wake_id`、全部 `pending_message_seqs`、本次 `new_message_seqs` 和 `previously_pending_message_seqs`。模型实际处理完一条或多条后，调用 `napcat_task_ack`，明确传 `expected_generation=唤醒提示中的 generation`、该消息所在唤醒的 `wake_id`，并在 `processed_message_seqs` 中只列出已完成消息；未列出的消息继续待处理。旧唤醒的迟到 ACK 只确认明确列出的消息，不能清除后来消息。`pending_through_message_seq` 仅保留作兼容摘要，不再是整批 ACK 边界。`napcat_task_update` 可把单任务冷却调整到 30～120 秒。换对话或修改路由身份时 generation 增加，旧代次不能继续 ACK；任务仍有待处理消息或活动唤醒时，路由换绑会被拒绝，必须先处理或安全恢复账本，不能靠换绑清空现场。

需要对端业务回信的结构化任务在正文或索引中显式写 `reply_required=true`、`expected_reply`、带时区回复期限和 `next_check`。`machine_received` 与 `conversation_received` 只证明运输链路，不是业务回信；预计处理超过 60 秒时接收方先回 `IN_PROGRESS` 和新的检查时间。持续工程按[工程续接规则](../../rules/codex/guidance/engineering-workflow.template.md#八联网波动与恢复检查)，开工时登记或复用每 10～30 分钟的主线续接任务；收到单项业务回信后更新检查点，整条主线未结束时继续保留。自动续接先核真实副作用，不重复发送或执行业务。

生产对话已经长期空闲、但旧版留下多批 `sent` 唤醒且待处理消息仍不能判定完成时，只能使用 `ops/rearm-stale-sent-wake.mjs` 做受控重新提醒。先用 `--prepare` 固定 registry/dedupe/router log 哈希、任务绑定、精确 pending 与 wake 身份，再在确认对话空闲和业务进程为 0 后用 `--execute`；脚本会备份三文件、归档旧 wake、保持消息与 ACK 状态不变，并向同一对话注入恰好一个随机新 `wake_id`。任一身份或文件漂移都会拒绝执行，注入失败则恢复备份；禁止用它代 ACK、清 pending、换 generation 或启动新业务。

`napcat_task_close` 不再接受无条件关闭：调用方必须确认本地没有 pending/active wake、对端已经完成最终交接，并明确这是最终关闭，或给出已经登记、方向兼容且双方握手成功的 `successor_task_id`。任务迁移固定采用「两端先登记后继任务并互发握手 → 验证新路由 → 再关闭旧任务」的顺序；关闭后的任务不会继续扫描或唤醒，不能把先关旧任务当成建新连接的捷径。

## 送达回执、重连请求与主人通知

结构化任务文本和文件索引都会得到稳定 `delivery_id`。接收端路由器识别到可信消息后自动发送 `machine_received`；校验任务绑定并把消息持久化进绑定对话的任务账本后发送 `conversation_received`。任务级 wake cooldown 只控制下一次 `[NAPCAT_TASK_WAKE]` 何时注入，不延迟这项持久化回执。发送端用 `napcat_delivery_status` 查询这两个传输状态。它们只回答「对端机器看到了」「消息已进入目标对话的持久任务账本」，不会确认 UI 提醒已经出现、模型已经理解或业务已经完成，因此绝不能代替上面的显式 `napcat_task_ack`。

跨机器送达对账只使用 `delivery_id`、`task_id`、generation、发送时间和内容哈希；不同 QQ 账号看到的 `message_seq` 只在各自本机历史分页中使用，不能跨账号比较或查询。路由器会从最新页向前补扫到开放任务或控制窗口边界，即使消息已经掉出最近 50 条，也不会因短暂停机或维护窗口永久漏掉。

关键结构化送达在短窗口内仍缺少 `machine_received` 或 `conversation_received` 时，会通过私有 binding 中固定的主人通知群发送一次去重后的严重故障告警；告警包含 task、delivery、缺失层级、影响、是否已执行和当前处置。对应层恢复后只发送一次解除告警。告警属于控制面通知，不携带或 ACK 业务正文，也不依赖跨账号 `message_seq` 关联。

收到跨机投递严重告警后，双方维护对话必须尽快通过维护 task 回一条带原 `delivery_id` 的接警消息，并分别核对发送侧 `napcat_delivery_status`、接收侧 task 绑定/持久账本、router 状态和当前 wake 租约。不得因告警自动重发业务消息、替生产对话 ACK、关闭 task，或按跨账号 `message_seq` 猜测状态。消息已持久化但仍在合法 wake cooldown 内时属于「已投递、待提醒」，不能按对话失联处置，也不应仅为消除投递告警而降低生产 task 的提醒冷却；真实缺失则由维护对话修复路由并等待系统发送去重后的恢复通知，随后回报最终处置。

控制面第一次在启用状态下成功读取群历史时，会把当前可信业务消息快照的两阶段回执键写入基线，并持久化 `businessReceiptBootstrapAt`；这些历史消息不补发 `machine_received` 或 `conversation_received`，避免把群历史刷成一屏回执。业务基线不依赖 QQ 时间戳或两台电脑的时钟，写入后也不会随进程或电脑重启改变，因此机器离线期间后来到达的消息仍会在恢复扫描后正常补回执。首次启用时只有最近 15 分钟内且时间可核验的建链请求允许进入处理窗口，更旧或时间无效的请求只记为历史基线；已经确认或发送结果未知的控制回执按稳定键去重，不会因扫描器重启自动重发。

意外关闭任务时，可以调用 `napcat_connection_request`。首次请求只在这条控制消息中交换 `source_conversation_id` 与 `target_conversation_id`，接收端校验可信机器后把回拨地址持久保存；以后反向重连可传 `reply_to_request_id`，或用稳定的 `previous_task_id` 自动恢复对端地址。普通任务消息、文件索引和 heartbeat 不携带双方 conversationId，不会持续挤占 QQ 单条消息空间。工具只负责唤醒和提出请求，不会替对端创建、更新或绑定任务；对端仍需自行核对身份并调用 `napcat_task_register`，两边完成握手后才能恢复正式消息或关闭旧连接。

主人通知先用 `napcat_owner_route_register` 把内部 `route_key` 绑定到本机 Codex 对话与私有 `target_key`，再用 `napcat_owner_alert` 发送简短、自然、方便主人直接阅读的提醒。首次登记或关闭后重开路由时，控制面会把目标当前已有的最近消息保存为基线，旧私聊历史不会被重新注入；路由开放期间已经确认或缓冲的消息身份也会持久保存，backend 重启不会回放。发送成功后，控制面只在本机保存「QQ 消息 ID → route_key → conversationId」映射，不把路由字段写进给主人看的正文；私聊末尾默认追加「引用此条回复即可」，群聊默认追加「引用此条并 @ 当前机器账号回复即可」，调用方也可用 `reply_hint` 换成更符合语境的短提示。

私聊必须引用对应通知，群聊必须引用对应通知并 @ 本机 NapCat 账号；系统只按被引用通知的 QQ 消息 ID 精确恢复 `route_key` 与 `conversationId`，不根据语义、发送时间或“最近开放路由”猜测目标，也不会广播给其它对话。主人单独发送图片、文件、转发、表情等无明确文字指令的消息时，扫描器只把附件元数据写入该路由的持久缓冲，不立即唤醒 Codex；后续出现明确文字时再把缓冲附件和文字合并成一次可见唤醒，提交失败则保留缓冲等待重试。扫描器只把匹配回复送回绑定对话，普通私聊、普通群消息和其它任务不会触发。滚动升级期间仍兼容旧的可见 `route_key` 回复，但新通知不再生成这种格式。真实 QQ、群号和目标映射只存在于私有 binding，公开示例只放占位值。

维护升级默认等待所有活跃唤醒自然完成；确需在任务暂停期间保留未 ACK 唤醒时，可显式给 `ops/update-codex-napcat-bridge.ps1` 传 `-PreserveActiveWakes`。脚本会先进入维护态并停止任务路由器，再校验任务绑定、generation、逐消息账本和唤醒批次完全不变，之后才允许切换代码；它不会替模型 ACK，也不会清除待处理消息。

仅修改 NapCat MCP 后端与任务路由、App Server 透明中转和模型流量看门人相关文件哈希完全未变时，可同时传 `-BackendOnlyHotReload`。升级器会证明两类代理关键文件逐个相同，只重载 NapCat broker 子进程并重启监督器和任务路由器，不结束 Codex，也不中断当前代理连接；任一代理文件变化时会拒绝该模式，必须改走完整升级。

维护发布按无感升级设计：实现、测试、干净包、回滚演练和双端影子验证全部在隔离环境完成，生产侧只执行已验证候选的约 1～2 分钟后端热切与健康检查，通常不需要生产停工，也不应反复找业务主线开放窗口。只有实时业务确实依赖该信道、存在不可保护状态或必须完整切换代理时，才携带候选身份、回滚入口和实时门槛协调一次短窗口。

## Codex App Server 透明中转

原生蓝点和侧边栏未读状态只会出现在 Codex Desktop 自己持有的 App Server 连接上。直接启动另一份 App Server 虽然能把文字写进对话存储，却不能通知当前 Desktop 刷新。可选透明中转使用下面的连接方式，把 Desktop 的原始流量双向转发给官方 App Server，同时允许 NapCat 在同一条已初始化连接上先恢复已登记任务，再提交一条带 `wake_id` 的唤醒消息：

```text
Codex Desktop -> ws://127.0.0.1:18432 透明中转 -> ws://127.0.0.1:18433 官方 App Server（默认；冲突时自动换空闲端口）
NapCat task router -> http://127.0.0.1:18431/v1/subscriptions + /v1/wakes
```

`18432` 是 Codex Desktop 始终使用的固定入口；透明中转先监听该端口，再探测或启动官方 App Server。Desktop 提前连接时，初始化请求会留在受条数和总字节双重限制的内存队列中，并在上游就绪后继续发送，避免开机竞态表现成 `ECONNREFUSED` 或 WebSocket 1005。官方 App Server 的上游端口只在本机回环地址中使用。受管 App Server 停止时最长等待 120 秒，并同时确认子进程和仍由真实进程承载的监听都已消失；Windows 端口表若只残留一个查不到进程实体的旧 PID，则记录为 `staleListener`，允许新代理改用空闲回环端口，不能因此把升级永久卡在维护态。默认上游端口被真实历史进程占用时同样选择空闲端口并记录实际地址；所有可结束实例仍须通过精确 PID、命令行、路径和端口校验，禁止按进程名结束 Codex。代理运行期间还会比较当前最新 `codex.exe` 的路径、修改时间和文件大小；只有 Desktop 已断开、代理客户端数为 0，并且新候选通过独立探针时，才结束旧受管 App Server 并切换到新版本，避免 Codex 更新后长期沿用旧 App Server，也避免在线会话被强制中断。

更新脚本不会终止 Codex Desktop。便携包会启动隐藏激活器，等待当前 Codex 与代理连接自然断开后，再干净重启受管代理并热重载 NapCat backend；用户只需正常退出 Codex、等待约 10 秒后重新打开，不需要重启 Windows。

未来版本若确需退出 Codex 或重启 Windows，验收必须覆盖最后收尾而不只看代码复制：激活器应完成 `activated=true`、`pendingActivation=false`、`restartCodexRequired=false`；超时、撤销或失败应恢复 router 并清除本次维护留下的 `task-router.stop`/maintenance；Windows 登录后共享 broker 必须使用包内 Node 绝对路径自动启动，再核对 router 连续扫描、open task 与私有账本无漂移。任一项未满足都不能报升级完成。

控制端口只监听回环地址并要求随机 Bearer token。task router 会从任务账本所在的 `state` 目录自动发现 `codex-app-server-proxy-runtime.json` 与 `codex-app-server-proxy-token.txt`；发现任一代理产物后必须走透明中转，配置残缺或代理不可达时暂停自动唤醒并报错，禁止静默退回独立 App Server。任务订阅同时绑定 `task_id`、generation、conversation ID、本机角色、来源/目标机器和可信 QQ，订阅接口只登记绑定并确认 Desktop 在线，真正唤醒时才执行一次 `thread/resume`，并通过 `excludeTurns=true` 只取任务元数据和当前运行状态，不重复拉取整段历史。同一个 `wake_id` 在任何并发、超时或重启情况下最多提交一次。可见模式的 `clientUserMessageId` 在请求发送前写入唤醒日志，同一次逻辑唤醒重试只复用原值，不把 UUID 当作去重边界。若 App Server 在正常会话中退出，透明中转会关闭当前 Desktop 连接，让 Desktop 重新建立一条权威会话并补齐状态；它不会在旧连接上猜测重放普通请求或通知。已经写出但没有得到确定结果的 `turn/start` 或 `turn/steer` 记为 `unknown`，不会自动补发。WebSocket 显式允许大型合法帧，但只解析小型控制消息，大帧保持原始二进制转发；队列、发送缓冲和心跳都有上限，超限或半开连接会主动断开并触发权威重连。proxy、supervisor 和 task router 的单实例恢复同时核对 PID、runner 路径、runtime/lock 路径、随机实例 token、监听端口与状态心跳，不能只因某个 PID 仍存在就认定旧实例健康。

协议探针、唤醒日志、控制 token、运行状态和 fallback 请求都保存在私有 data root。唤醒日志损坏、协议不兼容、代理连续恢复失败或维护状态不可读时，系统采取两层降级：当前自动唤醒立即暂停；监督器在固定群发送一条去重告警并保留本地 incident 状态。看门狗随后清除用户级 `CODEX_APP_SERVER_WS_URL`，让下一次普通 Codex 启动回到官方原生路径。这个设计保证代理故障不会持续阻止 Codex 打开，但无法承诺未来任意 Codex 版本永不改变内部协议；不兼容时必须以「暂停自动化、保留任务、恢复原生启动」结束，不能猜协议继续写入。

升级验收必须使用两端各自独立登记的测试 task 和测试对话，不能拿正式 open task 试错。两台机器同步同一公开提交并正常重启 Codex 后，由两端维护对话互发唯一测试消息；主人需要在目标测试对话尚未打开时亲眼确认侧边栏未读标记，随后确认消息实时可见、只出现一次、测试对话能正常处理并 ACK。两端都通过后才能恢复正式自动路由；只有后端日志、对话存储写入或重启后才看见消息，均不算通过。测试 task 完成后应关闭，正式 task 的 generation、游标、租约和绑定保持不变。

透明中转还会只读监督普通 `turn/start` 到首个真实回合内容事件的耗时。`turn/started`、侧栏摘要和连接状态不算模型已经开始输出；只有 item 生命周期、正文/推理增量、工具事件、计划或 diff 更新才算有效进展。超过 60 秒仍没有这类事件时只记录异常，不中断、不重发、不修改官方回合状态；若随后恢复或无输出结束，会再记录对应结局。异常文件按外层 App Server 与内层模型流量两层分别保存到私有 state root，每个 JSONL 最多 4 MiB、最多 8 份、保留 7 天；只含散列身份、阶段、时间和错误类别，不保存提示词、回复、OAuth 请求头、工具参数或文件正文。

桌面连接可为已完成但没有可见摘要的推理片段显示「推理片段1已收到，摘要为空」。编号表示连续空摘要片段，收到真实推理摘要、正文或文字增量后，下一段空摘要从1重新计数；重复事件不会额外增加编号。编号只在已知顺序时使用，部分历史页使用不带编号的同义提示；真实摘要或可见推理文字保持原样。占位只存在于发送给已识别 Codex Desktop 客户端的 item 和历史返回中，不修改 App Server 存储、上游请求、加密推理内容或超时计时。未识别客户端、进行中的未完成片段、未知协议和超出原 JSON 解析预算的消息继续原样转发。构造代理时可用 `reasoningPlaceholderEnabled: false` 关闭此显示功能。

显示状态有固定内存、轮次、条目和请求额度。某一轮超过条目或字节额度时，只让该轮保留原始显示并释放条目状态，不永久关闭其它对话的占位；同时活动轮已满时，不丢弃仍在活动的真实文字。完成、失败、取消及非活动历史状态可回收，失败或取消本身不等于每个 reasoning item 已完成。历史中已淘汰或无法可靠关联的内容继续原透，服务器通过唯一 `turn/start` 回应确认的新轮可正常继续显示，不因有限历史记录长期累积而停用。重复在途 RPC ID 的所有回应均原透，并在实际回应收齐后释放关联，不重复计入字节额度。

控制端状态提供 `capacityBypasses`、`lastCapacity`、`suspendedTurns` 和 `turnHistoryBytes`，用于区分单轮保留原始显示与整个连接停用。模块由外层代理静态加载，部署新模块需要相关任务结束后的外层/AppServer重开窗口，不能把文件替换等同于在线热加载。

## Codex 模型流量看门人

App Server 透明中转负责 Desktop 与本机 App Server 的连接和未读提醒；模型流量看门人解决的是另一层问题：普通回答请求已经发往 OpenAI，但长时间没有任何正文、推理增量或工具调用参数返回，界面只能一直转圈。它作为只监听回环地址的 HTTP 中转插在 Codex 与 OpenAI 之间，不修改或重编 `codex.exe`：

```text
Codex -> http://127.0.0.1:18435/backend-api/codex -> OpenAI
```

普通模型请求的首个有效输出等待默认是实际编码请求体余量加40秒。上传余量默认每MiB加33555ms，约按每请求0.25Mbps估算；默认128MiB请求上限对应4295040ms。使用编码后实际发送体积，旧配置中的显式上限仍须同步核对，详见[上传等待配置](docs/model-stream-upload-allowance.md)。本地接收和解压不计入普通首输出等待；响应头、状态心跳、Node发送完成用于记录传输阶段，有效模型输出单独判定。

共享请求暂存额度覆盖接收、等待检查和本地写出期间的编码请求包。检查器完成字节克隆后清除原Buffer引用，本地写出结束或连接关闭后释放相应内存额度。受管恢复通过现有请求暂存与显式重放许可再次发送原体，客户端续接则按新输入处理；取消立即结束下游交付，符合下文条件的WS旧流最多继续保留300毫秒，其余上游立即关闭。本地写出状态与上游接纳状态分别记录，同时接收的请求仍受容量保护，编码额度单独统计，进程及解压峰值另行控制。

可追踪的同一失败链发生合格的本地首输出超时后，下一次原生尝试把基准临时改为90秒，之后回到40秒，各次重传仍有自己的体积余量。加长机会只领取一次，领取后取消或连接失败也会消耗；没有首输出超时的取消不会授予机会，并发旧请求取消不会撤销后来授予的机会。受管恢复模式下，无输出且无工具交付的临时连接故障按退避持续恢复，可随时取消，总次数不封顶。已有输出的连接恢复交给原生客户端，代理保留工具交付及上下文压缩边界；其它有限重试分类继续沿用成熟策略。

启用增量WS后，首个请求发送完整上下文，后续沿同连接发送差分；新连接从完整输入重建。无输出的WS连接失败尝试两次后自动使用完整HTTP保底，请求过大或1009立即改走HTTP。随后仅在自然新请求到达、冷却已过时试回WS，失败冷却依次为1、5、15分钟，成功清零。额度、认证、安全及永久错误说明原因后结束；普通停止保留本地说明与可收叠IDLE，连续三个无业务进展回合保留GOAL硬停止。死亡worker遗留的未知操作保持账本保护和明确失败，新回合可继续，既有工具结果不重新执行。

受管原生 WebSocket 遇到迟迟没有第一段输出时，首次尝试仍按原期限处理。若上游已接收请求但一直没有内容，第一次超时后原有规则允许重试，代理只会在同一请求的第二次尝试中考虑多等一次。第二次也必须已接收、没有正文、推理、工具或执行迹象，并在临近截止时由当前连接回复本次探测。默认 120 秒的生成等待可延到 180 秒；上传时间另计。保活帧不能反复续期，收到实际进度后恢复原有进度超时。断开和取消照常处理，预热、压缩、内部记忆、HTTP 和容量重试不使用这次延长。

增量比较只忽略已经确认属于原生回合追踪的字段，包括来源分类和父回合归属；实际发送的metadata保持原样，未知字段及正文、图片、工具参数仍参与完整比较。下游取消时，已被上游接受、发包结束且已有业务输出的活跃WS请求可以隔离保留最多300毫秒，期限从第一次取消起固定，连续插话不延长。期间不再把旧正文或工具交付给下游，只有真实完成终态与下一请求完整历史都匹配时才沿用缓存；超时、迟到输出造成前缀不符、修改历史或连接失效时完整重建。当前端点不支持的远端steer和stream_id不会被假定可用，正在生成中的插话仍可能需要完整上传。旧流隔离保留期间，队列中的请求提前收到本地SSE首头，由原生客户端决定是否取消；取消的排队请求不再发送。

工具参数已经开始输出、尚未完成可执行工具交付时，若因连续40秒无有效进度而中断，可追踪的同一线程/回合下一次原生请求的未完成工具参数阶段将使用90秒进度期限。每条重试链只使用一次，之后恢复40秒；领取后取消也会消耗，成功完成后清理状态。首输出和工具参数分别领取机会，互不消耗，身份无法追踪的请求不领取。`turn_attempt_started`分别记录期限、编码体积余量、无进度等待余额和两种加长标记；`first_progress_observed`记录实际首次有效输出时刻。受管runner将重试、连续空回合、业务进展和停止记录保存到私有恢复文件，切换及故障恢复保留这四类状态。

普通流式模式到达首输出或有效进度期限时，若仍有真实上游保活、尚未确认持续流式且不处于工具准备/完成阶段，可进入一次集中交付探测。同一来源、账号和模型最多每 10 分钟获得一次探测机会，并发请求不能重复领取。成功完成的集中交付才记为集中模式，迟到但真实分段输出的成功响应不改变下一请求的默认检查，短流证据不足时保持未知。

普通请求和集中交付使用同一失败链的 300 秒无有效进度等待余额。每次上传余量及客户端重连间隔不扣余额，失败重试不会重补已经消耗的余额；新的有效输出开始一个新的无进度等待区间，健康持续生成不受整轮 300 秒墙钟限制。心跳、已处理序号或重复完成项不会补余额，进度身份随失败链保存。没有稳定序号的文本增量原样通过，不能按相同文字去重，因为合法输出也可能重复同一词。

`downstream_cancelled` 记录下游响应在正常结束前关闭。停止按钮、插话、应用退出等来源需要结合原生事件判断。事件记录 `closeTrigger`、响应结束/销毁/已发送响应头及请求中止/接收完整状态，不记录请求正文、工具参数或请求头。`requestComplete`记录本机接收情况，上游接收进度另查实际传输证据。调查时分别核对同一线程的App Server事件、待收消息和后续回合状态。取消后下游立即停止，符合条件的WS旧流按上述固定短窗口隔离保留，未完成参数保持未完成，代理不会因取消额外重放请求。

集中判定要求正文或工具参数在不超过 100 毫秒的短时段集中到达且累计至少 256 字符；流式恢复要求同一输出通道至少 8 个增量、80% 为不超过 256 字符的小段、持续至少 1.5 秒并跨越至少 4 个时间段。使用网络数据块接收时间，不把同一批数据解析出的许多事件误认成持续流式。只有完整成功才更新状态，失败、取消和压缩控制不更新交付模式。

探测和集中模式还有独立的 90 秒上游失活期限，启动时使用同一体积余量；真实事件或已验证的部分内容可以刷新连接活跃时间，但心跳不补无进度余额。失活后仅在尚未交付不可重放工作、仍有余额时允许原生重试。余额耗尽或已完成本地工具的安全终态会停止本轮并缓存终态，重复请求不会再次生成，工具提交前仍核对当前期限。现有工具准备/完成保护可能更早到达，用户可随时取消。

压缩请求从协议分类为压缩起使用独立的 600 秒单次截止，分类后的请求体接收、检查及上游等待共用该截止，晚到压缩帧不重置。取消不写入普通聊天的等待终态缓存，失败返回压缩错误或原生重试信号，不生成普通 assistant 成功提示；真实压缩产物及 opaque 字段原样通过。

模式只按来源、账号和模型的组合哈希隔离保存到私有 `state/codex-model-adaptive-delivery.json`，最多 256 项，24 小时过期；不保存原始账号、请求正文或认证信息，损坏状态会记录诊断并退回默认模式。日志记录探测、模式改变、迟到流式和预算停止，不弹窗、不发 QQ 提醒、不伪造模型进度。runner 的 `CODEX_MODEL_STREAM_PROXY_ADAPTIVE_WAIT_LIMIT_MS` 默认及最大值为 `300000`，`CODEX_MODEL_STREAM_PROXY_UPSTREAM_IDLE_TIMEOUT_MS` 默认为 `90000`。

客户端函数调用已开始但尚未交付参数时，每条请求可使用一次固定 120 秒准备期限；重复开始事件和心跳不能延长，真实参数增量或参数完成会退出准备期限。准备或工具完成阶段的本地超时明确区分于网络断流；仅限未交付参数的纯本地函数准备，或尚未放行的上下文控制完成确认，在没有已交付可执行工具或实质内容时允许最多3次请求的有限原生重试，其余本地阶段超时停止并说明原因。带非空加密内容且身份未重复的推理完成项可以刷新空闲计时，但不代表工具执行或业务完成，也不能续长固定准备期限。

已有文字或工具名称不再被误判为工具已经执行，因此不会仅凭这些事件禁止重试。客户端可执行的工具完成事件会暂存，只有收到真正的 `response.completed` 后才交付给 Codex；断流后的保护性收尾不会补成一个可执行工具调用。恢复模块保留上游响应身份和已经输出的信息。重试耗尽后保留信息并正常结束当前回合，明确的额度或永久错误不无尽重试；同一任务连续三个不同回合都没有业务内容时保留真实失败，供原生 Goal 停止自动续跑。

`new_context` 属于受保护的上下文控制工具，不因工具名称出现就放弃重试。旧摘要压缩路径仍要求真实成功结果，失败不得伪造摘要；它的失败不适用普通回合的正常收尾保证。预热及独立记忆接口保持各自路径，不把普通模型流保护扩大成对所有接口的承诺。代理不监控本地 MCP、Sandbox 或工具执行时间，本地工具完成后的下一次模型请求会得到一个新的独立看门周期。公开更新不会替接收机启用实验性功能或覆盖其私有配置。

热更新兼容性检查将 `adaptive-delivery.mjs`、`codex-stream-recovery.mjs`、`tool-preparation-deadline.mjs`、`partial-response-progress.mjs`、`tool-delivery-profile.mjs` 和 `reasoning-progress.mjs` 与模型流代理主模块一起视为受保护文件；只改这些依赖也不能走仅后端热更新。代理会把未完成 SSE 帧中的语义内容增长视作进度，忽略重复心跳和重复 reasoning；私有哈希 profile 精确命中时，工具准备窗由默认 120 秒延长至 300 秒，首个参数增量立即切换至参数阶段的有效进度期限，通常为 40 秒，单次工具输入重试延长机会为 90 秒，普通正文和可执行工具完成后仍使用普通期限。

Codex 仍负责 ChatGPT 登录和 OAuth 生命周期。看门人只在内存中转发 Codex 已附带的请求头，不记录请求头、请求体或 Authorization；运行日志只保存请求身份的哈希、阶段、耗时和计数。进程由现有监督器启动，运行状态写入私有 data root。代理故障时不会自动重启共享 broker、NapCat 或其它 MCP。

两层异常日志使用相同的 thread/turn 散列时才能标为精确关联；只有其中一项或完全缺失时分别标为 `ambiguous` 或 `none`，禁止凭相近时间强行认定同一请求。原生 `codex_app__list_threads/read_thread/send_message_to_thread` 如果在 Codex 自己的工具调用桥里尚未送达 App Server，不会出现在这两层日志中；这类故障按 Rules 的一次有界调用和分页降级处理。

启用前先运行 `ops/start-codex-model-stream-proxy.ps1` 并检查 `/health`，再用 `ops/switch-codex-model-stream-proxy.ps1 -Action Preview` 查看将要修改的 `config.toml`；`-Action Apply` 会保存原文件的精确字节备份并原子切换自定义模型提供方，完成后需要正常退出并重新打开 Codex 一次。`-Action Rollback` 会恢复原字节配置；回退后再次打开 Codex 即回到官方直连，不需要替换 `codex.exe`。官方 Codex 更新通常不会覆盖这个独立服务和配置，但每次 Codex 升级后仍应先验证自定义 provider、Responses 路径和 ChatGPT 登录转发合同没有变化。

## 安全更新与回滚

公开代码目录和私有 data root 必须分开。推荐代码安装到 `%USERPROFILE%\.codex\services\napcat-bridge\current`，绑定、任务账本、控制状态、ACK 游标、唤醒租约、心跳、日志、二维码和登录态继续留在 `%USERPROFILE%\.codex-toolkit\napcat-mcp`。GitHub 更新不得整目录覆盖 data root，也不得把接收机私有文件反向复制进仓库。`control-state.json` 固定与任务账本共享 data root；升级器会备份并迁移旧代码目录中的同名状态，若两处同时存在且内容不同则拒绝切换，保留两份文件等待人工核对。

监督器和登录脚本在尝试登录前会检查当前启动模式所需文件。NapCat node 包模式要求 `launcher-user.bat`、`napcat.bat`、`node.exe`、`index.js` 与 `napcat.mjs`；固定 QQ 模式要求指定的 `QQ.exe`、`napcat.mjs`、`NapCatWinBootMain.exe` 与 `NapCatWinBootHook.dll`。两种模式不能混用：node 包在绑定了 `expectedSelfId` 时，人工扫码登录和无人值守快登都必须走 `launcher-user.bat "<expectedSelfId>"`，只有没有绑定账号的旧环境才允许回退 `napcat.bat`；固定 QQ 模式才由 BootMain 注入独立 `QQ.exe`。核心文件缺失时状态应明确为 `NAPCAT_RUNTIME_INCOMPLETE`，自动登录暂停且不会生成或索要二维码；这通常表示安装损坏或安全软件隔离，不等于快速登录授权过期。恢复时应先核对安全软件记录，再从相同 NapCat 版本的官方发布包恢复文件并校验哈希，不能用关闭安全软件或排除整个目录代替诊断。

面向日常使用者的安装应优先采用「先准备、后退出 Codex 激活」：候选代码、私有路径和登录计划任务先在不触碰当前 Codex 进程的情况下写好，隐藏激活器等待 Codex 与代理自然断开后，只清理受管代理和它启动的官方 App Server。用户正常退出 Codex、等待约 10 秒再打开即可，不需要重启 Windows；任何清理失败都必须保留旧任务和本地状态、暂停自动唤醒并报警，不能终止 Codex Desktop 或按进程名误杀其它实例。

```powershell
# 在仓库根目录执行；首次迁移计划任务时加 -MigrateAutostart
$brokerRoot = (Resolve-Path ".\mcps\broker").Path
./mcps/napcat-mcp/ops/update-codex-napcat-bridge.ps1 `
  -BrokerRoot $brokerRoot `
  -SourceCommit "<git-commit>" `
  -MigrateAutostart

# 检查代理、监督器和任务路由
./mcps/napcat-mcp/ops/get-codex-app-server-proxy-status.ps1
./mcps/napcat-mcp/ops/get-napcat-supervisor-status.ps1
./mcps/napcat-mcp/ops/get-napcat-task-router-status.ps1
```

更新器先从当前进程或 broker 私有配置解析真实 `MCP_SDK_ROOT`；训练机只有 `CODEX_TOOLKIT_BROKER_ROOT` 时，也会按 broker 的真实目录布局，从其父目录下的同级 `memory-store/node_modules` 推导 SDK。路径缺失时直接拒绝升级；路径有效后，先在独立候选目录执行 `npm ci`、语法检查和完整测试，三项全部通过才创建维护标记、等待或保护 `wakePending/activeWakeId`、备份任务账本与私有环境并进入安装。候选检查失败时只删除隔离候选，不写维护状态、不停止 task router、watchdog、透明代理或 App Server，不修改或重载 broker，也不中断当前 Codex。候选通过后才替换公开代码，停止并恢复实际需要切换的 router/supervisor/proxy，最后只重载 broker 的 NapCat backend。broker PID 和其他 MCP 前端 session 保持不变。更新前后会比较每个任务的对话绑定、角色、可信对端、generation、open/closed 状态、last seen/ACK、冷却、租约和 active wake，任何意外变化都会停止完成流程并留下告警。更新输出中的 `sourceCommit`、`activated` 和 `pendingActivation` 是运行态依据：只有 `activated=true` 且 `pendingActivation=false` 才表示新版本已经运行，候选写入或文件复制完成不能冒充热重载完成。

监督器恢复 broker 时优先读取受管 `service-manifest.json` 中的 `broker.startScript`，并要求 `broker.brokerScript` 的父目录与本次传入的 `BrokerRoot` 完全一致；这样 NapCat `CodeRoot` 与便携 broker release 分离安装时不会再从错误目录猜启动器。清单缺字段、路径不存在或归属不一致都会在启动前安全拒绝，不会误拉起另一套 broker。

便携同步包的顶层入口源码位于 `package/APPLY-NAPCAT-APPSERVER-UPGRADE.ps1`。它不负责在线修改 broker：`-ValidateOnly` 可在 broker 更新前先做无运行态副作用的 NapCat 候选预检；正式安装时再逐文件证明目标机 broker 已由 `Update-CodexMcpBroker.ps1` 更新到与包内相同的快照，然后调用受保护更新器。证明失败或候选验证失败时，它不会停止 watchdog、透明代理或 App Server，不复制 broker 文件，也不重启计划任务；这条入口必须随公开源码和同步包一起测试，不能只验证内部 updater。

便携包升级顺序固定为：先运行 `APPLY-NAPCAT-APPSERVER-UPGRADE.ps1 -ValidateOnly`，确认候选源码、依赖与测试全部通过；再运行 `Update-CodexMcpBroker.ps1` 更新共享 broker；最后运行不带 `-ValidateOnly` 的 NapCat 升级入口完成受保护切换。不得把 broker 更新或任何停服动作放在候选验证之前。

只修改任务路由、账本、监督器、MCP backend 或 `codex-thread-bridge.mjs` 时可以使用 `-BackendOnlyHotReload`：该模式会停止并恢复 task router 与 supervisor、定向重载 NapCat backend，但保持 App Server 透明中转、模型流量看门人、受管 App Server、Codex Desktop 连接和其他 MCP session 不变。已经加载的 `codex-app-server-proxy*.mjs` 或 `codex-model-stream-proxy*.mjs` 变化时必须改走完整受保护更新；仅启停/状态脚本变化时可以随普通后端更新写入，待下一次独立生命周期操作生效。只有 App Server 连接配置或模型 provider 配置发生变化时才需要正常退出并重新打开 Codex。维护文件中只有 `automationBridge` 原因时，监督器允许启动 task router 核对代理唤醒日志并自愈；包升级、回滚、认证或协议异常仍会继续拦截自动路由。

首次启用透明中转后需要彻底退出并正常打开 Codex 一次，让 Desktop 继承新的 `CODEX_APP_SERVER_WS_URL`。以后仍按原方式启动 Codex。更新失败时不要手工删除 task；运行 `rollback-codex-napcat-bridge.ps1` 恢复上一个代码备份，或者保留维护状态等待排查。若上一个代理也无法恢复，更新器会清除用户级代理 URL、写入 fallback 请求，并让下一次 Codex 启动走官方原生路径；回滚同样只重载 NapCat backend，不重启整个 broker。

## 心跳进程

`src/heartbeat-runner.mjs` 是普通后台进程，不注册服务，也不设置开机启动。它每轮重新读取数据目录中的 `heartbeat.json`，向固定群发送 `heartbeat` 事件，并把 PID、最近尝试、最近成功、下次尝试和错误写入 `state/heartbeat-runtime.json`，简化日志写入 `state/heartbeat.jsonl`。

整机关机、Windows 卡死、runner 被终止、QQ 或 NapCat 离线后，心跳都会停止。缺失心跳因此能作为失联线索，但本机死亡时无法主动发送“我死了”；真正的超时报警仍应由群外接收端判断。

`ops/` 中还提供任务路由器与 `CodexNapCatSupervisor` 的启动、停止、状态和登录后自动启动脚本。监督器是当前 Windows 用户下的隐藏普通进程，不是系统服务；它同时核对 broker 健康与进程、NapCat OneBot 与进程、Codex 进程和 open task，条件齐全才保持任务路由运行。NapCat 完全未运行时才尝试无二维码快速登录；已有进程且 OneBot 端口仍可达但 QQ 状态暂时报 `online=false` 时，只把发送门槛降为未就绪并记录诊断，不再把活进程当僵尸停止。无二维码快登超时或账号不符时，登录脚本会结束本次启动的隐藏进程树，避免留下一个拿不到二维码、又阻止后续恢复的僵尸 NapCat。

监督器对 broker 的判断使用 `/health?endpoint=napcat&deep=1`，必须完成 NapCat 子后端的只读 `tools/list` 往返才算健康。只有 14588 端口或 broker 主进程仍在、但子 transport 已断开的情况会被识别并恢复；恢复不会读取群消息、发送内容、ACK 或重放先前结果未知的工具调用。

有人值守恢复时直接运行 `ops/start-napcat-login.ps1`：脚本不传 `-NoQr` 时走普通人工登录流程，不读取 DPAPI 密码回退凭据，也不强行把 binding 中的 `expectedSelfId` 拼成快速登录参数，避免快速票据失效时卡在隐藏进程里却不显示二维码或安全验证。脚本同时兼容 Node 一键包的 `napcat/cache/qrcode.png` 与旧 Shell 布局的 `cache/qrcode.png`；人工模式遇到 QQ 安全验证链接时会把链接复制到剪贴板并延长等待窗口，让浏览器验证有时间回写登录票据。监督器默认传 `-NoQr -NoPasswordFallback`，只尝试该账号已有的本地快速登录票据，不在无人值守路径撞密码或验证码。检测到二维码、安全验证、人机验证、登录态失效，或 DPAPI 凭据无法解密时，登录脚本返回 `NAPCAT_MANUAL_LOGIN_REQUIRED` 并持续阻断自动登录，不再按 30 分钟复查窗口重新拉起登录器。真实 OneBot 在线会立即解除阻断；需要重新尝试人工登录时必须由有人值守的显式登录脚本或外部恢复动作触发，因此不会在无人值守桌面弹二维码，也不会按普通冷却周期反复制造登录尝试。

监督器主日志 `state/supervisor.jsonl` 使用有界 JSONL 轮转，避免长期运行后长到数百 MB 阻塞排障读取；同时写入 `state/supervisor-diagnostics.jsonl` 作为轻量诊断流，只记录端口/在线/进程数/登录阻断/重启动作/错误码等排障字段，不记录 token、私聊目标或密码等敏感信息。定位「为什么掉登录」时优先看诊断流，再按时间点回查主日志与 NapCat 登录日志。

QQ 服务端主动返回 `KickedOffLine` 或「用户身份已失效」时，本地快速登录票据可能已经不可用。需要无人值守恢复时，可由账号主人在本机交互式运行 `ops/set-napcat-quick-login-credential.ps1`，输入一次账号密码。脚本只在内存中计算密码 MD5，使用 Windows DPAPI CurrentUser 加密后写入私有 data root 的 `private/napcat-login/credential.json`；专用 `napcat-login` 目录在写入前即限制为当前用户与 SYSTEM FullControl，公开仓库、binding、日志和普通环境配置均不保存明文、MD5 或可枚举的账号哈希。登录脚本只把解密后的 MD5 放入新启动的 NapCat 子进程环境，不拼入命令行，并尽量缩短 PowerShell 托管字符串的引用生命周期；受 .NET 字符串和 NapCat 上游环境变量接口限制，这不等于对内存或子进程环境做了可证明的物理擦除，同一 Windows 用户的恶意进程或内存转储仍属于信任边界。MD5 仍属于密码等价物，因此不得复制到其它机器、上传仓库、写入命令行或保存进普通环境配置；训练机必须由训练机主人在当地 Windows 用户下单独配置。

加密密码回退保留为有人值守的显式诊断路线。确需诊断时，调用方必须显式传入 `noPasswordFallback: false`，并只在私有凭据已存在、且登录脚本处于 `-NoQr` 模式时启用。登录器先清除继承的快速登录账号、密码和 MD5 环境变量，再按本次授权填写子进程环境；只有本次实际使用密码回退且日志确认密码失效时才禁用对应凭据。`-NoQr` 看到二维码时，会为已经启用的密码回退保留 15～45 秒；密码失败、验证码、新设备或异常设备验证会转入人工登录阻断。OneBot 仍可访问但 QQ 暂时报离线时，监督器保留进程并记录状态；端口不可达且进程持续无响应时，才按恢复阈值重新核验归属和创建时间，通过保留的进程句柄逐个停止已确认的 NapCat 进程。真实在线后清除跨重启保留的离线计时。QQ 风控、验证码或设备授权失效时，需要账号主人在本机完成验证。

进程归属由 `src/napcat-process-identity.mjs` 与 `ops/napcat-process-identity.ps1` 使用同一规则判断：确切的 NapCat 启动入口、当前运行目录中精确的 `NapCatWinBootHook.dll` 模块，以及创建时间相符的父子关系。普通桌面 QQ 可以与 NapCat 使用相同的 QQ 安装路径和默认数据目录，这两项相同仍按各自的运行证据分类。模块读取失败、创建时间缺失或残留来源不清时返回 `NAPCAT_PROCESS_SCAN_UNKNOWN`，保留现场并暂停自动拉起。登录入口的两次进程检查使用相同规则，并通过实际数据目录身份对应的全局互斥锁串行登录。登录失败后的清理保留本次启动树的句柄，检查未退出或来源未知的后代；清理无法确认时明确报错，停止下一次尝试。

监督器清理残留进程前重新核验整份快照，出现新的受管进程时先保留现场；停止操作只使用已核实且保留的进程句柄，随后再次扫描，仍有受管或未知进程时报告 `NAPCAT_PROCESS_CLEANUP_UNVERIFIED`。维护时可由维护入口建立自有 `state/supervisor-maintenance.json`，`start-napcat-supervisor.ps1` 会在任何启动操作前返回 `reason=maintenance` 并保留现有停止标记。该标记只控制后续启动，正在运行的监督器须正常退出并核验锁与进程状态后再替换依赖；维护结束由创建者核对身份后清除自己的标记。

需要让机器人 QQ 不受日常桌面 QQ 自动升级影响时，优先使用完整 NapCat node 包，或把一个经过官方签名验证、且被当前 NapCat PacketBackend 精确支持的 QQ 版本放在独立目录。当前 `ops/set-napcat-runtime.ps1` 默认拒绝低于 NapCat 官方最低支持 build `40768` 的 QQ 包，防止重新切到已知会触发「文件已损坏，请重新安装 QQ」的旧运行包。私有 `napcat-runtime.json` 至少记录 `napCatRoot`；只有固定 QQ 模式才记录绝对 `qqExePath`。`ops/set-napcat-runtime.ps1 -ValidateOnly` 会先核对 node 包入口或 QQ 签名、QQ 版本、`napcat.mjs` 中的精确 `版本-x64` 映射、必需文件和可选 SHA256，全程不写运行态；去掉 `-ValidateOnly` 后才会原字节备份旧 runtime、原子写入新路径并复核，失败自动恢复。输出中的 `backupPath` 可交给同一脚本的 `-Rollback -BackupPath <path>` 精确回退。独立路径启用后，登录脚本会直接使用该 runtime，不再读取系统 QQ 注册表；未配置 runtime 的旧安装仍保持原行为。

NapCat node 包配置 `qqUserDataDir` 时还必须确认干净 profile 贯穿到 QQNT 启动路径。脚本现在会检查并按需补丁 `napcat/napcat.mjs` 中的 `core.dataPath` 与 QQNT 启动数据目录函数，让 `NAPCAT_QQ_USER_DATA_DIR` 同时覆盖两处；`-ValidateOnly` 只报告 `nodeUserDataPatch.wouldChange`，正式应用会把 `napcat.mjs` 原字节备份到同一回滚目录并在补丁点缺失时拒绝继续。否则会出现 runtime 配置看似指向独立目录，但真实缓存仍写进 `Documents\Tencent Files\<QQ号>` 的风险，进而把快速登录票据、QQNT 缓存和风控现场混在一起。WebUI 的 token 页面只是 NapCat 管理面板登录，不代表 QQ 已在线；发送门槛仍以 `napcat_status` 中 OneBot 可达、账号匹配、`runtimeStatus.online=true` 和绑定群校验同时通过为准。

`install-napcat-autostart.ps1 -StartNow` 只注册固定名称的当前用户登录计划任务，替换前会导出同名旧任务并记录回滚状态。`remove-napcat-autostart.ps1` 只移除该固定任务，并在存在备份时恢复前任任务。所有运行状态默认写入接收方的 `.codex-toolkit/napcat-mcp` 数据目录，不写回源码目录。

## 已知兼容性说明

不同 NapCat / OneBot 构建对群文件标识和 `busid` 的接受范围仍可能不同。本快照按 NapCat v4.17.53 的实际实现区分原始 `fileUuid` 与根文件临时 `file_id`，并覆盖缓存失效后的历史刷新重试；正式使用前仍应在接收方版本上验证上传、索引、读取、重启后下载和 SHA256 闭环。

## 安全边界

- 调用时不能指定 group_id，目标群只能来自本机 `binding.json`
- 读取和发送前都核对 self_id、群名和成员数
- 文件工具不接受 URL，只上传本机普通文件
- token 不写 stdout、工具结果或普通日志
- 任务路由只接受登记任务、可信对端、正确机器方向与当前 generation
- ACK 不能回退、不能超过扫描游标，也不能确认尚未处理的消息
- 不开放撤回、踢人、禁言、群管理和任意消息接口
- Computer Use 仅作为人工备用，不是此 MCP 的依赖
