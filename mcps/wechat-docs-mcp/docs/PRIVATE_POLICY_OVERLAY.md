# 本机私有策略覆盖

公开 Rules 只定义中性的 subscription、outbound、附件、文档和跨通道合同。每台接收机在 Git 之外维护自己的派生策略，不能把真实联系人、route、conversation、授权消息或机器职责写回公开模板。

## 建议分层

```text
public repository
  binding.example.json
  rules/codex/components/core.template.md
  skills/wechat-docs-collaboration/SKILL.md

receiver private layer
  config/binding.json
  config/owner-authorizations.json
  config/local-rules.md
  secrets/*
```

`binding.json` 保存精确 route、M:N subscriptions、逐 subscription 的 listen/send/context-read capability、逐 route outbound capability，以及独立的 `tencentDocs.monitors` 私有 allowlist。历史上下文读取默认关闭，只有独立 `context_read_capability=true` 且 `policy_ref` 有效时才能使用；listen 不自动扩大为翻阅历史。每条文档策略精确绑定资源、官方只读工具、参数和 `policy_ref`；默认 `paused/listen=false`，启用后创建与每次轮询都会重新核验。`owner-authorizations.json` 保存主人原始消息引用、适用 route/capability、有效期和撤销状态。`local-rules.md` 只描述该机器的联系人优先级、人工协助通道和不可扩张边界。

## 私有历史读取策略

逐订阅授权仍要求账本与 private binding 唯一精确匹配 `subscription_id/route_id/conversation_id/generation/target_host`、两层均为 active、`context_read_capability=true` 且策略引用一致。关闭监听不等于打开历史，更不授予发送权限。

需要让两个宿主的工作对话自主订阅时，可对**明确获准让本机调用者读取历史的精确微信会话**启用 `routes[].selfServeReadOnly`。它默认关闭；启用需要 `enabled=true`、`context_read_capability=true`、`audience="local_mcp"`、有效的 `policy_ref` 与允许的 `allowed_hosts`。这项配置授权给所有能调用该**本机** MCP 的客户端；`allowed_hosts` 约束提醒的目的宿主，不鉴别调用者。共享入口没有可信的当前对话身份。对不能共享给本机调用者的微信会话保持关闭，也不要在远程暴露的 MCP 入口启用。已逐订阅配置过的会话仍遵循逐订阅策略，不能转用自助绕过拒绝。

自助创建时指定 `context_read_capability=true` 与 `send_capability=false`，由服务分配订阅 ID 和策略引用。已有的未单独配置的监听订阅可用 `wechat_subscription_set_capabilities` 原地加开，保留待处理、提醒和游标；自助订阅不能换普通策略开启发送。刚建完还没收到事件的订阅，可用 `wechat_message_context_read(latest=true)` 按快照读取最近一条消息及其前文，不回放、不入账、不改确认状态。

两种授权方式都核对活动微信账号与精确会话身份，每次正文和 `attctx_` 读取都重新查私有策略。关闭自助授权时禁用历史正文和已签发的历史附件引用，不清未读；回退旧版时自助历史读取会被旧版拒绝，既有监听和账本继续使用。返回的 `msgctx_`、`attctx_` 与 continuation 只在本机有效，不在公开日志中记录，也不跨订阅共享。

`target_host` 也必须精确一致，省略只兼容已有 Codex 订阅。Antigravity 的发送订阅另需私有匹配条目的 `send_capability=true`，与历史上下文权限无关。向外发送前继续验证微信会话、草稿和总开关；其原生用户批准与接收确认只保存查回标识，不保存通过核验的原始对话正文。

能力启用遵循 private-first：操作者或发布脚本先备份并原子写入 private binding 的完整 subscription 策略，再调用 capability 工具写账本；账本写入失败时，操作者或发布脚本必须恢复 private binding 备份。撤销采用相反的安全意图顺序：先在 private binding 暂停或关闭该策略，使运行时立即拒绝，再关闭账本 capability；不得通过删除 event、pending 或 ACK 掩盖历史。能力工具只接受已经存在且精确匹配的私有策略，任意非空字符串不能制造授权。

## 私有发送策略

启用微信发送需要三层同时成立：

1. route 的精确身份通过 private binding 与 ledger 双重校验；
2. subscription 的 `send_capability=true` 且 `policy_ref` 指向本机私有策略；
3. 当前不可变草稿携带适用的 owner authorization refs 与 dedupe key。

持久授权可以减少逐次询问，但不能扩大 route 或 capability。来源目标不唯一、授权撤销、执行结果 `UNKNOWN`、需要改变登录状态或自动回滚不可用时，保持安全现场并请求主人介入。

## 派生规则示例

```text
- 微信主要用于获准 route 的信息输入；默认主动联系主人走本机私有 owner-contact 通道。
- 只有 private binding 明确启用的 route/capability 可发送，禁止按显示标题猜目标。
- 历史上下文读取与监听分开授权，只能按锚点读取有限切片，禁止把整库导出当作默认能力。
- 真实 route、账号、conversation、policy_ref 和授权引用不得进入公开提交或日志样例。
- 训练机或其它接收机是否安装微信桥，由各自私有规则决定，公共包不预设。
```

示例只描述结构，不是授权。任何真实值都必须在接收机上单独登记并受文件权限保护。
