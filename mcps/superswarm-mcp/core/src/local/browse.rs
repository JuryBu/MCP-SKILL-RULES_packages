use super::{MAX_BATCH, collect, flag, uint};
use crate::{App, Tx, ident, lifecycle, now, phase};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};

#[cfg(test)]
mod tests;

#[derive(Clone, Copy)]
enum Filter {
    Active,
    Recent,
}

impl Filter {
    fn label(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Recent => "recent",
        }
    }

    fn prefix(self) -> &'static str {
        match self {
            Self::Active => "a:",
            Self::Recent => "r:",
        }
    }

    fn seek(self, args: &Value) -> Result<Option<u64>> {
        match args.get("cursor") {
            None => Ok(None),
            Some(cursor) if cursor.as_u64() == Some(0) => Ok(None),
            Some(Value::String(cursor)) => cursor
                .strip_prefix(self.prefix())
                .filter(|digits| {
                    digits.len() == 20 && digits.bytes().all(|byte| byte.is_ascii_digit())
                })
                .and_then(|digits| digits.parse::<u64>().ok())
                .filter(|cursor| *cursor > 0)
                .map(Some)
                .context("INVALID_ARGUMENT cursor"),
            _ => bail!("INVALID_ARGUMENT cursor"),
        }
    }
}

pub(super) async fn list(app: &App, args: &Value, envelope: usize) -> Result<Value> {
    let fields = args
        .as_object()
        .context("INVALID_ARGUMENT 参数必须是对象")?;
    for key in fields.keys() {
        match key.as_str() {
            "task_ids" => bail!("INVALID_ARGUMENT task_ids"),
            "iteration_group_id" => bail!("INVALID_ARGUMENT iteration_group_id"),
            "status_filter" | "view" | "cursor" | "limit" | "wait_seconds" | "artifact_cursor"
            | "verify_checksums" => {}
            _ => bail!("INVALID_ARGUMENT 参数不适用于匿名列表"),
        }
    }
    let filter = match args.get("status_filter") {
        None => Filter::Active,
        Some(value) if value == "active" => Filter::Active,
        Some(value) if value == "recent" => Filter::Recent,
        _ => bail!("INVALID_ARGUMENT status_filter 只能为 active 或 recent"),
    };
    ensure!(
        args["view"].is_null() || args["view"] == "compact",
        "INVALID_ARGUMENT view 查看明细须明确指定任务或迭代组"
    );
    uint(args, "wait_seconds", 0, 0, 0)?;
    uint(args, "artifact_cursor", 0, 0, 0)?;
    let checks = flag(args, "verify_checksums", false)?;
    let before = filter.seek(args)?;
    let limit = uint(args, "limit", MAX_BATCH as u64, 1, MAX_BATCH as u64)? as usize;
    let app = app.clone();
    tokio::task::spawn_blocking(move || {
        let at = now();
        let mut verify = Vec::new();
        let tasks = snapshot(
            &app,
            filter,
            before,
            limit + 1,
            at,
            checks.then_some(&mut verify),
        )?;
        let page =
            collect::browse_page(tasks, filter.label(), filter.prefix(), limit, at, envelope)?;
        let returned = page["rows"].as_array().context("COLLECT_FAILED")?.len();
        for task in verify.iter().take(returned) {
            collect::verify_manifest(&app, task)?;
        }
        Ok(page)
    })
    .await
    .context("COLLECT_FAILED 本机列表读取中断")?
}

fn snapshot(
    app: &App,
    filter: Filter,
    before: Option<u64>,
    limit: usize,
    at: u64,
    mut verify: Option<&mut Vec<Value>>,
) -> Result<Vec<(u64, Value)>> {
    app.read(|tx| {
        let mut hints = super::reroute::QueueHints::default();
        tx.browse_tasks(matches!(filter, Filter::Active), before, limit)?
            .into_iter()
            .map(|(seq, mut task)| {
                hints.annotate(tx, &mut task)?;
                let projected = project(tx, &task, at)?;
                if let Some(records) = &mut verify {
                    records.push(task);
                }
                Ok((seq, projected))
            })
            .collect()
    })
}

fn project(tx: &Tx<'_>, task: &Value, at: u64) -> Result<Value> {
    let id = task["id"]
        .as_str()
        .filter(|id| ident(id))
        .context("CORRUPT_COLLECT_INDEX")?;
    let (internal_phase, status) = match phase(task) {
        value @ ("queued" | "lease_reserved") => (Some(value), Some("queued")),
        value @ ("send_permitted_unclaimed" | "claimed_by_model") => (Some(value), Some("running")),
        value @ ("unknown_needs_reconcile" | "failed") => (Some(value), Some("failed")),
        value @ ("completed" | "cancelled" | "expired") => (Some(value), Some(value)),
        _ => (None, None),
    };
    let provider = match task["provider"].as_str() {
        Some(value @ ("dot" | "gemini_web")) => Some(value),
        _ => None,
    };
    let percent = if internal_phase == Some("completed") {
        Some(100)
    } else {
        task["progress"]["percent"]
            .as_u64()
            .filter(|percent| *percent <= 100)
    };
    let expires_at = task["lease_expires_at"].as_u64();
    let progress = collect::progress_preview(task, at);
    let failure = (internal_phase == Some("failed")).then(|| collect::task_error(task));
    let release = failure.as_ref().filter(|error| {
        error["stage"] == lifecycle::StopReason::RELEASE_STAGE || error["stage"] == "approval_probe"
    });
    let release_summary = release.and_then(|error| error["message"].as_str());
    let summary = release_summary.or(progress);
    let artifact_count = task["manifest"].as_array().map_or(0, Vec::len);
    Ok(json!({
        "id": id, "name": task["name"].as_str(), "provider": provider, "status": status,
        "internal_phase": internal_phase, "progress": {"percent":percent,"summary":summary},
        "revision": task["revision"].as_u64(), "artifact_count": artifact_count,
        "steer_delivery": lifecycle::SteerDelivery::compact(task),
        "last_heartbeat_at": lifecycle::last_activity_at(task), "lease_expires_at": expires_at,
        "error": {
            "code": classified_error_input(task),
            "stage": release.and_then(|error| error["stage"].as_str()),
            "reason_code": release.and_then(|error| error["reason_code"].as_str())
        },
        "slot_alias": tx.slot_alias(task)?,
    }))
}

fn classified_error_input(task: &Value) -> Option<&str> {
    if matches!(
        lifecycle::StopReason::from_task(task),
        Some(lifecycle::StopReason::PolicyRefusal)
    ) {
        return Some("TASK_FAILED");
    }
    if task["error"]["code"] == 429 || task["error"] == "429" {
        return Some("RATE_LIMITED");
    }
    let code = task["error"]["code"]
        .as_str()
        .or_else(|| task["error"].as_str());
    code.filter(|code| {
        matches!(
            *code,
            "DOT_UNCLAIMED"
                | "WORKER_REFUSED"
                | "TASK_REFUSED"
                | "REFUSED"
                | "DECLINED"
                | "WORKER_BLOCKED"
                | "TASK_BLOCKED"
                | "BLOCKED"
                | "RATE_LIMITED"
                | "QUOTA_EXHAUSTED"
                | "ARTIFACT_CONFLICT"
        )
    })
    .or_else(|| lifecycle::StopReason::release_reason(&task["error"]).map(|(code, _)| code))
}
