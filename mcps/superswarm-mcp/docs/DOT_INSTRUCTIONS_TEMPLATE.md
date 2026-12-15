# OpenAI `dot` 接入与常驻指令模板（中文规范版）

> 本文档供接入单个或多个 OpenAI ChatGPT/Codex `dot` 账号时使用。所有敏感地址与令牌仅在本机运行时由 `SuperSwarm MCP` 动态生成，请勿将真实域名或令牌写入共享仓库。

---

## 1. 在 ChatGPT 中挂载 SuperSwarm 远程插件

打开 ChatGPT 插件管理页（`https://chatgpt.com/plugins`），点击 **`添加 ∨` → 添加自定义 MCP 服务器**：

- **方式 A（推荐，持久化 OAuth 2.1 DCR）**：
  - **名称**：`SuperSwarm`（多账号可按需统一使用同一名称，便于常驻指令一致）
  - **服务器 URL**：`https://<你的逻辑入口域名>/mcp`
  - **身份验证**：选 **`OAuth`**，高级 OAuth 设置保持默认（自动走动态客户端注册 DCR）
  - 创建后在授权页输入本机生成的授权密码完成绑定（凭据持久化保存，服务与电脑重启后无需重新授权）。
- **方式 B（免 OAuth 极速回退，需在本地配置显式开启 `allow_capability_urls=true`）**：
  - **服务器 URL**：`https://<你的逻辑入口域名>/mcp/<该账号专属令牌>`
  - **身份验证**：选 **`无认证（No authentication）`**。

创建完成后，确认页面能识别任务生命周期工具（`list_tasks` / `claim_task` / `heartbeat_task` / `report_progress` / `complete_task` / `release_task`）、任务工作区工具（`workspace_list` / `workspace_read_chunk` / `workspace_read_image` / `workspace_write_chunk` / `workspace_commit_artifact`）以及 `task.available` 事件。

---

## 2. 下发给 `dot` 的标准化常驻指令

将下面整段文本粘贴发送到对应 `dot` 账号主对话中（将 `<队列名>` 替换为该账号专属队列，例如 `dot_slot_1`）：

```text
请连接 SuperSwarm 插件，并订阅队列 "<队列名>" 上的 task.available 事件。

以后每当收到 task.available 事件（或者我主动让你检查待办时），请严格按以下流程执行：
1. 调用 SuperSwarm 的 list_tasks(queue="<队列名>", status="queued") 查询待办任务（不要依赖事件通知里是否带有任务正文）。
2. 对领取的任务调用 claim_task，保存返回的 lease_token，并读取 task.instructions、task.payload、workspace_policy 与 inbox_manifest。
3. 严格按任务指定的模型与思考档位执行（若需要派生子代理，按任务要求的模型、档位与并发路数派生）；绝对不要悄悄降档，若实际无法使用指定模型或档位，请在汇报和最终提交的 verified_runtime 字段中如实写明实际使用的模型与档位。
4. 若任务包含图片、PDF、源码或数据附件，请使用 SuperSwarm 的工作区工具（workspace_list / workspace_read_chunk / workspace_read_image）读取；所有交付产物请及时通过 workspace_write_chunk + workspace_commit_artifact 写回 outbox（仅在任务明确授予 rw 权限时才修改 workspace），切勿只留在云端临时沙盒中以防回收丢失。
5. 耗时较长的任务请定期调用 heartbeat_task 或 report_progress 续租并汇报进展，同时检查返回值中的 pending_steers 是否有我新发的中途纠偏指令。
6. 严禁调用邮件、日历、支付或其他与当前任务无关的外部插件。
7. 完成后务必调用 complete_task，传入 lease_token、完整中文结果摘要 result、verified_runtime（实际模型/档位/子代理数）以及已提交产物清单；若确实无法完成，调用 release_task 并说明卡点与已落盘的半成品。

现在请先完成对队列 "<队列名>" 的 task.available 事件订阅，并告诉我订阅是否成功。
```

---

## 3. 首次真机联调必须核实的三件事

1. **后台写入权限（Custom Rule 预批准）**：首测必须专门测试一次「由 `task.available` 门铃在后台自动唤醒并调用 `workspace_write_chunk` / `workspace_commit_artifact` 写入产物」，核实 `dot` 后台自动运行是否会因写操作弹出人工确认框；如出现弹窗，在 `dot` 的自动化/操作权限规则（Custom Rule）中将 `SuperSwarm` 插件设为预批准后复测。
2. **多模态看图能力核实**：首测使用一张无敏感信息的测试图片，核实 `workspace_read_image` 返回的图片内容能否被 `dot` 直接看清图中独有细节，同时核实回传产物文件的 SHA-256 与原文件完全一致。
3. **实际运行记录与双边用量口径**：核实 `complete_task` 写回的 `verified_runtime` 与本地记录的总耗时、可见数据量；对于平台未公开的精确剩余额度，统一记录为 `unknown`（未知），不虚构余量。
