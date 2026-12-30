# Changelog

## [1.35.1] - 2026-12-30

- 修复 Codex 活跃对话在 `search_all` 角色核对期间因正常追加写入反复中断的问题：文件变长时复核文件身份、会话头、继承关系与跨目录副本，确认仅来源增长后按新边界从头重读（不沿用旧正文、不把文件变长当作旧内容未改的证明），保持原有改写增大、截断、换件、祖先变化、跨目录冲突与纯子代理排除保护，且已有缓存、超时、取消与 `read_hit` 展开保持不变。
- 优化 `search_all` 来源变化阻滞时的续查与最近范围搜索引导：角色核对遇来源持续变动且未扫到正文时明确标示已核范围，`partial` 与 0 条不冒充整段无匹配、不再诱导无限重发同一 `search_all_resume`，改为待写入稳定后按 `afterWrite` 续查原任务；单目标 Codex 对话返回 `nextKind="recent"` 时可先准备最近 12 轮并通过新增的普通 Codex `searchNext` 延续原查询条件检索已准备内容并按 `hits[].next` 展开原轮，其余可推进目标与正常分页续查保持原行为。
- Stage Guard 新增标准 UTF-8 文本校验清单支持（`.sha256`、`.sha256sum`、`.sha256sums` 及同类校验后缀），在 `preflight` 与 `check` 均直接按只读文本读入（明确仅核实清单文本本身、未自动核验清单内引用的目标摘要），并启用单句柄严格防护（拒绝符号链接含损坏链接、目录、NTFS 附加流伪装绕过、NUL、非法 UTF-8、C0/DEL/C1 控制字符、空文件/纯空白/纯 BOM、读中替换与 `type="csv"` 绕过，超 2 MiB 截断必标 `partial` 且防旧缓存/行范围误标完整，缓存前实时核验防同大小同修改时间偷换）；统一未知 `binary` 在 `preflight` 与 `check` 的不可读提示，保留 `reuseTaskId` 对原件类型/角色/范围变更的冲突保护（`EVIDENCE_CONFLICT`），并在首次缺件提示与冲突回执中明确区分可增量复用项与需去掉 `reuseTaskId`、直接普通 `check`（无需重新 `start`）并列齐全部原件及新增项的路径。

## [1.35.0] - 2026-12-29

- 增强近期原文首读遇写入的安全恢复边界：Codex 首次读取会话头遇写入时在同请求同期限内复用一次安全重取机会，Antigravity 非日志合并源遇瞬时 WAL/快照变动时在显式最新快读同期限内丢弃初次结果重取一次，且 4 MiB 以下小日志默认补建前缀见证；无法核实旧前缀、出现同前缀改写增大、仅镜像变动、截断、换件、固定引用、严格全量与取消时一律严格拒绝、不降格。
- 新增 Antigravity 长对话有界向前分页与日志步号冲突保护：超 128 MiB 整源检索未覆盖完毕时明确标示覆盖缺口并提供可执行的 `searchNext` 与 `earlier`（`beforeTaskId` + `sourceRevision`）局部续查入口，服务端保存无路径无正文的私有分页锚点（公开回执剔除），跨页严格校验文件身份、前后缀摘要与步号连续性、保留跨页边界未闭合历史轮次且绝不退回最新或整库；遇到步号回跳、重复或缺失时绝不跨过冲突拼接，仅保留冲突点之后的可证连续尾段并标注 `partial` 与精确冲突步号及实用下一步（无安全尾段时直接返回脱敏可读错误）。
- 支持 Codex 超长对话本人交流视图（`interactionView="personal"`）分段预算继续向前翻页：在保持单页 48 MiB / 8,192 条上限、本人来源依据与未知来源单列的前提下，沿返回 `earlier` 参数（`beforeTaskId` + `sourceRevision`）向前续读并记录跨页边界与来源核验开销，保证新旧页无漏、无重、无越界、不以协作或工具事件顶替本人，且校验调用者、目标与版本防止错接。
- 优化 Antigravity 本地 JSONL 全量读取与临时 SQLite 快照回收：将 `readJsonl` 块缓冲重构为线性拼接与按字节让出事件循环，显著降低含大行日志的全量读取耗时、内存占用与混合并发阻塞；将孤立 Antigravity SQLite 临时快照回收宽限由 24 小时缩短至快照创建已满 5 分钟（核实原进程已退出或主进程经系统绝对路径受限探测证实 Windows 同 PID 复用，短命并发 worker 仅做零子进程 `ESRCH` 清理，主进程启动后异步限频触发且退场即时中止，不确定/损坏/全零/链接/非本机目录一律保留）。

## [1.34.1] - 2026-12-27

- 修复已关闭 Codex 子代理直读的角色筛选空白问题：指定子线程 `conversationIds` 与 `messageRoles=["assistant"]` 时，通过 `read_fast` / `prepare` / `read_ready` / `search_ready`、导出及 `progressive=false` / `startRound`–`endRound` 入口可直接返回子代理的过程回复与最终答复，不混入任务原文或工具结果；省略角色默认可读，显式 `["subagent"]` 保持原有任务与答复，同时维持主线程筛选、`authorKind="subagent"` 与固定引用语义不变。
- 修复 Codex 活跃大对话 `search_all` 命中后 `read_hit` 展开失败问题：为带工具角色及超正文缓存预算的投影保存有界版本证明（单份不超过 512 KiB、不保存消息正文，每对话保留当前和上一个不同版本），并为单个大明文日志记录按轮定位索引；日志后续仅追加时核验旧前缀完整字节边界后只解析目标轮返回原版内容（不混入同轮后续补写），文件替换、旧内容改写或无法核验时严格拒读并给出重新搜索或 `read_fast` 建议。
- 优化 Stage Guard 缺件补审与阶段定位提示：执行记录不足（`REQUIRED_EVIDENCE_INCOMPLETE`）时明确区分「执行聊天仅作参考（不传 `reuseTaskId`，直接普通 `check` 一次列出全部必检回执并设 `executionEvidenceRole="reference"`）」与「保留原角色及索引模式按 `reuseTaskId` 增量补交」两条互斥路径，保持 1.34.0 旧可复用任务末行标记兼容并在 `EVIDENCE_CONFLICT` 报错中给出两路可执行恢复指引；`stageId` 未解析但唯一匹配阶段标题或表格行时直接给出可复制的 `stageId` 参数，遇到重名候选保留行号区间并拒绝自动代选。
- 加固 Antigravity 活跃写作局部尾读的重取边界：仅在 JSONL 追加触发 `GrowthBeforeCapture` 重新定界时允许伴随非日志来源（`.db` / `.db-wal` / `.pb`）变化，跨重取累积记录变化并保留未合并来源种类并集、跳过合并并显式标注 `ANTIGRAVITY_WINDOW_LOG_ONLY` 与 `partial`；不放宽日志同长改写、截断、换件、旧见证前缀复核、镜像冲突、取消与严格全量构建保护。

## [1.34.0] - 2026-12-26

- Antigravity 本地大源与活跃写作场景支持有界局部尾读：在非数据库来源稳定且合计不超过 128 MiB 时保留完整多来源合并能力（含未检出 WAL 中数据库独有最新完整轮次）；超出整源 128 MiB 预算或目标会话持续追加写入时，按同源与未变前缀校验读取已固定日志范围的最近轮次并明确标注覆盖范围、时间与 `partial` / 未覆盖尾部提示，不混入未绑定来源步骤、遇截断或改写拒绝拼接且不污染严格全量缓存，同时在超预算时给出分阶段的可执行范围建议。
- Codex 原文快读（`read_fast` / `prepare` / `read_ready`）在保留默认全量视图（`interactionView="all"`）的前提下，新增可选 `interactionView="personal"` 视图：基于会话原壳事件、桥接客户端标识与顶层可信封套等可核来源回溯最近 N 次本人参与交流（含回复），单列未知来源且不以正文正则误删引用或批注，同任务 `extract_ready` / `search_ready` 保持视图边界一致，固定 `rangeRef` 与续读保持兼容。
- 加固 Windows 隔离源与受管工作进程的退出清理核实：接入 Windows Job 对象管理内置隔离源并在终止失败或父进程先退时独立核实后代进程树状态，消除子进程已自然退出导致的 `isolatedSourceTreeUnverified` 假阳性阻塞，补充启动握手回执与编译锁死进程回收机制，确保无残留后代时可正常排空与优雅热载，并保持无控制台黑框弹出。
- Rust 原生只读通道并发与内存优化：将记忆前缀、摘要时效与位置缓存升级为 16 分片有界 LRU 与 `Arc` 零拷贝共享（严格保持全局 24 MiB 缓存上限与逐文件 MFT 五元组实时校验，缺失真实 `ChangeTime` 时自动拒缓存直读实盘），消除大库查询全量深拷贝、重复大小写转换与并发线程风暴（原子槽位硬上限 `<=16` 且系统拒创线程时由调用线程就地降级补扫），精简 Codex 只读 SQLite 查询列并在单次请求内复用规范化字段（活跃 WAL 零缓存），同时为纯 Rust 只读通道提供有界默认并发门禁（默认 `light=16 / mixed=12`，支持 `MEMORY_STORE_NATIVE_RO_CONCURRENCY`，显式 `MEMORY_STORE_TOOL_{LIGHT,MIXED}_LIMIT` 优先）。
- 新增 Antigravity 局部尾读短命隔离工作进程突发并发复用通道：默认受限启用（仅针对 Antigravity 最新 `<=25` 轮且无全量准备的局部尾读，显式设置 `MEMORY_STORE_ANTIGRAVITY_WINDOW_BURST=0` 可关闭，存在非空 `NODE_OPTIONS` 时自动旁路），受进程数上限、单进程任务数、环境快照一致校验、内存水位保护、短空闲退场与托管排空主动 `retireIdle` 约束，仅复用进程外壳、不跨任务共享数据。

## [1.33.0] - 2026-12-17

- Codex 压缩原文解包视图默认写入系统临时目录 `memory-store-codex-history-views-v1`（不再随 `MEMORY_STORE_DATA_ROOT` 写入持久记忆目录），并在后端启动与新视图发布时按 1.5 GiB 闲置预算与 24 小时期限自动回收已替换或闲置的旧视图，同时通过独立读者标记与进程生命周期保护避免误删在途读取视图。
- 兼容历史缓存快照中残留的旧解包视图路径：历史快照引用不再向旧目录回写，缺失视图时按本机原始压缩档案重新校验并在临时目录解包重建，保留原快照、固定引用与离线重读能力。
- Antigravity SQLite 临时快照迁入专用隔离目录并附带进程归属元数据，正常读取完成后即时清理，异常退出遗留且满 24 小时并确认原进程已退出的孤立快照在后续访问时自动回收，同时拒绝符号链接与目录联接。
- Windows 下新建 `conversation-cache/v1` 轮次或 Record 投影文件达到 1 MiB 时，自动对本次构建的私有临时文件尝试启用普通 NTFS 透明压缩，不改动父目录属性、JSONL 格式、字节偏移、校验值及旧版读取兼容，工具或卷不支持时按原样写入。

## [1.32.0] - 2026-12-13

- Stage Guard 新增 `preflight` 送审前只读预检动作：不读取执行聊天、不调用模型、不改状态与锁、不计检查次数，一次性给出缺失原件、单件/整包字符差额与目标模型链的送审容量估计。
- Stage Guard 新增本地独立视觉审阅报告支持（顶层与单条目 `visualReview`）：逐图绑定本地原图路径、实时 `sha256` 与 `sizeBytes`，拒绝仅元信息/空话充数、路径穿越、符号链接及读取期间原件变更，默认不向外部模型上传原图，同时修复图片索引缓存校验与预算排序问题。
- Stage Guard 新增 `reuseTaskId` 增量补交机制并简化缺件提示：缺件或预算不足回执按类汇总已知缺口与最少补法，同一守卫下仅附新增或变化材料即可增量复核，既有原件/计划/任务与图源每次均实时重验，变动时不静默复用旧包，且不放宽原有必读门禁与多锁隔离。

## [1.31.1] - 2026-12-09

- 修复 Windows 原生入口拉起受管 Node 及其隔离工作子进程时偶发弹出空白控制台黑框的问题：将 Rust 启动受管 Node 的标志由 `DETACHED_PROCESS` 改为 `CREATE_NO_WINDOW`，并为全部分离工作进程 `fork()` 补齐 `windowsHide: true` 双重无窗防护。

## [1.31.0] - 2026-12-08

- 原生入口新增 Codex 对话元数据只读列表通道，内嵌只读 SQLite 读取与 `session_index.jsonl` 变更缓存，支持全宿主零 Node/零 Python 直出并严格保持数据库与侧文件零写入；遇归档穿透、正文/Record 回退或参数校验场景无缝交回受管 Node。
- 修复批量 Record 取消与失败单元重叠时状态计数不一致导致的账本拒写，统一各写入路径与校验器的完成计数并保持既有所有权与未知受理宽限期保护。
- 入口切换脚本新增原子 `Upgrade` 模式与完整配置回读校验，支持在已启用的原生版本间零空窗热切换与独立版本回退。

## [1.30.0] - 2026-12-08

- 新增 Windows 原生启动入口，保持原有 MCP 工具定义。支持的只读记忆操作由 Rust 直接处理，写入、模型调用和未迁移的操作交给唯一的按需 Node 进程。
- 按需进程退出前保留仍在运行的任务，并可在下一次需要时接续；受理结果不明的写入不会自动重发。
- 常见的原文读取、选取范围和 Record 参数错误给出 Markdown 修正提示，同时保留结构化失败状态；权限、数据完整性与退出保护不变。

## [1.29.0] - 2026-12-02

- 首次连接先完成握手、提供工具目录，再分批恢复任务；Record 写入和模型派发仍会等待各自的启动检查。
- 工具在首次使用时载入处理代码。后台恢复不扫历史异常归档，保留原件；旧任务按 ID 仍可重读，同一任务可沿原入口续接。
- 为记忆索引、正文前缀和摘要检查设置缓存上限，检测跨进程修改，并在归档、恢复和导入后失效。
- Codex 在同一份列表查询中读取会话和父子关系；Antigravity 复制摘要库时复用哈希，仍校验原库和 WAL。
- Record 等待只跟踪目标任务，返回时仍给出队列状态；精确搜索只为命中项生成匹配行，保留原排序和查询语义。

## [1.28.2] - 2026-12-02

- 修复部分 Windows Node 24.x 在 Windsurf 列表读取完成时异常退出，使用本机短连接并保留取消、期限和响应大小限制。
- Devin Desktop 的 40 位十六进制 ID 与旧 UUID、CLI 词对 ID 可共同定位本地会话；本地映射不纳入云端会话。
- Devin 超过读取上限时显示具体限制与可用入口；旧 Windsurf 列表接口不可用时说明未覆盖的来源，不当作正文未命中。
- 修复 Antigravity 2.0 严格读取时因其它会话更新共享库而误报目标变动；仍校验目标会话本身的变化。

## [1.28.1] - 2026-11-13

- Antigravity 默认目录和 Record 枚举接入 GUI/CLI 新旧统一来源，完整连续 JSONL 优先保留工具与图片，旧 PB 的真实正文冲突和显式 LS 读取继续校验。
- SQLite 目录与正文在独占临时副本中查询，同时保留已提交 WAL，避免只读连接改变原库旁的文件集合；原始来源变化仍返回明确错误。
- 汇总重复的 metadata-only 诊断并保留计数、成员与定位入口；准备失败的终态正确显示，停止沿用“仍在准备”的旧进度。
- 图片保留真实用户或工具角色及步骤，阅读、搜索、角色筛选与导出使用相同归属；Record 缺少工作区与不适用的末尾轮次参数给出可执行提示。
- 修复阶段标题包含“追加”时被误认为附注的问题，保留待复核和交接段落的范围排除。

## [1.28.0] - 2026-11-13

- 修复Devin完整fetch后普通read/search仍重复身份归并与大库读取，默认复用已发布规范缓存；显式来源校验保留修订、别名冲突和SQLite/WAL变化保护。
- Antigravity新增GUI/CLI本地目录与正文兼容，新旧同ID合并保留早期内容、来源身份和partial，完整JSONL优先，父子关系、附件、错误与工具输出引用进入原读取及范围入口。
- Antigravity模型分支读取当前目录，接入认证App Hub与按需自有CLI LS，统一摘要与模型桥的期限、取消、结果未知和清理；保留旧型号与外层provider顺序。
- 离线本地来源可进入Record与提取；完整消费者检查sourcePartial和范围完整性，终态准备文案停止提示仍在构建，Devin deadline按超时分类。
- 更新新旧来源、模型分支、Guard证据选择与五端使用说明，保留原Markdown、短引用、显式JSON及已有缓存读取。
- 修复按用户搜索后展开上下文的来源版本错配、近期窗口替换后重复命中、同代分页混入动态缓存状态与调用身份变化；搜索、恢复与下一段保留原任务及目标。
- 修复子会话列表过滤、按角色导出的附件归属与去重，区分当前完整状态和历史准备警告；中文标题省词定位可用，旧固定引用继续读取原块。

## [1.27.10] - 2026-11-09

- 精简可读正文：同源身份集中显示、去除逐轮重复块ID、简读提示集中处理，并明确本地时间与末尾/所选轮次范围。
- 渐进短引用使用完整不可变块SHA256的可逆编码，可沿原任务直接定位，保留旧长引用与来源/块校验，无别名数据库迁移。
- normal准备后请求full详情返回补充准备状态和下一步参数，现有正文仍可读；Codex缺失标题通过SQL按ID元数据补齐，避免重新扫描历史。

## [1.27.9] - 2026-11-09

- 快读、命中展开、就绪读取和正文搜索恢复按轮次与角色排列的可读Markdown；显式`format="json"`保留程序解析入口，格式选择沿后续调用传递，大结果按原任务与来源哈希续读。
- 就绪读取恢复`brief`缩短、`full`及`extraTypes`中的已保存详情和普通视图的工具名称概要；显式角色过滤继续生效，准备进度给出的读取参数保留原末尾轮数。
- 可读搜索保留词频、来源版本、增改和移除、覆盖缺口与可执行下一步，已发布范围的搜索命中沿固定引用展开。

## [1.27.8] - 2026-11-08

- 自动摘要消费统一核对生成状态和来源文件指纹；已知失败或来源变化的摘要退出搜索、批量与模糊/相似判断，来源未核旧摘要保留为带提示的候选线索，原件和来源继续保存，正文搜索材料去除frontmatter。
- 显式摘要补缺重新判断当前性，避免旧字段非空导致永久跳过；来源未核的旧格式摘要不批量重生，pending、取消、安全停止及结果未知的原调用保持待处理。
- Grok可用性原诊断按调用进入失败provenance，包含HTTP状态、阶段、超时或安全错误码及缓存身份；并发请求不互相替换诊断，不增加探针、重试或模型调用。

## [1.27.7] - 2026-11-08

- 自动摘要只概括已传入的JSON正文；Codex摘要子调用使用独立空工作目录，显式关闭命令、代码宿主、读图、浏览器/电脑操作、Apps/插件与子代理能力，移除网页工具并使用空MCP配置，不加载项目规则正文，其它调用和全局设置保持。
- 自动摘要默认总期限调整为90秒，原环境覆盖继续有效；保留超时、取消和工具策略拒绝的原始回执，失败内容不写作有效摘要。

## [1.27.6] - 2026-11-08

- Guard从Task内明确绑定当前阶段的guard-evidence声明自动加载原件清单，支持显式manifest资产及相对路径；声明错误和必需原件缺失在调用模型前返回。
- JSON原件可按JSON Pointer选择请求、完成状态和结果字段，保留源SHA及未选择范围，减少无关正文和源码差异挤占输入。
- 先核必需外部原件，再读参考聊天；reference只复用已发布缓存，不为参考内容重新准备长历史。
- 最终审查明确只分析输入、保持单轮，尚待本次Guard勾选的任务按实质原件核验，缺原件与实际未执行分别处理。
- 后台检查纳入Task、Plan及原件版本，补齐同一路径文件后可发起新检查；同Guard在途任务优先复用，原taskId查询与失败回执保持。
- 自动摘要提示保留“主线/助手”与主人的实际动作归属，并按后续有效更新保留恢复、继续及撤销安排。

## [1.27.5] - 2026-11-08

- 准备中的请求角色与已核可用角色分开返回；就绪next携带实际角色和深度，子任务full缺省保留工具与子代理正文，角色错误给出可直接继续原任务的读取入口。
- search_ready实际执行maxHits，返回totalHits与hasMoreHits，计数保留完整所查范围，命中引用与片段遵守返回上限。
- 完整WSF后台fetch复用已确认的物理来源，保留未核别名声明；full或tool_results视图输出已保存的完整参数与回执，来源只留摘要时明确标记。
- Record冻结材料以v3保存工具调用与回执，继续读取旧v1/v2；旧版回退时拒绝新格式，保留未完成任务及材料供新版接续。
- Codex子代理新读取更新旧正文投影中的身份字段，固定旧revision仍读取原快照；活跃明文来源仅追加且旧前缀一致时保留已验证窗口。
- 明确范围导出先读取所需规范轮次，来源读取与格式化统一隔离；小范围导出、命中展开和轻量查询不再共用阻塞主线程。
- 正文搜索实际执行父子线程过滤和每次扫描的文件、字节、命中及时间预算；达到预算保留已核结果，沿原任务恢复。
- 大结果提供原调用者绑定的持久结果及read_result续读参数，按UTF-8分段取得全文，进程重开后继续使用原结果。
- WSF已列出的子代理可直接读取所选子链；恢复所选范围内仍保存在数据库的图片，规范化版本更新为4，固定旧引用保持原内容。
- Guard优先读取当前阶段所在的近期窗口，标记未覆盖的起点及来源缺口；Codex模型桥默认普通速度，明确环境配置仍可选择加速。
- Antigravity未映射的PB事件在full工具详细视图保留原字段及来源信息，完整性诊断继续保留。
- 原文单目标入口统一调用者与目标字段，保留旧调用兼容；批量导出允许独立调用者身份。
- 分开调度近期范围与完整历史，保留原任务、已发布引用、取消恢复与来源并发上限；初始期限包含排队，未就绪返回实际状态。
- 渐进搜索区分缓存投影版本与原始来源版本，每条引用提供直接读取参数；已有任务查询沿用原来源。
- Codex普通搜索在旧祖先受限时使用独立校验的本地片段，保留相对轮次和未覆盖祖先；完整准备、Record与recall继续要求完整来源。
- WSF已知CLI尾窗按需回溯，正文加载前筛选角色，使用SQLite读前读后证据替代每次整库哈希；保留相对轮次与未验证别名。
- 非Codex命中按有界、校验和保护的不可变原文快照展开，区分固定快照与本次原源核验；默认正文输出移除重复详细轮对象，显式full/extraTypes继续可选。
- Claude Code按原始来源标识区分任务通知、子代理结果与真实主人消息，旧归一化缓存与增量检查点重新准备，旧固定引用保持可读。
- 后台兼容查询使用控制通路，工具结果元数据提供接收、配额等待、handler及总耗时分项。
- Codex流式解压按块推进，将落盘总量限制与流式窗口保护分开；显式预算、校验、取消和原来源身份继续核对，恢复请求可更新初始期限。
- WSF完整和指定轮次先取主链轻元数据，再按所需角色读取正文；结构化思考与可见回复分别保存。Antigravity离线本地入口与思考字段分类一并修正。
- 已就绪范围可用原任务和固定引用直接导出，保留来源覆盖与未知总数；子会话的任务和回答按子代理角色展示，导出包含相同正文。
- Claude Code内联图片保留原字节的按需恢复入口；PDF临时浏览器数据改放独立临时目录，并在浏览器退出后清理。
- Record区块筛选空结果保留记录存在性与真实读取建议，生成时明确缺失计数和自述来源；归档记忆读取显示归档状态，自动摘要保留阅读范围和事实来源。

## [1.27.4] - 2026-11-06

- Codex明文追加段的近期窗口可先读取，旧压缩祖先未核实时保留来源声明、相对轮次和partial；完整来源与资源上限继续单独校验。
- 五端候选定位按来源独立推进，完整检查点及时交付；期限耗尽保留已核实原文、候选与未查范围，明确取消和致命错误继续停止实际读取。
- WSF/Devin先枚举工作区元数据、查近期物理正文，再有界核实桌面/CLI身份；主链、子线程及未命中扫描共享文件和字节预算，避免一个失败候选耗尽后续可读候选的额度。
- Codex使用异步有界物理窗口，冷压缩或旧段未扫描时给完整准备及缓存恢复参数；Claude Code与DSH先定位目标元数据，保留追加复用和来源变化校验；Antigravity将步骤窗口、预算和取消贯穿PB/LS读取。
- contextProbe容忍标点、分段与兼容字形差异，仍要求全段文字连续，返回原片段；保留deep exact严格匹配，明确相对轮号、来源partial与身份未核实范围。
- 五端无提示默认list、目标ID与query组合筛选统一接线；错误建议按action给真实入口，新增原失败请求、跨源预算、进程检查点、取消、重开和旧缓存回归。

## [1.27.3] - 2026-11-03

- 修复Windows取消读取时进程已退出而退出事件稍后送达的竞态，有界等待实际exit确认，保留原取消或超时原因；仍存活的进程继续报告清理失败。
- 增加确定性退出事件、信号退出、已退出与仍存活场景回归，不等待互相依赖的close事件。

## [1.27.2] - 2026-11-03

- 修复WSF递归SQLite连接顺序，明确ID与工作区优先过滤，近期正文探针有界查找，排除旧查询参数回声。
- 默认历史定位与四个非Codex端源读取在受控子进程执行，期限包含排队，取消等待自有读取进程退出；状态和取消使用独立控制通路。
- 跨进程保留已验证身份、角色、强制刷新与缓存引用语义，保留五端构建好即用及未覆盖范围说明。
- 记忆正文候选前缀改为有界异步批读，旧Codex元数据/指纹及PDF附加文件子进程改为异步；Guard来源读取有界隔离，模型窗口与单轮定位保持。
- fetch及渐进准备等待worker关闭后结算，取消保护已发布范围，增加真实入口并发和不合作读取、超时、退出、强刷及错误恢复回归。

## [1.27.1] - 2026-11-03

- 补齐运行时guide的五端正文搜索、范围准备、构建好即用、来源选择和完整fetch用途说明。
- 修正旧教程中的调用者/目标ID、准备任务查询入口和范围完整性字段，统一五端示例及规则片段的使用指引。
- 保持1.27.0搜索、读取、摘要、Guard与模型参数行为，增加文档契约回归。

## [1.27.0] - Unreleased

- 将正文组合搜索、来源与工作区范围、次数和轮次反馈、命中展开及持久任务恢复扩展到五端；新请求显式选择单端或多端，身份、修订和引用分别绑定来源。
- 五端近期范围先准备即用，后台继续补齐；保持已就绪尾窗和旧引用，逐条校验流式块身份，保留来源partial与实际范围完整性。
- Claude Code与DSH复用追加解析边界，保留工具、附件与批注；Devin按目标身份/主链范围读取，PB一次认证后按步骤投影，旧fetch缓存也改为内容与认证修订校验。
- 自动摘要在接受模型候选前过滤服务通知，保存实际来源并在原期限内回退；增加带精确确认、文件备份和索引故障恢复的定点修复入口。
- 增加五端、跨来源隔离、增量、重开、取消、身份及摘要写入/恢复回归，文档分别说明来源差异、范围和受控修复步骤。
- Grok目录预检默认保留10秒总预算并响应调用者取消，短暂失败只缓存5秒，报告区分等待接纳、HTTP及超时；只读目录失败释放本次租约，实际生成结果未知继续保持不重放。
- Codex诊断同时捕获stdout结构化事件和stderr明确工具拒绝，保留分片UTF-8、原行来源及partial覆盖；观察到拒绝后及时结束原进程树并保存诊断。

## [1.26.1] - 2026-10-26

- 单轮Guard绑定明确Plan/Task路径与阶段，统一正文、命令与辅助定位范围，保留适用全局要求并排除旧阶段、示例和锁记录。
- 必需与参考证据的程序判断和模型提示保持一致，保留真实缺项阻断；当前检查通过后的记录与HTTP等实质原件缺口分别处理。
- 外部索引报告正文、元数据、完整所需、实际分配及差额，优先分配必需短原件；提供者回退按各源现有上限重新预检。
- 活动Codex来源在固定边界之后追加时支持一致捕获，边界内改写、截断、替换及祖先冲突继续校验。

## [1.26.0] - Unreleased

- 分段准备默认优先最新历史，支持反向选择、已发布范围即时读搜、稳定引用与范围提取，后台继续补齐完整缓存。
- 增加持久分段任务、动态进度等待、取消后保留内容与同任务恢复，完整代完成后原子切换，保留旧引用。
- 增加限定到期uncertain租约的显式维护入口，默认只检查，实际执行先保留UNKNOWN与禁止重发审计、原状态和处置回执，拒绝活跃owner与状态漂移。

- 增加本地Codex正文组合搜索、工作区及对话范围、词频与轮次定位，持久任务动态更新、撤回、分页、取消及同ID恢复，并隔离调用者。
- 增加指定轮次和末尾正文的轻量读取、后台缓存准备及旧代迁移，保留图片、文件与批注引用；来源版本、未完成范围和角色覆盖分别返回。
- 修复普通fork作者分类和压缩后旧路径，复用强物理身份下已校验的摘要，分批重载搜索提交原件；巨大compaction记录使用独立128MiB限额并完整验证，普通记录和header保持64MiB。
- 关联Devin桌面与CLI身份，保留旧代读取和独立迁移恢复；补齐WSF与Antigravity本地活动来源、分页和不完整来源说明。

## [1.25.10] - 2026-10-18

- Codex旧索引路径自动识别实际明文或压缩文件，来源清单使用实际物理路径，同名双副本继续核对内容并拒绝冲突。
- 统一压缩历史的客户端发现、来源捕获、尾部读取与子对话入口，保持已有缓存和严格来源校验。
- 归档默认支持2GiB压缩输入和4GiB逻辑输出，提供字节限额环境配置，保留流式解码、窗口、磁盘、校验和取消保护。
- 压缩或继承来源的fetch预检改为有界物理读取；后台小来源保留子对话展开，并核累计逻辑预算、解码上限、固定来源边界和协作取消。
- 增加旧索引、压缩切换、跨进程缓存重载及配置限额的隔离回归。

## [1.25.9] - 2026-10-16

- Guard保留材料、执行原文与最终模型输入的覆盖和裁剪状态，必需证据缺失时限制PASS，参考材料按独立范围记账。
- Codex桥持久保存有界私有CLI事件和两类哈希，区分结构化拒绝与模型自述，贯通辅助定位、取消、超期及后台原task诊断引用，并修复Windows带空格命令入口。
- Codex引用历史支持受限流式解压.jsonl.zst，分开物理归档和逻辑字节身份；同步、异步、尾读与完整性校验共用来源视图。
- 旧缓存按真实轮号读取、检索、恢复和导出；流式合并同步维护源轮号及增量检查点，坏检查点保留旧代并要求显式重建。

## [1.25.8] - 2026-10-15

- Codex模型桥默认改为gpt-6.1-sol/max，每次请求显式启用Fast，使用service_tier=priority与features.fast_mode=true，保留独立配置及环境覆盖。
- 使用严格配置检查，移除旧model_speed_tier；Grok及其它模型链路保持原设置。
- 失败优先显示CLI JSON stdout中的真实错误与HTTP状态，结果与诊断报告映射后的实际模型名，补充逐次参数和错误优先级回归。

## [1.25.7] - 2026-10-06

- 归属核查实际应用单conversationId、显式recordIds及分组limit，整个范围须明确auditAll；缺失目标返回零匹配。
- 默认范围随workspace，支持显式includeGeneral、稳定索引游标与完整JSON覆盖报告，保留同ID全部副本的原归属分类。
- Codex来源查找改为本页异步只读SQLite批量精确查询与共享文件名兜底，避免缺失ID重复扫描；Claude Code异步共用来源读取，同ID来源结果只计算一次。
- 工作区元信息按请求异步读取并复用，物理来源歧义进入人工复核；保留自身精确来源优先于父目录的规则。
- audit活动不触发自动Record更新，保留正文与索引；补充正式SDK并发响应、205条分页完整性、来源元数据与只读回归。

## [1.25.6] - 2026-10-04

- Codex search/read 省略 source 时固定读取已发布缓存；显式来源与 fetch 保持原文校验，响应展示缓存代次、时间与实际校验状态。
- 缓存缺失或损坏给出准确的视图和恢复调用，支持 cacheGeneration 固定读取及续读，已清理代次明确报错。
- 搜索真正应用角色和轮次过滤、maxHits/limit 约束与短摘录，保留完整字段匹配和既有 exact 语义。
- 巨型 fetch 的昂贵源捕获进入既有后台 worker，同源在途捕获/校验合并并隔离等待者取消；完成后的刷新重新验证完整前缀，保留旧载荷与缓存格式。
- 后台 fetch 恢复沿用原任务 ID，查询、取消与完成后的同代读取保持连续；公共维护入口校验发布清单和本机适配脚本，独立恢复可在新版包损坏时使用。
- 补充固定缓存、元数据轻量读取、同源等待取消、严格内容校验、搜索字段与工具入口回归。

## [1.25.5] - 2026-09-26

- 修复 Codex 继承历史中显式序号跳号被误判为物理记录缺失，同步、异步与增量读取统一校验，保留无显式序号的旧格式和物理步数语义。
- 对选定前缀计算完整内容摘要，并把首行继承关系、边界及实际解析字节绑定；等长改写、首行/正文混合捕获、旧 manifest 升级、坏源及取消不会发布半代缓存，原文不修改。
- 修复 Guard 预算只能上调的问题，不能容纳必需模板时明确拒绝调用；Claude Code 按 UTF-8 字节限制输出并拒绝截断成功。
- 模型桥总期限覆盖预检及候选遍历，AGY 接纳排队和内部候选共用剩余期限，到期不迟发；Guard 不重复预检、不在结果未知后自动再次请求，关键阶段及时持久化。
- Windows AGY/Claude Code 使用 Job Object 在恢复执行前绑定子进程，清理确认后才返回；父先退而后代仍存活时拒绝部分输出。打包原生启动器源码，临时编译与校验失败时关闭调用，不回退到不受控启动。
- Grok 已提交请求后响应体断流标记为结果未知，模型桥和 Guard 不自动追加模型请求；明确未提交的连接拒绝及完整 HTTP 错误仍按原分类处理。
- AGY 默认 Flash 标签更新为当前 CLI 支持的 3.8 High/Medium，保留 Pro Low 候选及显式链路边界；不改 Antigravity LS 的模型键。
- 增加真实 Windows 假 CLI、持久缓存升级、序号与内容完整性、预算和输出边界回归。

## [1.25.4] - 2026-09-26

- 修复对话工具摘要、简略回复、角色读取及搜索上下文截断非BMP字符后生成孤立UTF-16代理码元，避免合法原文被格式化成严格JSON接口无法接收的请求。
- Stage Guard的输入预算、证据摘录和定位片段使用同一完整码点边界，保留既有长度预算、截断标记和原始数据，不以放宽模型上限或替换通道掩盖错误。
- 同步保护Codex上游摘要及Record相关字符切片；旧工具摘要仅在展示时从完整缓存字段重建，无法重建则明确显示码元转义，不重写原缓存。
- 增加emoji、扩展汉字、搜索前后边界、多个provider预算和未截断多语言内容的隔离回归。

## [1.25.3] - 2026-09-26

- 修复 Codex 原路径历史重写后旧缓存阻断 fetch：旧字节边界、锚点或长度已失效时，放弃增量复用并从当前源完整重建，不要求手动清理缓存。
- 仅对旧快照的明确失配执行回退，保留当前源、继承历史、取消、文件读取与发布前一致性校验；重建失败仍保留上一代缓存并明确报告失败。
- 增加原路径变长、等长锚点变化、缩短、正常追加、稳定命中、损坏当前源、冻结快照、取消和缺失源的隔离回归。

## [1.25.2] - 2026-09-19

- 修复 Record 指定工作区读写不一致：read/search/guide 优先该工作区的有效副本，避免旧副本因轮次较多覆盖刚编辑的内容；无本地副本或省略工作区时保留旧回退规则。
- 前缀与标题定位按不同对话身份判断歧义，而不是把同一对话的多个工作区副本计为多个候选。
- 手动 edit 拒绝写入有效 superseded 副本并提示目标工作区，不自动跨工作区写入；保留循环、失效归属的原有容错，不自动修改或删除历史数据。
- 增加隔离回归覆盖显式工作区、旧副本、归属链与循环、编辑后读取/搜索、索引模式以及拒绝编辑的无副作用边界。

## [1.25.1] - 2026-09-15

- Devin 身份识别使用只读 SQLite 字段投影，目标读取只加载目标主链及已核验的 Desktop 副本，避免无关会话正文消耗每次定位预算；保留强消息 ID 匹配、断链检查和读取期间身份变化拒绝。
- 上下文定位直接使用规范化正文，不生成图片附件或重复构建完整缓存；不提高默认预算，显式预算与取消仍有效。
- 区分一个命中但扫描未完成与多个真实命中的歧义，返回候选局部错误；主对话列表将父子命中折叠到相同展示身份，显式 all/children 范围不强行合并。
- Guard evidence 兼容字符串数组并在入口按行规范化，后台参数仍为字符串；子代理别名去重并补齐 UUID 形式，规范化版本升至 2。

## [1.25.0] - 2026-09-15

- 在现有 `windsurf|wsf` 数据链内自动读取 Devin Local SQLite 与旧 Cascade LS/PB，不增加手动新旧格式参数；CLI 文字 ID 和经过结构化用户消息 ID 核验的 Desktop UUID 共享稳定身份与 fetch 缓存。
- 使用只读 SQLite 事务重建活动父链，识别真实压缩引用、原始消息时间、资源引用、内联附件及原生子代理；不把 Desktop 缺页、断链、歧义关联或丢失子代理转录冒充完整来源。
- 将限定链路的上下文定位扩展到 Antigravity、Codex、Claude Code、WSF 和现有 DSH，保留预算、取消、多候选、来源位置和未扫描范围证据。
- Record、Stage Guard 与共用原文读取使用相同身份和版本证据，拒绝不完整来源；图片二进制不进入普通正文与搜索输出。
- Devin SQLite 读取需要 Node.js 22.16+，推荐 24；模块按需加载，不改变旧宿主的原有启动要求。Devin 不提供 Cascade LS/PB，显式 `source=ls` 返回明确说明。

## [1.24.0] - 2026-09-12

- 支持 Codex `history_base` 引用式历史与同任务双 UUID rollout 文件，按物理来源 ID、字节和全局记录边界顺序读取继承前缀，不重新引入回退操作排除的尾部。
- 将完整历史清单纳入来源指纹和后台 fetch 快照；同任务更换来源文件或继承关系时重建缓存，只有同一来源链的追加允许增量复用。
- 冷读、流式缓存、来源证据与后台阈值使用同一历史来源，保留旧格式读取并拒绝缺失、歧义、循环及边界不一致的继承链。
- 增加合成来源链和桥接缓存回归测试，覆盖回退、重复读取、追加、固定快照、跨逻辑任务继承以及异常来源。

## [1.23.10] - 2026-08-19

- 修复受控重建 Record 的 Phase 标题格式不符合既有解析器模板的问题；`## Phase N：当前缓存保真重建（轮次 X-Y）` 现在可被质量门正确解析到尾段，避免 `51-55` 被误读成只覆盖第 51 轮而拒绝正式写入。
- 为受控重建测试补充“最后一个 Phase 必须解析到总轮次”的回归断言，防止再次出现内容实际存在但写入校验误判缺尾的情况。

## [1.23.9] - 2026-08-19

- 修复 WSF/Antigravity 旧 Record 正文与当前 fetch 缓存轮次体系不兼容时仍尝试慢速模型整合的问题；这类旧底稿现在直接基于当前 fetch 缓存生成保真重建索引，避免把 55 轮压缩成 2 个 Phase 后冒充完整更新。
- 新增受控重建 Phase 密度门槛：55 轮级别的全量重建至少拆为多个 Phase；若未来模型候选过度压缩，写入前会拒绝或改用保真索引，不再因旧 Record 不可信而放空缩水校验。

## [1.23.8] - 2026-08-19

- 修复 WSF/Antigravity 旧 Record 使用旧轮次体系时被误判为覆盖当前 fetch 尾部的问题；当旧 Record 声明总轮次或 Phase 轮次超过当前 fetch 总轮次时，Record 更新会忽略旧覆盖轮次并按当前 fetch 缓存重建，避免只读取 `continue` 这类尾部空轮后 local-finalize 原样提交旧 Record。

## [1.23.7] - 2026-08-19

- 修复 WSF/Antigravity 旧 Record 只有 `coveredRevision` 哈希但缺少 sequence 时，可信 fetch 缓存无法判定新旧而卡成 `revision-order-unknown` 的问题；已发布 fetch 缓存能证明来源顺序时会使用旧 Record 更新时间作为保守下界，不放宽候选写入校验。
- 修复 Record scheduler 的 admission 去重把旧 `Deferred` 终态任务当成永久冲突的问题；同 requestKey 的旧终态不同 identity 不再阻塞修复后的新尝试，活跃不同 identity 仍保持冲突保护。

## [1.23.6] - 2026-08-18

- 修复 Windsurf/Antigravity 本地 PB 与 LS 读取同一对话时的语义比较：PB 的 reasoning-only planner 字段不再冒充 AI 正文，CCI 链接与路径表现差异会规范化比较，auto 能正确选择完整可用来源。
- 修复本地 PB wire variant 被统计成工具调用的问题；PB 诊断字段保留为 `pb_wire_variant` 系统事件，不再污染 `toolCallCount`，内容相同且 LS 可用时优先保留 LS 的真实工具名。
- `record_manage(update/batch_update/bulk_update)` 新增 `source=auto|local|ls|cache` 并透传到冻结 fetch 缓存阶段，避免 WSF/Antigravity Record 无法像 `conversation_read_original` 一样选择原始来源。
- 本地 PB 内联图片 base64 会折叠为附件占位符和 SHA-256 元数据，不再把整段图片数据注入 read/search/export 文本。

## [1.23.5] - 2026-08-17

- 修复 DSH fetch 缓存的元数据读取误触发空壳正文校验：`record_manage(update)` 冻结缓存 generation 时可使用 `includeRounds=false`，真正空壳仍在原始源进入缓存前拒绝。

## [1.23.4] - 2026-08-17

- DSH seed-only / empty-shell session（只含 session、permission、sandbox、approval、preset 等元数据，没有 user/assistant 正文）不再发布为成功 fetch 缓存；local 与旧 cache 命中都会明确报“没有可读对话正文”，避免把稀疏系统事件冒充成 1 个成功 round。

## [1.23.3] - 2026-08-16

- 修复 Record scheduler 在只读取尾部增量窗口时，把 `rounds.length` 当作全会话总轮数传给写入校验，导致已覆盖 15/15 轮的合法候选被误拒为“只覆盖到第 6 轮”的问题；写入校验、生成参数和 metadata 现在统一使用 frozen source snapshot 的 `sourceTotalRounds`。
- 修复 provider 已返回 `ResultReady` 后候选质量失败被生产泵误判为“执行回调提前返回”并转入 `RepairRequired` 的兜底状态；候选失败会结算为业务失败并透传原始原因，不再污染 scheduler ledger。

## [1.23.2] - 2026-08-16

- 修复 Record scheduler 在 DSH 增量 Record 更新中把尾部完整读取的 source snapshot 误判为不完整的问题；`Preparing + frozen + selected=1/materialized=0` 的合法中间态现在可继续 materialize 到 `Succeeded`，不再触发 `invalid_current_ledger`。
- 修正发布层版本常量与刷新提交资格：`dist` 重新构建后启动日志显示 v1.23.2，Record source refresh 同样接受已读到当前尾部且无 gaps 的增量 source snapshot，不再要求从第 1 轮开始。

## [1.23.1] - 2026-08-16

- 修复 DSH 数百/数千个无 Frame Content Size 的拼接 Zstd 小帧在 Node v24 同步逐帧解压时产生异常内部分配的问题；改用受输出上限约束的逐帧纯 JavaScript 解码和 WASM xxHash 校验，保留 live trailing frame、packed rows 与 fail-closed 语义，并提升 reader revision 使旧缓存自动失效。

本文件记录面向 npm 发布的主要变更。

## [1.23.0] - 2026-08-14

### Added

- 新增只读 `dataChain="dsh"` 与别名 `deepseek-harness`，读取 DeepSeek Harness v0 `session-persistence-jsonl` 的普通 JSONL 或拼接 Zstandard 帧；未知格式、重复会话 ID 与越界路径均拒绝读取，活动日志只提交最后一个完整记录。
- DSH 原生 session id 作为稳定 `conversationId`，fetch 发布到既有可校验缓存 generation，后续 read/search/recall/export 与 Record 投影只消费已发布缓存；DSH 不提供 `modelChain`，也不写回或改名原始日志。
- 仅 `message.role=user` 且 `message.source.kind=user` 计入真人轮，synthetic/plugin/tool/subagent/automation 保留来源语义但不冒充主人消息；保留模型可见回复、工具调用、附件引用与 provenance。

## [1.22.10] - 2026-08-13

### Fixed

- 从已发布 fetch 缓存直接执行范围导出时，Markdown 头部现在按实际选中轮次统计，不再把节省内存用的空占位数组误报为 0 轮。

## [1.22.9] - 2026-08-13

### Fixed

- fetch 缓存格式升级为 `conversation-source-cache/v3`。v1.22.8 以前的缓存会在首次访问时通过原始来源单航班重建，避免自动事件虽然在展示层折叠、旧物理轮号却仍被继续增量复用。
- 重建后 fetch/read/search/recall/export 共享同一套全局人类轮号和统计口径；旧缓存不会再把 heartbeat、自动通道事件或子代理通知遗留成独立轮。

## [1.22.8] - 2026-08-13

### Fixed

- Codex `<heartbeat>` 定时注入现在保存为短结构化自动事件，不再回填长 `instructions`、创建空用户标题或增加人类轮次；旧 fetch 缓存会在读取时合并历史自动事件轮，新 fetch 在解析 JSONL 时直接使用正确语义。
- NapCat task wake、建链请求、微信 wake、腾讯文档 wake 与子代理通知不会进入 `messageRoles=["user"]`；`[NAPCAT_OWNER_REPLY]` 仅移除自动运输外壳，主人真实正文、缓冲附件引用继续作为用户消息。
- `<codex_delegation>` 与 `<realtime_delegation>` 按真实跨线程任务正文保留为用户消息，避免把协作输入误归类为系统注入。

### Verification

- 使用约 575MB、123281 steps 的真实 Codex 对话重放：原 step 122825 的 heartbeat 被折叠进短系统事件，用户视图无 heartbeat，完整人类消息聚类未发现其它自动注入残留。

## [1.22.7] - 2026-08-12

### Added

- fetch/cache 规范化新增通用自动通道事件模型，按 `channel/type/summary` 表示 QQ、微信及后续渠道的 wake/alert/notification/event；输出仅保留必要的任务或订阅身份、待处理数量/序号摘要和处理/ACK 状态。

### Fixed

- `read/search/recall/export` 不再把 `wake_id`、工具调用说明和整段自动通知模板回填为用户原话；已有 v2 缓存读取时动态兼容，后续增量发布会写入规范化事件。
- 主人真实发言、带批注的引用、附件引用和 `<codex_delegation>` 对端任务正文继续保留；Record 投影不会把自动提醒计入用户消息。

## [1.22.6] - 2026-08-10

### Fixed

- 修复 Codex 与 Claude Code 活跃对话多次增量 fetch 后，合并尾部轮次从 1 重新编号，导致缓存统计虚高、按轮 read 无法读取最新范围的问题。
- fetch 缓存发布与读取都会拒绝重复轮号；已有损坏代次会放弃增量复用，并在下一次 fetch 时完整重建。

## [1.22.5] - 2026-08-09

### Fixed

- Windsurf/Antigravity 本地 PB fetch 缓存现在保存整段对话的 AI 回复与工具调用总数，修复范围读取正文正常但概览显示 `0 条/0 次` 的统计错误。
- 缺少全量统计字段的旧 fetch 缓存会在首次源读取时通过现有单航班链路重建，后续 `source=cache` 与范围读取直接复用新统计，不重复解析 PB。

## [1.22.4] - 2026-08-04

### Fixed

- fetch 缓存格式升级为 `conversation-source-cache/v2`，旧 generation 不再被新版读取器误认为兼容缓存，而是在首次访问时通过现有单航班 fetch 链路规范化重建。
- `searchInRounds` 会把历史 AI 回复、thinking、工具参数与结果中的对象/数组安全序列化为可搜索文本，修复 `aiText.toLowerCase is not a function`；Codex、Windsurf、Antigravity、Claude Code 共用修复。

## [1.22.3] - 2026-08-04

### Added

- Windsurf 与 Antigravity 的 `conversation_read_original(list, source="local")` 直接扫描 active/implicit PB 元数据；IDE 与 Language Server 均关闭时仍可列出本地对话，精确 ID fetch 继续使用离线 PB 解码链路。
- fetch cache generation 新增四宿主压缩元数据：Windsurf 使用 PB `f5.f25` token 下降，Codex 使用第二次及后续折叠 Rules 注入，Claude Code 使用 `isCompactSummary`；Antigravity 无可靠信号时明确使用最近约 150K tokens（约 450K context characters）保底。
- 新增 `conversation_read_original(action="recall", recallMode="auto|manual|full")`。Recall 先增量刷新并提交最新可取得的 fetch generation，再只从同一 generation 输出上下文；自动模式恢复到压缩前规模约 60%，手动模式按人类轮次，全量模式写入带 SHA256 的临时文件。

### Safety

- Recall 只包含用户消息、引导消息、annotations、模型可见回复与附件引用；不会输出 thinking、工具调用/结果、代码 diff、文件查看、Rules 注入、压缩摘要或内部诊断。超过约 100K 的普通结果继续通过 continuation 与临时 artifact 安全交付。

## [1.22.2] - 2026-08-04

### Fixed

- Windsurf 与 Antigravity 本地 PB 在未配置显式覆盖密钥时使用稳定的应用密钥，关闭 IDE 与 Language Server 后仍可独立完成解密、fetch 与后续缓存读取。
- `source="local"`、`source="ls"` 与 `source="auto"` 发布到同一个宿主级 fetch 缓存入口，`source="cache"` 始终读取最近一次成功 fetch 的 generation，不再命中按来源分裂的旧缓存。

## [1.22.1] - 2026-08-04

### Fixed

- `conversation_read_original(search)` 将 response annotations 的被批注文本与用户评论分别建立命中项，返回单条 Annotation、命中字段和有限片段，不再因一个批注命中展开整个父轮。
- Codex 原生 response annotations 隐藏宿主自动注入的说明文字，保留真实请求正文，并将没有评论的批注明确显示为“未填写”。
- 补齐 malformed annotations 原文回退、`messageRoles=["subagent"]` 文档、四端 Rules 安装语义与 Plan_39 收尾状态。
- 巨型活动 Codex 对话后台 fetch 固定读取启动时的字节快照；源文件仅向尾部追加时允许发布该完整快照，截断、替换或旧前缀锚点变化时仍拒绝发布并保留上一代缓存。

## [1.22.0] - 2026-08-03

### Changed

- 四宿主统一以可校验、不可变的 fetch cache generation 作为读取快照。Codex 与 Claude Code 对大 JSONL 流式增量读取；Windsurf 与 Antigravity 将本地 PB 作为一等来源，并提供 `source=auto|local|ls|cache` 显式控制，`cache` 仅读取已发布的完整缓存。
- `conversation_read_original(read/search)` 对约 100K 的大结果保留继续位置，不再静默截断；连续人类消息、annotations（被批注文本与评论）和子代理/主线程角色关系按统一语义输出。
- Record 只消费经过校验的不可变 fetch cache generation，不再回读可能达到 2GB 的原始来源。为保证 Phase 回滚，缓存物化为完整规范化版本，而非仅保存尾部。
- Stage Guard 的 `start` 改为常数时间 O(1) 初始化，按模型预算执行并复用稳定 `taskId`，使重试、取消与恢复保持同一任务身份。
- 公共文档与 npm 发布物不包含私有 PB key、真实样本或执行 Plan/Task。

## [1.21.2] - 2026-08-03

### Fixed

- Guard 文本截断在 UTF-16 高代理项边界前退一位，避免 emoji 被切成非法 Unicode 并触发上游请求解析失败。
- 配置中的 Codex Desktop 可执行路径失效时，从 `%LOCALAPPDATA%/OpenAI/Codex/bin/*/codex.exe` 选择修改时间最新的安装；普通 PATH 命令保持原样。
- provider owner 本地租约已过期时清除旧 fence 并重新认领新 epoch，避免使用过期凭证续租后让 Grok/agy 链路持续不可用。

### Validation

- 新增 emoji 临界截断、Codex Desktop 路径轮换与 provider owner 过期自恢复回归，并通过对应 Guard、model bridge、provider admission 定向测试。

## [1.21.1] - 2026-07-16

### Fixed

- production pump 在 auto 单 Unit 的 Grok permit 满载、尚未形成 Attempt 时，会用同一 attemptId 原子尝试 agy first-run overflow；Grok 容量拒绝不创建假 Attempt、不扣额外 dispatchSeq，Grok 真失败后的 agy 仍使用 fallback 保障份额。
- Antigravity LS、Codex CLI 与 Claude Code CLI 的失败分类跨 model bridge 保真：启动/连接/超时/非零退出为 Availability，成功调用空输出为 Quality，非 Grok 基础设施失败不再被默认成 Quality 并触发 split。
- Windsurf Record admission/resume 的 ownership probe 显式使用 background request class；公开 ownership audit 保留 foreground 默认值。
- Record single-flight 与持久化共享 gate 删除终止性排队 timeout，纯容量等待不会因旧环境变量到期失败；FIFO、取消/已结算检测和持久化 AIMD 反馈保持不变。
- Windows scheduler ledger lock 对 create/write/stale-read 的瞬时 EPERM/EACCES/EBUSY 在既有 lock deadline 内重试，避免高并发原子发布时把已到 ResultReady 的 Unit 错误结算成 Task error；LS 非 200 与 Codex 输出文件 I/O 失败统一归 Availability。
- `record_manage(stale_check)` 不再静默忽略 `recordIds`，会明确提示使用受支持的范围参数；guide 的 agy 4+4 文案改为两类各保障 4、空闲可借、物理合计最多 8。

### Validation

- 新增单 Unit Grok→agy first-run overflow、Antigravity→Codex Availability fallback/no split、WSF ownership request class、旧 timeout 值后继续排队并恢复、Windows lock 三段瞬时竞争、LS HTTP 500 与 Codex 输出 I/O 等专项回归；UnknownOutcome/WaitingRetry 持久唤醒、取消与重启 timer 路径重新通过。

## [1.21.0] - 2026-07-16

### Changed

- 四宿主来源枚举、exact/full read 与不可变来源证据统一接入 Record scheduler 生产入口，WSF 空终页、别名与显式目标解析不再把完整来源误判为失败；结构性来源不足仍以 Deferred 终止，不生成半份 Record。
- provider 路由改为一个逻辑 Unit 对应多个物理 Attempt；Availability/Congestion/LocalResource 在同 Unit retry/fallback，Quality/Complexity 才允许一次受限 split。Grok failureClass 会跨 model bridge 保真，不再被默认成 Quality。
- provider permit 等待改为持久非阻塞挂起，blocked 候选不会占用后台 lane 或阻塞其它 provider；agy first-run overflow 与 fallback 各保留 4 个逻辑槽、共享物理上限 8。
- same-identity admission 增加跨进程 namespace lock 与 capsule-first 解析；foreign owner 通过 PID、启动时间、lease 与 fencing 接管，pending discovery 可在 spool 建立前连续热重启并复用同 taskId。
- Task 成功增加权威 ledger 后置条件：UnknownOutcome、FailedFinal、未完成 Unit/Attempt 或缺少 verified local-finalize 时禁止投影为 Succeeded；durable ResultReady 可安全放行 continuation，避免环形等待。
- 显式 force 只有在正文、主索引、Reader Index 全部匹配旧 publication claim 时才能推进 recordCommitEpoch；缺失、ownerless、部分发布、混合 owner 或 unresolved 可见状态全部 fail closed，普通 repair_divergence 保持独立路径。
- 公共 `record_manage(edit/delete)` 会在 artifact→registry 统一锁序内先推进发布 fence，把旧 Task ID 写入持久墓碑并清除旧 lease/claim，再修改正文与索引；同 revision 只允许新 Task 重新挂接。索引宿主与外宿主发布状态冲突、chain 缺失后的多候选或残缺候选都会 RepairRequired，不会跨宿主猜测修改。
- 新增真实 Grok→agy 同 Unit fallback 与 4+4 provider 压力脚本，补齐跨进程 admission、重叠热重启、取消迟到结果、force publication、UnknownOutcome 与控制面专项回归。

## [1.20.0] - 2026-07-14

### Changed

- Grok、agy 与模型桥现经统一 provider transport 获取物理许可，Record 更新已由 production pump 与持久 coordinator 接线驱动；前台与 Record 的流量类别保持可区分。
- 历史 `chain=unknown` 回填已接入四宿主证据扫描：仅唯一、完整的宿主匹配生成带 CAS 前置条件的补丁，证据不足或多宿主匹配保留为 `Unresolved` / `Conflict`。
- hard-exit 恢复测试现沿真实 runtime、production pump、provider、immutable spool 与 commit 路径执行；`UnknownOutcome` 宽限期到期后只允许一次新 fence 重试，预算耗尽后终止，不会无限重发。
- 四宿主附件冻结改为内容哈希可验证后才接纳，原始 data URL、base64 与本地路径不会进入 Record payload；Codex SQLite `rollout_path` 同时受词法根目录和真实路径约束。
- 新提交协议可在持久锁与正文哈希匹配时安全接管缺少 identity sidecar 的旧 Record 正文，并保留可条件恢复的 legacy before-image，不再把合法历史正文误判为不可恢复。
- 默认 `npm test` 现会执行 scheduler、source evidence、materialization/recovery、unit、commit 与 provider 的新增离线契约测试，并补回此前未进入默认链路的既有测试。
- 真实 agy CLI 并发压力探测保留为独立 `npm run test:agy-concurrency`，不再混入默认离线回归；命令从 `MEMORY_STORE_AGY_COMMAND` 或 PATH 解析，不携带本机用户绝对路径。
- 同 revision 的一致 legacy 改写或三件发布产物全部缺失时可受控推进 publication generation；部分产物、混合 owner 或外来 claim 仍 fail closed，Reader Index 半发布会先失效旧 sidecar 再恢复。
- 同步 Record/background 状态现在会返回持久 Task 保存的精确终态错误，不再只显示泛化的 `FailedFinal`。
- npm 发布改为 `files` 正向白名单，只发布编译后的 `dist` JavaScript、类型声明以及 README 和 CHANGELOG，不发布源码、测试、计划、内部资料或 source map。
- 公开测试、源码注释和 README 中的本机用户目录示例已改为匿名占位符。
