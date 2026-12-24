use super::{calibration, samples};
use crate::{App, Tx, gemini, ident, local::tasks, now, sha, text, uid};
use anyhow::{Result, bail, ensure};
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Query, State},
    http::{HeaderMap, StatusCode, header},
    routing::{get, post},
};
use serde::Deserialize;
use serde_json::{Value, json};

pub(crate) fn router() -> Router<App> {
    Router::new()
        .route("/api/sample/trigger", post(create))
        .route("/api/samples", get(recent))
        .route("/api/calibration", get(profile))
        .layer(DefaultBodyLimit::max(4096))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Trigger {
    provider: String,
    sample_kind: String,
    slot_id: Option<String>,
    requested_model: Option<String>,
    requested_effort: Option<String>,
    target_tokens: Option<u64>,
    target_bytes: Option<u64>,
    max_duration_sec: Option<u64>,
    order: Option<String>,
    retry_of_group_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct List {
    limit: Option<usize>,
}

type Reply = Result<Json<Value>, (StatusCode, Json<Value>)>;

fn failure(code: &'static str, status: StatusCode) -> (StatusCode, Json<Value>) {
    (status, Json(json!({"ok": false, "error":{"code":code}})))
}

fn check_host(headers: &HeaderMap) -> Result<(), (StatusCode, Json<Value>)> {
    let valid = headers
        .get(header::HOST)
        .and_then(|host| host.to_str().ok())
        .and_then(|host| host.parse::<axum::http::uri::Authority>().ok())
        .is_some_and(|authority| {
            matches!(authority.host(), "localhost" | "127.0.0.1" | "[::1]")
                && !authority.as_str().contains('@')
        });
    if valid && headers.get_all(header::HOST).iter().count() == 1 {
        Ok(())
    } else {
        Err(failure("INVALID_HOST", StatusCode::FORBIDDEN))
    }
}

async fn run(op: impl FnOnce() -> Result<Value> + Send + 'static) -> Reply {
    match tokio::task::spawn_blocking(op).await {
        Ok(Ok(value)) => Ok(Json(value)),
        Ok(Err(error))
            if error.to_string().strip_prefix("MODEL_UNAVAILABLE ")
                == Some(gemini::RETIRED_HINT) =>
        {
            Err((
                StatusCode::BAD_REQUEST,
                Json(json!({
                    "ok": false,
                    "error": {"code":"MODEL_UNAVAILABLE","message":gemini::RETIRED_HINT}
                })),
            ))
        }
        Ok(Err(error)) => {
            if let Some(cooldown) = error.downcast_ref::<super::retry::Cooldown>() {
                return Err((
                    StatusCode::CONFLICT,
                    Json(json!({
                        "ok": false, "error":{"code":"SAMPLE_RETRY_COOLDOWN"},
                        "retry_after_sec":cooldown.retry_after_sec
                    })),
                ));
            }
            match error.to_string().split_whitespace().next() {
                Some("INVALID_ARGUMENT") => {
                    Err(failure("INVALID_ARGUMENT", StatusCode::BAD_REQUEST))
                }
                Some("EFFORT_UNSUPPORTED_FOR_MODEL") => Err(failure(
                    "EFFORT_UNSUPPORTED_FOR_MODEL",
                    StatusCode::BAD_REQUEST,
                )),
                Some("SAMPLE_DURATION_UNSUPPORTED") => Err(failure(
                    "SAMPLE_DURATION_UNSUPPORTED",
                    StatusCode::BAD_REQUEST,
                )),
                Some("MODEL_UNAVAILABLE") => {
                    Err(failure("MODEL_UNAVAILABLE", StatusCode::BAD_REQUEST))
                }
                Some("ACCOUNT_COOLDOWN") => {
                    Err(failure("ACCOUNT_COOLDOWN", StatusCode::TOO_MANY_REQUESTS))
                }
                Some("INGRESS_UNHEALTHY" | "RUNNER_OFFLINE") => {
                    Err(failure("UNAVAILABLE", StatusCode::SERVICE_UNAVAILABLE))
                }
                Some("SAMPLE_BUSY" | "NO_FREE_SLOTS") => {
                    Err(failure("SAMPLE_BUSY", StatusCode::CONFLICT))
                }
                Some("SAMPLE_RETRY_NOT_ALLOWED") => {
                    Err(failure("SAMPLE_RETRY_NOT_ALLOWED", StatusCode::CONFLICT))
                }
                Some("IDEMPOTENCY_CONFLICT") => {
                    Err(failure("IDEMPOTENCY_CONFLICT", StatusCode::CONFLICT))
                }
                _ => Err(failure("SAMPLE_ERROR", StatusCode::INTERNAL_SERVER_ERROR)),
            }
        }
        Err(_) => Err(failure("SAMPLE_ERROR", StatusCode::INTERNAL_SERVER_ERROR)),
    }
}

async fn create(State(app): State<App>, headers: HeaderMap, body: axum::body::Bytes) -> Reply {
    check_host(&headers)?;
    let invalid = || failure("INVALID_ARGUMENT", StatusCode::BAD_REQUEST);
    let mime = headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|raw| raw.split(';').next())
        .map(str::trim);
    if !mime.is_some_and(|mime| mime.eq_ignore_ascii_case("application/json"))
        || body.iter().find(|byte| !byte.is_ascii_whitespace()) != Some(&b'{')
        || headers.get_all("idempotency-key").iter().count() > 1
    {
        return Err(invalid());
    }
    let request: Trigger = serde_json::from_slice(&body).map_err(|_| invalid())?;
    if request.provider == "gemini_web" && request.requested_effort.is_some() {
        return Err(invalid());
    }
    let retry = headers
        .get("idempotency-key")
        .map(|key| {
            if key.is_empty() || key.as_bytes().len() > 128 {
                return Err(invalid());
            }
            Ok((format!("speed:request:{}", sha(key.as_bytes())), sha(&body)))
        })
        .transpose()?;
    run(move || {
        app.sample_admission(|tx| {
            if let Some((ref key, ref digest)) = retry
                && let Some(previous) = tx.get(key)?
            {
                ensure!(
                    previous["digest"] == digest.as_str(),
                    "IDEMPOTENCY_CONFLICT"
                );
                return Ok(previous["receipt"].clone());
            }
            let receipt = trigger(&app, tx, &request)?;
            if let Some((key, digest)) = retry {
                tx.put(&key, &json!({"digest":digest,"receipt":receipt}))?;
            }
            Ok(receipt)
        })
    })
    .await
}

fn safe_model(model: &str) -> bool {
    !model.trim().is_empty()
        && model.len() <= 80
        && model
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-_. ".contains(&byte))
        && !model.contains("..")
}

pub(super) fn trigger(app: &App, tx: &mut Tx<'_>, request: &Trigger) -> Result<Value> {
    let kind = request.sample_kind.as_str();
    let provider = request.provider.as_str();
    let is_long = kind == "dot_result_long";
    let direct = kind == "dot_progress_diff";
    let (requested, length) = match (provider, kind) {
        ("gemini_web", "gemini_cdp_stream") => {
            let model = request
                .requested_model
                .as_deref()
                .unwrap_or_else(|| super::gemini_default(&app.config));
            (model, 3500)
        }
        ("dot", "dot_result_long" | "dot_progress_diff") => (
            request
                .requested_model
                .as_deref()
                .or_else(|| app.config["dot_defaults"]["model"].as_str())
                .ok_or_else(|| anyhow::anyhow!("MODEL_UNAVAILABLE"))?,
            6000,
        ),
        _ => bail!("INVALID_ARGUMENT"),
    };
    let parent = request.retry_of_group_id.as_deref();
    ensure!(
        parent.is_none_or(|id| id.strip_prefix("grp_").is_some_and(|suffix| {
            suffix.len() == 32 && suffix.bytes().all(|byte| byte.is_ascii_hexdigit())
        })),
        "INVALID_ARGUMENT"
    );
    let effort = request.requested_effort.as_deref();
    let duration_sec = request
        .max_duration_sec
        .unwrap_or(crate::runner::DEFAULT_SAMPLE_DURATION_SEC);
    ensure!(
        provider != "gemini_web" || !gemini::retired(requested),
        "MODEL_UNAVAILABLE {}",
        gemini::RETIRED_HINT
    );
    ensure!(
        safe_model(requested)
            && request.slot_id.as_deref().is_none_or(ident)
            && (effort.is_none() || provider == "dot")
            && (request.max_duration_sec.is_none() || provider == "gemini_web")
            && (60..=360).contains(&duration_sec)
            && (request.target_bytes.is_none() || (direct && request.target_tokens.is_none())),
        "INVALID_ARGUMENT"
    );
    let order = match request.order.as_deref().unwrap_or("auto") {
        "auto" if rand::random::<bool>() => "SL",
        "auto" => "LS",
        "SL" => "SL",
        "LS" => "LS",
        _ => bail!("INVALID_ARGUMENT"),
    };
    let target = request
        .target_bytes
        .or(request.target_tokens)
        .unwrap_or(length);
    ensure!(
        if direct {
            (1024..=20_000).contains(&target)
        } else if is_long {
            (4000..=8000).contains(&target)
        } else {
            (600..=7000).contains(&target)
        },
        "INVALID_ARGUMENT"
    );
    ensure!(
        tx.get("speed:pending")?.is_none() && !tx.active_tasks()?.iter().any(super::is_sample),
        "SAMPLE_BUSY"
    );
    let (account, model) = tasks::sample_slot(
        app,
        tx,
        provider,
        requested,
        request.slot_id.as_deref(),
        effort,
        duration_sec,
    )?;
    let slot = text(&account, "principal_id")?;
    ensure!(safe_model(&model), "MODEL_UNAVAILABLE");
    let group = uid("grp_");
    let sample = uid("smp_");
    let created = now();
    let mut receipt =
        json!({"ok":true,"sample_id":sample,"sample_group_id":group,"sample_kind":kind});
    if let Some(parent) = parent {
        receipt["retry_of_group_id"] = json!(parent);
    }
    if provider == "gemini_web" {
        let model =
            gemini::canonical(&model).ok_or_else(|| anyhow::anyhow!("MODEL_UNAVAILABLE"))?;
        let mut pending = json!({
            "purpose":"speed_sample","sample_id":sample,"probe_id":sample,"sample_group_id":group,
            "sample_kind":kind,"sample_role":"single","created_at":created,"provider":provider,
            "slot_id":slot,"requested_model":model,"requested_effort":null,"mode":"task",
            "prompt_profile":"high_entropy_zh_en_v1","target_tokens":target,
            "max_duration_sec":duration_sec,"expires_at":created+35_000,"report_budget_ms":(duration_sec+crate::runner::SAMPLE_REPORT_MARGIN_SEC)*1000
        });
        if let Some(parent) = parent {
            super::retry::consume(tx, parent, &pending, created)?;
            pending["retry_of_group_id"] = json!(parent);
        }
        tx.put("speed:pending", &pending)?;
        super::rotation::record_picked(tx, provider, model, slot, created)?;
    } else {
        ensure!(parent.is_none(), "SAMPLE_RETRY_NOT_ALLOWED");
        let mut template = tasks::sample_task(app, tx, &account, &model, effort)?;
        template["sample_kind"] = json!(kind);
        template["target_tokens"] = json!(target);
        if direct {
            template["target_bytes"] = json!(target);
            receipt["target_bytes"] = json!(target);
        }
        let roles = match (is_long, order) {
            (false, _) => &["single"][..],
            (true, "SL") => &["short", "long"][..],
            _ => &["long", "short"][..],
        };
        let mut ids = Vec::new();
        for (index, role) in roles.iter().enumerate() {
            let mut task = if index == 0 {
                template.clone()
            } else {
                tasks::sample_task(app, tx, &account, &model, effort)?
            };
            task["sample_prompt_version"] = json!(3);
            task["tokenizer_version"] = json!("tok_est_v2");
            task["requested_effort"] = task["requested_runtime"]["effort"].clone();
            let id = if index == 0 {
                sample.clone()
            } else {
                uid("smp_")
            };
            task["purpose"] = json!("speed_sample");
            task["sample_lease_cap_sec"] = json!(900);
            task["sample_id"] = json!(id);
            task["sample_kind"] = json!(kind);
            task["sample_group_id"] = json!(group);
            task["sample_order"] = json!(order);
            task["sample_role"] = json!(role);
            task["target_tokens"] = json!(if *role == "short" { 600 } else { target });
            task["sample_index"] = json!(index);
            task["application_timing"] = json!([]);
            task["prompt"] = Value::Null;
            if index == 0 {
                task["concurrent_tasks"] = json!(super::business_count(tx, slot)?);
                tx.save_task(&task)?;
                receipt["task_id"] = task["id"].clone();
            } else {
                tx.put(&format!("speed:next:{group}"), &task)?;
            }
            ids.push(id);
        }
        receipt["order"] = json!(order);
        receipt["sample_ids"] = json!(ids);
        super::rotation::record_picked(tx, provider, &model, slot, created)?;
    }
    Ok(receipt)
}

async fn recent(State(app): State<App>, headers: HeaderMap, Query(query): Query<List>) -> Reply {
    check_host(&headers)?;
    let limit = query.limit.unwrap_or(50);
    if !(1..=100).contains(&limit) {
        return Err(failure("INVALID_ARGUMENT", StatusCode::BAD_REQUEST));
    }
    run(move || app.read(|tx| samples(tx, limit))).await
}

async fn profile(State(app): State<App>, headers: HeaderMap) -> Reply {
    check_host(&headers)?;
    run(move || app.read(|tx| calibration::view(&app, tx, &samples(tx, 50)?))).await
}
