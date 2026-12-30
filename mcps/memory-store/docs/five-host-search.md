# 五端正文搜索与范围读取

`conversation_read_original` 的 `search_all`、`read_hit`、`read_fast` 和分段准备接口支持 `codex`、`claude-code`、`windsurf`、`antigravity`、`dsh`。Windsurf来源也包含Devin桌面/CLI日志；DSH使用DeepSeek Harness本地会话日志。

## 返回格式与详细度

新读取入口和正文搜索默认使用`format="markdown"`，按对话标题、轮次与角色排列正文，图片附件、批注、来源版本、固定引用及未覆盖范围随相应内容展示。准备中的任务返回简短状态与实际下一步参数。

程序需要解析字段时，首次调用显式设置`format="json"`，工具继续返回纯JSON文本。格式选择沿新入口返回的可执行`next`传递；旧完整缓存`read`继续采用其原有可读排版。格式选择只改变返回文本，内部缓存、搜索索引和来源引用保持原结构。

| 选择 | 返回内容 |
|---|---|
| `depth="brief"` | 精简标题与每条可见消息，截短提示集中显示 |
| `depth="normal"` | 完整可见正文及轻量工具名称概要 |
| `depth="full"` / `extraTypes` | 按所选角色展开已准备的思考、工具结果、代码或文件详情 |

只有normal准备结果时，详情读取返回`status="needs_preparation"`和可直接调用的`next`，原正文与固定引用继续可读。末N轮保留原请求数量与准备方向，明确绝对轮次时返回对应`read_fast`参数；原相对引用保留在`requestedSelection`，补充详情按新窗口的覆盖信息选择。`messageRoles=["user"]`只返回主人内容；子代理来源与相对轮号保持原标记。

直接查看 Codex 子代理的答复时，给 `read_fast` 指定该子线程的 `conversationIds` 和 `messageRoles=["assistant"]`。即使子代理已经关闭，也可以读它的过程回复和最终答复，不带任务原文或工具结果。需要同时核对任务与答复时，用 `["subagent"]`。沿原任务用 `read_ready` 查看，用 `search_ready` 只搜已准备的范围。旧任务没有准备这些角色时，重新用 `read_fast` 选好角色，原固定引用仍指向当时的内容。

这与在主线程里查旁支不同。全库搜索仍用 `threadMode="children"` 和 `messageRoles=["subagent"]` 查子代理，不把它的回答并入主线程的助手正文。

渐进读取的Markdown默认使用`p2:<完整块SHA256的base64url编码>:a或r:<轮次>`短引用，可直接作为同一`taskId`的`rangeRef`传回读取、定位或提取；块身份未截短，仍验证来源归属、不可变块和覆盖范围。原`pcache:v1:`引用继续接受，JSON的`ref`字段保留完整旧引用。同源对话集中显示，来源切换仍注明；每轮不再重复发布块ID，时间采用运行环境的本地简洁显示，JSON原始时间保持不变。

大返回结果保存为不可变文件，首次响应给首段及`read_result`的续读参数；按原调用者、结果ID和游标顺次读取。Markdown分页保留可读正文，JSON分页的`text`字段保留原JSON字节片段，完整拼接后解析。两种方式均保留完整文件位置、字节范围与来源哈希。

## 选择来源和目标

`conversationId`填写当前调用者的稳定ID，`conversationIds`选择目标；`fetch/read/search/recall/单条export`同样接受一个目标数组项，省略时兼容把`conversationId`作为目标。批量导出显式填写`exportBatch=true`。新查询必须显式填写具体 `dataChain`；查询当前端时，调用者也填写当前端的具体值。多个端同时查找用 `dataChains`。已有任务的状态、取消与恢复可仅传原调用者和任务ID，沿用绑定来源；显式传入来源时仍检查一致性。

| 参数 | 作用 | 示例 |
|---|---|---|
| `dataChain` / `dataChains` | 选择一个或多个来源 | `"claude-code"` / `["codex","windsurf"]` |
| `conversationIds` | 限定目标对话 | `["target-session-id"]` |
| `workspaces` / `workspaceMode` | 限定工作区及匹配方式 | `["/workspace/project"]` / `"exact"` |
| `messageRoles` | 只查指定角色正文 | `["user","assistant"]` |

单次范围读取只选择一个端和一个目标。同一字符串ID出现在两个端时分别保留，命中中的来源必须原样传给后续 `read_hit`。同一端的桌面ID/词对ID仅在来源证据确认后关联；无法确认的别名、工作区或来源保持相应诊断。

```json
{"action":"search_all","conversationId":"caller-id","dataChains":["codex","windsurf"],"allTerms":["缓存","轮次"],"excludeTerms":["旧方案"],"messageRoles":["user","assistant"]}
```

`allTerms`取交集，`anyTerms`取并集，`excludeTerms`排除；`intersectionScope`默认同一对话，可改为同一轮或同一消息。结果按 `searchSort`排序，`latest_match`使用命中消息的时间，`activity`使用对话活动时间，还可选 `occurrences`或 `messages`。

## 动态结果与命中展开

创建查询返回 `taskId`。沿同一调用者、原任务和来源执行 `search_all_status`，可用 `afterRevision`和 `waitSeconds`等待新增结果。命中给出次数、轮次、有限原文、`sourceRevision`及覆盖状态；分页游标绑定查询、来源与结果快照。`search_all_cancel`保留已提交结果，`search_all_resume`沿原任务继续。

`search_all`支持`threadMode="main|children|all"`，子线程范围同时给准确`parentConversationId`。`maxFiles/maxBytes/maxHits/deadlineMs`按每次执行限制扫描，到达预算保留已校验结果并返回`partial`；沿原任务恢复。`limit`只决定返回页大小。来源没有提供可核实父子关系的候选时，保留该来源的覆盖诊断。

正文或状态结果过大时，响应直接提供首段文本、SHA256和`read_result`的`next`；原调用者沿同一结果ID取得余下文本，保持来源版本，不重新读取历史。`read_hit`必须携带命中返回的`sourceRevision`。

```json
{"action":"read_hit","conversationId":"caller-id","dataChain":"windsurf","conversationIds":["target-session-id"],"sourceRevision":"revision-from-hit","startRound":8,"endRound":9,"messageRoles":["user","assistant"]}
```

`pending`修订仍在核验，暂时不能作为固定命中展开。非Codex来源会有界保存已取得的原文快照，`read_hit`优先按来源、目标、版本、角色与轮次从该快照展开，响应包含`snapshotCapturedAt`及`sourceRevalidatedThisCall=false`；它返回那次搜索取得的原文。快照缺失或范围不足时重新读取来源并校验版本，来源变化则给出重新搜索或`read_fast`入口。部分来源的命中保留`provisional`、警告和已查范围，没有覆盖的部分保留为未查。

默认`depth=normal`只返回完整可见消息及轻量轮次信息，按`messageRoles`筛角色；`brief`缩短每条摘录并标记截断，`full`按所选角色展开详细轮对象，`extraTypes`可单独选择思考、工具结果、代码或文件详情。内部规范化缓存继续保留原始完整轮对象。

### 对话仍在写入时搜索 Codex

`search_all` 核对消息角色时，如果当前日志变长，服务会复核文件身份、会话头、继承关系和副本。能确认来源时，从头读取新确定的范围，不沿用旧正文或把文件变长当作旧内容没有改过的证明。扫描中又有新消息时，只返回该次已校验的范围。之后的新消息需要另查。只有全部来源都明确属于子代理，才能按角色跳过正文。

若核对时来源仍在变，`partial` 和 0 条不代表整段对话没有匹配。先取完已有结果页和增量页。只剩角色核对受阻的目标时，等待写入稳定后再按 `afterWrite` 续查原任务，无需新建搜索。若有其它目标还可继续扫描，仍按 `next` 推进。

只查一个已核实的 Codex 主线程时，若返回 `nextKind="recent"`，也可先照 `next` 准备最近 12 轮，按需沿 `prepare_status` 等待，再用 `searchNext` 按原条件搜索已准备的内容。命中后用 `hits[].next` 展开原轮。局部搜索不会推进原全文任务，未匹配不能排除更早的内容。子线程及无法核实角色的任务不提供这条局部搜索建议，写入稳定后再用 `afterWrite`。全文搜索的 `maxHits` 限制匹配的对话数，不会转用作 Codex 局部搜索的轮数上限。

## 长对话没搜完，接着往前找

只查一个 Antigravity 对话时，若非数据库来源合计超过完整读取上限，`search_all` 或 `search_all_status` 可能返回 `partial` 和 0 条。这里的 0 不能当成整篇没有。确认存在可读日志时，`nextKind="recent"` 的 `next` 带有原目标、角色和查询条件，先取最近 12 轮，不重跑同一次完整搜索。没有可用日志时会说明限制。

例如只找旧对话中出现过的编译命令，也可以直接从近期范围开始：

```json
{"action":"read_fast","conversationId":"caller-id","dataChain":"antigravity","conversationIds":["target-id"],"lastRounds":12,"prepareCache":false,"query":"编译命令","messageRoles":["user","assistant"],"format":"json"}
```

如果还在准备，沿原 `taskId` 调 `prepare_status`。就绪后把 `searchNext` 原样传回，调用 `search_ready`，只查这一页。某条匹配的 `hits[].next` 可以直接展开原轮。本页没找到、或要继续查更早内容时，把 `earlier` 的完整参数传回，等新一页准备好再执行它的 `searchNext`。组合词和排除词也只在已查范围内判断。没有 `earlier` 时看范围边界和警告，不用相对轮号拼两页。

`earlier` 里的 `beforeTaskId` 与 `sourceRevision` 一起标识前一页，沿用原调用者、目标、角色、详细度及来源；每页有独立任务号，旧页和旧固定引用不变。原件被换、内容被改，或写入后不能确认旧内容时，停止接续。需要当前内容可以另从最新一页开始。日志步号回跳或缺失时，只返回不重叠、已核实的连续部分，并在 `logWindow.conflict` 和警告中给出冲突位置；无完整轮次则说明原因，不跨越冲突。

`pageBoundaryNote` 解释为什么不能再往前：已到当前日志的开头、可用日志缺少开头、顺序冲突，或本次预算内无法核实接续位置。命中的相对轮号只在这一页有效，展开时不要把它当成全篇轮号。首读正遇写入、还没有发布任何可读范围时，如果返回 `afterWrite`，等写入稳定再按它接着原任务读取。已固定的旧页无法继续时，`newestPage` 用于另查当前内容，结果不能拼到原页。

## 先用已就绪内容

`read_fast(lastRounds=N)`默认优先准备最新N轮，`prepare`还可用 `buildOrder="oldest"`优先早期内容。`prepareCache=false`只准备所需窗口；除 `read_fast` 的本人交流视图外，默认后台继续完整构建。状态、取消与恢复分别使用 `prepare_status`、`prepare_cancel`、`prepare_resume`，始终沿原任务操作。

绝对轮次范围使用`read_fast(startRound/endRound)`；`prepare`使用`lastRounds`与构建方向，误传绝对范围会在开始前返回正确入口。

范围就绪后，读取末N轮用原`taskId`与`lastRounds`并省略`rangeRef`；固定引用重读或提取用原`taskId`与`rangeRef`，返回该引用的一轮，`locate_ready`也必须同时传两项。`search_ready`的`rangeRef`只选择缓存版本，查询范围由`blockId/startRound/endRound`限定，无需等待其它历史。`rangeRef`绑定原来源、版本和块，完整历史构建后旧引用仍可读。相对轮号仅用于该块，确认总轮次后再使用绝对轮号。

`search_ready`为每个`hits`项提供可直接调用的`next`，沿原任务读取已发布引用。`cacheRevision`表示缓存投影视图，存在原始来源版本时另给`originRevision`，并在命中`sourceRevision`中返回这一来源版本；没有可独立展开的来源版本时，使用引用的`next`。

初始范围与完整构建分开排队，完整构建最多占一个默认后台位置。`deadlineMs`覆盖初始范围排队与读取，到期时保留已发布内容；完整构建继续使用自己的运行期限。准备未就绪时返回状态与可执行的查询参数，后台失败但有范围可用时返回`partial`和`preparationError`。

默认末N轮快读使用上述分段任务，`prepare_status`通过`afterProgressRevision`等待新增内容。指定`startRound/endRound`或显式`progressive=false`时直接返回正文；若响应附带`cachePreparation.taskId`，该搜索缓存任务使用`search_all_status/cancel/resume`。`read_fast`的`source`省略或填写`auto/local`，不使用`forceRefresh=true`；旧缓存和LS来源使用支持它们的旧入口。以实际响应给出的`next`与任务种类继续，不混用状态入口，详见[完整参数示例](local-corpus-search.md)。

| 字段 | 含义 |
|---|---|
| `publishedRangeComplete` | 已发布的缓存覆盖了本次请求范围 |
| `sourceRangeVerified` | 来源本身能够确认该范围 |
| `requestedRangeComplete` | 综合已发布范围与来源确认情况 |
| `fullSourceComplete` | 整个来源已校验并完成发布 |

## 各端的读取与复用

### 只找最近的本人交流

Codex 的 `messageRoles=["user"]` 选择消息角色，不能区分真人或协作转交。默认读取（省略 `interactionView`，或使用 `"all"`）不变。如果要从最新记录往前找本人参与的交流，在 `read_fast` 或 `prepare` 增加 `"interactionView":"personal"`，用 `lastRounds` 指定次数，默认 3。沿原任务的 `next` 读取，不要混用绝对轮次、`oldest` 或 `progressive=false`。这种 `read_fast` 默认只准备最近范围；显式 `prepare` 仍默认继续构建完整缓存。两者均可用 `prepareCache` 选择。检索、提取和范围导出请先按原样准备；已有固定 `rangeRef` 仍可按原轮阅读或导出。

每个有本人信息的原轮次计一次，同时保留对应答复。程序核对相邻的宿主输入与完成记录、线程和轮次、客户端及来源；手工粘贴一条协作消息仍是本人的输入。消息桥来信还需匹配宿主的桥接输入标记和最外层的渠道、消息编号格式。这是宿主转交记录中的来源标识，不查询私人投递账本，也不能用作授权证明。旧格式、缺证及混合来源会显式标出。未能判断来源的原文不计为本人，也不会被丢掉。JSON 的 `interactionCoverage` 给出请求数、识别数、未知数、扫描量和停止原因；`interactionOrigin` 与 `interactionContext` 分别说明输入和答复的来源范围。

本人交流视图每页最多检查 8,192 条记录，原始扫描总量最多 48 MiB。普通记录每条不超过 4 MiB，保留内容累计最多 16 MiB。没有要求工具正文时，已精简的工具活动等只按保留内容占用这 16 MiB，读过的原始字节仍计入总量。宿主压缩记录累计最多 32 MiB，单条最多 16 MiB。压缩摘要中的历史副本不计为新交代。若可读范围不够，结果不会补猜。新开普通任务可按原顺序查看全部来源；固定引用继续指向原任务的原轮次，包含同轮不同来源的消息。

例如只想找两次本人交代，但第一页都是工具活动和协作通知：即使本页没有找到本人输入，只要返回了 `earlier`，就用它接着查，直到找齐或遇到明确边界。每页的 `interactionCoverage.matched` 单独计数；`earlierPage` 标识正在看旧页。普通明文日志有明确序号和可核实的来源时才向前定位。只读到半轮时保留衔接位置，不把半轮当成新交流。超出单条或衔接预算时会说明停止原因。来源一致性校验量 `verificationBytes` 与实际解析量 `readBytes` 分开计算，前者指需要核对的字节范围，不代表磁盘物理读取量。

同一条 Codex 对话可能分在多份文件里。续读会对照原文件和原位置再进入上一份，不按文件在列表里的序号猜位置。如果还没读完一整轮就到了开头，却无法验证上一段，或单轮太大、不能在预算内保留接续位置，返回 `interactionCoverage.earlierStopReason` 说明停在哪里。这两种情况都不能当成「更早没有本人交流」。

### 正在写入或过大的 Antigravity 对话

只想看近况时，先取最近几轮：

```json
{"action":"read_fast","conversationId":"caller-id","conversationIds":["target-id"],"dataChain":"antigravity","source":"local","lastRounds":4,"prepareCache":false}
```

优先使用返回的下一步参数。已有就绪范围时可沿原 `taskId` 使用 `read_ready`，更早的固定引用仍可单独重读。大日志从末尾按页找用户输入和已完成的答复，最多解析 24 MiB，双日志各分一半；对文件身份、读取的字节及配对日志进行核对。可合并、处于完整读取预算内的稳定混合来源优先按原方法补读数据库或 PB 独有步骤。遇到追加，只有已固定的旧前缀能验证时才继续；对近期活跃的日志，单份不超过 256 MiB 时可额外流式校验旧前缀，不把全部原文载入内存。证据不够、原件被换、已有内容被改或日志相互矛盾时，不拼接新旧版本。

`logWindow` 列出固定时间、原始步骤号、轮数、追加及未合并来源。窗口里的相对轮次不是整篇对话的轮号。数据库或 PB 可能还有日志里没有的内容，最后一轮也可能仍在写入；这时即使有可读正文，也会保留缺口。完整读取、Record 和 Guard 不能拿这一窗口替代完整来源。

`MEMORY_STORE_ANTIGRAVITY_WINDOW_BURST` 默认值为 `1`；设为 `0` 可恢复每次都新开读取进程。只在读取 Antigravity 最近 1～25 轮、未要求完整缓存且运行条件允许时，短暂复用读取进程。最多保留两个工作进程，每个最多接四次请求，闲置约 400 毫秒即退出。每次重读来源，按任务分别保存结果。根目录或环境变化时不沿用旧进程，内存不足也不继续保留工作进程。此选项不改变后台解析队列上限。

`readLimit.stage` 区分整组来源、尾段、单条记录、单轮及返回结果。完整读取时的 128 MiB 限额按非数据库来源之和计算，调小轮数不会缩小整组。若超限的是多轮返回结果，可沿原任务少取几轮。若只是传输分页，请按 `read_result` 继续取同一结果。

### 各端的完整读取

Codex继续使用明文/压缩历史与继承关系的原有校验和追加优化。Claude Code和DSH按目标物理日志读取，追加时重放必要边界；缓存重开可复用已解析内容，但完整内容校验仍会读取来源。Claude逻辑前驱链的自动合并继续使用完整fetch入口。

Claude Code与DSH大日志的首次范围读取优先整理约4MiB首部或尾部正文，随后完整构建继续沿同一任务进行。JSONL仍流式核对整个来源内容与UTF-8；DSH压缩源仍逐帧解码并核checksum，只减少窗口外事件的JSON解析与轮次整理。来源变化、未完成记录及工具归属不足会保留相应诊断。

缓存写入按块计算字节数与SHA，达到大小预算即停止临时写入，已有缓存保持。`host_persistent_cache_budget_exceeded`表示本次完整宿主缓存超出预算，当前读取与已经发布的范围仍可使用；来源读取上限与持久缓存上限分别检查。

Devin先发现元数据，再核目标身份和主链，按需要的轮次读取正文；来源版本包含SQLite和现有WAL内容，单看文件时间无法发现WAL-only修改。WSF/Antigravity的PB文件先认证，再投影所需步骤；需要比较多个候选时仍核它们的一致性。完整fetch与新范围入口都保留坏候选、未知字段和partial诊断。

对明确的Devin Desktop UUID，`read_fast(lastRounds=N)`先从对应Desktop物理文件准备近期内容，使用相对轮次并保留`DEVIN_ALIAS_VERIFICATION_PENDING`和partial。后台继续核验CLI关联，完成后发布独立的完整版本，原相对引用仍指向原正文；身份核验失败、超时或取消时，已发布范围仍可读取。指定绝对轮次的读取继续要求身份核验，不使用这个初始窗口替代。

任务级`warnings`保留构建过程中各个版本的诊断，当前范围是否已核验以`sourceRangeVerified`、`requestedRangeComplete`和返回的`source`为准。查看旧`rangeRef`时仍返回该引用原版本的覆盖状态。

PB目录元数据缺少工作区时，按工作区筛选会列出 `pb_workspace_metadata_unavailable`及来源覆盖缺口；指定明确对话ID仍可读取。DSH未完成帧、PB未知变体等保留partial，工具不将它们计入完整来源。首次扫描、内容哈希、解密及完整构建仍有成本，接口持续报告实际进度与已就绪范围。

Antigravity未映射的PB字段保留为未分类来源事件。`depth="full"`并选择`messageRoles=["tool"]`可在规范轮次的`semanticEvents`查看；`extraTypes=["tool_results"]`也提供`sourceEvents`。这些事件保留字段名与原始线索，不编造工具名称或调用成功状态，来源仍为`partial`。

Antigravity新版读取支持GUI与独立CLI根，目录返回的`antigravity-cli:`限定ID保留来源身份。完整JSONL优先，新旧同ID合并保留早期PB及内部ID映射，紧凑日志截短和未知正文格式继续给出缺口。父子关系从实际目录元数据读取，不按标题或ID形状猜测；工具转存文件只保留对应会话引用，按所需详情补读。新旧兼容与完整消费者说明见[Antigravity新旧版本兼容](antigravity-local-compatibility.md)。
