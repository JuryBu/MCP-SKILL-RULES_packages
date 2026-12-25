# SuperSwarm MCP

> 当前状态：**Stage 1（Rust 核心 + OpenAI `dot` 满血云端蜂群）、Stage 2（双机同源核心 + 训练机 Gemini 多号自动早关页高并发执行器 + 本机只读状态看板）及 V2/V2.1 高并发稳定化与实战体验升级均已真机全链路通关；V2.1.1 ～ V2.2.20 核心及执行器均已无损上线（其中 V2.2.1-C、V2.2.5、V2.2.6、V2.2.7、V2.2.12、V2.2.17、V2.2.18 与 V2.2.20 仅更新开发机核心、沿用训练机对应现役执行器，V2.2.13+ 仅更新训练机执行器，V2.2.1-D、V2.2.2、V2.2.3、V2.2.4、V2.2.8、V2.2.9、V2.2.10、V2.2.11、V2.2.14、V2.2.15、V2.2.16 与 V2.2.19 双机同步升级合龙）：**
> - **核心能力（V2.2 ～ V2.2.20）**：**Dot 零定时队列单门铃合并、软突发预算、真领单自愈与后台黑匣子诊断（V2.2.20）**：① **队列级单未决门铃合并 + 每账号滚动软突发预算**：同队列多笔 `queued` Dot 任务合并为单条未决门铃并彻底取消 90s / 240s 盲催（保留 `defer_notify` 首次到期唤醒、运行中租约临期提醒与 `task.updated` 且为后两者留 `2` 席保底），每账号滚动软控 `<= 18 次/小时`、`<= 360 次/天`（支持配置 `dot_event_hourly_budget` / `dot_event_daily_budget`），`HTTP 429` 独立拉宽退避（`60s..=600s`），有效规避平台 `30 runs/h` 事件限流并配合「单次唤醒循环翻页领空」大幅放大吞吐；② **无定时判活、两阶段热改派与 6 档退避自愈**：彻底撤销 65 分钟空载 `cloud_background_stalled` 误判、解除无 30 分钟定时后的 `last_poll_at` 恢复死锁，将退避阶梯延伸为 6 档（`15m → 30m → 60m → 120m → 240m → 480m`）覆盖长冷却窗；修正无催铃下 `mark_suspect_with_subs` 比对锚点与无替代槽漏记嫌疑，区分「本地预算延后 / 纯轮询无订阅」与「已 2xx 投递未领单」确保绝不误罚健康槽；新增 `dot_require_live_subscription` 支持对无活动订阅的 Dot 槽禁新派（全池无活订阅返清晰 `NO_LIVE_SUBSCRIPTION` 提示）；`events/subscribe` 合规兼容 `ttlMs: null` 并对长默认 TTL 叠加 `10%` 向下相位抖动错峰，新订阅验证通过后仅解锁半开试探而不盲清执行面嫌疑；③ **后台远程诊断黑匣子与可选无浏览器拍醒钩子**：私有控制面新增 `GET /v1/dot-diagnostics?hours=24&limit=80` 持久化输出每槽合并省铃率、本地预算、2xx 投递、领单/首报、热改派与退避自愈事件时间线（优雅停服自动强刷落盘）；内置默认关闭的可选 `[dot_wake]` 跨重启 12 小时冷却白名单拍醒钩子（配合仓外纯标准库 `dotmail_wake.py` 强制 TLS 仅向自有账号注册邮箱对应 Dotmail 发纯文本拍醒）；同步优化非白名单 `worker_release` 退单在存在 `progress.summary` 时清洗剥离零宽字符并透传末次进度摘要；**远端 12 工具定义继续保持 7,474 字节原指纹逐字节零改动**；**全系统彻底清零 Gemini `mode="chat"` 测速并全迁 `mode="task"`（V2.2.19）**：经 `register.capabilities.gemini_task_speed_v1` 双向协商，控制面新发起与补测的 Gemini 流式测速全面锁定 `mode="task"`、`requested_effort=null`（入口与回报双端严拒任意非空思考档位与非法模式），不再生成任何新的 `chat` 测速记录，未升级旧执行器安全拒派且仅允许既有在途 `chat` 票确认关页并保留 300 秒限流冷却；默认 `max_duration_sec` 提升至 `240` 秒（支持 `60..=360` 秒）并统一 `+60` 秒报告与租约裕量适配 `carbon/task` 长思考；旧 `chat` 补测票与连败计数独立隔离不串台；离线标定继续严守 `baseline_eligible` 严格空载契约，并在同默认型号缺失空载时按「稳定并发优先于变载」采用已核实的 V3/`tok_est_v2` `task` 并发实测（透出 `v_cloud_load_status`，绝不冒充空载基线），内嵌看板清晰分行展示 `task` 与历史 `chat` 对照；**远端 12 工具定义继续保持 7,474 字节原指纹逐字节零改动**；**对外业务入口全面禁用 Gemini `mode="chat"`（V2.2.18）**：彻底封死对外 `swarm_spawn` 单发/批量入参及 `[gemini_defaults]` 私有配置的 `mode="chat"`（统一锁定仅支持 `mode="task"` 且禁传 `effort`，误传 `chat` 立即返回 `MODE_UNSUPPORTED_FOR_PROVIDER` 明确指引切 `task`，杜绝无法早关页导致训练机浏览器页锁死与工具配额受限），同步收窄本地工具 Schema 枚举及 `pool_status.providers.gemini_web.{modes, mode_efforts}` 仅披露 `["task"]` / `{"task": []}`；**远端 12 工具定义继续保持逐字节零改动**；**Dot 巡检心跳观测、有界指数退避复验与防撞死墙（V2.2.17）**：① **零写事务巡检心跳观测（`PollLedger`）**：远端 `list_tasks` 继续严守纯读事务零写盘，在内存实时记录各 Dot 槽的 `last_poll_at` / `poll_idle_sec`、`last_subscribe_at` 与脱敏 `last_subscribe_error`（覆盖 `callback_url` 校验及全部 8 类回调错误码，迟到错误不覆写更新的成功订阅），由周期维护按 60 秒节流持久化至 `poll:dot:{slot}`，并借助 `poll:meta:liveness` 支持 `<= 5` 分钟短窗热切连续性继承（长停机/休眠自动重置冷启动保护窗避免误判假死）；② **拆 24h 永不复验死锁与有界指数退避**：统一 `recommend_until = max(suspect_at + 24h, avoid_until)` 消除跨 24h 边界幽灵封锁；疑似哑槽避让窗按复验失败次数指数递增 `15m → 30m → 60m → 120m`（封顶 2 小时，覆盖 270s 静音热改派、单槽 900s 未领过期与 300s 领单零首报死胎）；复验单认领后未收到真实首报前经 `dot_reprobe_pending_*` 保持单笔并发上限 `(1, 1)`，仅在收到心跳、进度、有效工作区读写（本地 `swarm_send` 绝不误清）、交卷、退单或全新订阅验证通过后解锁满容，彻底堵死「领单即洗白逃逸退避」；③ **6 态诊断与防撞死墙**：在 `pool_status(include_slots=true)`（紧凑视图省略健康默认态与空键守住线缆预算）与 `list_accounts` 露出 `reprobe_failures` 及 6 态 `diagnosis`（`healthy` / `no_subscription` / `suspect_avoiding` / `suspect_reprobe_ready` / `suspect_awaiting_poll` / `cloud_background_stalled`）；`failures == 0` 保留唯一 1 次有护栏的主动单笔复验（严守 `units == 1`、`used == 0`、未超 `soft_cap`、血条非极危 `band <= 1` 且严格服从 `tier` 与人工优先级，不挪用热改派或测速单），复验失败后仅在观测到云端真实恢复新 `list_tasks` 时才放行下一轮主动复验，连续 65 分钟零巡检实锤 `cloud_background_stalled` 后停止拿业务单撞死墙；**远端 12 工具定义继续保持逐字节零改动**；**Dot 领单零首报自动回收热改派与跨公网 Runner 窗口加固（V2.2.16）**：① **Dot 领单零首报自动回收并无损热改派**：新增可配 `dot_first_report_timeout_sec`（默认 `300` 秒、设 `0` 关闭、非零 `clamp(60, 3600)`）；普通业务 Dot 单在认领后超期且严格确认零活动与零副作用（以 `claimed_at` 为统一下界核验零心跳、零进度、零读写盘及 `dot_had_io_activity`、零跨代 `ReadLedger` 读记录【写事务内持 `reports` 锁串行化杜绝 `workspace_list` MVCC 竞态，同时守住零写事务契约】、零产物/半成品/分块上传、零 `verified_runtime` 且非 `file_busy`）时，由周期维护自动废除旧租约（保留单调递增 `lease_generation`、旧证必拒）、以独立 `dot_first_report_rerouted_at` 刷新新槽排队期限（不写 `available_at` 免疫 NTP 回拨）、热改派至池内健康且有活门铃的替代 Dot 槽并立刻按铃，同时联动原槽门铃嫌疑打标（`suspected=true` + `resubscribe_recommended=true`，通过 `stalled.last_activity_at` 区分真实活动重置与连死冷却防误标与漏标，无健康槽耗至过期时亦补标）及连续 2 次失速 `auto_stalled_cooldown`；`set_account_state` 触发的槽位迁移严格不越界触碰运行中单；`swarm_collect` 详情视图在发生改派时按需透出 `reroute_count` 与 `dot_first_report_reroutes`；② **Runner 窗口抗隧道抖动加固**：将默认 `offline_threshold_sec` 与 `lease_ttl_sec` 由 `20s / 45s` 提升至 `60s / 180s`（支持 `[runner]` 配置显式覆盖），避免大附件跨公网隧道拥塞遇单次超时触发假离线与 `stale_generation` 雪崩；**远端 12 工具定义继续保持逐字节零改动**；**自然化测速双栈协商、跨槽轮转避毒、Dot 门铃防假自愈与幽灵页锁根修（V2.2.15）**：① **Gemini 测速去测试腔双栈协商**：新增 `register.capabilities.gemini_natural_prompt_v3` 能力位与 `natural_prose_zh_v1`（`prompt_version: 3`）成对校验（支持老执行器零重启无缝兼容 `high_entropy_zh_en_v1` / `v2`，并在内置看板折叠区展示题库版本）；② **测速选槽轮转与双层避毒**：新增通道级单调序号 `pick_seq` LRU 跨槽轮转、模型级/通道级 60 分钟自动避毒，以及 Dot 24 小时血条分档优先保护（跳过 24 小时疑似哑槽并避免误冷历史兼容槽）；③ **Dot 门铃防假自愈与提前换新**：`list_tasks` 常驻回传 `subscription_health.{live, active_count, expires_at, remaining_sec}` 直接激活 30 分钟云端巡检「距到期不足 4 小时提前自动换新」；通过持久化校验历史订阅封堵 410/退订/存量/截断路径下的旧 `sub.id` 同址续约假自愈（仅全新订阅 ID 挑战通过或真实认领成功才解除嫌疑）；疑似哑槽在 15 分钟避让窗结束后自动收紧有效并发为单笔原子试探并严格排在全部健康槽之后；④ **90 秒幽灵页锁根治**：修复 `runner/approval.rs` 在同源关页探针回报遇模型新活动、`pending_steers` 递增 `message_seq` 或 `tx.file_busy` 时漏清 `approval_probe_pending` 导致遗留 90 秒 `holds_page` 页锁封死测速待派窗的问题（零 409 轻键释放，不凭 `last_activity_at` 抢物理页锁）；**远端 12 工具定义继续保持 7,475 字节原指纹逐字节零改动**；**结构化未知短答补测与连续熔断（V2.2.14）**：经 `capabilities.gemini_short_turn_verify` 协商启用未知极短答（`1..=160` 码点）窄分支最多 1 次冷却补测票（原组 `created_at + 15m` 窗、服务端 60 秒冷却未满返回 `HTTP 409 SAMPLE_RETRY_COOLDOWN` + `retry_after_sec`）、`redb` 持久化连续 2 组未知短答熔断（任一有效成绩清零）与新旧票分表隔离；**Dot 门铃防静默停摆、270 秒无损热改派、云端自愈信号与测速租约硬上限（V2.2.12）**：① **Dot 早探测无损热改派**：保留原有 90 秒 / 240 秒两轮有限补铃，新增可配 `dot_reroute_after_sec`（默认 `270` 秒、设 `0` 关闭，留足第二铃投递与回执后 30 秒缓冲）；普通未领 `queued` Dot 任务在同槽超期且池内存在其他健康可用 Dot 槽时，同事务原子热改派至健康槽并立即按铃（不延长原 900 秒总期限、最多 2 跳不回跳、旧槽迟领必返 `TASK_NOT_FOUND`、临期 `<=120` 秒或无健康余量不死循环）；② **哑槽避让与云端自重订信号解耦**：触发无新领取且发生热改派的原槽独立记录 15 分钟排单避让窗（不触碰人工/限额冷却 `cooldown_until`）与 24 小时自重订提示，并在远程 `list_tasks.subscription_health` 与本地 `pool_status(include_slots=true)` / `list_accounts` 同步透出 `suspected` / `suspect_until` / `resubscribe_recommended` / `resubscribe_until`；配合 Dot 云端原生每 30 分钟静默定时巡检实现「平时零打扰、见信号先建新订阅验证再停旧订阅」的零空窗全自动自愈（疑似/待重订态跳过 5 分钟免验证快续，同址换代保护在途运行单未发临期提醒并拦截迟到 410，支持先建 B 后退 A 零误伤，仅真实挑战重订或成功普通新领清零）；③ **Dot 采样租约硬上限**：新 Dot 测速单每段自首次认领起固定 `900` 秒硬上限（保留更短显式租期，超期按失败结案不补投，不影响普通业务长租约与 `ALREADY_CLAIMED` 防重），同步修复缺二段草稿时首段过期异常回滚；**远端 12 工具定义继续保持 7,475 字节原指纹逐字节零改动**；**测速体系严谨度升级（V2.2.11）**：升级 `tok_est_v2` 中文估词与原始字速并列展示、分离 `experience_valid` 与 `baseline_eligible`、Dot 支持 `requested_effort` 透传与 `dot_progress_diff` `target_bytes`（最高 `20,000 B`）、Gemini 经 `gemini_speed_v2` 能力协商支持 `max_duration_sec` 最高 360 秒与预建长连 `preconnected_stream` 前端滞后观测（`render_lag_ms`）；**24 小时血条感知调度、实战韧性与全链路测速可信度根修（V2.2.10）**：① **24h 血条感知调度器**：`pool_manage(action="set_slot_caps")` 支持按账号热配 `daily_budget_hours`（`0..=168`，传 `0` 清除），核心在派生表维护 15 分钟账号活跃时长整桶（`u128` 毫秒累加）叠加在途已用时长，按健康/软刹车/极危分档与压力比实现「能者多劳＋最小撞限额」自动分流并在 `list_accounts`（超过单页请沿 `next_cursor` 翻页取全）与 `pool_status(include_slots=true)` 露出 `budget`（注：窗口两端按 15 分钟整桶覆盖计，为本地估算血条而非上游官方精确余额）；② **订阅健康探测与韧性加固**：`list_accounts` / `pool_status` 新增 `subscription` 在线态（校核有效性与账号授权）并在 410/过期后自动停用失效订阅；Gemini 自动自愈唤醒与 `approval_report` 可选 `clear_reason: "generating"` 均获同代有界软续租（换代清零、默认心跳单调不减租、严禁死租约复活）；Windows 外部 `workspace(rw)` 显式覆写已校验的只读目标文件时经句柄级安全检验（排重解析点/硬链接/目录且绝不触碰只读 `outbox/`）安全清只读覆写并支持失败回滚；`release_task` 同步校验退单运行档对齐；③ **全链路测速可信度根修与有限补测契约**：删除无配置时隐式回退旧 `GPT-6.3 Astra` 路径；Dot 长短文严格以子代理交卷证据为准、分段记录 `runtime_evidence`、省略请求档仅接受一致合法实报且首段未核全即止损终结；Gemini 测速引入 `diagnostics_v2` 开关与 10 个可选脱敏诊断字段（归属、回缩、三态判停、关页确认、网络锚点与 `prompt_version: 2`），保留原有 29/31 键向后兼容；看板与 `/api/samples` 按终判组汇总全部尝试并跨未知档累计连续无效次数（修复历史详情 `runtimeLabel` 渲染），核心严格输出 `group_final` / `released` / `retry_eligible` / `terminal_reason`，支持单源触发脚本在 `retry_of_group_id` 15 分钟窗内至多补测 1 次（禁止补测链、核心不自发重测），未证实关页设 15 分钟回收上限且换新进程（`boot_instance_id` 变更）可安全回收核心占位；**远端 12 工具定义继续保持 7,475 字节原指纹逐字节零改动**；**Gemini 丢证同代自愈与安全拒答自动止损（V2.2.9）**：① `POST /runner/v1/approval_report` 新增 `platform_transient_error` 与 `policy_refusal` 两个同级只读 `outcome`（均要求独立巡检且 `approval_kind: null`，完全向后兼容旧版执行器）；② 当 Gemini 在途任务遇平台临时报错回滚上下文或停笔未交卷（`platform_transient_error` / `finished_without_complete`，共享每任务 2 次自动补催总上限）触发自动恢复续聊时，核心在同一写事务签发短时（`<= 15` 分钟且不超过 `lease_expires_at`）、一次性、仅存哈希并绑定 `(task_id, slot_id, lease_generation, lease_hash, recovery_nonce)` 的恢复 `claim_token_hint`，仅随自动补催发往原对话（普通业务 `swarm_send`/`follow_up` 绝不携带且零明文落日志/账本）；`claim_task` 验过一次性恢复码后原子消耗资格并安全换发新 `lease_token`（并发仅一胜、旧凭证立废、**严保原 `lease_generation` 不变**防 `PageHold`/执行器账本错配，新增内部 `upload_generation` 隔离旧未完成半块同时保留已提交 `manifest` 成品与旧日志）；恢复后的首次 `heartbeat_task` 与 `report_progress` 从已 `ack` 位置按 `op_id` 去重补回漏收 `pending_steers`（普通同代按已送达位置判断、保留回包丢失后经 `steers_after` 回查路径）；③ 首次上报 `policy_refusal` 时即时暴露 `approval_state` 而不发无效自动补催，同一 `message_seq` 下连续 2 次独立巡检确认拒答且无新活动时，核心自动终结任务为 `failed / TASK_FAILED / POLICY_REFUSAL` 释放槽位并保留已提交产物；**远端 12 工具定义继续保持 7,475 字节原指纹逐字节零改动**；**高规模性能根修、转发并发与六项状态机死锁清零（V2.2.8）**：① 工作区磁盘配额升级为内存增量跟踪与定时清理分离（消除每次拷贝附件/上传分块/每分钟清理对上万历史文件的全盘递归扫描，已清目录打标跳过并快速回收终态 `staging` 碎文件，严保正式 `outbox/` 与双预判/覆盖/硬链接/回滚配额一致性）；② 本机 `stdio` 转发通道解除串行队头阻塞：普通写请求严格 FIFO 保序（配 5xx/断流/坏包未决写熔断与 90 秒转发超时不自动重投），纯只读查询独立有界并发，严守 MCP 握手屏障与唯一 `stdout` 单写者整帧输出，并缓存控制凭据消除重复系统加解密调用；③ 异步运行时扩容至 4 工作线程 / 64 阻塞线程，核心查询与管理热路径迁入阻塞池，`file_write` 落盘前提前释放读快照减少 `redb` 页膨胀，周期维护改先读预检后按需写锁；④ `redb` 缓存提升至 `16 MiB`，新增同事务持久化聚合与时间倒排派生表 `usage_derived_v1`（重启时内存批量聚合重建兼顾秒级启动与回滚自愈），消除 `pool_status`、看板深翻页与 `export_usage` 全表扫；活跃队列 `list_tasks` 直走 `active:` 排序加速；`workspace_list` 免开写事务、只读分块流量低频节流终态汇账；事件与通知泵改为有界分页加按订阅并发投递；OAuth 限流迁入内存滑动窗并拆分审批页 10 分钟与 OTP 30 分钟过期提示；⑤ 根治六项状态机可靠性缺陷：完成通知改 `in_flight` + `30s` 租约（视图展示 `delivering`）并依托幂等去重键对回执未明与崩溃重启做退避重投；`set_account_state(state="enabled")` 默认自动清零冷却实现真解冷；冷却/禁用槽内未发初始 `queued` 单在 Dot 与 Gemini 双平台自动重排至健康槽（Dot 设临期 120 秒防级联保护窗与跳数上限，严保原未领时限）；Dot 连续 2 次领单后零心跳静默冻死触发 `900s` `auto_stalled_cooldown` 并在触发后重置计数；Gemini 根治 `hold.page_open` 边缘死锁、执行器换代重启（`boot_instance_id` 变更）自动复位残留占页与在途测速、回收失配孤儿与终态占页；测速质量与执行器对齐为先判 `short_output` 再判 `bursty`；**远端 12 工具定义继续保持 7,475 字节原指纹逐字节零改动**；**队列跨历史循环翻扫与关页旧序号探针兜底（V2.2.7）**：① 远端 `list_tasks` 由单批读取首 256 条索引改为严格单调推进游标的循环翻扫，自动越过不满足过滤条件的已完成/已取消/已失败/已过期历史记录，直至凑满 `limit` 条可见任务、达到 `384 KiB` 响应预算或扫尽队列前缀，彻底根治单槽累计超过 256 单后首次唤醒查询返回空列表的问题（零数据库迁移，全模块 `.page(` 调用同步核清无同类截空）；② Gemini 网页端早关页任务在网页续问已明确结算（如预发送退回或派发失败）且执行器心跳上报旧序号与明确关页时，允许其参与常规审批卡周期巡检评估而不改变既有派发状态，同时继续严格拦截未结算网页派发窗口、未关页与未来序号，且**远端 12 工具定义继续保持 7,475 字节原指纹零改动**；**Gemini 看图防呆三件套、审批码 30 分钟与长文测速防误杀（V2.2.6）**：① 本地 `swarm_spawn` 描述明确提示「Gemini 看图用 `attachments`（单单建议 `<=10` 张），不用 `workspace_read_image`；动态读图用 `dot`」（本地 6 工具保持 `< 10 KiB`）；受理 `gemini_web` 任务时按最终接单 `provider`、含导入产物在内的实际 `inbox_manifest` 与生效读取规则（`read_globs` 覆盖 `allowed_globs`，仅配 `write_globs` 不触发）做纯观测软提示——附件超过 10 件提醒网页端可能静默丢件，零附件但显式匹配 `.png/.jpg/.jpeg/.webp/.gif` 提醒改放 `attachments` 或改派 `dot`（不阻断派单、不篡改入参、未命中省略 `warnings` 键、批量仅挂命中项且幂等重放严格一致）；远端 `workspace_read_image` 在保留原字段与 `_image` 块完全不变的前提下，仅对 `gemini_web` 附带运行时 `warning` 提示若网页桥接剥离图像块切勿盲猜或用 Base64 填充、尽快退单改走 `attachments` 或 `dot`；② `pool_manage(action="issue_oauth_otp")` 新签审批码（OTP）默认有效期由 10 分钟放宽至 **30 分钟（`1800` 秒）**，并支持可选整数参数 `ttl_seconds`（`60..=3600` 秒，越界或非法类型返回清晰 `INVALID_ARGUMENT`）；注意 OAuth 浏览器授权审批页面会话仍独立计时 **10 分钟**，旧审批页到期后重新发起绑定打开新审批页即可复用同一仍在有效期内的未消费 OTP（一次性消费不变）；③ `dot` 测速质量判定保留全部既有观测指标（`dup_ngram_ratio`/`unique_word_ratio`/`gzip_ratio`）与 64 字符以下短文阈值，长文不再因英文词缀 4 字符重复率单项误拒，改结合折叠归一化后的重复片段覆盖并集、短句模板占比、长空白/标点、顺序码点与换序词表综合判定（常规原创中英长文与技术英语稳定放行，低熵填充稳定拦截）；**号池账号弹仓权重加权分流与可选优先级（V2.2.5）**：支持经 `pool_manage(action="add_account"|"set_slot_caps")` 为各账号按需配置 `weight`（`1..=100`，默认 `1`）与 `priority`（整数，默认 `0`，小值优先），历史旧账号无缝缺省兼容；调度器在 `soft_cap` 保护与偏好之后，按 `priority` → 瞬时加权载荷 → 单调平滑加权游标（Stride Scheduling）分配任务，并在新入/改权/改优先级/解冷时自动对齐同组基线防饥饿暴灌，`list_accounts` 与 `pool_status(include_slots=true)` 完整回显 `weight`/`priority`；**OAuth 2 小时续期、并发刷新短窗与限流脱敏审计（V2.2.5）**：新签及刷新 `access_token` 有效期延长至最长 `7200` 秒，同客户端对直接前代已轮转 `refresh_token` 在 `<15` 秒内并发重交返回 `400 invalid_grant` 而不误吊销胜出 Grant（不补发第二份凭据），超窗或隔代旧码重放仍严格触发吊销；`/mcp` `401` 与 `/oauth/token` 失败输出零明文凭据、带 `time_ms` 毫秒时间戳的 `superswarm_auth` 脱敏审计日志，并具备单进程统一限流（`60` 次/分、`4096` 次/24h、同刻最多 `1` 写工位防阻塞与 `suppressed` 折叠计数）；同步补齐 7 项边界一致性修补（`swarm_collect` `cancelled` 态透出 `release_reason`、`local/collect.rs` 与 `workspace/storage.rs` 统一显式 `target_root: null` 为 `outbox`、非 `TASK_FAILED` 如 `WORKER_REFUSED` 退单摘要不被旧进度遮盖、`recover_unsent` 清空旧 `runner_progress`、`follow_up` 解绑历史 `delivery_model`、执行器视图直接暴露 `capabilities` 且选槽区分能力不足与槽满、`gemini` 型号规范化统一处理点号 `.`）；离线精确账本标定与三栏固定端口看板；**Gemini 网页端正式模型目录升级为 `["helium", "neon", "carbon"]`**，在比较与解析层全链路双向兼容旧名 `4_carbon↔carbon`、`4_neon↔neon`（历史账本与看板原值完整保留，存量槽位不自动偷加 `helium`），已下线模型 `4_hydrogen` / `hydrogen` 仅供历史记录读取、新单（含 `auto`/批量）与测速在别名与回退前直接明确拒绝 `MODEL_UNAVAILABLE` 并指引改用 `helium`；**按模式披露并校验 Gemini 思考等级（V2.2.4 历史演进；V2.2.18 起对外业务派单已全面禁用 `chat`，`pool_status.providers.gemini_web.modes` 仅列 `["task"]`、`mode_efforts` 仅列 `{"task": []}`）**；`POST /runner/v1/register` 持久化读取 `capabilities.gemini_v2_models` / `gemini_chat_effort` 支持双机无损滚动降级；`chat` 按需测速按实核 `(model, effort)` 分桶隔离（旧无档样本单列 `unknown`），严禁将 `chat` 某思考档速度基线套用给 `task`；优先全空槽、无空槽时在业务优先前提下按剩余并发名额放行带载新开线程测速与全机单路全局互斥（样本按 `concurrent_tasks` 区分空载与带载，01 栏清晰标明带载并发数、03 栏仅带载暂不缩放且绝不冲掉空载基线）；`pool_status.providers.dot.model_efforts` 按模型细分合法档位且本地 `swarm_spawn` 毫秒级拒绝不兼容档位（如 `gpt-6.2-astra`/`gpt-6.2-sol` 拒 `persistent` 并提示改用 `ultra` 或省略）；单笔 `unknown_needs_reconcile` 锁槽时原待核单保持 Fail-Closed 不动、允许同槽未发出的合法初始 `queued` 新单自动重排至健康槽并在 `compact` 标注阻塞数（同步修复同毫秒取单顺序抖动）；停笔忘交卷 `finished_without_complete` 的自动催交落为 `not_sent` 时，针对槽忙上报、拉单响应丢失预约到期及未建预约页重开三条未许可路径统一执行 5 秒冷却、页空自动补催（严格共用总限 2 次与同代无新进展红线）；停笔后的手动 `swarm_send` 走 `follow_up` 时通过 `approval_state.manual_message_seq` 与 `nudge_status` 清晰区分 `manual_queued` / `manual_send_permitted` / `manual_sent_unconfirmed`，替换滞留的 `manual_review` 提示且不修改 `auto_nudge_count` 与真实活动时间 `last_activity_at`（迟到网页忙报仅退回旧序号保住后续许可）；`swarm_collect` 的 `summary`/`tail`/`full` 省略 `verify_checksums` 时严校只读 `outbox`，可变 `workspace` 逐件标示 `checksum_verified=false` 及 `checksum_status`（`changed`/`missing`/`unavailable`）并保留提交原 SHA，不再阻断完好 `outbox` 读取（显式 `true` 两处全严校、`false` 不验、`compact` 默认不验）；`release_task` 安全白名单支持显式 `PLATFORM_TRANSIENT`（无产物 Dot 退单自动施加 240 秒可逆微冷却导流）以及 `PARTIAL_DELIVERY` / `NEEDS_LOCAL_VERIFICATION`（不自动重试、不触发冷却），非白名单退单若已有已提交文件明确提示可取回、无文件仍提示原因不详；同步加固 `WORKER_REFUSED` 透传原因码、`add_account` 大小写判重、慢页 90 秒同界、`POST /runner/v1/approval_report` 零增键支持 `cloud_tool_action` / `superswarm_mcp_tool` / `finished_without_complete`（三类自动放行共享 3 次 120 秒续租保底）、`pool_manage(action="set_account_models")` 批量模型白名单、同账号 Dot 丢证重领恢复、`lease_ttl_sec=7200` 与 30 分钟活跃写盘保底续租及本地 `read_globs / write_globs` 分离；双渠道取样严格限定按需手动触发且不开自动定时，**远端 12 工具定义逐字节零改动**。
> - **执行器能力（V2.2 ～ V2.2.19）**：**V2.2.19 `task` 模式全主力流式测速与 Chrome 禁崩溃恢复气泡**：① 声明 `capabilities.gemini_task_speed_v1: true`，默认 `mode="task"` 且 `requested_effort`/`observed_effort` 恒 `null`（严拒 `task` 传思考档），彻底消除普通聊天的能力抽风短答；② 统一隔离新版 Island（`data-testid="spark-thinking-steps"`）与旧版 Angular（`<spark-thinking-steps>`）步骤提纲容器以根治末秒折叠回缩，新增顺序续连流聚合应对 45 秒 `RST_STREAM` 跨流断锚；③ 隔离 Chrome 启动补齐 `--disable-session-crashed-bubble` / `--hide-crash-restore-bubble` / `--noerrdialogs` 并在启动前原子归位 `Default/Preferences` 异常崩溃状态，根治重启后的恢复页面气泡；**V2.2.16 大附件下载并发节流、缓存保留与释页消噪**：① 新增全机回退附件网络下载并发节流器（`attachment-download-limiter.mjs`，默认总并发 `2`、大附件 `>512 KiB` 或未知体积并发上限 `1`，单队列 FIFO 零饥饿、小附件快车道与 `AbortSignal` 安全退队），根治多单同时拉取大扫描 PDF 压垮跨公网隧道；② 本地 SHA-256 缓存预检与网络限流解耦，命中零排队秒返并刷新热缓存 `mtime`；遇可重试 `stale_generation` / `session_superseded` / 槽位暂停与发前瞬错保留完整缓存仅清 `.part.` 碎片，终态/取消/校验错立即清盘并配 30 分钟 TTL 兜底回收；③ 收紧配置与 `download_path` 段级防穿越校验并标记确定性规格错不重试，根治同代重复 `release_pages` 日志刷屏并阻止显式终态被迟到 `stale_generation` 反向降级；**V2.2.13+ ～ V2.2.15 自然中文长文双栈测速、五重采集自证与流式锚定根修**：① 彻底解除 Island `<div role="status">` 单子解包误判回缩与累积流快照撞 8x 上界/尾帧级联误删 Bug；② 废除死板自由文本抽风句式正则罗列，仅保留限流/鉴权/双锚明确安全政策拒答/确定性系统 UI 报错 4 道硬拦截，新增 5 重本轮采集自证并按核心协商条件上报 `short_turn_verified`；③ V2.2.15 新增 `capabilities.gemini_natural_prompt_v3: true` 与按票面 `prompt_profile` 自动切换的无虚构人名自然中文科普长文 + 动态自然中文标题锚点题库（`natural_prose_zh_v1` / `prompt_version: 3`，全 `outcome` 分支严守协议白名单与 `tok_est_v2`，含展开态思考块隔离、原始 Unicode 码点界定防符号膨胀与紧急回退旧核 400 单次安全释槽）；**V2.2.10 离屏防遮挡根修、生成态拆分与测速诊断增强**：① 浏览器启动启用三项防遮挡参数并在启动前自动归位离屏窗口坐标，`openPage` 同步显式激活页生命周期，彻底消除离屏窗口触发 Chromium 遮挡降频导致的 DOM 核验超时；② 巡检将可见停止按钮（`isGenerating`，上报 `clear_reason: "generating"`）与纯加载圈（`hasPendingActivityIndicator`，省略 `clear_reason`）拆离，杜绝骨架屏误续租；③ 测速采样器在 `diagnostics_v2 === true` 时上报 10 个扁平诊断字段（含 `prompt_version: 2` 及非 `completed` 实核模型/档位，旧版严守 31 键兼容），实现双向祖先去重合并正文、流式 `RUN_NONCE` 防误触回缩、三态判停、放开 Island 流端点（`batchexecute`/`GEMINI_WEB_GRAPHQL`/`signaler-pa`）以及仓外持久化 `unconfirmed-speed-pages.json` 跨重启 CDP 探活关页隔离；**V2.2.9 平台报错/拒答短句探测与 V2.2.8 漏参根修**：① 修复 V2.2.8 `_probeCompletionSnapshotOnce` 漏传促销正则参数与 `_probePlatformTaskLimitOnce` 箭头函数漏解构两处静默异常（配真回调函数体隔离单测防 mock 绕过）；② 复用双拍稳态以 4 重误判护栏（排除活跃生成/确认卡/工具卡/代码与末轮 Canvas、支持展开思考面板与多层级中文思考头剥离、隔离侧边栏 `[role="status"]` 防跨会话污染）精准识别 `platform_transient_error` 与 `policy_refusal` 短句并沿 `approval_probes` 上报（判定优先级 `approval > policy_refusal / platform_transient_error > finished_without_complete > clear`，被工具卡/代码护栏拦下的短报错严禁反转落入 `finished_without_complete`）；③ 自动恢复 `claim_prompt` 仅经内存发往原对话、零截图零落盘，并在 `event-logger` 增加 `claim_token_hint` 纵深脱敏规则；**V2.2.8 六项高危稳定性加固**：① `ACTIVE_PAGE_MISSING` 与 `steer` 失败路径显式补传 `pageOpen: false`、单调推进 `messageSeq` 并释槽，全路径补齐实测 `pageOpen` 且修正重连复核在早关模式下错锁 `BUSY`；② `PlaywrightPageAdapter.closePage` 统一下沉共享预算超时与「先 `Target.closeTarget` 后 `browser.close()`」防僵尸页泄漏，活跃页监控发现意外关页立即摘除并释槽；③ 测速采样器隔离单子节点思考标题、拦截正文短报错/限流并校核完成操作栏与 `RUN_NONCE`、加固流式网络锚点过滤；④ 心跳发送加 FIFO 串行锁防并发乱序，关页释放与空闲回收/用量采集异步解耦出心跳主路径；⑤ 保活常驻 Chrome 支持空闲长跑定期/低内存安全轮换重启防系统内核池堆积，执行器本地账本惰性裁剪超期终态条目并修复死代码；⑥ 模型选择触发器由逗号首匹配改为严格分档定位，并支持对输入框上方非模态促销横幅的白名单消隐与限流误判防护；独立抽出模型与思考等级策略模块（`model-effort-policy.mjs`），全面适配 Gemini 网页端去「4」命名与 `Helium`（兼容双槽一致 `data-test-id` 锚点并严防误点「自动」），兼容接受旧下发名 `4_carbon`/`4_neon` 并零浏览器拒收 `4_hydrogen`；仅 `chat` 模式支持下拉二级菜单「思考等级（低/中/高）」选控、DOM 二次读回核验与 `observed_runtime.effort` 上报（主力 `task` 模式零额外点击且绝不报 `effort`）；在 `new_chat + mode==="chat"` 与全部 `follow_up` 发送前自动键入 `@` 精准点选 `Superswarm Mcp` 插入结构化实体（双槽兼容新版 Island Lexical `<strong>` 与旧版 Angular `@Super` 截断过滤/Quill `inline-chip`，并对含换行正文采用合成 `ClipboardEvent('paste')` 原子粘贴 + 逐行 `Shift+Enter` 回退，彻底根治 Island Lexical 多行截断导致实体移除与正文降级），无匹配项清理残留安全降级并记录脱敏审计事件（`new_chat_mcp_attached` / `follow_up_mcp_reattached`，纯文本测速严禁插 `@`）；注册自动声明 `capabilities.gemini_v2_models` 与 `gemini_chat_effort` 配合无损滚动热切；双兼容旧版与新版 `StyleX Island` 确认卡；沙箱 `Cwd:` 白名单覆盖标准云端临时目录并阻断路径穿越；可选仓外私有黑名单硬护栏模式 `auto_approve_blacklist_mode`（公开默认 `false`，启用时仅点一次性允许、物理杜绝点选始终允许，严格拦截支付/账号删改密码 OAuth/个人邮件云盘/公开发帖四类高危卡并上报 `cloud_tool_action`）；审批点击三层防秒关页砍断跨公网审批 POST RPC；多图上传避开 `[capture]` 摄像头单文件框并支持非拍照单文件框逐张兜底；输入聚焦前自动消隐无遮罩层附件悬浮提示（`.mat-mdc-tooltip-surface`）并在顽固遮挡时安全降级聚焦，不破坏弹窗遮罩防护；附件幂等流下载具备瞬态断流（`ECONNRESET`/`aborted`/`!res.complete`）有界退避重试；Google 平台 15 并发硬上限双层秒检速败（排除侧边栏误杀，命中即秒关页 + 单槽冷却 60 秒 + 上报 `reconcile_confirmed_failed` 跳过 `UNKNOWN_NEEDS_RECONCILE`）。

**SuperSwarm MCP** 是一套独立可选装、高速低内存的 Model Context Protocol (MCP) 调度服务与一体化远程任务网关，让本机各端 AI 代理（Antigravity、Codex、Claude Code、Windsurf/Devin、DeepSeek Harness 等）能够通过纯官方合规机制，按需并行调度多个 **OpenAI ChatGPT/Codex `dot`** 账号与多个 **Google Gemini 网页端** 账号。

---

## 核心设计目标

1. **独立选装、轻量无侵入**：与本机核心工具（如 `sandbox`、共享 HTTP 网关）完全解耦。不需要云端多号蜂群的用户零安装、零内存、零网络负担；需要时只需在客户端 MCP 配置中增加一段独立 `stdio` 配置即可随时开关。
2. **100% 官方合规路径（不做逆向反代）**：
   - 不抓 Cookie、不破解上游私有协议；
   - `dot` 账号通过官方 **MCP 2.0 (`2026-07-28`) + MCP Events**（`task.available` Webhook 门铃）秒级唤醒，任务拉取、工作区文件读写与成果提交走统一授权的远程 MCP 端点；
   - 远程访问与交卷采用持久化 **OAuth 2.1 (DCR + PKCE)** 与任务级临时授权租约，服务或电脑重启后无需重新绑定。
3. **极速响应与极低内存（Rust 核心）**：
   - 核心调度器、号池账本（`redb`）、持久化 OAuth/MCP 网关、逻辑入口路由、Windows Job Object 托管包装器（`run-in-job`）与本机只读状态看板均内置于单一 **Rust** 可执行文件（支持 Windows x64 原生编译与 Linux `x86_64-unknown-linux-musl` 静态编译）；
   - 闲时常驻私有内存约 `2~4 MiB`（硬红线 `<= 24 MiB`），100 MiB 流式附件传输峰值私有内存 `< 7 MiB`，本地 `tools/list` 全量 `< 10 KiB`。
4. **逻辑阵列一等抽象（不锁死任何物理服务器）**：
   - 公网入口与跨机执行节点全部抽象为可动态增删替换的逻辑入口/逻辑阵列，绝不硬编码服务器 IP、主机名或固定节点数量。
5. **非文本附件一等公民**：
   - 发卷输入（图片、PDF、代码目录、数据集、HTML/3D 产物等）与交卷产物均原生支持分块续传、SHA-256 完整性校验与多模态看图检查；任务自有交卷箱（`outbox/`）独立于外部工作区挂载权限，支持安全无弹窗落盘。
6. **任务上下文严格隔离与资源守护**：
   - Gemini 网页端执行器由独立 Node 守护（`runner-node/`）驱动系统 Chrome 独立用户目录与 CDP 端口，默认每任务新开全新对话并隔离回收；内置实时物理内存水位熔断、Windows Job Object 零孤儿回收与开发机按需后备自动排空（`drain`）。

---

## 目录结构

```text
mcps/superswarm-mcp/
├── core/                           # Rust 核心（stdio 本地 MCP + 一体化远程网关 + redb 账本 + run-in-job + 本机回环只读看板）
├── runner-node/                    # Gemini 网页端隔离浏览器执行器（Node + playwright-core + 系统 Chrome CDP）
├── docs/
│   ├── PROTOCOL_CONTRACT_V02.md    # 正式协议与工程契约（v0.2）
│   ├── ARCHITECTURE_DRAFT.md       # 总体拓扑与分阶段架构说明
│   ├── DOT_INSTRUCTIONS_TEMPLATE.md# OpenAI dot 接入与常驻协作指令模板
│   └── COLLAB_BOUNDARY.md          # 共享仓库协作与验收门禁说明
└── scripts/
    ├── calibrate_local_telemetry.py# 本机精确账本离线标定与分层留出盲验脚本（输出仓外 cal_v1 配置）
    ├── check_redaction.py          # 全仓隐私脱敏扫描门禁脚本
    ├── cloudflared-config.example.yml # 命名隧道严格路径白名单示例
    └── generate_client_snippet.py  # 五端独立可选装配置片段生成与本地 stdio 探活脚本
```

---

## 平台能力建模（如实区分，绝不强行拉平）

| 平台类型 | 调度与唤醒方式 | 模型与档位能力 | 并发与额度管理 |
|---|---|---|---|
| **GPT / `dot`** | 纯官方 MCP 2.0 Events（`task.available` 门铃）+ 远程 MCP 工具，无需开浏览器；支持单号或多账号按独立主体与专属队列横向扩容；V2.2.5 起支持按账号配置弹仓权重 `weight`（`1..=100`）与 `priority`（小值优先）平滑加权分流（Stride Scheduling，新入/改权/解冷自动对齐同组基线防暴灌），缺省保持等权轮转平摊；`queued` 滞留 90 秒/240 秒自动有限补铃（最多 2 次，已领即止），V2.2.12 起新增可配 `dot_reroute_after_sec=270` 秒无损热改派（留足第二铃投递与回执后 30 秒缓冲、不延原 900 秒总期限、两跳不回跳、旧槽迟领必拒），V2.2.16 起新增可配 `dot_first_report_timeout_sec=300` 秒领单零首报自动回收热改派；疑似哑槽独立维护排单避让窗与 `list_tasks.subscription_health.resubscribe_recommended=true` 信号，V2.2.17 起实时观测各槽 `list_tasks` 巡检心跳（`last_poll_at`/`poll_idle_sec`）并按 6 态 `diagnosis` 驱动有界指数退避（`15m→30m→60m→120m`）单笔安全复验（领单未首报前锁定单笔上限防逃逸），连续 65 分钟零巡检实锤 `cloud_background_stalled` 后自动停止撞死墙，直至云端恢复巡检或前台拍醒重订；单槽连续 2 单无人领自动进入 15 分钟可逆短冷却，收到无产物 `PLATFORM_TRANSIENT` 显式退单自动进入 240 秒可逆微冷却，新单均平滑导流至健康号 | **模型 + 思考档位**（以 `pool_status` 实返的 `providers.dot.models` 与按模型细分的 `model_efforts` 为准，如 6.2 型号支持 `low / medium / high / xhigh / max / ultra` 并由本地 `swarm_spawn` 秒拒 `persistent`；支持私有 `[dot_defaults]` 默认档，派单同时省略 `model`/`effort` 时套用现役默认，显式指定另一型号且省略 `effort` 时不继承默认模型的档位、不假定自动选最高档；分别记录请求值与实核值，未实核时保持未知） | 单账号硬上限（如 6 路云端子代理）+ 舒适软上限（按套餐配置，如 2～3 路）+ 可调弹仓权重与优先级 + 自动/手动冷却管理（任一新单成功认领或手动解除冷却即清零连空计数并隔离恢复前旧单积压）；新增账号建议先单号闭环验收后再放开容量 |
| **Gemini 网页端** | 隔离浏览器执行器（专用副机为主 + 开发机按需后备自动排空）每次新开独立对话、选 `task` 模式与规范模型（零额外思考档点击）、发简短领单口令（正常业务单末尾自动附轻量交卷护栏防只写 Canvas 漏调 `complete_task`；全部 `follow_up` 发送前自动键入 `@` 精准点选 `Superswarm Mcp` 插入结构化实体，双兼容新版 Lexical 与旧版 Angular `@Super` 截断过滤/Quill 芯片，含换行正文走合成 `ClipboardEvent('paste')` 原子粘贴 + 逐行 `Shift+Enter` 回退防 Island 截断移除实体，无匹配项清理残留安全降级）；大文件与交卷走统一远程 MCP；支持早关页任务静默满 `90s` 自动巡检确认卡（双兼容旧版与 `StyleX Island` 确认卡）及 `2.5s` 双拍停笔忘交卷检测（上报 `finished_without_complete` 后核心按 `>=180s` 冷却自动催交，遇未许可 `not_sent` 均经 5 秒冷却待页空自动补催且共用总限 2 次）；三类独立可关闭自动确认开关（`auto_approve_sandbox_run_command`、`auto_approve_superswarm_mcp_tool`、`auto_approve_blacklist_mode`，公开默认均 `false`；点击后具三层防砍断跨公网审批 POST 等待机制，黑名单模式仅点一次性允许、严格拦截支付/账号安全/个人资产/外发四类高危卡并报 `cloud_tool_action`）；多图上传自动避开 `[capture]` 单文件拍照框并兜底逐张上传，输入聚焦自动消隐附件悬浮提示 `.mat-mdc-tooltip-surface`，附件流下载遇瞬态断流自动有界退避重试；平台 15 并发上限拒单自动秒检速败（秒关页 + 单槽 60 秒冷却 + `reconcile_confirmed_failed` 跳过锁槽）；另支持按需手动触发的 CDP 双锚流式测速（零自动定时、原文内存即清） | **仅 `task` 模式 + 规范模型（`helium` / `neon` / `carbon`）**（`carbon↔4_carbon`、`neon↔4_neon` 全链路双向兼容，历史账本保留原值；已下线 `4_hydrogen` 仅供历史读取，新单明拒并引导改用 `helium`；**全系统（含对外业务派单与后台流式测速）已全面禁用 `mode="chat"`**，一律仅支持 `task` 模式且禁传 `effort`，`pool_status.providers.gemini_web.modes` 仅列 `["task"]`、`mode_efforts` 仅列 `{"task": []}`；`[gemini_defaults]` 程序内置回退 `carbon` + `task` 模式）；`task` 模式支持省略自动（上限 10）或显式填 `subagent_count=1..10` 建议页内云端子代理数（**建议上限与云端实际开启人数分开记录**，未独立实核不冒充实开；填 `>10` 拒单） | 多号自动均衡横向铺开；无论 `task` 对话内建议子代理数为多少，**单个 Gemini 对话在号池中始终仅占 1 席**；开启顶层 `early_close_verified = true` 后任务认领即秒关标签页释放 Chrome 内存，支持 `pool_manage(action="set_slot_caps")` 单号或批量将软/硬上限按需调至最高 15（单号已实测同时 13 已领 + 1 已发 = 14 路云端在飞、浏览器活跃页 `<=1`）；页满自动入队排队，单笔待核锁槽时合法初始排队新单自动重排至健康槽 |

---

## 独立可选装接入指引（五端通用，零侵入）

`SuperSwarm MCP` **不强行绑定共享 HTTP 网关（如 `14588`），也不修改其他 MCP 配置**。所有运行状态、加密凭据（Windows DPAPI / 系统密钥链）、OAuth 客户端、隧道配置、浏览器独立 Profile、任务附件与用量明细均存放在仓库之外的便携数据目录 `SUPERSWARM_DATA_ROOT`（推荐本机常驻磁盘路径，如 `%USERPROFILE%\.codex-toolkit\superswarm`，切勿指向非常驻外置移动硬盘）。

### 第 1 步：构建或放置核心程序

在有 Rust 工具链的机器上构建并安装至仓外私有目录：

```powershell
cargo build --release --manifest-path mcps/superswarm-mcp/core/Cargo.toml
# 将产物复制到仓外私有运行目录，例如：
# $env:USERPROFILE\.codex-toolkit\superswarm\bin\superswarm-core.exe
```

无编译环境的辅助机器（如训练机）可直接拷贝同一架构校验过 SHA-256 的 `superswarm-core.exe` 至本机 `$SUPERSWARM_DATA_ROOT/bin/`，零额外运行库依赖。

### 第 2 步：准备仓外私有配置与启动常驻网关服务

在 `$SUPERSWARM_DATA_ROOT/config.toml` 写入本机私有配置（切勿入库），包含：
- `gateway_port`（本机回环网关端口，如 `18790`）、`control_port`（管理回环端口）；
- `logical_ingress_urls = ["https://<你的逻辑入口域名>"]` 与 `allowed_origins = ["https://chatgpt.com"]`；
- `notify_enabled = true`（开启任务终态主动唤醒通知）；
- `early_close_verified = true`（写在 TOML 顶层首个 `[表名]` 之前或 `[runner]` 内，确认执行器已配套早关页协议后开启，任务被云端认领即自动关页防 Chrome 内存累积）；
- `[dot_defaults]`（用于配置本机现役 `dot` 默认 `model` 与可选 `effort`：普通 `swarm_spawn` 与本机取样省略 `model` 时均从此节读取，V2.2.10 起删除无配置时的隐式旧型号回退、未配置须显式传入 `model`；仅当本次选用模型与 `[dot_defaults].model` 一致且省略 `effort` 时才继承 `[dot_defaults].effort`，显式指定另一 `dot` 型号且省略 `effort` 时不继承默认模型的档位）与可选 `[gemini_defaults]`（程序内置回退 `model = "carbon"`、`mode = "task"`，兼容旧写法 `4_carbon` / `4_neon`，显式指定不受影响）；
- 可通过 `pool_manage(action="set_slot_caps", principal_id=..., soft_cap=..., hard_cap=..., weight=..., priority=..., daily_budget_hours=...)` 按账号（或批量 `principal_ids`）调整软/硬并发上限（Gemini 最高 15）、弹仓加权权重 `weight`（`1..=100`，默认 `1`）、优先级 `priority`（整数，默认 `0`，小值优先）与 24 小时滚动活跃时长参考预算 `daily_budget_hours`（`0..=168`，本地 15 分钟整桶估算口径，用于「能者多劳＋最小撞限额」自动分流；传 `0` 清除）；遇云端高并发偶发停滞单可通过 `swarm_send` 原地重开会话催交。

后台启动常驻核心与严格路径白名单隧道（示例参考 `scripts/cloudflared-config.example.yml`）：

```powershell
$env:SUPERSWARM_DATA_ROOT = "$env:USERPROFILE\.codex-toolkit\superswarm"
& "$env:SUPERSWARM_DATA_ROOT\bin\superswarm-core.exe" serve
```

> 同一份 `superswarm-core.exe` 在不带参数直接以 `stdio` 启动时，会自动附着已在运行的常驻核心控制面；若尚未启动常驻服务，亦可独立工作。

### 第 3 步：按需为本机任意 AI 客户端独立选装（随时一键开关）

可运行内置零依赖脚本生成当前机器路径的配置片段并执行本地只读 `tools/list` 探活（脚本只打印片段，不自动改写你的客户端配置文件）：

```powershell
python mcps/superswarm-mcp/scripts/generate_client_snippet.py --probe
```

- **Antigravity / Claude Code / Windsurf（JSON `mcpServers` 格式）**：

```json
{
  "superswarm": {
    "command": "C:\\Users\\<你的用户名>\\.codex-toolkit\\superswarm\\bin\\superswarm-core.exe",
    "args": [],
    "env": {
      "SUPERSWARM_DATA_ROOT": "C:\\Users\\<你的用户名>\\.codex-toolkit\\superswarm"
    }
  }
}
```

- **Codex CLI / Desktop（`config.toml` 格式）**：

```toml
[mcp_servers.superswarm]
command = "C:\\Users\\<你的用户名>\\.codex-toolkit\\superswarm\\bin\\superswarm-core.exe"
args = []

[mcp_servers.superswarm.env]
SUPERSWARM_DATA_ROOT = "C:\\Users\\<你的用户名>\\.codex-toolkit\\superswarm"
```

- **可选通过本机共享 HTTP Broker 统一接入**：若本机已使用 `mcps/broker`，也可在仓外 `broker-private.env.json` 中显式设置 `"CODEX_TOOLKIT_ENABLE_SUPERSWARM_MCP": "1"` 与 `"SUPERSWARM_DATA_ROOT"`（默认关闭，不启用时零占用且返回 404），启用后各客户端直接指向 `http://127.0.0.1:14588/superswarm/mcp` 即可共享复用同一常驻控制面。

- **随时停用 / 卸载**：从对应客户端配置中删除或禁用 `superswarm` 段即可恢复零占用；常驻仓外数据与账本完整保留在 `$SUPERSWARM_DATA_ROOT`，不会污染任何其他工具。

> 提示：修改客户端磁盘上的 MCP 配置文件后，请重启对应客户端（或使用宿主支持的热刷新入口）以加载这 6 个极简本地工具：`pool_status`、`swarm_spawn`、`swarm_send`、`swarm_collect`、`swarm_release`、`pool_manage`。

---

## 日常 6 工具快速调用示例

派单前请先调 `pool_status` 核实当前生效的可用 `models`、按模型细分的 `dot.model_efforts` 与 `gemini_web.modes`；实际默认模型与档位/模式以本机现役 `$SUPERSWARM_DATA_ROOT/config.toml` 的 `[dot_defaults]` / `[gemini_defaults]` 配置为准（`dot` 普通派单与取样省略 `model` 均从 `[dot_defaults]` 读取、V2.2.10 起已删除隐式旧型号回退，仅同型号省略 `effort` 时继承 `[dot_defaults].effort`，显式指定其他 `dot` 型号且省略 `effort` 时不继承默认模型档位、不假定自动选最高档；`gemini_web` 业务派单全面锁定为 `task` 模式且禁传 `effort`，程序内置回退 `carbon + task` 且双向兼容旧名 `4_carbon`/`4_neon`，严禁传入 `mode="chat"`），实际运行状态与双边用量一律以工具回执及账本记录为准。

1. **派单前查空位与在线执行器（`pool_status`）**：返回各平台软/硬空位、三态计数、`providers.dot.model_efforts` 与 `providers.gemini_web.mode_efforts`、执行器 `admit_reason`（`ok` / `max_browser_pages_reached` / `avail_ram_below_threshold` / `draining`）与可选官方实时用量页采样：
   ```json
   {}
   ```
2. **后台派发任务（`swarm_spawn`）**：省略 `model`/`mode`/`effort` 按本机现役私有 `[dot_defaults]` / `[gemini_defaults]` 套用默认（显式指定非默认 `dot` 型号且省略 `effort` 时不继承默认模型的档位，请按 `pool_status.providers.dot.model_efforts` 核实后填写）；**Gemini 网页端看图通道与防呆提示（V2.2.6）**：Google 网页端自定义 MCP 桥接会剥离 `workspace_read_image` 返回的图像像素块，给 `gemini_web` 派看图或视觉盲审单请务必将图片传入 `attachments`（由执行器走网页原生 `+` 直传，单单建议不超过 10 个文件），动态读取工作区图片请优先派 `dot`；`swarm_spawn` 受理 `gemini_web` 时若最终 `inbox_manifest`（含导入产物）超过 10 件，或零附件却在生效读取规则（`read_globs` 优先于 `allowed_globs`）中显式匹配常见图片扩展名，将在回执中附带不阻断、不篡改入参的 `warnings` 软提示（远端 `workspace_read_image` 亦会针对 `gemini_web` 附加运行时文字警示）；租期未指定时 `gemini_web`（仅 `task` 模式）默认 `1800` 秒，`dot` 默认 `900` 秒（V2.2.1-A 起本地派单支持 `lease_ttl_sec` 最高 `7200` 秒，为保持远端 12 工具目录逐字节不变，远端调用 `claim_task`/`heartbeat_task`/`report_progress` 时建议省略 `lease_seconds` 直接继承本地租期，服务端亦兼容至 `7200` 秒），另支持 `soft_deadline_minutes`；**读写权限分离与持续写盘保活**：挂载外部 `workspace` 时除向后兼容 `allowed_globs` 外，V2.2.1-A 起支持分别指定只读白名单 `read_globs` 与可写白名单 `write_globs`（例如全项目源码只读、仅允许写入指定报告路径）；运行中向工作区写入新增有效字节或首次封存**非空**产物时会自动刷新活跃时间戳并按同代滑窗保底续租（窗口 5 分钟、累计额度 30 分钟，显式心跳/进度可重置写盘保底池；空成品首次封存及同块重放/只读不消耗保底续租额度，换代不串块），新建尚不存在的文件时可直接省略 `expected_base_sha256`（或传 `null`，覆盖已有文件仍须显式传旧哈希）；租约到期时如已有交卷成品，将清晰区分「已有成品可取回」与零产出失败；**同账号丢证恢复**：仅当 Dot 运行环境重置确实丢失本单 `lease_token` 且任务未过期时，可由同账号同队列重新调用 `claim_task` 轮换签发新凭证（旧凭证立刻失效，已封存产物保留；切勿因普通重复门铃反复重领）；**Gemini `task` 页内建议并行**：`gemini_web` 业务派单全面锁定 `task` 模式（禁用 `mode="chat"` 与 `effort`），省略 `subagent_count` 默认允许云端按需自开（上限 10），显式填 `1..10` 作为建议上限（填 `>10` 拒单），**在号池中始终仅占 1 席**（建议上限与云端实际开启人数分开记录，模型自报归 `worker_report`，网页端独立实核仍仅覆盖 `model`/`mode`，不可将建议上限等同于实开人数）；执行器开页已满或短时撞巡检（确认未发 `SLOT_NOT_AVAILABLE`）时任务自动重排或入队（未知发送状态严禁自动重投），选槽自动避让待核锁槽（`unknown_needs_reconcile`）；传 `notify_caller` 可在任务终态经交流核心主动唤醒当前会话，发完即可继续干其他活无需死等（注意**已受理不等于已交卷**，批量派单后请逐 `task_id` 核对受理与最终交卷状态）：
   ```json
   {
     "name": "research-branch-a",
     "provider": "gemini_web",
     "prompt": "请读取 inbox/ref.png 并输出分析报告至 outbox/report.md，完成后调用 complete_task 交卷。",
     "attachments": [{"path": "C:/path/to/ref.png", "alias": "ref.png"}],
     "lease_ttl_sec": 1800,
     "notify_caller": {
       "machine_id": "development",
       "host": "antigravity",
       "surface": "desktop",
       "conversation_id": "<当前对话ID>"
     },
     "idempotency_key": "research-branch-a-001"
   }
   ```
3. **查收结果与校验 `outbox/` 成品（`swarm_collect`）**：
   - 支持 `view="compact"|"summary"|"tail"|"full"`、`verify_checksums=true`、`cursor` 与 `artifact_cursor` 分页，以及**无参 `{}` / `status_filter="active"|"recent"` 找回活跃或近期任务**（复用 13 列概况返回真实可取件的 `task_id`、名称、进度预览与匿名槽位 `slot_alias`）；
   - **`compact` 模式**：默认输出 13 列清晰概况（含任务号、名称、平台、状态、内部阶段、进度百分比、修订号、产物数、距上次活动秒数 `idle_sec`、租约余量 `lease_remaining_sec`、清晰可读的进度预览、错误码与稳定匿名槽位 `slot_alias`；`gemini_parallelism` 为可选字段，仅当存在对应标记时附带），**不含实际模型、总耗时或完整正文**；默认不做校验，显式传 `verify_checksums=true` 可核验当前返回页文件；
   - **批量局部容错、失败诊断白名单、网页审批态、校验分层与完整验收**：批量传入多个 `task_ids` 时，如部分项异常会照常返回其余健康单，并按类型分别报告 `not_found_ids`（标准形状不存在任务号）、`not_found_indices`（其余未命中合法标识）、`invalid_indices`（非法格式）与 `duplicate_indices`（重复项，下标从 0 起），不再整批报错；执行器派发失败时，本地 `summary`/`tail`/`full` 保持旧错误码兼容并在 `error` 中附加严格白名单诊断字段（如 `stage="dispatch_failed"`、`reason_code` 含 `DOM_VERIFICATION_FAILED`/`DISPATCH_ERROR`/`SLOT_NOT_AVAILABLE`/`PLATFORM_TASK_LIMIT_REACHED`、`send_state="not_sent"` 仅在许可前确证未发时标出；一旦越过发送许可仍保持 `UNKNOWN_NEEDS_RECONCILE` 与 `send_state="unknown"` 严禁自动重投，绝不透传原始详情/URL/原题；同槽存在待核锁槽时，合法初始排队单会自动重排至健康槽并在 `compact` 标出剩余阻塞单数）；远端 `release_task` 退单时，核心仅识别安全白名单原因码（`MODEL_NOT_SUPPORTED`、`MODEL_UNAVAILABLE`、`RUNTIME_MISMATCH`、`EFFORT_UNSUPPORTED`、`SUBAGENT_START_FAILED`、`AUTH_FAILED`、`LEASE_EXPIRED`、`PLATFORM_TRANSIENT`、`PARTIAL_DELIVERY`、`NEEDS_LOCAL_VERIFICATION`）并映射固定安全中文提示（`PARTIAL_DELIVERY` 与 `NEEDS_LOCAL_VERIFICATION` 不自动重试、不触发账号冷却；其余非白名单普通退单若已有已提交文件明确提示可取回，空手退单保持原因不详，`WORKER_REFUSED` 透传原因码），绝不回显任意自由报错原文，其中仅无产物 Dot 单显式报 `PLATFORM_TRANSIENT` 会对该槽挂 240 秒微冷却导流，不自动重派；Gemini 早关页静默任务触发巡检后，`summary`/`tail`/`full` 另附只读 `approval_state`（含 `outcome`/`approval_kind`/`at`/`auto_count`、停笔自动催交计数，以及手动 `follow_up` 时的 `manual_message_seq` 与 `nudge_status=manual_queued|manual_send_permitted|manual_sent_unconfirmed`，严禁透传命令原文或路径），`compact` 进度预览同步清晰提示待人工确认、已自动放行、停笔自动催交（`not_sent` 未许可场景按 5 秒冷却待页空自动补催一次，共用总限 2 次）或手动续催进度（不重置自动次数、不改 `last_activity_at`）；**校验分层（V2.2.3）**：`summary`/`tail`/`full` 省略 `verify_checksums` 时严校对应任务全部只读 `outbox` 文件，可变 `workspace` 产物按件返回 `checksum_verified=false` 及 `checksum_status`（`changed`/`missing`/`unavailable`）并保留提交时原始 SHA-256，不再因工作区事后正常编辑阻断完好 `outbox` 读取（显式 `verify_checksums=true` 对两处全部严校，`false` 保持不验，`compact` 默认不验）；默认 `summary` 精简冗长计量说明以优先容纳较完整摘要与多件产物清单（`full` 仍保留完整说明）；查看实际模型、实际自报子代理数与来源请以 `summary` / `tail` / `full` 的 `verified_runtime` 与 `verification_field_sources` 为准（建议上限不等于实开人数）；若显式 `verify_checksums=true` 且外部临时挂载目录已被清理导致整单校验报 `WORKSPACE_NOT_FOUND`，可省略参数或用 `verify_checksums=false` 读取清单与保留在 `$SUPERSWARM_DATA_ROOT/workspaces/<task_id>/outbox/` 的交卷箱成品，**不得将工作区已变动或跳过外部目录校验称作全部文件复校成功**；
   - **翻页与并发口径**：批量查多单时务必检查 `next_cursor` 并传入 `cursor` 逐页取全所有任务；单任务产物较多时按 `next_artifact_cursor` 传入 `artifact_cursor` 逐页取全附件清单；未取得实测证据的模型/档位/人数保持未知，绝不以请求参数补填；共享 HTTP Broker 通道支持最多 8 路有界并发长查询（总输入上限 4 MiB，写操作保持串行），日常查状态仍建议优先使用 `wait_seconds=0` 配合 `notify_caller` 终态推送。
   ```json
   {
     "task_ids": ["task_xxx"],
     "view": "full",
     "verify_checksums": true
   }
   ```
4. **原对话续问 / 催交（`swarm_send`）**：支持 `delivery_mode`（`auto` / `steer_only` / `reopen_page`）。默认 `auto` 下，Gemini 早关页且处于在途活跃期（空闲未超阈）时优先写入云端 `pending_steers` 避免打断生成；长静默或显式 `reopen_page` 时执行器先做双闸门生成态检查（检测到可见停止生成按钮则零触碰输入框并安全退回心跳携带，绝不误报锁槽），并通过自动点选 `@Superswarm Mcp` 结构化实体热重挂连接器以应对云端子代理唤醒后的连接器脱落；停笔后手动续催会在 `approval_state` 中通过 `manual_message_seq` 与 `nudge_status` 实时展示排队、已获许可与已发待确认态，替换旧的「请人工核查」掩蔽且不修改自动催交计数与真实活动时间：
   ```json
   {
     "task_id": "task_xxx",
     "message": "请补充边界反例并将终稿写入 outbox/report.md 后调用 complete_task 交卷。",
     "delivery_mode": "auto",
     "idempotency_key": "followup-001"
   }
   ```
5. **取消释放与批量号池管理（`swarm_release` / `pool_manage`）**：释放排空队列，或在人工核实原任务真实状态（如确认未发出、或已停笔/取回产物并填写实情 `reason`）后强制释放 `unknown_needs_reconcile` 待核名额（`force_reconcile: true`，`swarm_collect` 在 `cancelled` 态透出 `release_reason`），支持 `suppress_notification`（主动取消默认静默不打扰调用方，需留痕通知时可显式传 `false`）；调整号池软/硬上限、弹仓权重 `weight`（`1..=100`）、优先级 `priority`（小值优先）与 24h 活跃时长参考预算 `daily_budget_hours`（V2.2.10 新增，`0..=168`，本地 15 分钟整桶估算口径，设 `0` 清除）使用 `pool_manage(action="set_slot_caps", ...)`，维护已登记账号允许模型白名单使用 `pool_manage(action="set_account_models", ...)`（V2.2.1-B 新增），二者均支持单号 `principal_id`（兼容 `slot_id`）或 `principal_ids`（兼容 `slots`）单事务原子批量更新；`set_account_models` 严格校验同平台一致性并拒绝跨平台混批与大小写重名，缺参或越界直接返回明确字段与范围提示；签发绑定审批码使用 `pool_manage(action="issue_oauth_otp", principal_id=..., ttl_seconds=...)`（V2.2.6 起默认有效 30 分钟 `1800` 秒，可选 `60..=3600` 秒；浏览器授权审批页会话仍独立计时 10 分钟，旧审批页过期后重新打开审批页可复用同一未过期未消费 OTP）。

---

## 运维与跨网稳定性要点

- **跨公网与长断流自愈**：执行器通过仓外配置的抽象逻辑公网入口主动出站拉单，不依赖局域网 IP 或本机反向直连；核心心跳、拉单与重注册失败均采用有界指数退避（封顶 30 秒，恢复后立即回到原间隔）并挂载未捕获拒绝审计兜底。专用副机建议配置带维护锁（`.maintenance-stop`）的无黑框开机/崩溃自愈守护任务，避免热切冲突或意外重启后离线。
- **升级核心后复核 Gemini 工具授权**：如升级核心版本调整了远端 `/mcp` 工具描述或参数模式，网页端连接器可能会将对应变动工具的授权重置为「每次询问」。切换核心前后建议逐项核对远端工具列表，并在执行器侧仅恢复原已明确允许的对应连接器工具范围，不扩大到其他扩展或账号。

---

## 本机只读 Web 状态、三栏用量标定与按需测速面板

核心内置零外部依赖、零新增常驻进程的本机回环只读看板（V2.2 起支持在仓外私有 `config.toml` 将 `control_port` 固定为本机空闲端口，如 `18791`，默认 `0` 随机分配），按三栏严格区分数据口径展示各平台实时软/硬空位、三态计数、进行中任务、历史战绩与用量明细（自动对账号和任务做匿名短代号处理）：

1. **01 实测硬数据**：成功单领取至终态累计时长（含等待）、按需手动取样计时与字符折算速度（V2.2.1-C 起支持优先空槽、无空槽时按剩余并发名额带载新开独立线程测速，并保持全机单路测速全局互斥；有剩余并发名额时仍以业务优先：Gemini 有排队、占页、可用内存不足 4608 MiB，或同账号任务需要重开网页、临近到期时，仍会暂缓测速；V2.2.11 起进一步引入 `tok_est_v2` 中文工程散文整数估词口径【保留原始字速 `steady_cps`/`marginal_cps` 与码点计数】、`experience_valid`（体验可用，云端变载或平台回执未单独回传但无显式冲突时不再一刀判废）与 `baseline_eligible`（严格空载且身份核实基线）双轨分栏、Dot 身份三态 `identity_status`（`verified` / `unconfirmed_receipt` / `mismatch`）与选档 `requested_effort` 透传、单遍直写 `dot_progress_diff` 支持 `target_bytes`【`1024..=20000 B`，与旧 `target_tokens` 互斥，仅采样任务 `report_progress.summary` 上限放宽至 `24576 B`】并与 `dot_result_long` 独立分栏绝不混算，以及 Gemini 经 `capabilities.gemini_speed_v2` 协商支持 `max_duration_sec` 最高 `360` 秒、预建长连 `preconnected_stream` 前端渲染滞后 `render_lag_ms` 观测与相对窗口计时校验；V2.2.14 起进一步经 `capabilities.gemini_short_turn_verify` 协商启用未知极短答 5 重本轮采集自证、核心结构化单次冷却补测（服务端 60 秒冷却与 `created_at + 15m` 有效期）及同通道连续 2 组持久化熔断，同时明确 Gemini 网页端云端并发数仅作背景记录不降级有效成绩；V2.2.15 起经 `capabilities.gemini_natural_prompt_v3` 协商默认切换为自然中文科普长文与动态自然中文标题锚点（`natural_prose_zh_v1` / `prompt_version: 3`，看板折叠区标示题库版本），并启用通道级单调序号 LRU 跨槽轮转、双层 60 分钟避毒与 Dot 24 小时血条优先保护；缺有效样本时诚实标「待取样/暂无可用速度」）；
2. **02 网关可见字节**：仅计实际经网关收发的请求/响应字节及折算值（明确标注非云端真实用量下界）；
3. **03 离线标定估算区间**：读取仓外 `$SUPERSWARM_DATA_ROOT/telemetry/calibration-profile.json`（由 `scripts/calibrate_local_telemetry.py` 基于本机同类型精确账本做去重聚合与分层留出盲验离线生成），给出不缩放及速度修正估算区间（仅作量级参考，非官方计费凭证；若某渠道当前仅含带载样本则明确标注暂不缩放）。

```powershell
# 可选：离线刷新本机标定文件（输出至仓外私有数据目录）
python mcps/superswarm-mcp/scripts/calibrate_local_telemetry.py

# 获取一次性查看码并打开本机只读看板
$env:SUPERSWARM_DATA_ROOT = "$env:USERPROFILE\.codex-toolkit\superswarm"
& "$env:SUPERSWARM_DATA_ROOT\bin\superswarm-core.exe" panel
```

- 控制台会输出**本机回环 `/ui/` 地址**与**两分钟内有效的一次性查看码**；
- 在本机浏览器打开该地址输入查看码即可进入面板，已解锁标签页支持刷新留页（8 小时或服务重启后重新获取）；
- **安全与零污染边界**：看板与按需手动取样接口（`POST /api/sample/trigger`、`GET /api/samples`、`GET /api/calibration`，严格按需手动触发、不开启每日自动定时采样，采样任务与业务 `usage-records.jsonl` 彻底隔离）均仅挂载在本机回环管理端口，公网监听网关路径全部返回 `404`；页面内零管理密钥、零外部 CDN、强制只读并开启防爆破限频。

---

## 便携数据目录与隐私边界

所有运行状态、加密凭据、OAuth 注册记录、隧道配置、浏览器独立 Profile、任务附件、归档目录与用量明细均存放在仓外 `SUPERSWARM_DATA_ROOT` 下（默认 4 GiB 工作区软配额，审计/用量日志单文件 16 MiB × 3 滚存，且自动保护任务唯一 `outbox/` 成品不误删）。

代码仓库内严禁出现任何个人域名、令牌、私钥、公网 IP、主机名、账号邮箱或真实对话 UUID。每次提交前请运行脱敏门禁校验：

```powershell
python mcps/superswarm-mcp/scripts/check_redaction.py
```

---

## 文档导航

- [完整部署与运维手册（零基础从头配通）](docs/DEPLOYMENT_GUIDE.md) — 环境准备、Rust 编译、仓外配置、Cloudflare 命名隧道白名单、五端接入、`dot` 多号与 `Gemini` 隔离浏览器执行器全流程、常驻守护与故障排查。
- [正式协议与工程契约（v0.2）](docs/PROTOCOL_CONTRACT_V02.md) — MCP 2.0 Events 握手与签名、持久化 OAuth 2.1 DCR、跨机执行器主动出站协议、两阶段防双投状态机、本地 MCP 工具面、容错与验收门禁。
- [OpenAI `dot` 接入与常驻指令模板](docs/DOT_INSTRUCTIONS_TEMPLATE.md) — 远程插件挂载、刷新工具检查事件清单、自定义指令持久化与真机验真步骤。
- [架构设计说明](docs/ARCHITECTURE_DRAFT.md) — 问题背景、总体拓扑、核心原则、工具概览与分阶段路线。
- [协作与维护边界](docs/COLLAB_BOUNDARY.md) — 共享仓库协作规则、目录隔离与真实验收门禁。
