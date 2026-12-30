use super::{
    codex_error_requires_short_circuit, codex_list_error_is_retryable_small_page,
    codex_list_is_partial, extract_snapshot_messages_from_steps,
};
use crate::serve::engine::errors::EngineError;
use crate::serve::engine::CoreEngine;
use crate::serve::hosts::antigravity::{AntigravityLsClient, ResolvedLsEndpoint};
use crate::serve::hosts::antigravity_catalog::CatalogLookupResult;
use crate::serve::hosts::codex::{CodexProxyClient, CodexProxyError};
use crate::serve::store::StoreIdentity;
use http::Method;
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::Duration;
use tokio::time::{timeout, Instant};

pub(super) const LIST: &str = "host_list_unavailable";
pub(super) const SNAPSHOT: &str = "host_snapshot_unavailable";
pub(super) const NO_DESKTOP_CONNECTION: &str = "native_connection_unavailable";
pub(super) const NO_DESKTOP_CONNECTION_REASON: &str = "codex_native_connection_unavailable";
pub(super) const CODEX_LIST_MS: u64 = 8_500;
const CODEX_SNAPSHOT_MS: u64 = 4_800;

pub(super) fn read_error(operation: &str, reason: &'static str, host: &str) -> EngineError {
    let message = match reason {
        "codex_snapshot_not_allowed" => "Codex 控制代理未授权读取该对话的近期快照。",
        "codex_list_not_allowed" => "Codex 控制代理未授权读取对话列表。",
        "codex_auth_failed" => "Codex 控制代理的读取凭据缺失或认证失败。",
        "codex_read_busy" => "Codex 控制代理正在处理另一项读取。",
        "codex_read_timeout" => "Codex 本次读取超时，未取得完整结果。",
        "codex_proxy_unavailable" => "Codex 本地控制代理未配置或暂不可达。",
        NO_DESKTOP_CONNECTION_REASON => "Codex 控制代理已响应，但当前没有可用的桌面连接。",
        "codex_visibility_unavailable" => "Codex 未能确认可展示的对话正文。",
        "antigravity_host_offline" => "未找到可用的 Antigravity 本地服务。",
        "antigravity_conversation_not_found" => "在可查的 Antigravity 对话中未找到该目标。",
        "antigravity_rpc_failed" => "Antigravity 会话服务读取失败，不能据此判断内容为空。",
        "host_unsupported" if host == "windsurf" => {
            "交流核心尚未接入 Windsurf/Devin 的对话读取接口。"
        }
        "host_unsupported" => "交流核心尚未支持该宿主的这项读取。",
        _ => "Codex 未返回可核实的读取结果。",
    };
    let action = match reason {
        "codex_snapshot_not_allowed" | "codex_list_not_allowed" => "请让目标机维护方核对读取范围。",
        "codex_auth_failed" => "请让目标机维护方核对读取凭据。",
        "codex_read_busy" | "codex_read_timeout" => "可稍后缩小读取范围再查。",
        NO_DESKTOP_CONNECTION_REASON => "请等 Codex 桌面连接可用后再查。",
        "antigravity_conversation_not_found" => "请核对目标对话 ID 和宿主。",
        "host_unsupported" => "",
        _ => "请核对目标宿主和本机读取服务状态。",
    };
    let next = if matches!(host, "codex" | "antigravity" | "windsurf") {
        let method = if operation == LIST {
            "list"
        } else {
            "read_fast"
        };
        format!("{action}另有读取权限时，可在目标机用 memory-store 的 conversation_read_original（dataChain=\"{host}\"，action=\"{method}\"）核对。")
    } else {
        "请核对宿主及其支持的读取方式。".to_string()
    };
    EngineError::new(operation, message)
        .with_reason_code(reason)
        .with_next_step(next)
}

pub(super) fn codex_error(operation: &str, err: CodexProxyError) -> EngineError {
    use CodexProxyError::*;
    let reason = match err {
        HttpError(401)
        | ReadRejected {
            http_status: 401, ..
        } => "codex_auth_failed",
        HttpError(403)
        | ReadRejected {
            http_status: 403, ..
        } => denied(operation),
        ReadRejected {
            code: "unauthorized",
            ..
        } => "codex_auth_failed",
        ReadRejected {
            code: "thread_read_not_allowed",
            ..
        } => denied(operation),
        ReadRejected {
            code: "read_deadline",
            ..
        }
        | HttpError(408 | 504) => "codex_read_timeout",
        ReadRejected {
            code: "thread_read_busy",
            ..
        }
        | HttpError(429) => "codex_read_busy",
        ReadRejected { code: NO_DESKTOP_CONNECTION, .. } => NO_DESKTOP_CONNECTION_REASON,
        ReadRejected {
            code: "control_closing",
            ..
        }
        | ProxyUnavailable(_)
        | InvalidConfig(_)
        | HttpError(404 | 405) => "codex_proxy_unavailable",
        Unconfirmed(text) if text == "host_content_unavailable" => "codex_auth_failed",
        Unconfirmed(text)
            if matches!(
                text.as_str(),
                "timeout" | "body timeout" | "probe_step_timeout" | "probe_budget_exhausted"
            ) =>
        {
            "codex_read_timeout"
        }
        _ => "codex_upstream_error",
    };
    read_error(operation, reason, "codex")
}

fn denied(operation: &str) -> &'static str {
    if operation == LIST {
        "codex_list_not_allowed"
    } else {
        "codex_snapshot_not_allowed"
    }
}

pub(super) fn has_reason(report: &Value, name: &str) -> bool {
    report
        .pointer("/coverage/reasons")
        .and_then(Value::as_array)
        .is_some_and(|reasons| reasons.iter().any(|reason| reason == name))
}

pub(super) fn incomplete_reason(response: &Value) -> &'static str {
    if has_reason(response, "read_deadline") {
        "codex_read_timeout"
    } else if has_reason(response, "thread_read_busy") {
        "codex_read_busy"
    } else if has_reason(response, NO_DESKTOP_CONNECTION) {
        NO_DESKTOP_CONNECTION_REASON
    } else if has_reason(response, "visibility_unavailable") {
        "codex_visibility_unavailable"
    } else {
        "codex_upstream_error"
    }
}

pub(super) fn codex_threads(response: &Value) -> Option<&[Value]> {
    let threads = response.get("threads").and_then(Value::as_array);
    let alternate = response.get("conversations").and_then(Value::as_array);
    let rows = match (threads, alternate) {
        (Some(primary), Some(secondary)) if primary != secondary => return None,
        (Some(primary), _) => primary,
        (_, Some(other)) => other,
        _ => return None,
    };
    if response
        .get("next_cursor")
        .is_some_and(|cursor| !cursor.is_null() && !cursor.is_string())
    {
        return None;
    }
    rows.iter()
        .all(|item| {
            item.get("thread_id")
                .or_else(|| item.get("conversation_id"))
                .and_then(Value::as_str)
                .is_some_and(|id| !id.trim().is_empty())
        })
        .then_some(rows.as_slice())
}

pub(super) fn list_rows(response: &Value) -> Result<&[Value], EngineError> {
    let rows =
        codex_threads(response).ok_or_else(|| read_error(LIST, "codex_upstream_error", "codex"))?;
    if rows.is_empty()
        && codex_list_is_partial(response)
        && response
            .get("next_cursor")
            .and_then(Value::as_str)
            .is_none_or(str::is_empty)
    {
        return Err(read_error(LIST, incomplete_reason(response), "codex"));
    }
    Ok(rows)
}

pub(super) async fn fetch_codex_list_with_fallback<F>(
    initial: Option<Arc<CodexProxyClient>>,
    reload: F,
    limit: usize,
    cursor: Option<&str>,
) -> (Result<Value, CodexProxyError>, bool)
where
    F: FnMut(Option<&CodexProxyClient>) -> Option<Arc<CodexProxyClient>>,
{
    let mut access = ReadAccess::new(initial, reload);
    let mut query = json!({ "limit": limit });
    if let Some(cursor) = cursor {
        query["cursor"] = json!(cursor);
    }
    let first = access.fetch(LIST, &query).await;
    let retry = match &first {
        Ok(rows) => {
            codex_list_is_partial(rows)
                && !has_reason(rows, NO_DESKTOP_CONNECTION)
                && codex_threads(rows).is_some_and(<[Value]>::is_empty)
                && rows
                    .get("next_cursor")
                    .and_then(Value::as_str)
                    .is_none_or(str::is_empty)
        }
        Err(err) => codex_list_error_is_retryable_small_page(err),
    };
    if retry && cursor.is_none() && limit > 5 {
        query["limit"] = json!(5);
        return (access.fetch(LIST, &query).await, true);
    }
    (first, false)
}

struct ReadAccess<F> {
    client: Option<Arc<CodexProxyClient>>,
    reload: Option<F>,
    deadline: Instant,
}

impl<F: FnMut(Option<&CodexProxyClient>) -> Option<Arc<CodexProxyClient>>> ReadAccess<F> {
    fn new(client: Option<Arc<CodexProxyClient>>, reload: F) -> Self {
        Self {
            client,
            reload: Some(reload),
            deadline: Instant::now() + Duration::from_secs(10),
        }
    }

    async fn fetch(&mut self, operation: &str, query: &Value) -> Result<Value, CodexProxyError> {
        loop {
            let result = match &self.client {
                Some(client) => {
                    let budget = self.deadline.saturating_duration_since(Instant::now()).min(
                        Duration::from_millis(if operation == LIST {
                            CODEX_LIST_MS
                        } else {
                            CODEX_SNAPSHOT_MS
                        }),
                    );
                    if budget.is_zero() {
                        return Err(CodexProxyError::Unconfirmed("timeout".to_string()));
                    }
                    timeout(budget, async {
                        if operation == LIST {
                            client
                                .request_json(Method::POST, "/v1/threads/list", Some(query), true)
                                .await
                        } else {
                            client.read_snapshot_summary(query).await
                        }
                    })
                    .await
                    .unwrap_or_else(|_| Err(CodexProxyError::Unconfirmed("timeout".to_string())))
                }
                None => Err(CodexProxyError::InvalidConfig("missing reader".to_string())),
            };
            match result {
                Err(err) if codex_error_requires_short_circuit(&err) => {
                    let Some(fresh) = self
                        .reload
                        .take()
                        .and_then(|mut reload| reload(self.client.as_deref()))
                    else {
                        return Err(err);
                    };
                    self.client = Some(fresh);
                }
                result => return result,
            }
        }
    }
}

pub(super) fn validate_remote_snapshot(
    reply: &Value,
    target: &StoreIdentity,
) -> Result<(), EngineError> {
    let invalid = || {
        EngineError::new(SNAPSHOT, "远端快照未能核实为请求的对话，未展示正文。").with_next_step(
            "请核对远端机器、宿主和对话地址，或由目标机在授权范围内用 memory-store 核实。",
        )
    };
    let mut addressed = false;
    for part in std::iter::once(reply).chain(reply.get("target")) {
        if !part.is_object() {
            return Err(invalid());
        }
        addressed |= part.get("machine_id").is_some() && part.get("conversation_id").is_some();
        for (key, expected) in [
            ("machine_id", &target.machine_id),
            ("host", &target.host),
            ("surface", &target.surface),
            ("conversation_id", &target.conversation_id),
            ("thread_id", &target.conversation_id),
        ] {
            if part
                .get(key)
                .is_some_and(|value| value.as_str() != Some(expected.as_str()))
            {
                return Err(invalid());
            }
        }
    }
    let mut has_collection = false;
    for key in ["turns", "messages", "rounds"] {
        let Some(val) = reply.get(key) else {
            continue;
        };
        if val.is_null() {
            continue;
        }
        let Some(rows) = val.as_array() else {
            return Err(invalid());
        };
        has_collection = true;
        if rows.iter().any(|row| {
            !row.is_object()
                || row
                    .get("thread_id")
                    .is_some_and(|id| id.as_str() != Some(target.conversation_id.as_str()))
                || row
                    .get("conversation_id")
                    .is_some_and(|id| id.as_str() != Some(target.conversation_id.as_str()))
                || row
                    .get("messages")
                    .is_some_and(|msgs| !msgs.is_null() && !msgs.is_array())
        }) {
            return Err(invalid());
        }
    }
    if !addressed || !has_collection {
        return Err(invalid());
    }
    Ok(())
}

pub(super) async fn codex_snapshot(
    engine: &CoreEngine,
    adapter_id: &str,
    thread_id: &str,
    last_rounds: usize,
) -> Result<Value, EngineError> {
    let mut access = ReadAccess::new(engine.get_codex_client(adapter_id), |previous| {
        engine.reload_codex_client_if_changed(Some(adapter_id), previous)
    });
    let query = json!({"thread_id":thread_id, "last_rounds":last_rounds});
    let response = access
        .fetch(SNAPSHOT, &query)
        .await
        .map_err(|err| codex_error(SNAPSHOT, err))?;
    let invalid = || read_error(SNAPSHOT, "codex_upstream_error", "codex");
    if response.get("thread_id").and_then(Value::as_str) != Some(thread_id) {
        return Err(invalid());
    }
    let turns = response
        .get("turns")
        .and_then(Value::as_array)
        .ok_or_else(invalid)?;
    if turns.iter().any(|turn| {
        !turn.is_object()
            || turn
                .get("messages")
                .is_some_and(|messages| !messages.is_array())
    }) {
        return Err(invalid());
    }
    if turns.is_empty() && codex_list_is_partial(&response) {
        return Err(read_error(SNAPSHOT, incomplete_reason(&response), "codex"));
    }
    Ok(response)
}

pub(super) fn valid_ag_index(reply: &Value) -> bool {
    reply.as_object().is_some_and(|object| {
        object.is_empty()
            || (reply.get("error").is_none_or(Value::is_null)
                && reply.get("ok") != Some(&Value::Bool(false))
                && reply
                    .get("trajectorySummaries")
                    .and_then(Value::as_object)
                    .is_some_and(|summaries| summaries.values().all(Value::is_object)))
    })
}

async fn ag_steps(
    client: &AntigravityLsClient,
    endpoint: &ResolvedLsEndpoint,
    cid: &str,
    count: u64,
) -> Option<(Vec<Value>, bool)> {
    let offset = count.saturating_sub(64);
    let reply = client
        .call_rpc(
            endpoint,
            "GetCascadeTrajectorySteps",
            &json!({"cascadeId":cid, "stepOffset":offset}),
        )
        .await
        .ok()?;
    let object = reply.as_object()?;
    if object.get("error").is_some_and(|err| !err.is_null())
        || object.get("ok") == Some(&Value::Bool(false))
    {
        return None;
    }
    if !object.is_empty() {
        let steps = object.get("steps")?.as_array()?;
        if steps.iter().any(|step| {
            !step.is_object()
                || step
                    .pointer("/metadata/sourceTrajectoryStepInfo/cascadeId")
                    .is_some_and(|id| id.as_str() != Some(cid))
        }) {
            return None;
        }
    }
    let mut messages = Vec::new();
    extract_snapshot_messages_from_steps(&reply, &mut messages);
    let has_steps = reply
        .get("steps")
        .and_then(Value::as_array)
        .is_some_and(|steps| !steps.is_empty());
    let window_empty = messages.is_empty() && (count > 0 || has_steps);
    Some((messages, window_empty))
}

pub(super) async fn antigravity_snapshot(
    engine: &CoreEngine,
    cid: &str,
) -> Result<(Vec<Value>, bool), EngineError> {
    let failure = |reason| read_error(SNAPSHOT, reason, "antigravity");
    let Some(client) = engine.ag_client.as_ref() else {
        return Err(failure("antigravity_host_offline"));
    };
    let mut had_endpoint = false;
    let mut live = Vec::new();
    let mut failed = false;
    let mut found = false;
    let mut empty_window = None;
    for force in [false, true] {
        let Ok(endpoints) = client.discover_async(force).await else {
            continue;
        };
        had_endpoint |= !endpoints.is_empty();
        for endpoint in endpoints {
            let result = client
                .call_rpc(&endpoint, "GetAllCascadeTrajectories", &json!({}))
                .await;
            let Some(index) = result.ok().filter(valid_ag_index) else {
                failed = true;
                continue;
            };
            if let Some(summary) = index
                .get("trajectorySummaries")
                .and_then(|map| map.get(cid))
            {
                found = true;
                let count = summary
                    .get("stepCount")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                if let Some((messages, partial)) = ag_steps(client, &endpoint, cid, count).await {
                    if !messages.is_empty() {
                        return Ok((messages, partial));
                    }
                    empty_window = Some(empty_window.unwrap_or(false) || partial);
                } else {
                    failed = true;
                }
            }
            live.push(endpoint);
        }
        if !live.is_empty() {
            break;
        }
    }
    if !had_endpoint {
        return Err(failure("antigravity_host_offline"));
    }
    if let Some(partial) = empty_window {
        return Ok((Vec::new(), partial || failed));
    }
    if live.is_empty() || found {
        return Err(failure("antigravity_rpc_failed"));
    }
    let catalog = Arc::clone(client);
    let wanted = cid.to_owned();
    let lookup = tokio::task::spawn_blocking(move || catalog.lookup_catalog_conversation(&wanted))
        .await
        .map_err(|_| failure("antigravity_rpc_failed"))?;
    if let CatalogLookupResult::Found(entry) = lookup {
        for endpoint in &live {
            if let Some((messages, partial)) =
                ag_steps(client, endpoint, cid, entry.step_count).await
            {
                if !messages.is_empty() {
                    return Ok((messages, partial));
                }
                empty_window = Some(empty_window.unwrap_or(false) || partial);
            } else {
                failed = true;
            }
        }
        return empty_window
            .map(|partial| (Vec::new(), partial || failed))
            .ok_or_else(|| failure("antigravity_rpc_failed"));
    }
    Err(failure(if failed {
        "antigravity_rpc_failed"
    } else {
        "antigravity_conversation_not_found"
    }))
}

pub(super) fn windsurf_status(mut status: Value, host: &str) -> Value {
    if host == "windsurf" {
        status["status_supported"] = json!(false);
        status["reason_code"] = json!("host_unsupported");
        status["next_step"] = json!("交流核心尚未接入 Windsurf/Devin 的实时状态探测。未知不代表离线，请在目标机查看宿主状态。");
    }
    status
}

pub(super) fn napcat_ready(status: &Value) -> bool {
    status.get("ready").and_then(Value::as_bool) == Some(true)
        && status.get("reachable") != Some(&Value::Bool(false))
        && status.get("manualLoginRequired") != Some(&Value::Bool(true))
        && status.pointer("/runtimeStatus/online") != Some(&Value::Bool(false))
        && status.pointer("/runtimeStatus/good") != Some(&Value::Bool(false))
}
