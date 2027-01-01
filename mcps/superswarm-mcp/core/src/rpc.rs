use crate::{App, events, lifecycle, local, uid};
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::fs::OpenOptions;
use std::io::Write;

mod budget;
pub(crate) use budget::{fits_local, local_envelope};

pub fn scope(principal: &Value, requested: &str) -> bool {
    principal["scopes"]
        .as_array()
        .is_some_and(|scopes| scopes.iter().any(|name| name == requested))
}

fn description(code: &str) -> (&'static str, &'static str, bool) {
    match code {
        "NO_FREE_SLOTS" => ("可用位置已占满", "等已有任务交卷后再发新任务。", true),
        "NO_LIVE_SUBSCRIPTION" => (
            "没有活跃的事件订阅槽位",
            "当前可用 Dot 槽位均缺少有效事件订阅，请先恢复至少一个账号的 task.available 订阅后再派单。",
            true,
        ),
        "RUNNER_CAPABILITY_MISSING" => (
            "在线执行器不支持所选模型或对话思考等级",
            "查看 pool_status 中执行器的 capabilities，核对版本和账号绑定后再派单。",
            false,
        ),
        "COLLECT_WAIT_BUSY" => (
            "本机同时等待交卷的查询已满",
            "用 wait_seconds=0 查看当前状态，或稍后按原任务号查询，无需重新派单。",
            true,
        ),
        "MODEL_UNAVAILABLE" => (
            "当前没有符合要求的模型",
            "用 pool_status 查看模型与可用档位。",
            false,
        ),
        "EFFORT_UNSUPPORTED_FOR_PROVIDER" => (
            "Gemini task 不支持思考档位",
            "请去掉 effort；Gemini 业务派单仅支持 task 模式，无需传 effort。",
            false,
        ),
        "MODE_UNSUPPORTED_FOR_PROVIDER" => (
            "当前平台或入口不支持所选对话模式",
            "Dot 无需传 mode；Gemini 业务派单仅支持 mode=\"task\"（可省略）且不传 effort，chat 模式已全面禁用。",
            false,
        ),
        "RUNNER_PINNED_OFFLINE" | "CHAT_URL_MISSING" => (
            "原会话暂时无法续聊",
            "请恢复原执行器及会话，不要另开新对话重发。",
            false,
        ),
        "RUNNER_OFFLINE" | "INGRESS_UNHEALTHY" => {
            ("接入端尚未就绪", "检查执行器和入口状态，恢复后重试。", true)
        }
        "ACCOUNT_COOLDOWN" => ("当前账号正在冷却", "等待额度恢复并重新检查状态。", true),
        "UNKNOWN_NEEDS_RECONCILE" => (
            "尚不能确定消息有没有送出",
            "请先核对原任务，切勿重复派发。",
            false,
        ),
        "TASK_NOT_FOUND" => (
            "找不到有权读取的任务",
            "请核对原任务编号及绑定账号。",
            false,
        ),
        "TASK_IO_BUSY" => (
            "该任务正在保存文件",
            "稍后查询原任务，再重试本次操作，不要重新派单。",
            true,
        ),
        "ACCOUNT_CHANGED" => (
            "派单期间账号设置发生变化",
            "请重新检查账号状态与容量后再派单。",
            true,
        ),
        "LEASE_INVALID" | "LEASE_EXPIRED" | "ALREADY_CLAIMED" => (
            "任务已被领取或租约失效",
            "查询原任务，不要使用过期凭据重试。",
            false,
        ),
        "WORKSPACE_BASE_MISMATCH" => ("工作区文件已经改变", "重新读取最新版本并核对修改。", false),
        "CHUNK_CONFLICT" | "ARTIFACT_CONFLICT" | "RESULT_CONFLICT" => (
            "提交与已有内容冲突",
            "核对文件、偏移和校验值，不能覆盖已经提交的结果。",
            false,
        ),
        "WORKSPACE_OUT_OF_BOUNDS" => (
            "目录超出授予的访问范围",
            "请只使用授权目录内的相对路径。",
            false,
        ),
        "WORKSPACES_DISK_LIMIT" => (
            "附件工作区空间不足，已保留原件",
            "请核对终态任务，停服后用 archive-task <任务号> 将指定成品转入本机归档目录，或增加工作区额度。",
            false,
        ),
        "INVALID_ARGUMENT" | "INVALID_PARAMS" => (
            "缺少参数或格式不符",
            "请按工具说明核对参数类型、范围和必填项。",
            false,
        ),
        _ => (
            "本次操作未能完成",
            "核对错误码和当前任务状态，确认原因后再继续。",
            false,
        ),
    }
}

pub fn error_code(error: &anyhow::Error) -> String {
    let detail = error.to_string();
    let code = detail
        .split(|ch: char| ch == ':' || ch.is_whitespace())
        .next()
        .unwrap_or_default();
    if (2..=64).contains(&code.len())
        && code
            .bytes()
            .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit() || byte == b'_')
    {
        code.to_owned()
    } else {
        "INTERNAL_ERROR".into()
    }
}

pub(crate) fn tool_error(error: &anyhow::Error, remote: bool) -> Value {
    if !remote && let Some(info) = local::caps_error(error) {
        let message = info["message"].as_str().unwrap_or_default();
        let code = info["code"].as_str().unwrap_or("INVALID_ARGUMENT");
        let suggested = info["suggested_action"].as_str().unwrap_or_default();
        let body = format!("**{message}**（{code}）\n\n{suggested}");
        return json!({"isError":false,"content":[{"type":"text","text":body}],
            "structuredContent":{"ok":false,"error":info}});
    }
    let code = error_code(error);
    let detail = error.to_string();
    let (message, suggested, retryable) = match (remote, code.as_str()) {
        (false, "INVALID_ARGUMENT") if detail == "INVALID_ARGUMENT result_cursor" => (
            "正文读取参数无效",
            "直接用 result_read 作为 swarm_collect 参数。续读只替换 result_cursor，不要混入任务或附件游标。",
            false,
        ),
        (false, "RESULT_CHANGED") => (
            "正文游标与当前任务或结果不符",
            "请重新查询原单，使用该单最新的 result_read 从头取正文，不要拼接旧片段。",
            false,
        ),
        (false, "COLLECT_RECORD_TOO_LARGE") => (
            "当前回执无法装入安全长度",
            "请单独查询原单，并缩短请求编号；不必重新派单。",
            false,
        ),
        (false, "INVALID_ARGUMENT") if detail == crate::auth::INVALID_OTP_TTL => (
            "ttl_seconds 须为 60 至 3600 秒的整数",
            "请传入有效秒数，或省略该字段使用默认的 1800 秒。",
            false,
        ),
        (false, "MODEL_UNAVAILABLE") if detail.ends_with(crate::gemini::RETIRED_HINT) => (
            crate::gemini::RETIRED_HINT,
            "请明确指定 helium，并用 pool_status 确认账号已启用。",
            false,
        ),
        (false, "MODE_UNSUPPORTED_FOR_PROVIDER") if detail.contains("gemini_defaults.mode") => (
            "本机私有配置 [gemini_defaults].mode=\"chat\" 已全面禁用",
            "请显式传入 mode=\"task\"，或将本机配置文件中 [gemini_defaults].mode 改为 \"task\" 并去掉 effort。",
            false,
        ),
        (false, "MODE_UNSUPPORTED_FOR_PROVIDER") if detail.contains("chat") => (
            "Gemini 业务派单已全面禁用 mode=\"chat\"",
            "请改用 mode=\"task\"（或省略 mode）并去掉 effort；支持 subagent_count=1～10 并发且认领后秒级早关页。",
            false,
        ),
        (false, "EFFORT_UNSUPPORTED_FOR_MODEL") => (
            "此模型不支持所选思考档位",
            "6.2 Astra 和 6.2 Sol 可用 low/medium/high/xhigh/max/ultra，请改用 ultra 或省略 effort 沿用默认档位；其他 Dot 型号看 pool_status 的 efforts。",
            false,
        ),
        _ => description(&code),
    };
    let candidate = detail.split_whitespace().nth(1).unwrap_or_default();
    let field = candidate
        .split(['：', '，', '须', '必', '不', '只', '含', '超', '格', '应'])
        .next()
        .unwrap_or("");
    let known = matches!(
        field,
        "action"
            | "name"
            | "model"
            | "provider"
            | "effort"
            | "mode"
            | "task_id"
            | "task_ids"
            | "queue"
            | "lease_token"
            | "verified_runtime"
            | "subagent_count"
            | "prompt"
            | "message"
            | "workers"
            | "attachments"
            | "workspace"
            | "workspace.access"
            | "workspace.root_path"
            | "lease_seconds"
            | "lease_ttl_sec"
            | "soft_deadline_minutes"
            | "delivery_mode"
            | "suppress_notification"
            | "idempotency_key"
            | "principal_id"
            | "principal_ids"
            | "slots"
            | "slot_id"
            | "soft_cap"
            | "hard_cap"
            | "weight"
            | "priority"
            | "cursor"
            | "artifact_cursor"
            | "status_filter"
            | "iteration_group_id"
            | "verify_checksums"
            | "wait_seconds"
            | "summary"
            | "rel_path"
            | "file_id"
            | "data_base64"
            | "file_sha256"
            | "chunk_sha256"
            | "root"
            | "target_root"
            | "allowed_globs"
            | "length"
            | "offset"
            | "status"
            | "error"
            | "expected_artifacts"
            | "inline_artifacts"
            | "total_bytes"
            | "result"
            | "runner_id"
            | "notify_caller"
            | "expected_base_sha256"
            | "limit"
            | "view"
            | "after"
            | "percent"
            | "max_dim"
    );
    let suggested = match (code.as_str(), field) {
        ("INVALID_ARGUMENT", "task_ids") if !remote && detail.contains("须包含") => {
            "task_ids 一次只能传 1 至 16 个任务号，请分批查询原单。"
        }
        ("INVALID_ARGUMENT", "weight") if !remote => "weight 须为 1 到 100 的整数。",
        ("INVALID_ARGUMENT", "priority") if !remote => "priority 须为整数，数值越小越优先。",
        ("INVALID_ARGUMENT", "expected_base_sha256") => {
            "仅新建文件时可省略 expected_base_sha256 或传 null。修改已有文件请先读回并核对原文，再传原文件的 64 位十六进制 SHA-256。"
        }
        ("INVALID_ARGUMENT", "mode") if !remote => {
            "Gemini 业务派单仅支持小写 mode=\"task\"（可省略）；Dot 无需传 mode。"
        }
        ("INVALID_ARGUMENT", "subagent_count") if !remote => {
            "Gemini task 可省略或建议 1～10 路（仅占一席）；Dot 按账号的可用容量派单。"
        }
        ("INVALID_ARGUMENT", "effort") if !remote => {
            "请用小写。Dot 看 pool_status 的 model_efforts；Gemini 仅支持 task 模式，请勿传 effort。"
        }
        _ => suggested,
    };
    let detail = if known && code == "INVALID_ARGUMENT" {
        format!("{message}：{field}")
    } else {
        message.to_owned()
    };
    let body = format!("**{detail}**（{code}）\n\n{suggested}");
    json!({"isError":remote,"content":[{"type":"text","text":body}],"structuredContent":{"ok":false,"error":{"code":code,"message":detail,"retryable":retryable,"suggested_action":suggested}}})
}

async fn tool_result(
    app: &App,
    mut value: Value,
    remote: bool,
    regenerable: bool,
    envelope: usize,
) -> Result<Value> {
    let image = value
        .as_object_mut()
        .and_then(|object| object.remove("_image"));
    if !value.is_object() {
        value = json!({"value":value})
    }
    let mut rendered = serde_json::to_string(&value)?;
    if !remote && !budget::fits_rendered(&rendered, envelope) {
        let state = app.clone();
        value=tokio::task::spawn_blocking(move||->Result<Value>{
            let name=uid("reply_")+".json";
            let path=state.root().join("events").join(&name);
            let mut handle=OpenOptions::new().write(true).create_new(true).open(&path)?;
            handle.write_all(rendered.as_bytes())?;
            handle.sync_all()?;
            if regenerable { crate::workspace::cache_created(&state,&name,&handle,rendered.as_bytes())?; }
            Ok(json!({"ok":true,"bytes":rendered.len(),"path":path,"summary":"完整结果已写入本地文件。"}))
        }).await.map_err(|_|anyhow::anyhow!("RESULT_CACHE_UNAVAILABLE"))??;
        rendered = serde_json::to_string(&value)?;
    }
    let mut blocks = vec![json!({"type":"text","text":rendered})];
    if let Some(image) = image {
        blocks.push(image);
    }
    Ok(json!({"content":blocks,"structuredContent":value,"isError":false}))
}

fn tools() -> Value {
    let rows = [
        (
            "list_tasks",
            "列出本队列已授权任务",
            true,
            true,
            "queue",
            "queue status after limit",
        ),
        ("get_task", "查询任务及交付状态", true, true, "task_id", ""),
        (
            "claim_task",
            "认领任务并获取租约，通常省略 lease_seconds 沿用任务默认。access 仅指额外挂载的 workspace，不限制本任务的 outbox 交卷。",
            false,
            false,
            "task_id",
            "lease_seconds claim_token_hint",
        ),
        (
            "heartbeat_task",
            "续租并取回新消息，通常省略 lease_seconds。ack_steer_seq 确认本租约已处理的连续序号；回包丢失时用 steers_after 从已处理序号回查，按 op_id 去重。",
            false,
            false,
            "task_id lease_token",
            "lease_seconds ack_steer_seq steers_after",
        ),
        (
            "report_progress",
            "提交进展和实际模型信息，续租并从 pending_steers 取回追加消息。",
            false,
            false,
            "task_id lease_token summary",
            "percent verified_runtime lease_seconds ack_steer_seq steers_after",
        ),
        (
            "complete_task",
            "确认最终结果和产物清单",
            false,
            true,
            "task_id lease_token result",
            "verified_runtime expected_artifacts inline_artifacts",
        ),
        (
            "release_task",
            "无法继续时先用 report_progress 简述卡点、已试操作和接手方法，再归还任务。拒绝或阻塞时 error.code 填 WORKER_REFUSED 或 WORKER_BLOCKED，不会自动重派。",
            false,
            false,
            "task_id lease_token error",
            "retry delay_seconds partial_artifacts",
        ),
        (
            "workspace_list",
            "查看授权文件目录",
            true,
            true,
            "task_id lease_token root",
            "subdir",
        ),
        (
            "workspace_read_chunk",
            "分块读取授权文件",
            true,
            true,
            "task_id lease_token root rel_path offset length",
            "encoding",
        ),
        (
            "workspace_read_image",
            "读取原图信息及受限预览",
            true,
            true,
            "task_id lease_token root rel_path",
            "max_dim",
        ),
        (
            "workspace_write_chunk",
            "向本任务交卷箱按偏移写入分块并校验。默认 target_root=outbox，持有效租约可写，不需额外目录权限。Gemini 网页端建议每块原始数据不超过 8KB，按偏移分次写入。",
            false,
            true,
            "task_id lease_token file_id rel_path offset data_base64 chunk_sha256",
            "target_root",
        ),
        (
            "workspace_commit_artifact",
            "核实文件并提交到 outbox，新文件不可覆盖。仅修改额外挂载目录 workspace 时要求 rw 和基线校验。",
            false,
            true,
            "task_id lease_token file_id rel_path total_bytes file_sha256",
            "mime_type target_root expected_base_sha256",
        ),
    ];
    Value::Array(rows.into_iter().map(|(name,description,read_only,idempotent,required,optional)|{
        let mut properties=json!({});
        for field in required.split_whitespace().chain(optional.split_whitespace()){
            properties[field]=match field {
                "result"|"error"=>json!({}),
                "verified_runtime"=>json!({"type":"object"}),
                "expected_artifacts"|"inline_artifacts"|"partial_artifacts"=>json!({"type":"array","items":{}}),
                "retry"=>json!({"type":"boolean"}),
                "limit"=>json!({"type":"integer","minimum":1,"maximum":100}),
                "length"=>json!({"type":"integer","minimum":1,"maximum":262144}),
                "lease_seconds"=>json!({"type":"integer","minimum":30,"maximum":3600,
                    "description":"通常省略，沿用任务设定；未设时 Gemini task 默认 1800 秒。显式指定仅改本次，勿习惯性填 300 缩短租约。"}),
                "percent"=>json!({"type":"integer","minimum":0,"maximum":100}),
                "max_dim"=>json!({"type":"integer","minimum":1,"maximum":2048}),
                "after"|"offset"|"total_bytes"|"delay_seconds"|"ack_steer_seq"|"steers_after"=>json!({"type":"integer","minimum":0}),
                "expected_base_sha256"=>json!({"type":["string","null"]}),
                "root"=>json!({"type":"string","enum":["inbox","workspace","outbox"]}),
                "target_root"=>json!({"type":"string","enum":["workspace","outbox"]}),
                "encoding"=>json!({"type":"string","enum":["utf8","base64"]}),
                _=>json!({"type":"string"})
            };
        }
        json!({"name":name,"description":description,"inputSchema":{"type":"object","properties":properties,"required":required.split_whitespace().collect::<Vec<_>>(),"additionalProperties":false},"annotations":{"readOnlyHint":read_only,"destructiveHint":false,"openWorldHint":false,"idempotentHint":idempotent}})
    }).collect())
}

#[test]
fn lease_hints_describe_the_default_without_overriding_explicit_durations() {
    let catalog = tools();
    for name in ["claim_task", "heartbeat_task", "report_progress"] {
        let tool = catalog
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| tool["name"] == name)
            .unwrap();
        let schema = &tool["inputSchema"];
        assert!(
            !schema["required"]
                .as_array()
                .unwrap()
                .contains(&json!("lease_seconds"))
        );
        let property = &schema["properties"]["lease_seconds"];
        assert!(property.get("default").is_none());
        let hint = property["description"].as_str().unwrap();
        assert!(hint.contains("省略") && hint.contains("1800"));
        assert_eq!(property["minimum"], 30);
        assert_eq!(property["maximum"], 3600);
    }
}

#[test]
fn lease_extension_is_accepted_without_broadening_other_wire_limits() {
    let tool = json!({"inputSchema":{"properties":{
        "lease_seconds":{"type":"integer","minimum":30,"maximum":3600},
        "other":{"type":"integer","minimum":30,"maximum":3600}
    }}});
    assert!(validate(&tool, &json!({"lease_seconds":7200})).is_ok());
    for invalid in [json!(29), json!(7201), json!(5.5), json!("7200")] {
        assert!(validate(&tool, &json!({"lease_seconds":invalid})).is_err());
    }
    assert!(validate(&tool, &json!({"other":7200})).is_err());
}

fn validate(tool: &Value, args: &Value) -> Result<()> {
    let props = &tool["inputSchema"]["properties"];
    for field in tool["inputSchema"]["required"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        ensure!(!args[field].is_null(), "INVALID_ARGUMENT {field}");
    }
    for (name, value) in args.as_object().into_iter().flatten() {
        let schema = props
            .get(name)
            .ok_or_else(|| anyhow::anyhow!("INVALID_ARGUMENT"))?;
        let valid = match schema["type"].as_str() {
            Some("string") => value.is_string(),
            Some("object") => value.is_object(),
            Some("array") => value.is_array(),
            Some("boolean") => value.is_boolean(),
            Some("integer") if name == "lease_seconds" => value
                .as_u64()
                .is_some_and(|number| (30..=lifecycle::MAX_LEASE_SECONDS).contains(&number)),
            Some("integer") => value.as_u64().is_some_and(|number| {
                number >= schema["minimum"].as_u64().unwrap_or(0)
                    && number <= schema["maximum"].as_u64().unwrap_or(u64::MAX)
            }),
            _ => name != "expected_base_sha256" || value.is_string() || value.is_null(),
        };
        ensure!(
            valid
                && schema["enum"]
                    .as_array()
                    .is_none_or(|options| options.contains(value)),
            "INVALID_ARGUMENT {name}"
        );
    }
    Ok(())
}

fn rpc_error(id: &Value, code: i32, message: &str) -> Value {
    json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}})
}

pub(crate) fn oversized_collect_id(request: &Value) -> Option<Value> {
    if request["method"] != "tools/call" || request["params"]["name"] != "swarm_collect" {
        return None;
    }
    let id = &request["id"];
    if !id.is_string() || id.to_string().len() <= 8_192 {
        return None;
    }
    let message = "swarm_collect 请求编号过长，请缩短后按原任务号重查。";
    let error = rpc_error(id, -32600, message);
    Some(if error.to_string().len() <= 9_600 {
        error
    } else {
        rpc_error(&Value::Null, -32600, message)
    })
}

pub async fn process(app: &App, principal: Option<&Value>, bytes: &[u8]) -> Option<Value> {
    process_http(app, principal, bytes, None).await
}

pub(crate) async fn process_http(
    app: &App,
    principal: Option<&Value>,
    bytes: &[u8],
    trace: Option<crate::sampling::timing::Exchange>,
) -> Option<Value> {
    let Ok(mut request) = serde_json::from_slice::<Value>(bytes) else {
        return Some(rpc_error(&Value::Null, -32700, "Parse error"));
    };
    let id = request.get("id").cloned().unwrap_or(Value::Null);
    if request["jsonrpc"] != "2.0"
        || !request["method"].is_string()
        || !(id.is_null() || id.is_string() || id.is_number())
    {
        return Some(rpc_error(&Value::Null, -32600, "Invalid Request"));
    }
    request.get("id")?;
    if principal.is_none()
        && let Some(error) = oversized_collect_id(&request)
    {
        return Some(error);
    }
    let invalid = || rpc_error(&id, -32602, "Invalid params");
    let method = request["method"].as_str().unwrap_or_default().to_owned();
    let mut params = request
        .get_mut("params")
        .map(Value::take)
        .unwrap_or_else(|| json!({}));
    if params.is_null() {
        params = json!({});
    }
    if !params.is_object() || params.get("_meta").is_some_and(|meta| !meta.is_object()) {
        return Some(invalid());
    }
    params.as_object_mut()?.remove("_meta");
    let local_call = principal.is_none();
    let server = json!({"name":"superswarm-mcp","version":env!("CARGO_PKG_VERSION")});
    let mut caps = json!({"tools":{}});
    if principal.is_some_and(|user| scope(user, "subscribe") && scope(user, "read")) {
        caps["events"] = json!({});
    }
    let result = match method.as_str() {
        "ping" => json!({}),
        "server/discover" => {
            json!({"resultType":"complete","supportedVersions":["2026-07-28"],"serverInfo":server,"capabilities":caps})
        }
        "initialize" => {
            let version = params["protocolVersion"]
                .as_str()
                .filter(|requested| {
                    matches!(
                        *requested,
                        "2025-03-26" | "2025-06-18" | "2025-11-25" | "2026-07-28"
                    )
                })
                .unwrap_or("2025-06-18");
            json!({"protocolVersion":version,"serverInfo":server,"capabilities":caps,"instructions":if local_call {"查询可用模型后派发任务，按原任务号取回结果。"}else{"先领取本队列任务，使用任务租约读写附件，核对清单后提交结果。"}})
        }
        "tools/list" => {
            let available = if let Some(user) = principal {
                let mut list = tools();
                list.as_array_mut()?.retain(|tool| {
                    scope(
                        user,
                        if matches!(tool["name"].as_str(), Some("get_task" | "list_tasks")) {
                            "read"
                        } else {
                            "work"
                        },
                    )
                });
                list
            } else {
                local::tools()
            };
            json!({"tools":available})
        }
        "tools/call" => {
            let Some(name) = params["name"].as_str() else {
                return Some(invalid());
            };
            let mut args = if params["arguments"].is_null() {
                json!({})
            } else {
                params["arguments"].clone()
            };
            if !args.is_object() {
                return Some(invalid());
            }
            let envelope = if local_call { local_envelope(&id) } else { 0 };
            let answer = if let Some(user) = principal {
                let remote_tools = tools();
                let Some(tool) = remote_tools
                    .as_array()?
                    .iter()
                    .find(|tool| tool["name"] == name)
                else {
                    return Some(invalid());
                };
                if !scope(
                    user,
                    if matches!(name, "list_tasks" | "get_task") {
                        "read"
                    } else {
                        "work"
                    },
                ) {
                    return Some(invalid());
                }
                let schema = &tool["inputSchema"];
                args.as_object_mut()?.retain(|key, value| {
                    !value.is_null()
                        || key == "expected_base_sha256"
                        || schema["properties"].get(key).is_none()
                        || schema["required"]
                            .as_array()
                            .is_some_and(|required| required.iter().any(|item| item == key))
                });
                match validate(tool, &args) {
                    Err(error) => Err(error),
                    Ok(()) => {
                        let state = app.clone();
                        let principal = user.clone();
                        let operation = name.to_owned();
                        let input_size = bytes.len() as u64;
                        tokio::task::spawn_blocking(move || {
                            lifecycle::call_http(
                                &state,
                                &principal,
                                &operation,
                                &args,
                                input_size,
                                trace.as_ref(),
                            )
                        })
                        .await
                        .unwrap_or_else(|_| Err(anyhow::anyhow!("INTERNAL_ERROR")))
                    }
                }
            } else {
                local::call_with_budget(app, name, &args, envelope).await
            };
            let regenerable = matches!(name, "swarm_collect" | "pool_status")
                || (name == "pool_manage"
                    && matches!(
                        params["arguments"]["action"].as_str(),
                        Some("export_usage" | "list_accounts" | "list_runners")
                    ));
            match answer {
                Ok(reply) => tool_result(app, reply, !local_call, regenerable, envelope)
                    .await
                    .unwrap_or_else(|err| tool_error(&err, !local_call)),
                Err(error) => tool_error(&error, !local_call),
            }
        }
        "events/list" | "events/subscribe" | "events/unsubscribe" if !local_call => {
            let user = principal?;
            if !scope(user, "subscribe") {
                return Some(invalid());
            }
            match events::rpc(app, user, &method, &params).await {
                Ok(result) => result,
                Err(err) => {
                    let message = err.to_string();
                    let reason = message.split_whitespace().next().unwrap_or_default();
                    if !matches!(
                        reason,
                        "invalid_url"
                            | "payload_too_large"
                            | "dns_failed"
                            | "non_public_address"
                            | "response_too_large"
                            | "timeout"
                            | "connection_failed"
                            | "challenge_failed"
                    ) {
                        return Some(invalid());
                    }
                    let mut failure = rpc_error(&id, -32015, "Callback rejected");
                    failure["error"]["data"] = json!({"reason":reason});
                    return Some(failure);
                }
            }
        }
        _ => return Some(rpc_error(&id, -32601, "Method not found")),
    };
    Some(json!({"jsonrpc":"2.0","id":id,"result":result}))
}
