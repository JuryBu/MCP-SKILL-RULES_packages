use super::{CoreStore, StoreError, StoreResult};
use chrono::{DateTime, SecondsFormat, Utc};
use rusqlite::types::{FromSql, FromSqlError, FromSqlResult, ToSqlOutput, ValueRef};
use rusqlite::{params, Connection, OptionalExtension, Params, Row, ToSql};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
use uuid::Uuid;

const MAX_EVENT_BATCH: usize = 256;
const MAX_EVENTS_RETAINED: i64 = 500;
const MAX_PENDING: i64 = 256;
const MAX_CLAIM: i64 = 64;
const MAX_NEW_BATCH: i64 = 12;
const MAX_JSON_BYTES: usize = 16_384;
pub(crate) const MAX_EVENT_PAYLOAD_BYTES: usize = MAX_JSON_BYTES;
const MAX_CURSOR_BYTES: usize = 65_536;
const DEFAULT_TTL_MS: i64 = 86_400_000;
const DEFAULT_DIGEST_MS: i64 = 900_000;
const MAX_DELAY_MS: i64 = 2_147_483_647;
const MAX_TTL_MS: i64 = 31_536_000_000;
const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;

macro_rules! event_enum {
    ($name:ident { $($variant:ident => $text:literal),+ $(,)? }) => {
        #[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
        pub enum $name {
            $(#[serde(rename = $text)] $variant),+
        }

        impl ToSql for $name {
            fn to_sql(&self) -> rusqlite::Result<ToSqlOutput<'_>> {
                let value = match self { $(Self::$variant => $text),+ };
                Ok(ToSqlOutput::Borrowed(ValueRef::Text(value.as_bytes())))
            }
        }

        impl FromSql for $name {
            fn column_result(value: ValueRef<'_>) -> FromSqlResult<Self> {
                match value.as_str()? {
                    $($text => Ok(Self::$variant),)+
                    _ => Err(FromSqlError::Other("invalid event enum value".into())),
                }
            }
        }
    };
}

event_enum!(EventProvider {
    Github => "github", LocalFile => "local_file", LocalEvent => "local_event",
    Timer => "timer", HttpPoll => "http_poll", Webhook => "webhook",
});
event_enum!(EventNotifyMode { Instant => "instant", Digest => "digest", Silent => "silent" });
event_enum!(EventDeliveryPolicy { NextModelBoundary => "next_model_boundary", WhenIdle => "when_idle" });
event_enum!(EventMisfirePolicy { CoalesceOnce => "coalesce_once", Skip => "skip" });
event_enum!(EventSubscriptionStatus { Active => "active", Paused => "paused" });
event_enum!(EventDeliveryStatus {
    Pending => "pending", Coalescing => "coalescing", Delivering => "delivering",
    Accepted => "accepted", Expired => "expired", Failed => "failed",
});

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct EventIdentity {
    pub machine_id: String,
    pub host: String,
    #[serde(default = "desktop")]
    pub surface: String,
    pub conversation_id: String,
}

impl EventIdentity {
    pub fn key(&self) -> StoreResult<String> {
        validated_text(&self.machine_id, 128, "machine_id")?;
        validated_text(&self.host, 64, "host")?;
        validated_text(&self.surface, 64, "surface")?;
        validated_text(&self.conversation_id, 256, "conversation_id")?;
        Ok(serde_json::to_string(&[
            &self.machine_id,
            &self.host,
            &self.surface,
            &self.conversation_id,
        ])?)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct EventBoardTarget {
    pub machine_id: String,
    pub board_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum EventTarget {
    Conversation { identity: EventIdentity },
    Board { board: EventBoardTarget },
}

impl EventTarget {
    pub fn key(&self) -> StoreResult<String> {
        match self {
            Self::Conversation { identity } => Ok(format!("conversation:{}", identity.key()?)),
            Self::Board { board } => Ok(format!(
                "board:{}",
                serde_json::to_string(&[
                    short_text(&board.machine_id, 128, "board machine_id")?,
                    short_text(&board.board_id, 128, "board_id")?,
                ])?
            )),
        }
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct EventSubscriptionOptions {
    pub note: Option<String>,
    #[serde(
        default,
        rename = "match",
        deserialize_with = "present_json",
        skip_serializing_if = "Option::is_none"
    )]
    pub match_filter: Option<Value>,
    pub notify_mode: Option<EventNotifyMode>,
    pub delivery_policy: Option<EventDeliveryPolicy>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub when_idle_mode: Option<String>,
    pub coalesce_ms: Option<i64>,
    pub digest_interval_ms: Option<i64>,
    pub misfire_policy: Option<EventMisfirePolicy>,
    #[serde(
        default,
        deserialize_with = "present_nullable",
        skip_serializing_if = "Option::is_none"
    )]
    pub ttl_ms: Option<Option<i64>>,
    pub poll_interval_ms: Option<i64>,
    pub status: Option<EventSubscriptionStatus>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct EventSubscriptionCreate {
    pub owner: EventIdentity,
    pub owner_principal_id: Option<String>,
    pub alias: String,
    pub provider: EventProvider,
    pub source: Value,
    pub source_key: String,
    pub targets: Vec<EventTarget>,
    pub dedupe_key: Option<String>,
    pub cursor: Option<Value>,
    pub next_poll_at: Option<i64>,
    #[serde(
        default,
        deserialize_with = "present_json",
        skip_serializing_if = "Option::is_none"
    )]
    pub poll_state: Option<Value>,
    pub max_subscriptions_per_owner: Option<i64>,
    #[serde(flatten)]
    pub options: EventSubscriptionOptions,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct EventSubscriptionPatch {
    pub alias: Option<String>,
    pub targets: Option<Vec<EventTarget>>,
    #[serde(
        default,
        deserialize_with = "present_nullable",
        skip_serializing_if = "Option::is_none"
    )]
    pub owner_principal_id: Option<Option<String>>,
    pub expected_revision: Option<i64>,
    #[serde(flatten)]
    pub options: EventSubscriptionOptions,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct EventSubscription {
    pub subscription_id: String,
    pub owner_key: String,
    pub owner: EventIdentity,
    pub owner_principal_id: Option<String>,
    pub alias: String,
    pub alias_key: String,
    pub note: String,
    pub provider: EventProvider,
    pub source: Value,
    pub source_key: String,
    #[serde(rename = "match")]
    pub match_filter: Value,
    pub match_state: Value,
    pub targets: Vec<EventTarget>,
    pub notify_mode: EventNotifyMode,
    pub delivery_policy: EventDeliveryPolicy,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub when_idle_mode: Option<String>,
    pub coalesce_ms: i64,
    pub digest_interval_ms: i64,
    pub misfire_policy: EventMisfirePolicy,
    pub ttl_ms: Option<i64>,
    pub poll_interval_ms: i64,
    pub status: EventSubscriptionStatus,
    pub dedupe_key: Option<String>,
    pub cursor: Value,
    pub next_poll_at: i64,
    pub last_poll_at: Option<i64>,
    pub last_event_at: Option<i64>,
    pub consecutive_errors: i64,
    pub last_error: Option<String>,
    pub trigger_count: i64,
    pub revision: i64,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct EventSubscriptionCreateResult {
    #[serde(flatten)]
    pub subscription: EventSubscription,
    pub duplicate: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct EventSubscriptionPage {
    pub subscriptions: Vec<EventSubscription>,
    pub next_cursor: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct EventRecord {
    pub event_uid: String,
    pub subscription_id: String,
    pub external_event_id: String,
    pub topic: String,
    pub title: String,
    pub summary: String,
    pub payload: Value,
    pub trace_id: Option<String>,
    pub hop_count: i64,
    pub occurred_at: String,
    pub created_at: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct EventRecordPage {
    pub events: Vec<EventRecord>,
    pub next_cursor: Option<String>,
}

struct ResolvedOptions {
    note: String,
    match_json: String,
    notify_mode: EventNotifyMode,
    delivery_policy: EventDeliveryPolicy,
    when_idle_mode: Option<String>,
    coalesce_ms: i64,
    digest_interval_ms: i64,
    misfire_policy: EventMisfirePolicy,
    ttl_ms: Option<i64>,
    poll_interval_ms: i64,
    status: EventSubscriptionStatus,
}

impl ResolvedOptions {
    fn resolve(
        options: &EventSubscriptionOptions,
        prior: Option<&EventSubscription>,
        provider: EventProvider,
    ) -> StoreResult<Self> {
        let note = options
            .note
            .as_deref()
            .or(prior.map(|row| row.note.as_str()))
            .unwrap_or("");
        let match_filter = options
            .match_filter
            .as_ref()
            .filter(|value| !value.is_null())
            .or(prior.map(|row| &row.match_filter));
        let policy = options
            .delivery_policy
            .or(prior.map(|row| row.delivery_policy))
            .unwrap_or(EventDeliveryPolicy::NextModelBoundary);
        let when_idle_mode = if policy == EventDeliveryPolicy::WhenIdle {
            match options.when_idle_mode.as_deref() {
                Some("sequential") => Some("sequential".to_string()),
                Some("together") => Some("together".to_string()),
                Some(_) => return Err(StoreError::Invalid("when_idle_mode")),
                None => {
                    if prior.is_some_and(|row| row.delivery_policy == EventDeliveryPolicy::WhenIdle) {
                        prior.and_then(|row| row.when_idle_mode.clone()).or_else(|| Some("together".to_string()))
                    } else {
                        Some("together".to_string())
                    }
                }
            }
        } else {
            if options.when_idle_mode.is_some() {
                return Err(StoreError::Invalid("when_idle_mode"));
            }
            None
        };
        let ttl = match options.ttl_ms {
            Some(ttl) => ttl,
            None => match prior.filter(|row| row.delivery_policy == policy) {
                Some(previous) => previous.ttl_ms,
                None if policy == EventDeliveryPolicy::WhenIdle => None,
                None => Some(DEFAULT_TTL_MS),
            },
        };
        Ok(Self {
            note: optional_text(note, 1200, "note")?.into(),
            match_json: encode(match_filter.unwrap_or(&json!({})), MAX_JSON_BYTES, "match")?,
            notify_mode: options
                .notify_mode
                .or(prior.map(|row| row.notify_mode))
                .unwrap_or(EventNotifyMode::Instant),
            delivery_policy: policy,
            when_idle_mode,
            coalesce_ms: in_range(
                options
                    .coalesce_ms
                    .or(prior.map(|row| row.coalesce_ms))
                    .unwrap_or(4000),
                0,
                60_000,
                "coalesce_ms",
            )?,
            digest_interval_ms: in_range(
                options
                    .digest_interval_ms
                    .or(prior.map(|row| row.digest_interval_ms))
                    .unwrap_or(0),
                0,
                MAX_DELAY_MS,
                "digest_interval_ms",
            )?,
            misfire_policy: options
                .misfire_policy
                .or(prior.map(|row| row.misfire_policy))
                .unwrap_or(EventMisfirePolicy::CoalesceOnce),
            ttl_ms: ttl
                .map(|value| in_range(value, 1, MAX_TTL_MS, "ttl_ms"))
                .transpose()?,
            poll_interval_ms: in_range(
                options
                    .poll_interval_ms
                    .or(prior.map(|row| row.poll_interval_ms))
                    .unwrap_or(60_000),
                if provider == EventProvider::LocalEvent {
                    0
                } else {
                    100
                },
                MAX_DELAY_MS,
                "poll_interval_ms",
            )?,
            status: options
                .status
                .or(prior.map(|row| row.status))
                .unwrap_or(EventSubscriptionStatus::Active),
        })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct EventUnsubscribeResult {
    pub subscription_id: String,
    pub cancelled_deliveries: Vec<(String, String)>,
}

/// Returns true iff `provider == Timer` and `source.cancel_pending_on_unsubscribe === true`.
pub fn source_cancels_pending_on_unsubscribe(provider: EventProvider, source: &Value) -> bool {
    provider == EventProvider::Timer
        && source
            .get("cancel_pending_on_unsubscribe")
            .and_then(Value::as_bool)
            == Some(true)
}

fn targets_are_strict_self(targets: &[EventTarget], owner_key: &str) -> StoreResult<bool> {
    if targets.len() != 1 {
        return Ok(false);
    }
    match &targets[0] {
        EventTarget::Conversation { identity } => Ok(identity.key()? == owner_key),
        EventTarget::Board { .. } => Ok(false),
    }
}

impl CoreStore {
    pub fn create_event_subscription(
        &mut self,
        input: EventSubscriptionCreate,
        now_ms: i64,
    ) -> StoreResult<EventSubscriptionCreateResult> {
        let owner_key = input.owner.key()?;
        let principal = input
            .owner_principal_id
            .as_deref()
            .map(|value| short_text(value, 128, "owner_principal_id"))
            .transpose()?;
        let dedupe = input
            .dedupe_key
            .as_deref()
            .map(|value| short_text(value, 192, "dedupe_key"))
            .transpose()?;
        self.transaction(|store| {
            let conn = &store.conn;
            let requested_cancel =
                source_cancels_pending_on_unsubscribe(input.provider, &input.source);
            if requested_cancel && !targets_are_strict_self(&input.targets, &owner_key)? {
                return Err(StoreError::Invalid("cancel_pending_on_unsubscribe_self_only"));
            }
            if let Some(existing) = store.get_event_subscription_by_dedupe_key(&owner_key, dedupe)? {
                let existing_cancel =
                    source_cancels_pending_on_unsubscribe(existing.provider, &existing.source);
                if existing_cancel != requested_cancel {
                    return Err(StoreError::Conflict("dedupe_conflict"));
                }
                return Ok(EventSubscriptionCreateResult { subscription: existing, duplicate: true });
            }
            let options = ResolvedOptions::resolve(&input.options, None, input.provider)?;
            let targets = event_targets_json_with_idle_mode(
                &input.targets,
                options.when_idle_mode.as_deref(),
            )?;
            let cap = in_range(input.max_subscriptions_per_owner.unwrap_or(64), 1, 64, "max_subscriptions_per_owner")?;
            let count: i64 = conn.query_row("SELECT count(*) FROM event_subscriptions WHERE owner_key=?", [&owner_key], |row| row.get(0))?;
            if count >= cap {
                return Err(StoreError::Conflict("event_subscription_limit"));
            }
            let alias = short_text(&input.alias, 256, "alias")?;
            let key = available_event_alias(conn, &owner_key, alias, None)?;
            let subscription_id = event_id("sub-");
            let source_key = short_text(&input.source_key, 4096, "source_key")?;
            let timestamp = iso_time(now_ms)?;
            let next_poll_at = in_range(input.next_poll_at.unwrap_or(now_ms), 0, MAX_SAFE_INTEGER, "next_poll_at")?;
            let inserted = conn.execute(
                "INSERT INTO event_subscriptions
                 (subscription_id,owner_key,owner_json,owner_principal_id,alias,alias_key,note,provider,source_json,source_key,match_json,
                  targets_json,notify_mode,delivery_policy,coalesce_ms,digest_interval_ms,misfire_policy,ttl_ms,poll_interval_ms,
                  status,dedupe_key,cursor_json,next_poll_at,created_at,updated_at)
                 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                params![subscription_id, owner_key, encode(&input.owner, MAX_JSON_BYTES, "owner")?, principal, alias, key,
                    options.note, input.provider, encode(&input.source, MAX_JSON_BYTES, "source")?, source_key, options.match_json,
                    targets, options.notify_mode, options.delivery_policy, options.coalesce_ms, options.digest_interval_ms,
                    options.misfire_policy, options.ttl_ms, options.poll_interval_ms, options.status, dedupe,
                    encode(input.cursor.as_ref().filter(|value| !value.is_null()).unwrap_or(&json!({})), MAX_CURSOR_BYTES, "cursor")?,
                    next_poll_at, timestamp, timestamp],
            )?;
            require_one(inserted, "event_subscription_inconsistent")?;
            if let Some(state) = input.poll_state.as_ref() {
                let no_prior_state = !conn.query_row(
                    "SELECT EXISTS(SELECT 1 FROM event_poll_state WHERE source_key=?
                       UNION ALL SELECT 1 FROM event_subscriptions WHERE source_key=? AND subscription_id<>?)",
                    params![source_key, source_key, subscription_id], |row| row.get::<_, bool>(0),
                )?;
                if no_prior_state {
                    put_poll_state(conn, source_key, input.provider, state, &timestamp)?;
                }
            }
            let subscription = required_event_subscription(conn, &subscription_id)?;
            Ok(EventSubscriptionCreateResult { subscription, duplicate: false })
        })
    }

    pub fn get_event_subscription(
        &self,
        owner_key: &str,
        id_or_alias: &str,
    ) -> StoreResult<Option<EventSubscription>> {
        select_owned_event_subscription(&self.conn, owner_key, id_or_alias)
    }

    /// Scheduler lookup after authorization; caller-facing lookups must supply the owner key.
    pub fn get_event_subscription_by_id(
        &self,
        subscription_id: &str,
    ) -> StoreResult<Option<EventSubscription>> {
        select_event_subscription(&self.conn, subscription_id)
    }

    pub fn get_event_subscription_by_dedupe_key(
        &self,
        owner_key: &str,
        dedupe_key: Option<&str>,
    ) -> StoreResult<Option<EventSubscription>> {
        let Some(dedupe_key) = dedupe_key else {
            return Ok(None);
        };
        Ok(self
            .conn
            .query_row(
                "SELECT * FROM event_subscriptions WHERE owner_key=? AND dedupe_key=?",
                params![owner_key, dedupe_key],
                subscription_row,
            )
            .optional()?)
    }

    pub fn list_event_subscriptions(
        &self,
        owner_key: &str,
        status: Option<EventSubscriptionStatus>,
        limit: i64,
        cursor: Option<&str>,
    ) -> StoreResult<EventSubscriptionPage> {
        let size = in_range(limit, 1, 100, "event subscription page size")?;
        let mut statement = self.conn.prepare_cached(
            "SELECT * FROM event_subscriptions WHERE owner_key=? AND (? IS NULL OR status=?)
             AND subscription_id>? ORDER BY subscription_id LIMIT ?",
        )?;
        let mut subscriptions = rows(
            &mut statement,
            params![owner_key, status, status, cursor.unwrap_or(""), size + 1],
            subscription_row,
        )?;
        let next_cursor = if subscriptions.len() > size as usize {
            subscriptions.pop();
            subscriptions.last().map(|row| row.subscription_id.clone())
        } else {
            None
        };
        Ok(EventSubscriptionPage {
            subscriptions,
            next_cursor,
        })
    }

    pub fn list_active_event_subscriptions(&self) -> StoreResult<Vec<EventSubscription>> {
        let mut statement = self.conn.prepare_cached(
            "SELECT * FROM event_subscriptions WHERE status='active' ORDER BY source_key,subscription_id",
        )?;
        rows(&mut statement, [], subscription_row)
    }

    pub fn update_event_subscription(
        &mut self,
        owner_key: &str,
        id_or_alias: &str,
        patch: EventSubscriptionPatch,
        now_ms: i64,
    ) -> StoreResult<Option<EventSubscription>> {
        self.transaction(|store| {
            let conn = &store.conn;
            let Some(current) = select_owned_event_subscription(conn, owner_key, id_or_alias)? else { return Ok(None) };
            if patch.expected_revision.is_some_and(|revision| revision != current.revision) {
                return Err(StoreError::Conflict("event_subscription_stale"));
            }
            let configuration = ResolvedOptions::resolve(&patch.options, Some(&current), current.provider)?;
            let principal = match patch.owner_principal_id.as_ref() {
                None => current.owner_principal_id.as_deref(),
                Some(value) => value.as_deref().map(|text| short_text(text, 128, "owner_principal_id")).transpose()?,
            };
            let mut key = current.alias_key.clone();
            let alias = match patch.alias.as_deref() {
                None => current.alias.as_str(),
                Some(alias) => {
                    let alias = short_text(alias, 256, "alias")?;
                    key = available_event_alias(conn, owner_key, alias, Some(&current.subscription_id))?;
                    alias
                }
            };
            let is_intake_exhausted = subscription_intake_exhausted(&current);
            let is_auto_completed = current
                .match_state
                .get("auto_completed")
                .and_then(Value::as_bool)
                == Some(true);
            if current.status == EventSubscriptionStatus::Paused
                && configuration.status == EventSubscriptionStatus::Active
            {
                let remaining_pending = if is_intake_exhausted {
                    pending_count(conn, &current.subscription_id)?
                } else {
                    1
                };
                if is_auto_completed || (is_intake_exhausted && remaining_pending == 0) {
                    return Err(StoreError::Conflict("event_subscription_completed"));
                }
            }
            if source_cancels_pending_on_unsubscribe(current.provider, &current.source) {
                if let Some(new_targets) = patch.targets.as_deref() {
                    if !targets_are_strict_self(new_targets, owner_key)? {
                        return Err(StoreError::Invalid("cancel_pending_on_unsubscribe_self_only"));
                    }
                }
            }
            let targets_slice = patch.targets.as_deref().unwrap_or(&current.targets);
            let targets = if patch.targets.is_some()
                || configuration.when_idle_mode != current.when_idle_mode
                || configuration.delivery_policy != current.delivery_policy
            {
                Some(event_targets_json_with_idle_mode(
                    targets_slice,
                    configuration.when_idle_mode.as_deref(),
                )?)
            } else {
                None
            };
            // Preserve sealed polling (`INTAKE_EXHAUSTED_NEXT_POLL_MS`) when resuming a subscription
            // whose intake is already exhausted so only remaining queued deliveries drain without
            // restarting new event ingestion.
            let next_poll_at = if is_intake_exhausted {
                INTAKE_EXHAUSTED_NEXT_POLL_MS
            } else if current.status == EventSubscriptionStatus::Paused
                && configuration.status == EventSubscriptionStatus::Active
            {
                in_range(now_ms, 0, MAX_SAFE_INTEGER, "next_poll_at")?
            } else {
                current.next_poll_at
            };
            let principal_changed = principal != current.owner_principal_id.as_deref();
            let reset_match_state = patch.options.match_filter.is_some() && !is_intake_exhausted;
            if principal_changed {
                if matches!(patch.owner_principal_id, Some(None)) {
                    // Explicit clear to legacy `None` principal (e.g. legacy-store test fixtures):
                    // align queued deliveries so they evaluate under the cleared legacy authority.
                    stamp_queued_deliveries_principal(
                        &store.conn,
                        &current.subscription_id,
                        None,
                        true,
                    )?;
                } else {
                    // Freeze any un-stamped legacy queued deliveries AND legacy staged `messages`
                    // under the PREVIOUS principal before updating `event_subscriptions.owner_principal_id`,
                    // preventing old queued/prepared targets from inheriting a wider updater principal's
                    // authority (including if the subscription is later unsubscribed).
                    stamp_queued_deliveries_principal(
                        &store.conn,
                        &current.subscription_id,
                        current.owner_principal_id.as_deref(),
                        false,
                    )?;
                    store.snapshot_event_authority_for_subscription(
                        &current.subscription_id,
                        owner_key,
                        current.owner_principal_id.as_deref(),
                    )?;
                }
            }
            let changed = store.conn.execute(
                "UPDATE event_subscriptions SET owner_principal_id=?,alias=?,alias_key=?,note=?,match_json=?,
                   match_state_json=CASE WHEN ? THEN '{}' ELSE match_state_json END,
                   targets_json=coalesce(?,targets_json),notify_mode=?,delivery_policy=?,coalesce_ms=?,digest_interval_ms=?,
                   misfire_policy=?,ttl_ms=?,poll_interval_ms=?,status=?,next_poll_at=?,revision=revision+1,updated_at=?
                 WHERE subscription_id=? AND owner_key=? AND revision=?",
                params![principal, alias, key, configuration.note, configuration.match_json, reset_match_state,
                    targets, configuration.notify_mode, configuration.delivery_policy, configuration.coalesce_ms,
                    configuration.digest_interval_ms, configuration.misfire_policy, configuration.ttl_ms,
                    configuration.poll_interval_ms, configuration.status, next_poll_at, iso_time(now_ms)?,
                    current.subscription_id, owner_key, current.revision],
            )?;
            require_one(changed, "event_subscription_stale")?;
            Ok(Some(required_event_subscription(&store.conn, &current.subscription_id)?))
        })
    }

    pub fn delete_event_subscription(
        &mut self,
        owner_key: &str,
        id_or_alias: &str,
    ) -> StoreResult<bool> {
        Ok(self
            .delete_event_subscription_with_cancel(
                owner_key,
                id_or_alias,
                Utc::now().timestamp_millis(),
            )?
            .is_some())
    }

    /// Atomically delete an owned event subscription and, when explicitly configured with
    /// `cancel_pending_on_unsubscribe == true`, cancel all currently `prepared` core deliveries
    /// bound to this exact `subscription_id` instance in the same SQLite transaction.
    /// Never touches `dispatching`, `accepted`, `unknown`, `expired`, or unguarded deliveries.
    pub fn delete_event_subscription_with_cancel(
        &mut self,
        owner_key: &str,
        id_or_alias: &str,
        now_ms: i64,
    ) -> StoreResult<Option<EventUnsubscribeResult>> {
        let updated_at = iso_time(now_ms)?;
        self.transaction(|store| {
            let Some(current) = select_owned_event_subscription(&store.conn, owner_key, id_or_alias)?
            else {
                return Ok(None);
            };
            let cancel_enabled =
                source_cancels_pending_on_unsubscribe(current.provider, &current.source);
            // Snapshot original subscription authority onto any legacy `system:event-notifier`
            // core messages BEFORE deleting the subscription row so ordinary unsubscribe retains
            // accurate provenance while later revocation still blocks dispatch.
            store.snapshot_event_authority_for_subscription(
                &current.subscription_id,
                owner_key,
                current.owner_principal_id.as_deref(),
            )?;
            require_one(
                store.conn.execute(
                    "DELETE FROM event_subscriptions WHERE subscription_id=? AND owner_key=?",
                    params![current.subscription_id, owner_key],
                )?,
                "event_subscription_stale",
            )?;
            delete_unused_poll_state(&store.conn, &current.source_key)?;
            let cancelled_deliveries = if cancel_enabled {
                store.cancel_prepared_deliveries_for_unsubscribed(
                    &current.subscription_id,
                    owner_key,
                    &updated_at,
                )?
            } else {
                Vec::new()
            };
            Ok(Some(EventUnsubscribeResult {
                subscription_id: current.subscription_id,
                cancelled_deliveries,
            }))
        })
    }

    pub fn get_event_poll_state(&self, source_key: &str) -> StoreResult<Option<Value>> {
        Ok(self
            .conn
            .query_row(
                "SELECT state_json FROM event_poll_state WHERE source_key=?",
                [source_key],
                |row| json_column(row, "state_json"),
            )
            .optional()?)
    }

    pub fn put_event_poll_state(
        &mut self,
        source_key: &str,
        provider: EventProvider,
        state: &Value,
        now_ms: i64,
    ) -> StoreResult<()> {
        self.transaction(|store| {
            put_poll_state(&store.conn, source_key, provider, state, &iso_time(now_ms)?)
        })
    }

    pub fn delete_unused_event_poll_state(&mut self, source_key: &str) -> StoreResult<bool> {
        self.transaction(|store| delete_unused_poll_state(&store.conn, source_key))
    }

    pub fn mark_event_poll_failure(
        &mut self,
        subscription_id: &str,
        expected_revision: i64,
        next_poll_at: Option<i64>,
        error: Option<&str>,
        now_ms: i64,
    ) -> StoreResult<bool> {
        let next = in_range(
            next_poll_at.unwrap_or_else(|| now_ms.saturating_add(30_000)),
            0,
            MAX_SAFE_INTEGER,
            "next_poll_at",
        )?;
        self.transaction(|store| Ok(store.conn.execute(
            "UPDATE event_subscriptions SET consecutive_errors=consecutive_errors+1,next_poll_at=?,last_error=?
             WHERE subscription_id=? AND status='active' AND revision=?",
            params![next, safe_event_error(error, "provider_poll_failed"), subscription_id, expected_revision],
        )? == 1))
    }
}

fn subscription_row(row: &Row<'_>) -> rusqlite::Result<EventSubscription> {
    let raw_targets: Vec<Value> = json_column(row, "targets_json")?;
    let delivery_policy: EventDeliveryPolicy = row.get("delivery_policy")?;
    let when_idle_mode = if delivery_policy == EventDeliveryPolicy::WhenIdle {
        let mode = raw_targets
            .first()
            .and_then(|v| v.get("_cc_idle_mode_v1"))
            .and_then(Value::as_str)
            .filter(|s| matches!(*s, "together" | "sequential"))
            .unwrap_or("together");
        Some(mode.to_string())
    } else {
        None
    };
    let targets: Vec<EventTarget> = serde_json::from_value(Value::Array(raw_targets)).map_err(|error| {
        let column = row.as_ref().column_index("targets_json").unwrap_or(0);
        rusqlite::Error::FromSqlConversionFailure(
            column,
            rusqlite::types::Type::Text,
            Box::new(error),
        )
    })?;
    Ok(EventSubscription {
        subscription_id: row.get("subscription_id")?,
        owner_key: row.get("owner_key")?,
        owner: json_column(row, "owner_json")?,
        owner_principal_id: row.get("owner_principal_id")?,
        alias: row.get("alias")?,
        alias_key: row.get("alias_key")?,
        note: row.get("note")?,
        provider: row.get("provider")?,
        source: json_column(row, "source_json")?,
        source_key: row.get("source_key")?,
        match_filter: json_column(row, "match_json")?,
        match_state: json_column(row, "match_state_json")?,
        targets,
        notify_mode: row.get("notify_mode")?,
        delivery_policy,
        when_idle_mode,
        coalesce_ms: row.get("coalesce_ms")?,
        digest_interval_ms: row.get("digest_interval_ms")?,
        misfire_policy: row.get("misfire_policy")?,
        ttl_ms: row.get("ttl_ms")?,
        poll_interval_ms: row.get("poll_interval_ms")?,
        status: row.get("status")?,
        dedupe_key: row.get("dedupe_key")?,
        cursor: json_column(row, "cursor_json")?,
        next_poll_at: row.get("next_poll_at")?,
        last_poll_at: row.get("last_poll_at")?,
        last_event_at: row.get("last_event_at")?,
        consecutive_errors: row.get("consecutive_errors")?,
        last_error: row.get("last_error")?,
        trigger_count: row.get("trigger_count")?,
        revision: row.get("revision")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}

fn select_event_subscription(
    conn: &Connection,
    id: &str,
) -> StoreResult<Option<EventSubscription>> {
    Ok(conn
        .query_row(
            "SELECT * FROM event_subscriptions WHERE subscription_id=?",
            [id],
            subscription_row,
        )
        .optional()?)
}

fn required_event_subscription(conn: &Connection, id: &str) -> StoreResult<EventSubscription> {
    select_event_subscription(conn, id)?
        .ok_or(StoreError::Conflict("event_subscription_inconsistent"))
}

fn select_owned_event_subscription(
    conn: &Connection,
    owner: &str,
    id_or_alias: &str,
) -> StoreResult<Option<EventSubscription>> {
    let key = short_text(id_or_alias, 128, "subscription id or alias")?;
    let (sql, value) = if is_subscription_id(key) {
        (
            "SELECT * FROM event_subscriptions WHERE owner_key=? AND subscription_id=?",
            key.to_owned(),
        )
    } else {
        (
            "SELECT * FROM event_subscriptions WHERE owner_key=? AND alias_key=?",
            event_alias_key(key)?,
        )
    };
    Ok(conn
        .query_row(sql, params![owner, value], subscription_row)
        .optional()?)
}

fn available_event_alias(
    conn: &Connection,
    owner: &str,
    alias: &str,
    except: Option<&str>,
) -> StoreResult<String> {
    if is_subscription_id(alias) {
        return Err(StoreError::Invalid(
            "event alias resembles a subscription id",
        ));
    }
    let key = event_alias_key(alias)?;
    let existing: Option<String> = conn
        .query_row(
            "SELECT subscription_id FROM event_subscriptions WHERE owner_key=? AND alias_key=?",
            params![owner, key],
            |row| row.get(0),
        )
        .optional()?;
    if existing.as_deref().is_some_and(|id| Some(id) != except) {
        return Err(StoreError::Conflict("event_alias_conflict"));
    }
    Ok(key)
}

fn put_poll_state(
    conn: &Connection,
    source_key: &str,
    provider: EventProvider,
    state: &Value,
    timestamp: &str,
) -> StoreResult<()> {
    require_one(conn.execute(
        "INSERT INTO event_poll_state(source_key,provider,state_json,updated_at) VALUES(?,?,?,?)
         ON CONFLICT(source_key) DO UPDATE SET provider=excluded.provider,state_json=excluded.state_json,updated_at=excluded.updated_at",
        params![source_key, provider, encode(state, MAX_CURSOR_BYTES, "poll_state")?, timestamp],
    )?, "event_poll_state_inconsistent")
}

fn delete_unused_poll_state(conn: &Connection, source_key: &str) -> StoreResult<bool> {
    Ok(conn.execute(
        "DELETE FROM event_poll_state WHERE source_key=? AND NOT EXISTS
         (SELECT 1 FROM event_subscriptions WHERE source_key=?)",
        params![source_key, source_key],
    )? == 1)
}

fn event_targets_json_with_idle_mode(
    targets: &[EventTarget],
    when_idle_mode: Option<&str>,
) -> StoreResult<String> {
    if !(1..=16).contains(&targets.len()) {
        return Err(StoreError::Invalid("event target count"));
    }
    let mut unique: Vec<Value> = Vec::with_capacity(targets.len());
    let mut keys = HashSet::new();
    for target in targets {
        let key = target.key()?;
        if keys.insert(key) {
            let clean = match target {
                EventTarget::Conversation { .. } => target.clone(),
                EventTarget::Board { board } => EventTarget::Board {
                    board: EventBoardTarget {
                        machine_id: js_trim(&board.machine_id).into(),
                        board_id: js_trim(&board.board_id).into(),
                    },
                },
            };
            let mut val = serde_json::to_value(clean)?;
            if when_idle_mode == Some("sequential") {
                if let Some(obj) = val.as_object_mut() {
                    obj.insert("_cc_idle_mode_v1".to_string(), json!("sequential"));
                }
            }
            unique.push(val);
        }
    }
    encode(&unique, MAX_JSON_BYTES, "targets")
}

fn desktop() -> String {
    "desktop".into()
}

fn present_nullable<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

fn present_json<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<Value>, D::Error> {
    Value::deserialize(deserializer).map(Some)
}

fn is_subscription_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 20
        && bytes[..4].eq_ignore_ascii_case(b"sub-")
        && bytes[4..].iter().all(u8::is_ascii_hexdigit)
}

fn event_id(prefix: &str) -> String {
    format!("{prefix}{}", hex::encode(&Uuid::new_v4().as_bytes()[..8]))
}

fn js_trim(value: &str) -> &str {
    value.trim_matches(|character| {
        matches!(character,
        '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' |
        '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
    })
}

fn event_alias_key(value: &str) -> StoreResult<String> {
    if value.is_ascii() {
        return Ok(js_trim(value).to_ascii_lowercase());
    }
    Ok(js_trim(&normalize_event_alias(value)?).to_lowercase())
}

#[cfg(windows)]
fn normalize_event_alias(value: &str) -> StoreResult<String> {
    #[link(name = "Normaliz")]
    extern "system" {
        fn NormalizeString(
            form: i32,
            source: *const u16,
            length: i32,
            output: *mut u16,
            capacity: i32,
        ) -> i32;
    }
    const NORMALIZATION_KC: i32 = 5;
    let input: Vec<u16> = value.encode_utf16().collect();
    let size = input.len() as i32;
    let capacity = unsafe {
        NormalizeString(
            NORMALIZATION_KC,
            input.as_ptr(),
            size,
            std::ptr::null_mut(),
            0,
        )
    };
    if capacity <= 0 {
        return Err(StoreError::Invalid("event alias normalization"));
    }
    let mut output = vec![0; capacity as usize];
    let mut length = unsafe {
        NormalizeString(
            NORMALIZATION_KC,
            input.as_ptr(),
            size,
            output.as_mut_ptr(),
            capacity,
        )
    };
    if length < 0 {
        let capacity = -length;
        output.resize(capacity as usize, 0);
        length = unsafe {
            NormalizeString(
                NORMALIZATION_KC,
                input.as_ptr(),
                size,
                output.as_mut_ptr(),
                capacity,
            )
        };
    }
    if length <= 0 || length as usize > output.len() {
        return Err(StoreError::Invalid("event alias normalization"));
    }
    String::from_utf16(&output[..length as usize])
        .map_err(|_| StoreError::Invalid("event alias normalization"))
}

#[cfg(not(windows))]
fn normalize_event_alias(_: &str) -> StoreResult<String> {
    Err(StoreError::Invalid(
        "non-ASCII event alias normalization requires Windows",
    ))
}

fn validated_text<'text>(
    value: &'text str,
    cap: usize,
    name: &'static str,
) -> StoreResult<&'text str> {
    if value.len() > cap || js_trim(value).is_empty() {
        return Err(StoreError::Invalid(name));
    }
    Ok(value)
}

fn short_text<'text>(value: &'text str, cap: usize, name: &'static str) -> StoreResult<&'text str> {
    validated_text(value, cap, name).map(js_trim)
}

fn optional_text<'text>(
    value: &'text str,
    cap: usize,
    name: &'static str,
) -> StoreResult<&'text str> {
    if value.is_empty() {
        Ok("")
    } else {
        short_text(value, cap, name)
    }
}

fn in_range(value: i64, minimum: i64, maximum: i64, name: &'static str) -> StoreResult<i64> {
    if (minimum..=maximum).contains(&value) {
        Ok(value)
    } else {
        Err(StoreError::Invalid(name))
    }
}

fn encode(value: &impl Serialize, maximum: usize, name: &'static str) -> StoreResult<String> {
    let value = serde_json::to_string(value)?;
    if value.len() > maximum {
        Err(StoreError::Invalid(name))
    } else {
        Ok(value)
    }
}

fn json_column<T: serde::de::DeserializeOwned>(row: &Row<'_>, name: &str) -> rusqlite::Result<T> {
    let column = row.as_ref().column_index(name)?;
    let raw = row.get_ref(column)?.as_str().map_err(|_| {
        rusqlite::Error::InvalidColumnType(
            column,
            name.into(),
            row.get_ref_unwrap(column).data_type(),
        )
    })?;
    serde_json::from_str(raw).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(
            column,
            rusqlite::types::Type::Text,
            Box::new(error),
        )
    })
}

fn rows<T>(
    statement: &mut rusqlite::Statement<'_>,
    bindings: impl Params,
    read: fn(&Row<'_>) -> rusqlite::Result<T>,
) -> StoreResult<Vec<T>> {
    Ok(statement
        .query_map(bindings, read)?
        .collect::<rusqlite::Result<_>>()?)
}

fn iso_time(milliseconds: i64) -> StoreResult<String> {
    let timestamp = DateTime::<Utc>::from_timestamp_millis(milliseconds)
        .ok_or(StoreError::Invalid("event timestamp"))?;
    Ok(timestamp.to_rfc3339_opts(SecondsFormat::Millis, true))
}

fn require_one(changed: usize, reason: &'static str) -> StoreResult<()> {
    if changed == 1 {
        Ok(())
    } else {
        Err(StoreError::Conflict(reason))
    }
}

fn safe_event_error<'code>(error: Option<&'code str>, fallback: &'code str) -> &'code str {
    match error {
        Some(
            code @ ("busy"
            | "forbidden"
            | "event_backpressure"
            | "provider_unavailable"
            | "provider_poll_failed"
            | "invalid_provider_result"
            | "delivery_failed"
            | "delivery_unconfirmed"
            | "target_permission_denied"
            | "delivery_busy"
            | "unsupported_target"
            | "board_post_conflict"
            | "board_archived"
            | "board_not_found"
            | "board_deleted_tombstone"
            | "board_host_mismatch"
            | "board_unavailable"
            | "invalid_input"
            | "unsupported"
            | "request_cancelled"
            | "request_timeout"
            | "rate_limited"
            | "relay_rate_limited"
            | "file_locked"
            | "file_read_failed"
            | "file_json_incomplete"
            | "file_too_large"
            | "file_changed"
            | "message_recalled"
            | "subscription_unsubscribed"
            | "expired"),
        ) => code,
        _ => fallback,
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(untagged)]
pub enum EventTime {
    UnixMillis(i64),
    Iso8601(String),
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct EventInput {
    #[serde(alias = "event_id", alias = "id")]
    pub external_event_id: String,
    pub topic: String,
    pub title: String,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub payload: Value,
    pub trace_id: Option<String>,
    #[serde(default)]
    pub hop_count: i64,
    pub occurred_at: Option<EventTime>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct EventRecordBatch {
    pub subscription_id: String,
    pub expected_revision: i64,
    pub events: Vec<EventInput>,
    #[serde(
        default,
        deserialize_with = "present_json",
        skip_serializing_if = "Option::is_none"
    )]
    pub next_cursor: Option<Value>,
    pub next_poll_at: Option<i64>,
    #[serde(
        default,
        deserialize_with = "present_json",
        skip_serializing_if = "Option::is_none"
    )]
    pub next_match_state: Option<Value>,
    #[serde(
        default,
        deserialize_with = "present_json",
        skip_serializing_if = "Option::is_none"
    )]
    pub poll_state: Option<Value>,
    pub max_pending_per_sub: Option<i64>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct EventRecordBatchResult {
    pub stale: bool,
    pub recorded: usize,
    pub deliveries: usize,
    pub overflow: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub coalesced_pending: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub event_uids: Option<Vec<String>>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct EventDeliveryIssue {
    pub last_error: String,
    pub updated_at: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct EventDeliveryHealth {
    pub pending_deliveries: i64,
    pub last_delivery_issue: Option<EventDeliveryIssue>,
}

struct NormalizedEvent<'input> {
    id: &'input str,
    topic: &'input str,
    title: &'input str,
    summary: &'input str,
    payload_json: String,
    trace_id: Option<&'input str>,
    hop_count: i64,
    occurred_at: String,
    occurred_at_ms: Option<i64>,
}

impl<'input> NormalizedEvent<'input> {
    fn new(event: &'input EventInput, timestamp: &str) -> StoreResult<Self> {
        let id = short_text(&event.external_event_id, 512, "external_event_id")?;
        if id.starts_with("internal:") {
            return Err(StoreError::Invalid("reserved external_event_id"));
        }
        let (occurred_at, occurred_at_ms) = match event.occurred_at.as_ref() {
            None => (timestamp.to_owned(), None),
            Some(EventTime::UnixMillis(value)) => (iso_time(*value)?, Some(*value)),
            Some(EventTime::Iso8601(value)) => {
                let millis = if let Ok(time) = DateTime::parse_from_rfc3339(value) {
                    time.timestamp_millis()
                } else if let Ok(date) = chrono::NaiveDate::parse_from_str(value, "%Y-%m-%d") {
                    date.and_time(chrono::NaiveTime::MIN)
                        .and_utc()
                        .timestamp_millis()
                } else {
                    return Err(StoreError::Invalid("event occurred_at"));
                };
                (iso_time(millis)?, Some(millis))
            }
        };
        let payload_json = if event.payload.is_null() {
            "{}".into()
        } else {
            encode(&event.payload, MAX_EVENT_PAYLOAD_BYTES, "event payload")?
        };
        Ok(Self {
            id,
            topic: short_text(&event.topic, 512, "event topic")?,
            title: short_text(&event.title, 1600, "event title")?,
            summary: optional_text(&event.summary, 8000, "event summary")?,
            payload_json,
            trace_id: event
                .trace_id
                .as_deref()
                .map(|value| short_text(value, 256, "trace_id"))
                .transpose()?,
            hop_count: in_range(event.hop_count, 0, 4, "hop_count")?,
            occurred_at,
            occurred_at_ms,
        })
    }
}

struct PreparedTarget {
    key: String,
    json: String,
}

impl PreparedTarget {
    fn new(target: &EventTarget) -> StoreResult<Self> {
        Ok(Self {
            key: target.key()?,
            json: encode(target, MAX_JSON_BYTES, "event target")?,
        })
    }
}

/// Read optional `max_triggers` positive integer from `source.max_triggers`.
pub fn subscription_max_triggers(source: &Value) -> Option<i64> {
    source
        .get("max_triggers")
        .and_then(Value::as_i64)
        .filter(|&v| v >= 1)
}

/// Returns true once a `max_triggers`-capped subscription has stopped accepting new events
/// (while remaining `active` until all queued deliveries settle to terminal states).
pub fn subscription_intake_exhausted(sub: &EventSubscription) -> bool {
    if sub
        .match_state
        .get("intake_exhausted")
        .and_then(Value::as_bool)
        == Some(true)
    {
        return true;
    }
    subscription_max_triggers(&sub.source).is_some_and(|cap| sub.trigger_count >= cap)
}

const INTAKE_EXHAUSTED_NEXT_POLL_MS: i64 = 4_102_444_800_000; // 2100-01-01T00:00:00Z

fn with_match_state_flag(base: Option<&Value>, prior: &Value, entries: &[(&str, Value)]) -> Value {
    let mut obj = base
        .and_then(Value::as_object)
        .cloned()
        .or_else(|| prior.as_object().cloned())
        .unwrap_or_default();
    for (k, v) in entries {
        obj.insert((*k).to_string(), v.clone());
    }
    Value::Object(obj)
}

impl CoreStore {
    /// Commit provider results for the active revision without retaining a database handle across a poll.
    pub fn record_matched_events_and_advance_cursor(
        &mut self,
        input: EventRecordBatch,
        now_ms: i64,
    ) -> StoreResult<EventRecordBatchResult> {
        if input.events.len() > MAX_EVENT_BATCH {
            return Err(StoreError::Conflict("event_backpressure"));
        }
        let timestamp = iso_time(now_ms)?;
        let normalized = input
            .events
            .iter()
            .map(|event| NormalizedEvent::new(event, &timestamp))
            .collect::<StoreResult<Vec<_>>>()?;
        let cursor_json = input
            .next_cursor
            .as_ref()
            .map(|value| encode(value, MAX_CURSOR_BYTES, "cursor"))
            .transpose()?;
        let input_match_state = input.next_match_state.clone();
        self.transaction(|store| {
            let conn = &store.conn;
            let id = &input.subscription_id;
            let subscription = select_event_subscription(conn, id)?.filter(|row| {
                row.status == EventSubscriptionStatus::Active && row.revision == input.expected_revision
            });
            let Some(subscription) = subscription else {
                return Ok(EventRecordBatchResult { stale: true, ..Default::default() });
            };
            let max_triggers = subscription_max_triggers(&subscription.source);
            let already_exhausted = subscription_intake_exhausted(&subscription);
            let mut fresh = Vec::new();
            let mut seen = HashSet::new();
            if !already_exhausted {
                for event in normalized {
                    if seen.insert(event.id) && !event_exists(conn, id, event.id)? {
                        fresh.push(event);
                    }
                }
            }
            // Enforce `max_triggers` cap by deduplicated matched events (e.g. two matching lines in one
            // batch with max_triggers=1 records ONLY the first and immediately seals further intake,
            // while keeping status='active' so queued deliveries & unknown reconciliation finish!).
            let mut newly_exhausted = already_exhausted;
            if let Some(cap) = max_triggers {
                let remaining = cap.saturating_sub(subscription.trigger_count).max(0) as usize;
                if fresh.len() > remaining {
                    fresh.truncate(remaining);
                }
                if subscription.trigger_count.saturating_add(fresh.len() as i64) >= cap {
                    newly_exhausted = true;
                }
            }

            let silent = subscription.notify_mode == EventNotifyMode::Silent;
            let recurring_timer = subscription.provider == EventProvider::Timer
                && subscription.source.get("kind").and_then(Value::as_str) != Some("once");
            let mut targets = Vec::new();
            let mut regular_count = 0;
            let mut overflow = 0;
            if !silent && !fresh.is_empty() {
                targets = subscription.targets.iter().map(PreparedTarget::new).collect::<StoreResult<Vec<_>>>()?;
                if targets.is_empty() {
                    return Err(StoreError::Conflict("event_subscription_inconsistent"));
                }
                if recurring_timer {
                    expire_unbatched(conn, Some(id), now_ms, &timestamp)?;
                    let mut statement = conn.prepare_cached(
                        "SELECT DISTINCT target_key FROM event_deliveries WHERE subscription_id=? AND
                         (status='delivering' OR (status IN ('pending','coalescing') AND (expires_at IS NULL OR expires_at>?)))",
                    )?;
                    let busy: HashSet<String> = statement.query_map(params![id, now_ms], |row| row.get(0))?
                        .collect::<rusqlite::Result<_>>()?;
                    targets.retain(|target| !busy.contains(&target.key));
                }
                if !targets.is_empty() {
                    let cap = in_range(
                        input.max_pending_per_sub.unwrap_or(MAX_PENDING).min(MAX_PENDING),
                        1,
                        MAX_PENDING,
                        "max_pending_per_sub",
                    )?;
                    let available = (cap - pending_count(conn, id)?).max(0) as usize / targets.len();
                    if recurring_timer {
                        if available == 0 { return Err(StoreError::Conflict("event_backpressure")); }
                        regular_count = 1;
                    } else if available >= fresh.len() {
                        regular_count = fresh.len();
                    } else if available == 0 || subscription.delivery_policy == EventDeliveryPolicy::WhenIdle {
                        return Err(StoreError::Conflict("event_backpressure"));
                    } else {
                        regular_count = available - 1;
                        overflow = fresh.len() - regular_count;
                    }
                }
            }

            let mut event_uids = Vec::with_capacity(fresh.len());
            for (index, event) in fresh.iter().enumerate() {
                let notify = if recurring_timer {
                    regular_count != 0 && index + 1 == fresh.len()
                } else { index < regular_count };
                event_uids.push(insert_event(conn, &subscription, event, &timestamp, now_ms,
                    if notify { &targets } else { &[] }, recurring_timer)?);
            }
            if overflow != 0 {
                let overflow_id = event_id("internal:overflow:");
                let summary = format!("本轮另有 {overflow} 条事件，详情可用 read_events 查阅。");
                insert_event(conn, &subscription, &NormalizedEvent {
                    id: &overflow_id, topic: "event_queue_overflow", title: "事件积压摘要", summary: &summary,
                    payload_json: json!({"count": overflow}).to_string(), trace_id: None, hop_count: 0,
                    occurred_at: timestamp.clone(), occurred_at_ms: None,
                }, &timestamp, now_ms, &targets, false)?;
            }
            let deliveries = (regular_count + usize::from(overflow != 0)) * targets.len();
            // Compute final match_state, next_poll_at, and optional silent auto-completion.
            let pending_after = if newly_exhausted {
                pending_count(conn, id)?
            } else {
                1
            };
            let auto_complete_now = newly_exhausted && pending_after == 0;
            let next_status = if auto_complete_now {
                EventSubscriptionStatus::Paused
            } else {
                EventSubscriptionStatus::Active
            };
            let match_json = if newly_exhausted {
                let mut flags: Vec<(&str, Value)> = vec![("intake_exhausted", json!(true))];
                if auto_complete_now {
                    flags.push(("auto_completed", json!(true)));
                    flags.push(("auto_completed_at", json!(timestamp)));
                }
                let merged = with_match_state_flag(
                    input_match_state.as_ref(),
                    &subscription.match_state,
                    &flags,
                );
                Some(encode(&merged, MAX_JSON_BYTES, "match_state")?)
            } else {
                input_match_state
                    .as_ref()
                    .map(|value| encode(value, MAX_JSON_BYTES, "match_state"))
                    .transpose()?
            };
            let next_poll = if newly_exhausted {
                Some(INTAKE_EXHAUSTED_NEXT_POLL_MS)
            } else {
                input
                    .next_poll_at
                    .map(|value| in_range(value, 0, MAX_SAFE_INTEGER, "next_poll_at"))
                    .transpose()?
            };
            let changed = conn.execute(
                "UPDATE event_subscriptions SET status=?,cursor_json=coalesce(?,cursor_json),match_state_json=coalesce(?,match_state_json),
                 next_poll_at=coalesce(?,next_poll_at),last_poll_at=coalesce(?,last_poll_at),last_event_at=coalesce(?,last_event_at),
                 consecutive_errors=0,last_error=NULL,trigger_count=trigger_count+?,updated_at=?
                 WHERE subscription_id=? AND status='active' AND revision=?",
                params![next_status, cursor_json, match_json, next_poll, input.next_poll_at.map(|_| now_ms), (!fresh.is_empty()).then_some(now_ms),
                    fresh.len() as i64, timestamp, id, input.expected_revision],
            )?;
            require_one(changed, "event_subscription_stale")?;
            if let Some(state) = input.poll_state.as_ref() {
                put_poll_state(conn, &subscription.source_key, subscription.provider, state, &timestamp)?;
            }
            if !event_uids.is_empty() {
                prune_events(conn, id)?;
            }
            Ok(EventRecordBatchResult {
                stale: false, recorded: fresh.len(), deliveries, overflow,
                coalesced_pending: recurring_timer.then(|| {
                    if silent { 0 } else { fresh.len() * subscription.targets.len() - deliveries }
                }),
                event_uids: Some(event_uids),
            })
        })
    }

    pub fn has_event_record(
        &self,
        subscription_id: &str,
        external_event_id: &str,
    ) -> StoreResult<bool> {
        event_exists(&self.conn, subscription_id, external_event_id)
    }

    pub fn list_recent_events(
        &self,
        owner_key: &str,
        id_or_alias: &str,
        limit: i64,
        after_event_uid: Option<&str>,
    ) -> StoreResult<Option<EventRecordPage>> {
        let Some(subscription) =
            select_owned_event_subscription(&self.conn, owner_key, id_or_alias)?
        else {
            return Ok(None);
        };
        let limit = in_range(limit, 1, 100, "event record page size")?;
        let before: Option<i64> = match after_event_uid {
            None => None,
            Some(event_uid) => Some(
                self.conn
                    .query_row(
                        "SELECT rowid FROM event_records WHERE subscription_id=? AND event_uid=?",
                        params![subscription.subscription_id, event_uid],
                        |row| row.get(0),
                    )
                    .optional()?
                    .ok_or(StoreError::Invalid("invalid_cursor"))?,
            ),
        };
        let mut statement = self.conn.prepare_cached(
            "SELECT * FROM event_records WHERE subscription_id=? AND (? IS NULL OR rowid<?) ORDER BY rowid DESC LIMIT ?",
        )?;
        let mut events = rows(
            &mut statement,
            params![subscription.subscription_id, before, before, limit + 1],
            record_row,
        )?;
        let next_cursor = if events.len() > limit as usize {
            events.pop();
            events.last().map(|row| row.event_uid.clone())
        } else {
            None
        };
        Ok(Some(EventRecordPage {
            events,
            next_cursor,
        }))
    }

    pub fn event_delivery_health(&self, subscription_id: &str) -> StoreResult<EventDeliveryHealth> {
        let pending_deliveries = pending_count(&self.conn, subscription_id)?;
        let last_delivery_issue = self.conn.query_row(
            "SELECT last_error,updated_at FROM event_deliveries WHERE subscription_id=? AND last_error IS NOT NULL
             ORDER BY updated_at DESC,rowid DESC LIMIT 1",
            [subscription_id], |row| Ok(EventDeliveryIssue { last_error: row.get(0)?, updated_at: row.get(1)? }),
        ).optional()?;
        Ok(EventDeliveryHealth {
            pending_deliveries,
            last_delivery_issue,
        })
    }
}

fn event_exists(
    conn: &Connection,
    subscription_id: &str,
    external_event_id: &str,
) -> StoreResult<bool> {
    Ok(conn
        .prepare_cached(
            "SELECT EXISTS(SELECT 1 FROM event_records WHERE subscription_id=? AND external_event_id=?)",
        )?
        .query_row(params![subscription_id, external_event_id], |row| row.get(0))?)
}

fn pending_count(conn: &Connection, subscription_id: &str) -> StoreResult<i64> {
    Ok(conn.query_row(
        "SELECT count(*) FROM event_deliveries WHERE subscription_id=? AND status IN ('pending','coalescing','delivering')",
        [subscription_id], |row| row.get(0),
    )?)
}

fn record_row(row: &Row<'_>) -> rusqlite::Result<EventRecord> {
    Ok(EventRecord {
        event_uid: row.get("event_uid")?,
        subscription_id: row.get("subscription_id")?,
        external_event_id: row.get("external_event_id")?,
        topic: row.get("topic")?,
        title: row.get("title")?,
        summary: row.get("summary")?,
        payload: json_column(row, "payload_json")?,
        trace_id: row.get("trace_id")?,
        hop_count: row.get("hop_count")?,
        occurred_at: row.get("occurred_at")?,
        created_at: row.get("created_at")?,
    })
}

fn insert_event(
    conn: &Connection,
    subscription: &EventSubscription,
    event: &NormalizedEvent<'_>,
    timestamp: &str,
    now_ms: i64,
    targets: &[PreparedTarget],
    recurring_timer: bool,
) -> StoreResult<String> {
    let uid = event_id("evt-");
    require_one(conn.execute(
        "INSERT INTO event_records(event_uid,subscription_id,external_event_id,topic,title,summary,payload_json,trace_id,hop_count,occurred_at,created_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?)",
        params![uid, subscription.subscription_id, event.id, event.topic, event.title, event.summary, event.payload_json,
            event.trace_id, event.hop_count, event.occurred_at, timestamp],
    )?, "event_record_inconsistent")?;
    if !targets.is_empty() {
        let window = match subscription.notify_mode {
            EventNotifyMode::Digest if subscription.digest_interval_ms == 0 => DEFAULT_DIGEST_MS,
            EventNotifyMode::Digest => subscription.digest_interval_ms,
            _ => subscription.coalesce_ms,
        };
        let due = now_ms
            .checked_add(window)
            .ok_or(StoreError::Invalid("event delivery time"))?;
        // For on-time recurring timers (e.g. `*/30` with `ttl_ms = 30m`), anchor TTL to the
        // nominal scheduled `occurred_at` so sub-second tick jitter (e.g. +460ms vs +317ms) cannot
        // keep the prior delivery alive 143ms into the next cycle and falsely suppress it.
        // Require `occ + ttl > due` (accounting for coalesce/digest window) and `now - occ <= 60s`
        // so short TTLs, Digest mode, clock rollbacks, or misfires never expire before claimable.
        let ttl_base_ms = if recurring_timer {
            match (event.occurred_at_ms, subscription.ttl_ms) {
                (Some(occ), Some(ttl))
                    if occ <= now_ms
                        && now_ms.saturating_sub(occ) <= 60_000
                        && occ.saturating_add(ttl) > due =>
                {
                    occ
                }
                _ => now_ms,
            }
        } else {
            now_ms
        };
        let expires_at = subscription
            .ttl_ms
            .map(|ttl| {
                ttl_base_ms
                    .checked_add(ttl)
                    .ok_or(StoreError::Invalid("event expiry time"))
            })
            .transpose()?;
        let mut statement = conn.prepare_cached(
            "INSERT INTO event_deliveries(delivery_uid,subscription_id,event_uid,target_key,target_json,delivery_policy,status,
              window_ms,next_retry_at,expires_at,created_at,updated_at) VALUES(?,?,?,?,?,?,'coalescing',?,?,?,?,?)",
        )?;
        for target in targets {
            let stamped_target_json = stamp_target_json_metadata(
                &target.json,
                subscription.owner_principal_id.as_deref(),
                subscription.when_idle_mode.as_deref(),
            )?;
            require_one(
                statement.execute(params![
                    event_id("evd-"),
                    subscription.subscription_id,
                    uid,
                    target.key,
                    stamped_target_json,
                    subscription.delivery_policy,
                    window,
                    due,
                    expires_at,
                    timestamp,
                    timestamp
                ])?,
                "event_delivery_inconsistent",
            )?;
        }
    }
    Ok(uid)
}

fn prune_events(conn: &Connection, subscription_id: &str) -> StoreResult<()> {
    let count: i64 = conn.query_row(
        "SELECT count(*) FROM event_records WHERE subscription_id=?",
        [subscription_id],
        |row| row.get(0),
    )?;
    if count > MAX_EVENTS_RETAINED {
        conn.execute(
            "DELETE FROM event_records WHERE event_uid IN
             (SELECT record.event_uid FROM event_records record WHERE record.subscription_id=? AND NOT EXISTS
              (SELECT 1 FROM event_deliveries delivery WHERE delivery.event_uid=record.event_uid
               AND delivery.status IN ('pending','coalescing','delivering')) ORDER BY record.rowid LIMIT ?)",
            params![subscription_id, count - MAX_EVENTS_RETAINED],
        )?;
    }
    Ok(())
}

fn expire_unbatched(
    conn: &Connection,
    subscription_id: Option<&str>,
    now_ms: i64,
    timestamp: &str,
) -> StoreResult<()> {
    let expired = conn.execute(
        "UPDATE event_deliveries SET status='expired',last_error='expired',updated_at=?
         WHERE status IN ('pending','coalescing') AND expires_at IS NOT NULL AND expires_at<=? AND batch_key IS NULL
          AND (? IS NULL OR subscription_id=?)",
        params![timestamp, now_ms, subscription_id, subscription_id],
    )?;
    if expired > 0 {
        let mut stmt = conn.prepare_cached(
            "SELECT * FROM event_subscriptions WHERE status='active' AND (? IS NULL OR subscription_id=?)",
        )?;
        let active_subs = rows(&mut stmt, params![subscription_id, subscription_id], subscription_row)?;
        for sub in active_subs {
            if subscription_intake_exhausted(&sub) && pending_count(conn, &sub.subscription_id)? == 0 {
                let merged = with_match_state_flag(
                    None,
                    &sub.match_state,
                    &[
                        ("intake_exhausted", json!(true)),
                        ("auto_completed", json!(true)),
                        ("auto_completed_at", json!(timestamp)),
                    ],
                );
                let match_json = encode(&merged, MAX_JSON_BYTES, "match_state")?;
                let _ = conn.execute(
                    "UPDATE event_subscriptions SET status='paused',match_state_json=?,next_poll_at=?,updated_at=?
                     WHERE subscription_id=? AND status='active' AND revision=?",
                    params![
                        match_json,
                        INTAKE_EXHAUSTED_NEXT_POLL_MS,
                        timestamp,
                        sub.subscription_id,
                        sub.revision
                    ],
                );
            }
        }
    }
    Ok(())
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct EventDeliveryLease {
    pub delivery_uid: String,
    pub batch_key: String,
    pub attempt_count: i64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct EventDeliveryDetails {
    pub subscription_id: String,
    pub event_uid: String,
    pub target_key: String,
    pub target: EventTarget,
    /// Enqueue-time `owner_principal_id` snapshot (`Some(Some(pid))` / `Some(None)`), or `None`
    /// for pre-Plan-17 rows written without a per-delivery authority stamp.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enqueued_principal_id: Option<Option<String>>,
    pub delivery_policy: EventDeliveryPolicy,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub when_idle_mode: Option<String>,
    pub status: EventDeliveryStatus,
    pub window_ms: i64,
    pub next_retry_at: i64,
    pub expires_at: Option<i64>,
    pub core_message_id: Option<String>,
    pub last_error: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct EventDeliveryClaim {
    #[serde(flatten)]
    pub lease: EventDeliveryLease,
    #[serde(flatten)]
    pub delivery: EventDeliveryDetails,
    pub event: EventRecord,
    pub subscription: EventSubscription,
}

impl EventDeliveryClaim {
    /// An expired frozen batch may reconcile an existing delivery, but must not start a send.
    pub fn reconcile_only(&self, now_ms: i64) -> bool {
        self.delivery
            .expires_at
            .is_some_and(|expires| expires <= now_ms)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EventDeliveryOutcome {
    Accepted,
    Busy,
    Retry,
    Failed,
    Expired,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct EventDeliverySettlement {
    pub leases: Vec<EventDeliveryLease>,
    pub outcome: EventDeliveryOutcome,
    pub core_message_id: Option<String>,
    pub next_retry_at: Option<i64>,
    pub error: Option<String>,
    #[serde(default)]
    pub permanent: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct EventDeliveryResult {
    pub delivery_uid: String,
    pub status: EventDeliveryStatus,
    pub next_retry_at: i64,
    pub core_message_id: Option<String>,
}

struct DeliveryRow {
    delivery_uid: String,
    batch_key: Option<String>,
    attempt_count: i64,
    details: EventDeliveryDetails,
}

fn stamp_target_json_metadata(
    target_json: &str,
    principal_id: Option<&str>,
    when_idle_mode: Option<&str>,
) -> StoreResult<String> {
    let mut val: Value = serde_json::from_str(target_json)?;
    if let Some(obj) = val.as_object_mut() {
        obj.insert("_enqueued_principal_id".to_string(), json!(principal_id));
        if when_idle_mode == Some("sequential") {
            obj.insert("_cc_idle_mode_v1".to_string(), json!("sequential"));
        } else {
            obj.remove("_cc_idle_mode_v1");
        }
    }
    encode(&val, MAX_JSON_BYTES, "event delivery target")
}

fn stamp_queued_deliveries_principal(
    conn: &Connection,
    subscription_id: &str,
    principal_id: Option<&str>,
    overwrite_existing: bool,
) -> StoreResult<()> {
    let mut pending: Vec<(String, String)> = Vec::new();
    {
        let mut stmt = conn.prepare_cached(
            "SELECT delivery_uid, target_json FROM event_deliveries
             WHERE subscription_id=? AND status IN ('pending','coalescing','delivering')",
        )?;
        let mut rows = stmt.query(params![subscription_id])?;
        while let Some(row) = rows.next()? {
            pending.push((row.get(0)?, row.get(1)?));
        }
    }
    for (uid, raw_json) in pending {
        let mut val: Value = serde_json::from_str(&raw_json)?;
        let Some(obj) = val.as_object_mut() else {
            continue;
        };
        if !overwrite_existing && obj.contains_key("_enqueued_principal_id") {
            continue;
        }
        obj.insert("_enqueued_principal_id".to_string(), json!(principal_id));
        let encoded = encode(&val, MAX_JSON_BYTES, "event delivery target")?;
        conn.prepare_cached("UPDATE event_deliveries SET target_json=? WHERE delivery_uid=?")?
            .execute(params![encoded, uid])?;
    }
    Ok(())
}

fn delivery_row(row: &Row<'_>) -> rusqlite::Result<DeliveryRow> {
    let raw_target: Value = json_column(row, "target_json")?;
    let enqueued_principal_id = raw_target
        .as_object()
        .and_then(|obj| obj.get("_enqueued_principal_id"))
        .map(|val| val.as_str().map(str::to_owned));
    let delivery_policy: EventDeliveryPolicy = row.get("delivery_policy")?;
    let when_idle_mode = if delivery_policy == EventDeliveryPolicy::WhenIdle {
        let mode = raw_target
            .as_object()
            .and_then(|obj| obj.get("_cc_idle_mode_v1"))
            .and_then(Value::as_str)
            .filter(|s| matches!(*s, "together" | "sequential"))
            .unwrap_or("together");
        Some(mode.to_string())
    } else {
        None
    };
    let target: EventTarget = serde_json::from_value(raw_target).map_err(|error| {
        let column = row.as_ref().column_index("target_json").unwrap_or(0);
        rusqlite::Error::FromSqlConversionFailure(
            column,
            rusqlite::types::Type::Text,
            Box::new(error),
        )
    })?;
    Ok(DeliveryRow {
        delivery_uid: row.get("delivery_uid")?,
        batch_key: row.get("batch_key")?,
        attempt_count: row.get("attempt_count")?,
        details: EventDeliveryDetails {
            subscription_id: row.get("subscription_id")?,
            event_uid: row.get("event_uid")?,
            target_key: row.get("target_key")?,
            target,
            enqueued_principal_id,
            delivery_policy,
            when_idle_mode,
            status: row.get("status")?,
            window_ms: row.get("window_ms")?,
            next_retry_at: row.get("next_retry_at")?,
            expires_at: row.get("expires_at")?,
            core_message_id: row.get("core_message_id")?,
            last_error: row.get("last_error")?,
            created_at: row.get("created_at")?,
            updated_at: row.get("updated_at")?,
        },
    })
}

impl CoreStore {
    /// Lightweight read-only check for any active-subscription event deliveries that still need
    /// draining (used to avoid periodic write transactions when `events.enabled == false`).
    pub fn has_pending_event_deliveries(&self) -> StoreResult<bool> {
        let exists: bool = self.conn.query_row(
            "SELECT EXISTS(
               SELECT 1
               FROM event_deliveries item
               JOIN event_subscriptions sub ON sub.subscription_id = item.subscription_id
               WHERE sub.status = 'active'
                 AND item.status IN ('pending', 'coalescing', 'delivering')
             )",
            [],
            |row| row.get(0),
        )?;
        Ok(exists)
    }

    /// Call only when taking over the single dispatcher or when its current drain has stopped.
    pub fn recover_interrupted_event_deliveries(&mut self, now_ms: i64) -> StoreResult<usize> {
        let timestamp = iso_time(now_ms)?;
        self.transaction(|store| Ok(store.conn.execute(
            "UPDATE event_deliveries SET status='pending',updated_at=? WHERE status='delivering'", [timestamp],
        )?))
    }

    pub fn claim_ready_event_deliveries(
        &mut self,
        now_ms: i64,
        limit: i64,
    ) -> StoreResult<Vec<EventDeliveryClaim>> {
        let limit = in_range(limit, 1, MAX_CLAIM, "event delivery claim limit")?;
        let timestamp = iso_time(now_ms)?;
        self.transaction(|store| {
            let conn = &store.conn;
            expire_unbatched(conn, None, now_ms, &timestamp)?;
            let mut ready = conn.prepare_cached(
                "SELECT item.* FROM event_deliveries item JOIN event_subscriptions sub ON sub.subscription_id=item.subscription_id
                 WHERE sub.status='active' AND item.status IN ('pending','coalescing') AND item.next_retry_at<=?
                 AND (item.batch_key IS NULL OR NOT EXISTS (SELECT 1 FROM event_deliveries sibling
                    WHERE sibling.batch_key=item.batch_key AND sibling.status='delivering'))
                 ORDER BY item.next_retry_at,item.rowid LIMIT 1",
            )?;
            let mut claim = conn.prepare_cached(
                "UPDATE event_deliveries SET status='delivering',batch_key=?,expires_at=?,attempt_count=attempt_count+1,updated_at=?
                 WHERE delivery_uid=? AND status IN ('pending','coalescing') AND batch_key IS ? AND attempt_count=?",
            )?;
            let mut claimed = Vec::new();
            while (claimed.len() as i64) < limit {
                let Some(anchor) = ready.query_row([now_ms], delivery_row).optional()? else { break };
                let remain = limit - claimed.len() as i64;
                let group = delivery_group(conn, &anchor, remain)?;
                if !claimed.is_empty() && group.len() as i64 > remain { break; }
                if group.is_empty() || group.iter().any(|item| !same_delivery_group(item, &anchor)) {
                    return Err(StoreError::Conflict("event_delivery_inconsistent"));
                }
                let expires_at = group.iter().filter_map(|item| item.details.expires_at).min();
                let key = anchor.batch_key.unwrap_or_else(|| event_id("event-batch-"));
                let subscription = required_event_subscription(conn, &anchor.details.subscription_id)?;
                for row in group {
                    let attempt = row.attempt_count.checked_add(1).ok_or(StoreError::Conflict("event_delivery_inconsistent"))?;
                    require_one(claim.execute(params![key, expires_at, timestamp, row.delivery_uid, row.batch_key, row.attempt_count])?,
                        "event_delivery_claim_stale")?;
                    let mut delivery = row.details;
                    let event = conn.query_row(
                        "SELECT * FROM event_records WHERE event_uid=? AND subscription_id=?",
                        params![delivery.event_uid, subscription.subscription_id], record_row,
                    ).optional()?.ok_or(StoreError::Conflict("event_delivery_inconsistent"))?;
                    delivery.status = EventDeliveryStatus::Delivering;
                    delivery.expires_at = expires_at;
                    delivery.updated_at.clone_from(&timestamp);
                    let lease = EventDeliveryLease { delivery_uid: row.delivery_uid, batch_key: key.clone(), attempt_count: attempt };
                    claimed.push(EventDeliveryClaim { lease, delivery, event, subscription: subscription.clone() });
                }
            }
            Ok(claimed)
        })
    }

    /// Settles only the currently claimed attempt; leases from before recovery or reclaim are ignored.
    pub fn mark_event_delivery_results(
        &mut self,
        result: EventDeliverySettlement,
        now_ms: i64,
    ) -> StoreResult<Vec<EventDeliveryResult>> {
        if result.leases.len() as i64 > MAX_CLAIM {
            return Err(StoreError::Invalid("event delivery result batch size"));
        }
        let timestamp = iso_time(now_ms)?;
        let message_id = result
            .core_message_id
            .as_deref()
            .map(|value| short_text(value, 256, "core_message_id"))
            .transpose()?;
        let next_retry = result
            .next_retry_at
            .map(|value| in_range(value, 0, MAX_SAFE_INTEGER, "next_retry_at"))
            .transpose()?;
        self.transaction(|store| {
            let conn = &store.conn;
            let mut select = conn.prepare_cached(
                "SELECT * FROM event_deliveries WHERE delivery_uid=? AND batch_key=? AND attempt_count=? AND status='delivering'",
            )?;
            let mut update = conn.prepare_cached(
                "UPDATE event_deliveries SET status=?,core_message_id=coalesce(?,core_message_id),next_retry_at=?,last_error=?,updated_at=?
                 WHERE delivery_uid=? AND batch_key=? AND attempt_count=? AND status='delivering'",
            )?;
            let mut updated = Vec::new();
            let mut touched_subs: HashSet<String> = HashSet::new();
            for lease in result.leases {
                let Some(row) = select.query_row(params![lease.delivery_uid, lease.batch_key, lease.attempt_count], delivery_row).optional()? else { continue };
                let data = row.details;
                if matches!((message_id, data.core_message_id.as_deref()), (Some(new), Some(old)) if new != old) {
                    return Err(StoreError::Conflict("event_delivery_inconsistent"));
                }
                let expired = data.expires_at.is_some_and(|deadline| deadline <= now_ms || result.outcome == EventDeliveryOutcome::Expired);
                let can_wait = data.expires_at.is_none() && data.delivery_policy == EventDeliveryPolicy::WhenIdle;
                let status = if result.outcome == EventDeliveryOutcome::Accepted {
                    EventDeliveryStatus::Accepted
                } else if expired {
                    EventDeliveryStatus::Expired
                } else if result.outcome == EventDeliveryOutcome::Failed && (result.permanent || !can_wait) {
                    EventDeliveryStatus::Failed
                } else {
                    EventDeliveryStatus::Pending
                };
                let (next, reason) = match status {
                    EventDeliveryStatus::Accepted => (data.next_retry_at, None),
                    EventDeliveryStatus::Expired => (data.next_retry_at, Some("expired")),
                    _ => {
                        let delay = (1000_i64 << row.attempt_count.saturating_sub(1).clamp(0, 5)).min(30_000);
                        let next = if status == EventDeliveryStatus::Pending { (now_ms + delay).max(next_retry.unwrap_or(0)) } else { data.next_retry_at };
                        let fallback = if result.outcome == EventDeliveryOutcome::Busy { "delivery_busy" } else { "delivery_failed" };
                        (next, Some(safe_event_error(result.error.as_deref(), fallback)))
                    }
                };
                require_one(update.execute(params![status, message_id, next, reason, timestamp,
                    lease.delivery_uid, lease.batch_key, lease.attempt_count])?, "event_delivery_claim_stale")?;
                if matches!(status, EventDeliveryStatus::Accepted | EventDeliveryStatus::Failed | EventDeliveryStatus::Expired) {
                    touched_subs.insert(data.subscription_id.clone());
                }
                updated.push(EventDeliveryResult {
                    delivery_uid: row.delivery_uid, status, next_retry_at: next,
                    core_message_id: message_id.map(str::to_owned).or(data.core_message_id),
                });
            }
            // Auto-finalize one-shot / `max_triggers`-capped subscriptions ONLY after ALL queued
            // deliveries (across all targets, including busy/unknown retries) reach terminal states.
            for sub_id in touched_subs {
                if let Some(sub) = select_event_subscription(conn, &sub_id)? {
                    if sub.status == EventSubscriptionStatus::Active
                        && subscription_intake_exhausted(&sub)
                        && pending_count(conn, &sub_id)? == 0
                    {
                        let merged = with_match_state_flag(
                            None,
                            &sub.match_state,
                            &[
                                ("intake_exhausted", json!(true)),
                                ("auto_completed", json!(true)),
                                ("auto_completed_at", json!(timestamp)),
                            ],
                        );
                        let ms_json = encode(&merged, MAX_JSON_BYTES, "match_state")?;
                        let _ = conn.execute(
                            "UPDATE event_subscriptions SET status='paused',match_state_json=?,next_poll_at=?,updated_at=?,revision=revision+1
                             WHERE subscription_id=? AND status='active'",
                            params![ms_json, INTAKE_EXHAUSTED_NEXT_POLL_MS, timestamp, sub_id],
                        )?;
                    }
                }
            }
            Ok(updated)
        })
    }
}

fn same_delivery_group(row: &DeliveryRow, anchor: &DeliveryRow) -> bool {
    row.details.subscription_id == anchor.details.subscription_id
        && row.details.target_key == anchor.details.target_key
        && row.details.enqueued_principal_id == anchor.details.enqueued_principal_id
        && row.details.delivery_policy == anchor.details.delivery_policy
        && row.details.when_idle_mode == anchor.details.when_idle_mode
        && row.details.expires_at.is_none() == anchor.details.expires_at.is_none()
        && row.batch_key == anchor.batch_key
}

fn delivery_group(
    conn: &Connection,
    anchor: &DeliveryRow,
    remain: i64,
) -> StoreResult<Vec<DeliveryRow>> {
    if let Some(batch) = &anchor.batch_key {
        let mut statement = conn.prepare_cached(
            "SELECT * FROM event_deliveries WHERE batch_key=? AND status IN ('pending','coalescing') ORDER BY rowid",
        )?;
        return rows(&mut statement, [batch], delivery_row);
    }
    let data = &anchor.details;
    let cutoff = iso_time(data.next_retry_at)?;
    let batch_limit = remain.min(MAX_NEW_BATCH);
    // Partition unbatched rows by `_enqueued_principal_id` BEFORE `ORDER BY rowid LIMIT ?` so
    // same-window, same-target deliveries enqueued under different principals coalesce into
    // separate authoritative batches without tripping `same_delivery_group` or starving later rows.
    let anchor_idle_mode = data
        .when_idle_mode
        .as_deref()
        .unwrap_or("together");
    match &data.enqueued_principal_id {
        None => {
            let mut statement = conn.prepare_cached(
                "SELECT * FROM event_deliveries WHERE subscription_id=? AND target_key=? AND delivery_policy=?
                  AND COALESCE(json_extract(target_json, '$._cc_idle_mode_v1'), 'together') = ?
                  AND batch_key IS NULL AND status IN ('pending','coalescing') AND window_ms=? AND created_at<=?
                  AND ((? IS NULL AND expires_at IS NULL) OR (? IS NOT NULL AND expires_at IS NOT NULL))
                  AND json_type(target_json, '$._enqueued_principal_id') IS NULL
                  ORDER BY rowid LIMIT ?",
            )?;
            rows(
                &mut statement,
                params![
                    data.subscription_id,
                    data.target_key,
                    data.delivery_policy,
                    anchor_idle_mode,
                    data.window_ms,
                    cutoff,
                    data.expires_at,
                    data.expires_at,
                    batch_limit
                ],
                delivery_row,
            )
        }
        Some(None) => {
            let mut statement = conn.prepare_cached(
                "SELECT * FROM event_deliveries WHERE subscription_id=? AND target_key=? AND delivery_policy=?
                  AND COALESCE(json_extract(target_json, '$._cc_idle_mode_v1'), 'together') = ?
                  AND batch_key IS NULL AND status IN ('pending','coalescing') AND window_ms=? AND created_at<=?
                  AND ((? IS NULL AND expires_at IS NULL) OR (? IS NOT NULL AND expires_at IS NOT NULL))
                  AND json_type(target_json, '$._enqueued_principal_id') IS NOT NULL
                  AND json_type(target_json, '$._enqueued_principal_id') != 'text'
                  ORDER BY rowid LIMIT ?",
            )?;
            rows(
                &mut statement,
                params![
                    data.subscription_id,
                    data.target_key,
                    data.delivery_policy,
                    anchor_idle_mode,
                    data.window_ms,
                    cutoff,
                    data.expires_at,
                    data.expires_at,
                    batch_limit
                ],
                delivery_row,
            )
        }
        Some(Some(pid)) => {
            let mut statement = conn.prepare_cached(
                "SELECT * FROM event_deliveries WHERE subscription_id=? AND target_key=? AND delivery_policy=?
                  AND COALESCE(json_extract(target_json, '$._cc_idle_mode_v1'), 'together') = ?
                  AND batch_key IS NULL AND status IN ('pending','coalescing') AND window_ms=? AND created_at<=?
                  AND ((? IS NULL AND expires_at IS NULL) OR (? IS NOT NULL AND expires_at IS NOT NULL))
                  AND json_type(target_json, '$._enqueued_principal_id') = 'text'
                  AND json_extract(target_json, '$._enqueued_principal_id') = ?
                  ORDER BY rowid LIMIT ?",
            )?;
            rows(
                &mut statement,
                params![
                    data.subscription_id,
                    data.target_key,
                    data.delivery_policy,
                    anchor_idle_mode,
                    data.window_ms,
                    cutoff,
                    data.expires_at,
                    data.expires_at,
                    pid,
                    batch_limit
                ],
                delivery_row,
            )
        }
    }
}
