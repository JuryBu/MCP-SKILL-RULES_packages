use crate::lifecycle::doorbell;
use crate::{App, Tx, ident, now, sha, token, uid};
use anyhow::{Result, anyhow, bail, ensure};
use axum::http::{HeaderMap, HeaderValue};
use base64::{Engine, engine::general_purpose::STANDARD};
use chrono::{DateTime, SecondsFormat, Utc};
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::Sha256;
use std::future::Future;
use subtle::ConstantTimeEq;
use url::Url;
use zeroize::Zeroizing;

pub(crate) mod budget;
mod network;
mod outbox;
#[cfg(test)]
mod tests;

pub use network::probe;
#[cfg(test)]
pub(crate) use outbox::deliver_due_for_test;
pub(crate) use outbox::{BellWaitState, has_followup_due, pump_queue_followup, waiting_for_bell};
pub use outbox::{enqueue, pump};

const TENANT: &str = "default";
const KEY_WINDOW_MS: u64 = 300_000;
const DEFAULT_TTL_MS: u64 = 86_400_000;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
enum EventKind {
    #[serde(rename = "task.available")]
    Available,
    #[serde(rename = "task.updated")]
    Updated,
}

impl EventKind {
    fn parse(name: &str) -> Result<Self> {
        match name {
            "task.available" => Ok(Self::Available),
            "task.updated" => Ok(Self::Updated),
            _ => bail!("invalid_params"),
        }
    }

    fn name(self) -> &'static str {
        match self {
            Self::Available => "task.available",
            Self::Updated => "task.updated",
        }
    }

    fn scope(self) -> &'static str {
        match self {
            Self::Available => "work",
            Self::Updated => "read",
        }
    }

    fn description(self) -> &'static str {
        match self {
            Self::Available => "指定队列有新任务可以领取。",
            Self::Updated => "指定队列中已有任务的状态或内容发生变化。",
        }
    }
}

struct SubscriptionSpec<'request> {
    principal_id: &'request str,
    provider: &'request str,
    queue: &'request str,
    kind: EventKind,
    raw_url: &'request str,
    url: Url,
    id: String,
}

impl SubscriptionSpec<'_> {
    fn is_dot_available(&self) -> bool {
        self.provider == "dot" && self.kind == EventKind::Available
    }
}

#[derive(Deserialize, Serialize)]
struct PreviousKey {
    sealed: String,
    until: u64,
}

#[derive(Deserialize, Serialize)]
struct Subscription {
    id: String,
    tenant: String,
    principal_id: String,
    provider: String,
    queue: String,
    kind: EventKind,
    url: String,
    generation: String,
    active: bool,
    expires_at: u64,
    verified_at: u64,
    sealed_key: String,
    previous_key: Option<PreviousKey>,
}

impl Subscription {
    fn live(&self, stamp: u64) -> bool {
        self.active && stamp < self.expires_at
    }

    fn matches(&self, spec: &SubscriptionSpec<'_>) -> bool {
        self.tenant == TENANT
            && self.principal_id == spec.principal_id
            && self.provider == spec.provider
            && self.queue == spec.queue
            && self.kind == spec.kind
            && self.url == spec.raw_url
    }

    fn authorized(&self, tx: &Tx<'_>) -> Result<bool> {
        account_allows(
            tx,
            &self.principal_id,
            &self.provider,
            &self.queue,
            self.kind,
        )
    }
}

fn field<'value>(value: &'value Value, key: &str) -> Result<&'value str> {
    value[key]
        .as_str()
        .filter(|value| !value.is_empty())
        .ok_or_else(|| anyhow!("invalid_params"))
}

fn keys_are(value: &Value, permitted: &[&str]) -> bool {
    value.as_object().is_some_and(|fields| {
        fields
            .keys()
            .all(|field| permitted.contains(&field.as_str()))
    })
}

fn scope(account: &Value, scope: &str) -> bool {
    account["scopes"]
        .as_array()
        .is_some_and(|scopes| scopes.iter().any(|grant| grant.as_str() == Some(scope)))
}

fn allowed_account(
    tx: &Tx<'_>,
    principal_id: &str,
    provider: &str,
    queue: &str,
    kind: EventKind,
) -> Result<Option<Value>> {
    Ok(tx.get(&format!("acct:{principal_id}"))?.filter(|account| {
        account["principal_id"].as_str() == Some(principal_id)
            && account["provider"].as_str() == Some(provider)
            && account["queue"].as_str() == Some(queue)
            && account["enabled"].as_bool() == Some(true)
            && scope(account, "subscribe")
            && scope(account, kind.scope())
    }))
}

fn account_allows(
    tx: &Tx<'_>,
    principal_id: &str,
    provider: &str,
    queue: &str,
    kind: EventKind,
) -> Result<bool> {
    Ok(allowed_account(tx, principal_id, provider, queue, kind)?.is_some())
}

fn sub_id(principal_id: &str, kind: EventKind, queue: &str, raw_url: &str) -> Result<String> {
    let canonical = serde_json::to_vec(&(TENANT, principal_id, kind.name(), queue, raw_url))?;
    Ok(format!("sub_{}", &sha(canonical)[..40]))
}

fn sub_key(id: &str) -> String {
    format!("subscription:{id}")
}

fn route_prefix(principal_id: &str, kind: EventKind) -> String {
    format!("event_route:{principal_id}:{}:", kind.name())
}

fn read_subscription(tx: &Tx<'_>, id: &str) -> Result<Option<Subscription>> {
    tx.get(&sub_key(id))?
        .map(serde_json::from_value)
        .transpose()
        .map_err(Into::into)
}

fn save_subscription(tx: &mut Tx<'_>, sub: &Subscription) -> Result<()> {
    let route = format!("{}{}", route_prefix(&sub.principal_id, sub.kind), sub.id);
    if sub.active {
        tx.put(&route, &Value::Null)?;
    } else {
        tx.del(&route)?;
    }
    tx.put(&sub_key(&sub.id), &serde_json::to_value(sub)?)
}

fn deactivate(tx: &mut Tx<'_>, sub: &mut Subscription) -> Result<()> {
    end_subscription(tx, sub, true)
}

fn end_subscription(tx: &mut Tx<'_>, sub: &mut Subscription, gone: bool) -> Result<()> {
    let stamp = now();
    if sub.kind == EventKind::Available && sub.provider == "dot" && sub.live(stamp) {
        let prefix = route_prefix(&sub.principal_id, sub.kind);
        for (key, _) in tx.scan(&prefix)? {
            if let Some(id) = key.strip_prefix(&prefix)
                && id != sub.id
                && let Some(next) = read_subscription(tx, id)?
                && next.id == id
                && next.tenant == TENANT
                && next.provider == sub.provider
                && next.kind == sub.kind
                && next.principal_id == sub.principal_id
                && next.queue == sub.queue
                && next.live(stamp)
                && next.authorized(tx)?
            {
                outbox::preserve_running_bells(tx, &sub.id, &sub.generation, &next, stamp)?;
            }
        }
    }
    sub.active = false;
    save_subscription(tx, sub)?;
    if sub.kind == EventKind::Available
        && sub.provider == "dot"
        && sub.verified_at > 0
        && slot_available_sub_ids(tx, &sub.principal_id, stamp)?.is_empty()
    {
        tx.put(
            &format!("dot_route_end:{}", sub.principal_id),
            &json!({"queue": sub.queue, "at": stamp, "gone": gone}),
        )?;
    }
    outbox::cancel_pending(tx, &sub.id)
}

fn available_routes(tx: &Tx<'_>, principal_id: &str) -> Result<Vec<Subscription>> {
    if !ident(principal_id) {
        return Ok(Vec::new());
    }
    let prefix = route_prefix(principal_id, EventKind::Available);
    let mut routes = Vec::new();
    for (key, _) in tx.scan(&prefix)? {
        if let Some(id) = key.strip_prefix(&prefix)
            && let Some(sub) = read_subscription(tx, id)?
            && sub.id == id
            && sub.active
            && sub.tenant == TENANT
            && sub.principal_id == principal_id
            && sub.kind == EventKind::Available
            && sub.authorized(tx)?
        {
            routes.push(sub);
        }
    }
    Ok(routes)
}

pub(crate) fn slot_available_sub_ids(
    tx: &Tx<'_>,
    principal_id: &str,
    stamp: u64,
) -> Result<Vec<String>> {
    Ok(available_routes(tx, principal_id)?
        .into_iter()
        .filter(|sub| sub.live(stamp))
        .map(|sub| sub.id)
        .collect())
}

pub(crate) fn missing_dot_subscription_since(
    tx: &Tx<'_>,
    principal_id: &str,
    queue: &str,
    stamp: u64,
) -> Result<Option<u64>> {
    let mut latest = None;
    for sub in available_routes(tx, principal_id)? {
        if sub.live(stamp) {
            return Ok(None);
        }
        if sub.provider == "dot" && sub.verified_at > 0 && sub.verified_at < sub.expires_at {
            latest = latest.max(Some(sub.expires_at));
        }
    }
    if let Some(end) = tx.get(&format!("dot_route_end:{principal_id}"))?
        && end["queue"] == queue
        && let Some(at) = end["at"].as_u64()
        && latest.is_none_or(|expiration| expiration <= at)
    {
        return Ok((end["gone"] == true).then_some(at));
    }
    Ok(latest)
}

pub(crate) fn slot_subscription_health(
    tx: &Tx<'_>,
    principal_id: &str,
    stamp: u64,
) -> Result<Value> {
    let mut active_count = 0_u64;
    let mut max_expires_at = None::<u64>;
    for sub in available_routes(tx, principal_id)? {
        if sub.live(stamp) {
            active_count += 1;
            max_expires_at = max_expires_at.max(Some(sub.expires_at));
        }
    }
    Ok(json!({
        "live": active_count > 0,
        "active_count": active_count,
        "expires_at": max_expires_at
    }))
}

fn parse_spec<'request>(
    principal: &'request Value,
    params: &'request Value,
) -> Result<SubscriptionSpec<'request>> {
    let principal_id = field(principal, "principal_id")?;
    let provider = field(principal, "provider")?;
    let kind = EventKind::parse(field(params, "name")?)?;
    let arguments = &params["arguments"];
    let delivery = &params["delivery"];
    let queue = field(arguments, "queue")?;
    ensure!(
        ident(principal_id)
            && ident(queue)
            && matches!(provider, "dot" | "gemini_web")
            && principal["enabled"].as_bool() == Some(true)
            && principal["queue"].as_str() == Some(queue)
            && scope(principal, "subscribe")
            && scope(principal, kind.scope())
            && keys_are(arguments, &["queue"])
            && keys_are(delivery, &["mode", "url", "secret"])
            && delivery["mode"].as_str() == Some("webhook"),
        "invalid_params"
    );
    let raw_url = field(delivery, "url").map_err(|_| anyhow!("invalid_url"))?;
    Ok(SubscriptionSpec {
        principal_id,
        provider,
        queue,
        kind,
        raw_url,
        url: network::callback_url(raw_url)?,
        id: sub_id(principal_id, kind, queue, raw_url)?,
    })
}

fn parse_spec_with_error_hook<'request>(
    app: &App,
    principal: &'request Value,
    params: &'request Value,
    attempt_at: u64,
) -> Result<SubscriptionSpec<'request>> {
    let principal_id = field(principal, "principal_id")?;
    let provider = field(principal, "provider")?;
    let kind = EventKind::parse(field(params, "name")?)?;
    let arguments = &params["arguments"];
    let delivery = &params["delivery"];
    let queue = field(arguments, "queue")?;
    ensure!(
        ident(principal_id)
            && ident(queue)
            && matches!(provider, "dot" | "gemini_web")
            && principal["enabled"].as_bool() == Some(true)
            && principal["queue"].as_str() == Some(queue)
            && scope(principal, "subscribe")
            && scope(principal, kind.scope())
            && keys_are(arguments, &["queue"])
            && keys_are(delivery, &["mode", "url", "secret"])
            && delivery["mode"].as_str() == Some("webhook"),
        "invalid_params"
    );
    let record_url_err = |reason: &str| {
        if provider == "dot" && kind == EventKind::Available {
            app.dot_polls
                .record_subscribe_error(principal_id, attempt_at, reason);
        }
    };
    let raw_url = match field(delivery, "url") {
        Ok(url) => url,
        Err(_) => {
            record_url_err("invalid_url");
            bail!("invalid_url");
        }
    };
    let url = match network::callback_url(raw_url) {
        Ok(url) => url,
        Err(error) => {
            record_url_err(&error.to_string());
            return Err(error.into());
        }
    };
    Ok(SubscriptionSpec {
        principal_id,
        provider,
        queue,
        kind,
        raw_url,
        url,
        id: sub_id(principal_id, kind, queue, raw_url)?,
    })
}

fn current_account(tx: &Tx<'_>, spec: &SubscriptionSpec<'_>) -> Result<Value> {
    allowed_account(tx, spec.principal_id, spec.provider, spec.queue, spec.kind)?
        .ok_or_else(|| anyhow!("invalid_params"))
}

fn decode_key(secret: &str) -> Result<Zeroizing<Vec<u8>>> {
    let encoded = secret
        .strip_prefix("whsec_")
        .filter(|encoded| (32..=88).contains(&encoded.len()))
        .ok_or_else(|| anyhow!("invalid_params"))?;
    let key = Zeroizing::new(
        STANDARD
            .decode(encoded)
            .map_err(|_| anyhow!("invalid_params"))?,
    );
    ensure!((24..=64).contains(&key.len()), "invalid_params");
    Ok(key)
}

fn timestamp(stamp: u64) -> Result<String> {
    let date = DateTime::<Utc>::from_timestamp_millis(i64::try_from(stamp)?)
        .ok_or_else(|| anyhow!("EVENT_TIME_RANGE"))?;
    Ok(date.to_rfc3339_opts(SecondsFormat::Micros, true))
}

fn reply(sub: &Subscription) -> Result<Value> {
    Ok(json!({
        "id": sub.id,
        "refreshBefore": timestamp(sub.expires_at)?,
        "cursor": null,
        "truncated": false
    }))
}

fn signature(key: &[u8], webhook_id: &str, seconds: &str, body: &[u8]) -> Result<String> {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).map_err(|_| anyhow!("connection_failed"))?;
    mac.update(webhook_id.as_bytes());
    mac.update(b".");
    mac.update(seconds.as_bytes());
    mac.update(b".");
    mac.update(body);
    Ok(format!(
        "v1,{}",
        STANDARD.encode(mac.finalize().into_bytes())
    ))
}

fn signature_headers(
    current: &[u8],
    previous: Option<&[u8]>,
    sub_id: &str,
    webhook_id: &str,
    stamp: u64,
    body: &[u8],
) -> Result<HeaderMap> {
    let seconds = (stamp / 1000).to_string();
    let mut signatures = signature(current, webhook_id, &seconds, body)?;
    if let Some(previous) = previous {
        signatures.push(' ');
        signatures.push_str(&signature(previous, webhook_id, &seconds, body)?);
    }
    let mut headers = HeaderMap::new();
    headers.insert("content-type", HeaderValue::from_static("application/json"));
    for (name, value) in [
        ("webhook-id", webhook_id),
        ("webhook-timestamp", &seconds),
        ("webhook-signature", &signatures),
        ("x-mcp-subscription-id", sub_id),
    ] {
        let mut header = HeaderValue::from_str(value).map_err(|_| anyhow!("connection_failed"))?;
        if name == "webhook-signature" {
            header.set_sensitive(true);
        }
        headers.insert(name, header);
    }
    Ok(headers)
}

fn opened_key(app: &App, sealed: &str) -> Result<Zeroizing<Vec<u8>>> {
    let key = Zeroizing::new(crate::platform::open_secret(app, sealed)?);
    ensure!((24..=64).contains(&key.len()), "EVENT_KEY_LENGTH");
    Ok(key)
}

enum Renewal {
    Refreshed(Value),
    Verify { suspect_at: Option<u64> },
}

fn refresh_or_verify(
    app: &App,
    spec: &SubscriptionSpec<'_>,
    key: &[u8],
    ttl: u64,
) -> Result<Renewal> {
    app.write(|tx| {
        let account = current_account(tx, spec)?;
        let stamp = now();
        if spec.is_dot_available() && doorbell::recommended(&account, stamp) {
            return Ok(Renewal::Verify {
                suspect_at: account["dot_suspect_at"].as_u64(),
            });
        }
        let Some(mut current) = read_subscription(tx, &spec.id)?.filter(|sub| {
            sub.matches(spec)
                && sub.live(stamp)
                && (sub.verified_at..sub.verified_at.saturating_add(KEY_WINDOW_MS)).contains(&stamp)
        }) else {
            return Ok(Renewal::Verify { suspect_at: None });
        };
        if !bool::from(opened_key(app, &current.sealed_key)?.as_slice().ct_eq(key)) {
            return Ok(Renewal::Verify { suspect_at: None });
        }
        current.expires_at = stamp.saturating_add(ttl);
        current.previous_key = current
            .previous_key
            .filter(|previous| previous.until > stamp);
        let response = reply(&current)?;
        save_subscription(tx, &current)?;
        Ok(Renewal::Refreshed(response))
    })
}

fn persist_verified(
    app: &App,
    spec: &SubscriptionSpec<'_>,
    key: &[u8],
    ttl: u64,
    suspect_at: Option<u64>,
) -> Result<Value> {
    let sealed_key = crate::platform::seal(app, key)?;
    app.write(|tx| {
        let mut account = current_account(tx, spec)?;
        let stamp = now();
        let prior = read_subscription(tx, &spec.id)?.filter(|sub| sub.matches(spec));
        let known_before_suspect = prior.as_ref().is_some_and(|sub| {
            sub.live(stamp) || suspect_at.is_some_and(|at| sub.verified_at <= at)
        });
        let old = prior.filter(|sub| sub.live(stamp));
        let same_old_subscription =
            known_before_suspect || doorbell::is_suspect_sub_id(&account, &spec.id);
        let recovered = suspect_at.is_some_and(|at| {
            spec.is_dot_available()
                && account["dot_suspect_at"].as_u64() == Some(at)
                && doorbell::recommended(&account, stamp)
                && !same_old_subscription
        });
        let protect_generation = recovered
            || (spec.is_dot_available()
                && suspect_at.is_some()
                && (account["dot_suspect_at"].is_null()
                    || account["dot_suspect_at"].as_u64() == suspect_at));
        let needs_backfill = old.is_none() || protect_generation;
        let replaced = old
            .as_ref()
            .filter(|_| protect_generation)
            .map(|old| old.generation.clone());
        let (generation, previous_key) = if let Some(old) = old {
            let prior = if bool::from(opened_key(app, &old.sealed_key)?.as_slice().ct_eq(key)) {
                old.previous_key.filter(|previous| previous.until > stamp)
            } else {
                Some(PreviousKey {
                    sealed: old.sealed_key,
                    until: stamp.saturating_add(KEY_WINDOW_MS),
                })
            };
            let generation = if protect_generation {
                uid("subgen_")
            } else {
                old.generation
            };
            (generation, prior)
        } else {
            (uid("subgen_"), None)
        };
        let sub = Subscription {
            id: spec.id.clone(),
            tenant: TENANT.into(),
            principal_id: spec.principal_id.into(),
            provider: spec.provider.into(),
            queue: spec.queue.into(),
            kind: spec.kind,
            url: spec.raw_url.into(),
            generation,
            active: true,
            expires_at: stamp.saturating_add(ttl),
            verified_at: stamp,
            sealed_key,
            previous_key,
        };
        let response = reply(&sub)?;
        if let Some(old) = &replaced {
            outbox::preserve_running_bells(tx, &spec.id, old, &sub, stamp)?;
        }
        save_subscription(tx, &sub)?;
        if needs_backfill {
            outbox::backfill(tx, &sub, stamp)?;
        }
        if recovered {
            doorbell::promote_reprobe_now(&mut account, stamp);
            tx.put(&format!("acct:{}", spec.principal_id), &account)?;
            tx.dot_diag.record(
                spec.principal_id,
                "sub_verified",
                None,
                Some("new_sub_unlocked_reprobe"),
                stamp,
            );
        } else if spec.is_dot_available() {
            tx.dot_diag.record(
                spec.principal_id,
                "sub_verified",
                None,
                Some("verified"),
                stamp,
            );
        }
        Ok(response)
    })
}

fn effective_default_ttl(config: &Value, cap: u64) -> u64 {
    let explicit = config.get("subscription_ttl_jitter_pct").and_then(Value::as_u64);
    let jitter_pct = match explicit {
        Some(pct) => pct.min(25),
        None if cap >= 12 * 3_600_000 => 10,
        None => 0,
    };
    if jitter_pct == 0 || cap < 60_000 {
        return cap;
    }
    let span = cap.saturating_mul(jitter_pct) / 100;
    if span == 0 {
        return cap;
    }
    use rand::Rng;
    let offset = rand::thread_rng().gen_range(0..=span);
    cap.saturating_sub(offset).max(1000)
}

async fn subscribe<Verify, Response>(
    app: &App,
    principal: &Value,
    params: &Value,
    verify: Verify,
) -> Result<Value>
where
    Verify: FnOnce(Url, HeaderMap, Vec<u8>) -> Response,
    Response: Future<Output = Result<network::Reply>>,
{
    ensure!(params["cursor"].is_null(), "invalid_params");
    let attempt_at = now();
    let spec = parse_spec_with_error_hook(app, principal, params, attempt_at)?;
    let key = decode_key(field(&params["delivery"], "secret")?)?;
    let record_error = |reason: &str| {
        if spec.is_dot_available() {
            app.dot_polls
                .record_subscribe_error(spec.principal_id, attempt_at, reason);
        }
    };
    if let Err(error) = network::check_policy(app, &spec.url) {
        record_error(&error.to_string());
        return Err(error.into());
    }
    let cap = app.config["subscription_ttl_ms"]
        .as_u64()
        .unwrap_or(DEFAULT_TTL_MS)
        .max(1000);
    let ttl = match params.get("ttlMs") {
        None | Some(Value::Null) => effective_default_ttl(&app.config, cap),
        Some(value) => value
            .as_u64()
            .ok_or_else(|| anyhow!("invalid_params"))?
            .clamp(1000, cap),
    };
    let suspect_at = match refresh_or_verify(app, &spec, key.as_slice(), ttl)? {
        Renewal::Refreshed(response) => {
            if spec.is_dot_available() {
                app.dot_polls.record_subscribe_ok(spec.principal_id, now());
            }
            return Ok(response);
        }
        Renewal::Verify { suspect_at } => suspect_at,
    };
    let challenge = token();
    let body = serde_json::to_vec(&json!({"challenge": challenge, "type": "verification"}))?;
    let headers = signature_headers(
        key.as_slice(),
        None,
        &spec.id,
        &uid("verify_"),
        now(),
        &body,
    )?;
    let response = match verify(spec.url.clone(), headers, body).await {
        Ok(response) => response,
        Err(error) => {
            record_error(&error.to_string());
            return Err(error);
        }
    };
    if !response.status.is_success() {
        record_error("challenge_failed");
        bail!("challenge_failed");
    }
    let echo: Value = match serde_json::from_slice(&response.body) {
        Ok(echo) => echo,
        Err(_) => {
            record_error("challenge_failed");
            bail!("challenge_failed");
        }
    };
    if !echo["challenge"]
        .as_str()
        .is_some_and(|echo| bool::from(echo.as_bytes().ct_eq(challenge.as_bytes())))
    {
        record_error("challenge_failed");
        bail!("challenge_failed");
    }
    let answer = persist_verified(app, &spec, key.as_slice(), ttl, suspect_at)?;
    if spec.is_dot_available() {
        app.dot_polls.record_subscribe_ok(spec.principal_id, now());
    }
    Ok(answer)
}

fn list(app: &App, principal: &Value) -> Result<Value> {
    let principal_id = field(principal, "principal_id")?;
    let provider = field(principal, "provider")?;
    let queue = field(principal, "queue")?;
    ensure!(ident(principal_id) && ident(queue), "invalid_params");
    app.read(|tx| {
        let mut events = Vec::new();
        for kind in [EventKind::Available, EventKind::Updated] {
            if principal["enabled"].as_bool() != Some(true)
                || !scope(principal, "subscribe")
                || !scope(principal, kind.scope())
                || !account_allows(tx, principal_id, provider, queue, kind)?
            {
                continue;
            }
            events.push(json!({
                "name": kind.name(),
                "description": kind.description(),
                "delivery": ["webhook"],
                "inputSchema": {
                    "type": "object",
                    "properties": {"queue": {"type": "string", "minLength": 1, "maxLength": 96, "description": "要监控的已授权队列标识，仅限字母、数字、下划线与连字符。"}},
                    "required": ["queue"],
                    "additionalProperties": false
                },
                "payloadSchema": {
                    "type": "object",
                    "properties": {
                        "task_id": {"type": "string"},
                        "queue": {"type": "string"},
                        "status": {"type": "string"},
                        "revision": {"type": "integer", "minimum": 0}
                    },
                    "required": ["task_id", "queue", "status", "revision"],
                    "additionalProperties": false
                }
            }));
        }
        Ok(json!({"events": events}))
    })
}

async fn dispatch(app: &App, principal: &Value, method: &str, params: &Value) -> Result<Value> {
    ensure!(
        params.get("_meta").is_none_or(Value::is_object),
        "invalid_params"
    );
    if method == "events/list" {
        ensure!(
            params.is_null()
                || (keys_are(params, &["_meta", "cursor"])
                    && (params["cursor"].is_null() || params["cursor"].as_str() == Some(""))),
            "invalid_params"
        );
        return list(app, principal);
    }
    ensure!(
        keys_are(
            params,
            &["name", "arguments", "delivery", "ttlMs", "cursor", "_meta"]
        ),
        "invalid_params"
    );
    match method {
        "events/subscribe" => {
            subscribe(app, principal, params, |url, headers, body| async move {
                network::verify(app, url, headers, body).await
            })
            .await
        }
        "events/unsubscribe" => {
            let spec = parse_spec(principal, params)?;
            app.write(|tx| {
                current_account(tx, &spec)?;
                if let Some(mut sub) =
                    read_subscription(tx, &spec.id)?.filter(|sub| sub.matches(&spec))
                {
                    end_subscription(tx, &mut sub, false)?;
                }
                Ok(json!({}))
            })
        }
        _ => bail!("invalid_params"),
    }
}

pub async fn rpc(app: &App, principal: &Value, method: &str, params: &Value) -> Result<Value> {
    dispatch(app, principal, method, params)
        .await
        .map_err(|error| {
            let reason = error.to_string();
            if reason == "invalid_params" || network::CallbackError::is_reason(&reason) {
                anyhow!(reason)
            } else {
                anyhow!("invalid_params")
            }
        })
}

#[cfg(test)]
pub(crate) async fn subscribe_for_test(
    app: &App,
    principal: &Value,
    params: &Value,
) -> Result<Value> {
    subscribe(app, principal, params, tests::echo).await
}
