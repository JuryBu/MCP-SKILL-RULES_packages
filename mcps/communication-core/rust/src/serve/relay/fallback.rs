use std::{
    collections::{HashMap, HashSet, VecDeque},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex, MutexGuard, Weak,
    },
    time::Duration,
};

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::{sync::broadcast, task::JoinHandle, time::Instant};
use tokio_util::sync::CancellationToken;

use super::outbound_ledger::{OutboundLedger, RecordedSend, Route, SendKey};
use super::ring_store::SharedRelayRingStore;
use super::{
    RelayBackend, RelayDeliveryObservation, RelayError, RelayFuture, RelayInboundEvent,
    RelayPollKind, RelayResult, RelaySendRequest, RelaySendResult,
};

const MAX_QQ_SINGLE: u64 = 15 * 1024 * 1024;
const MAX_QQ_TOTAL: u64 = 16 * 1024 * 1024 - 256 * 1024;
const MAX_TRACKED_ROUTES: usize = 8192;
const MAX_ACTIVE_SENDS: usize = 128;
const MAX_SEEN: usize = 16_384;

#[derive(Debug, Clone)]
pub struct FallbackPolicy {
    pub cloud_cooldown: Duration,
    pub idle_frames: Duration,
    pub idle_bundles: Duration,
    pub degraded_frames: Duration,
    pub degraded_bundles: Duration,
    pub active_frames: Duration,
    pub active_bundles: Duration,
    pub active_window: Duration,
    pub error_backoff_base: Duration,
    pub error_backoff_max: Duration,
    pub idle_jitter: f64,
    pub degraded_jitter: f64,
    pub fallback_max_text_chars: usize,
    pub fallback_max_attachment_bytes: u64,
    pub fallback_max_total_bytes: u64,
    pub allowed_attachment_roots: Vec<PathBuf>,
    pub attachments_denied: bool,
}

impl Default for FallbackPolicy {
    fn default() -> Self {
        Self {
            cloud_cooldown: Duration::from_secs(5),
            idle_frames: Duration::from_secs(60),
            idle_bundles: Duration::from_secs(600),
            degraded_frames: Duration::from_secs(18),
            degraded_bundles: Duration::from_secs(45),
            active_frames: Duration::from_secs(8),
            active_bundles: Duration::from_secs(20),
            active_window: Duration::from_secs(60),
            error_backoff_base: Duration::from_secs(30),
            error_backoff_max: Duration::from_secs(300),
            idle_jitter: 0.20,
            degraded_jitter: 0.25,
            fallback_max_text_chars: 1800,
            fallback_max_attachment_bytes: MAX_QQ_SINGLE,
            fallback_max_total_bytes: MAX_QQ_TOTAL,
            allowed_attachment_roots: Vec::new(),
            attachments_denied: false,
        }
    }
}

type InboundKey = (String, String, String);

#[derive(Default)]
struct SendState {
    in_flight: HashSet<SendKey>,
    receipts: HashMap<SendKey, RecordedSend>,
    order: VecDeque<SendKey>,
}

#[derive(Default)]
struct InboundSeen {
    keys: HashSet<InboundKey>,
    order: VecDeque<InboundKey>,
}

struct PollState {
    next: Instant,
    active: bool,
    failures: u32,
}

struct Schedule {
    cooldown_until: Option<Instant>,
    activity_until: Option<Instant>,
    cloud_healthy: bool,
    frames: PollState,
    bundles: PollState,
}

impl Schedule {
    fn poll_state(&mut self, kind: RelayPollKind) -> &mut PollState {
        match kind {
            RelayPollKind::Frames => &mut self.frames,
            RelayPollKind::Bundles => &mut self.bundles,
        }
    }
}

#[derive(Default)]
struct Counters {
    primary_sent: AtomicU64,
    fallback_sent: AtomicU64,
    unknown_sent: AtomicU64,
    exhausted: AtomicU64,
    polls: AtomicU64,
    bundle_polls: AtomicU64,
    inbound_duplicates: AtomicU64,
    inbound_lagged: AtomicU64,
}

pub struct FallbackRelayTransport {
    primary: Arc<dyn RelayBackend>,
    fallback: Option<Arc<dyn RelayBackend>>,
    policy: FallbackPolicy,
    schedule: Mutex<Schedule>,
    outbound: Mutex<SendState>,
    ledger: Option<OutboundLedger>,
    seen: Mutex<InboundSeen>,
    inbound: broadcast::Sender<RelayInboundEvent>,
    inbound_tasks: Mutex<Vec<JoinHandle<()>>>,
    started: AtomicBool,
    closed: AtomicBool,
    shutdown: CancellationToken,
    stats: Counters,
}

impl FallbackRelayTransport {
    pub fn new(primary: Arc<dyn RelayBackend>, fallback: Option<Arc<dyn RelayBackend>>) -> Self {
        Self::build(primary, fallback, FallbackPolicy::default())
    }

    pub fn with_policy(
        primary: Arc<dyn RelayBackend>,
        fallback: Option<Arc<dyn RelayBackend>>,
        mut policy: FallbackPolicy,
    ) -> RelayResult<Self> {
        if [
            policy.cloud_cooldown,
            policy.idle_frames,
            policy.idle_bundles,
            policy.degraded_frames,
            policy.degraded_bundles,
            policy.active_frames,
            policy.active_bundles,
            policy.active_window,
            policy.error_backoff_base,
            policy.error_backoff_max,
        ]
        .iter()
        .any(|interval| *interval > Duration::from_secs(86_400))
            || [
                policy.degraded_frames,
                policy.degraded_bundles,
                policy.active_frames,
                policy.active_bundles,
                policy.active_window,
                policy.error_backoff_base,
            ]
            .iter()
            .any(Duration::is_zero)
            || policy.error_backoff_max < policy.error_backoff_base
            || !(0.0..=0.5).contains(&policy.idle_jitter)
            || !(0.0..=0.5).contains(&policy.degraded_jitter)
            || !(256..=1900).contains(&policy.fallback_max_text_chars)
            || !(1..=MAX_QQ_SINGLE).contains(&policy.fallback_max_attachment_bytes)
            || !(policy.fallback_max_attachment_bytes..=MAX_QQ_TOTAL)
                .contains(&policy.fallback_max_total_bytes)
        {
            return Err(RelayError::new(
                "relay_config_invalid",
                "invalid fallback policy",
            ));
        }
        for root in &mut policy.allowed_attachment_roots {
            let metadata = std::fs::symlink_metadata(&*root).map_err(|_| invalid_attachment())?;
            if !root.is_absolute() || !metadata.is_dir() || link_or_reparse(&metadata) {
                return Err(invalid_attachment());
            }
            *root = root.canonicalize().map_err(|_| invalid_attachment())?;
        }
        Ok(Self::build(primary, fallback, policy))
    }

    fn build(
        primary: Arc<dyn RelayBackend>,
        fallback: Option<Arc<dyn RelayBackend>>,
        policy: FallbackPolicy,
    ) -> Self {
        let now = Instant::now();
        let healthy = primary.healthy();
        let slot = |delay| PollState {
            next: if healthy {
                now + jitter(delay, policy.idle_jitter)
            } else {
                now
            },
            active: false,
            failures: 0,
        };
        let schedule = Schedule {
            cooldown_until: None,
            activity_until: None,
            cloud_healthy: healthy,
            frames: slot(policy.idle_frames),
            bundles: slot(policy.idle_bundles),
        };
        let (inbound, _) = broadcast::channel(128);
        let ledger = primary.receipt_store().map(OutboundLedger::new);
        Self {
            primary,
            fallback,
            policy,
            schedule: Mutex::new(schedule),
            outbound: Mutex::default(),
            ledger,
            seen: Mutex::default(),
            inbound,
            inbound_tasks: Mutex::default(),
            started: AtomicBool::new(false),
            closed: AtomicBool::new(false),
            shutdown: CancellationToken::new(),
            stats: Counters::default(),
        }
    }

    pub async fn send(
        &self,
        request: &RelaySendRequest,
        cancel: &CancellationToken,
    ) -> RelayResult<RelaySendResult> {
        self.send_inner(request, !request.attachments.is_empty(), None, cancel)
            .await
    }

    pub async fn send_bundle(
        &self,
        request: &RelaySendRequest,
        cancel: &CancellationToken,
    ) -> RelayResult<RelaySendResult> {
        self.send_inner(request, true, None, cancel).await
    }

    pub async fn send_for_route(
        &self,
        request: &RelaySendRequest,
        original_route: &super::RelayRouteIdentity,
        force_bundle: bool,
        cancel: &CancellationToken,
    ) -> RelayResult<RelaySendResult> {
        self.send_inner(
            request,
            force_bundle || !request.attachments.is_empty(),
            Some(original_route),
            cancel,
        )
        .await
    }

    async fn send_inner(
        &self,
        request: &RelaySendRequest,
        bundle: bool,
        expected_route: Option<&super::RelayRouteIdentity>,
        cancel: &CancellationToken,
    ) -> RelayResult<RelaySendResult> {
        self.check_open(cancel)?;
        validate_request(request)?;
        if let Some(expected) = expected_route {
            require_route(self.primary.as_ref(), &request.target_machine, expected)?;
        }
        let key = (request.target_machine.clone(), request.dedupe_key.clone());
        let digest = Sha256::digest(serde_json::to_vec(&(request, expected_route))?).into();
        let claim = {
            let mut state = lock(&self.outbound);
            if let Some(saved) = self.read_saved(&state, &key)? {
                if saved.digest != digest {
                    return Err(dedupe_conflict());
                }
                return saved.result.ok_or_else(unknown_receipt);
            }
            if state.in_flight.len() >= MAX_ACTIVE_SENDS || !state.in_flight.insert(key.clone()) {
                return Err(RelayError::new(
                    "relay_transport_busy",
                    "relay request is already active or capacity is full",
                )
                .before_send());
            }
            SendClaim {
                owner: self,
                key,
                digest,
                reservation: uuid::Uuid::new_v4().to_string(),
            }
        };
        let sizes = self.attachment_sizes(request).await?;

        let fallback_supports_request = self
            .fallback
            .as_ref()
            .is_some_and(|service| !bundle || service.bundles_enabled());

        if self.try_primary()
            || self.fallback.is_none()
            || (!fallback_supports_request && self.primary.healthy())
        {
            self.check_open(cancel)?;
            claim.save(Route::Primary, None)?;
            let result = self
                .attempt(self.primary.as_ref(), request, bundle, cancel)
                .await;
            match result {
                Ok(result) => {
                    self.stats.primary_sent.fetch_add(1, Ordering::Relaxed);
                    claim.save(Route::Primary, Some(result.clone()))?;
                    return Ok(result);
                }
                Err(error) => {
                    let definite = definite_pre_send(&error);
                    if definite {
                        claim.clear()?;
                    }
                    if local_error(&error)
                        || cancel.is_cancelled()
                        || self.closed.load(Ordering::Acquire)
                    {
                        return Err(if definite {
                            error.before_send()
                        } else {
                            error.unknown()
                        });
                    }
                    if fallback_supports_request || !self.primary.healthy() {
                        lock(&self.schedule).cooldown_until =
                            Some(Instant::now() + self.policy.cloud_cooldown);
                    }
                    let repeatable = !bundle && idempotent_op(&request.op);
                    if self.fallback.is_none() || (!definite && !repeatable) {
                        if definite {
                            return Err(error.before_send());
                        }
                        self.stats.unknown_sent.fetch_add(1, Ordering::Relaxed);
                        return Err(error.unknown());
                    }
                    if definite {
                        self.primary
                            .evict_unsent(&request.target_machine, &request.dedupe_key)
                            .await?;
                    }
                    return self
                        .send_fallback(
                            request,
                            bundle,
                            sizes,
                            &claim,
                            &error.code,
                            !definite,
                            expected_route,
                            cancel,
                        )
                        .await
                        .map_err(|error| if definite { error } else { error.unknown() });
                }
            }
        }
        self.send_fallback(
            request,
            bundle,
            sizes,
            &claim,
            "NO_ACTIVE_CLOUD_NODES",
            false,
            expected_route,
            cancel,
        )
        .await
    }

    async fn attempt(
        &self,
        service: &dyn RelayBackend,
        request: &RelaySendRequest,
        bundle: bool,
        cancel: &CancellationToken,
    ) -> RelayResult<RelaySendResult> {
        self.check_open(cancel)?;
        tokio::select! {
            biased;
            result = async { if bundle { service.send_bundle(request, cancel).await } else { service.send(request, cancel).await } } => result,
            _ = self.shutdown.cancelled() => Err(RelayError::new("transport_closed", "relay closed during dispatch").unknown()),
            _ = cancel.cancelled() => Err(RelayError::new("ABORT_ERR", "relay request cancelled during dispatch").unknown()),
        }
    }

    async fn send_fallback(
        &self,
        request: &RelaySendRequest,
        bundle: bool,
        sizes: (u64, u64),
        claim: &SendClaim<'_>,
        cloud_code: &str,
        primary_unknown: bool,
        expected_route: Option<&super::RelayRouteIdentity>,
        cancel: &CancellationToken,
    ) -> RelayResult<RelaySendResult> {
        self.check_open(cancel)?;
        if matches!(request.op.as_str(), "message_control" | "message_control_reply") {
            return Err(self.exhausted(
                RelayError::new(
                    "control_route_unavailable",
                    "cross-machine message_control requires cloud/LAN relay and cannot use QQ fallback",
                )
                .before_send(),
                cloud_code,
            ));
        }
        let service = self.fallback.as_ref().ok_or_else(|| {
            self.exhausted(
                RelayError::new("NO_FALLBACK_TRANSPORT", "QQ fallback is not configured")
                    .before_send(),
                cloud_code,
            )
        })?;
        if let Some(expected) = expected_route {
            require_route(service.as_ref(), &request.target_machine, expected)?;
        }
        if !bundle {
            if service.bundles_enabled()
                && !ack_op(&request.op)
                && oversized_frame(request, self.policy.fallback_max_text_chars)
            {
                let mut error = RelayError::new(
                    "relay_frame_too_large",
                    "QQ text budget exceeded; switch to a bundle",
                )
                .before_send();
                error.via_cloud_fallback = true;
                return Err(error);
            }
        } else if !service.bundles_enabled() {
            return Err(self.exhausted(
                RelayError::new(
                    "bundle_transport_unavailable",
                    format!("QQ fallback bundles are disabled (cloud relay error: {cloud_code})"),
                )
                .before_send(),
                cloud_code,
            ));
        } else if sizes.0 > self.policy.fallback_max_attachment_bytes
            || sizes.1 > self.policy.fallback_max_total_bytes
        {
            return Err(self.exhausted(
                RelayError::new(
                    "relay_bundle_too_large",
                    "attachment exceeds QQ fallback limit",
                )
                .before_send(),
                cloud_code,
            ));
        }
        lock(&self.schedule).activity_until = Some(Instant::now() + self.policy.active_window);
        claim.save(Route::Fallback, None)?;
        match self
            .attempt(service.as_ref(), request, bundle, cancel)
            .await
        {
            Ok(mut result) => {
                result.transport_mode = "qq_fallback".into();
                claim.save(Route::Fallback, Some(result.clone()))?;
                self.stats.fallback_sent.fetch_add(1, Ordering::Relaxed);
                Ok(result)
            }
            Err(error) => {
                let error = if definite_pre_send(&error) {
                    if primary_unknown {
                        claim.save(Route::Primary, None)?;
                    } else {
                        claim.clear()?;
                    }
                    error.before_send()
                } else {
                    error.unknown()
                };
                if error.code == "ABORT_ERR"
                    || error.code == "transport_closed"
                    || cancel.is_cancelled()
                {
                    return Err(error);
                }
                Err(self.exhausted(error, cloud_code))
            }
        }
    }

    fn exhausted(&self, mut error: RelayError, cloud_code: &str) -> RelayError {
        self.stats.exhausted.fetch_add(1, Ordering::Relaxed);
        error.cloud_fallback_exhausted = true;
        error.via_cloud_fallback = true;
        error.cloud_error_code = Some(cloud_code.into());
        error.fallback_error_code = Some(error.code.clone());
        error
    }

    async fn attachment_sizes(&self, request: &RelaySendRequest) -> RelayResult<(u64, u64)> {
        if !request.attachments.is_empty() && self.policy.attachments_denied {
            return Err(RelayError::new(
                "relay_attachment_path_not_allowed",
                "configured allowed attachment roots are unavailable; relay attachments are denied while text remains enabled",
            )
            .before_send());
        }
        let mut largest = 0;
        let mut total = 0_u64;
        for attached in &request.attachments {
            let path = &attached.file_path;
            let name = &attached.original_name;
            if !path.is_absolute()
                || path.components().any(|component| {
                    matches!(component,
                std::path::Component::Normal(part) if part.to_string_lossy().contains(':'))
                })
                || name.is_empty()
                || name.len() > 255
                || matches!(name.as_str(), "." | "..")
                || name
                    .chars()
                    .any(|character| character.is_control() || "/\\:".contains(character))
            {
                return Err(invalid_attachment());
            }
            let metadata = tokio::fs::symlink_metadata(path)
                .await
                .map_err(|_| {
                    RelayError::new(
                        "INVALID_ATTACHMENT",
                        "relay attachment file does not exist or cannot be read",
                    )
                    .before_send()
                })?;
            let real = tokio::fs::canonicalize(path)
                .await
                .map_err(|_| {
                    RelayError::new(
                        "INVALID_ATTACHMENT",
                        "relay attachment path cannot be canonicalized",
                    )
                    .before_send()
                })?;
            if link_or_reparse(&metadata) || !metadata.is_file() {
                return Err(RelayError::new(
                    "INVALID_ATTACHMENT",
                    "relay attachment must be a regular non-symlink file",
                )
                .before_send());
            }
            if crate::serve::engine::auth::is_remote_or_network_drive(&real) {
                return Err(RelayError::new(
                    "INVALID_ATTACHMENT",
                    "relay attachment cannot be on a network or UNC drive",
                )
                .before_send());
            }
            if crate::serve::engine::auth::is_sensitive_path(&real) {
                return Err(RelayError::new(
                    "INVALID_ATTACHMENT",
                    "relay attachment matches sensitive credential protection rules",
                )
                .before_send());
            }
            if !self.policy.allowed_attachment_roots.is_empty()
                && !self
                    .policy
                    .allowed_attachment_roots
                    .iter()
                    .any(|root| beneath(&real, root))
            {
                return Err(RelayError::new(
                    "INVALID_ATTACHMENT",
                    "relay attachment is outside configured allowed roots",
                )
                .before_send());
            }
            largest = largest.max(metadata.len());
            total = total
                .checked_add(metadata.len())
                .ok_or_else(invalid_attachment)?;
        }
        Ok((largest, total))
    }

    fn try_primary(&self) -> bool {
        let cooling = lock(&self.schedule).cooldown_until;
        cooling.is_none_or(|until| until <= Instant::now()) && self.primary.healthy()
    }

    fn check_open(&self, cancel: &CancellationToken) -> RelayResult<()> {
        if self.closed.load(Ordering::Acquire) {
            return Err(
                RelayError::new("transport_closed", "relay transport is closed").before_send(),
            );
        }
        if cancel.is_cancelled() {
            return Err(
                RelayError::new("ABORT_ERR", "relay request cancelled before dispatch")
                    .before_send(),
            );
        }
        Ok(())
    }

    fn read_saved(&self, state: &SendState, key: &SendKey) -> RelayResult<Option<RecordedSend>> {
        if let Some(ledger) = &self.ledger {
            ledger.read(key)
        } else {
            Ok(state.receipts.get(key).cloned())
        }
    }

    fn clear_saved(
        &self,
        state: &mut SendState,
        key: &SendKey,
        reservation: &str,
    ) -> RelayResult<bool> {
        if let Some(ledger) = &self.ledger {
            return ledger.clear_pending(key, reservation);
        }
        if let Some(stored) = state.receipts.get(key) {
            if stored.reservation != reservation || stored.result.is_some() {
                return Ok(false);
            }
            state.receipts.remove(key);
            state.order.retain(|stored| stored != key);
        }
        Ok(true)
    }

    pub async fn verify(
        &self,
        target_machine: &str,
        dedupe_key: &str,
        relay_id: Option<&str>,
        cancel: &CancellationToken,
    ) -> RelayResult<RelayDeliveryObservation> {
        self.check_open(cancel)?;
        let key = (target_machine.to_owned(), dedupe_key.to_owned());
        let (route, reservation) = {
            let state = lock(&self.outbound);
            if state.in_flight.contains(&key) {
                return Ok(RelayDeliveryObservation::Unknown);
            }
            match self.read_saved(&state, &key)? {
                Some(RecordedSend {
                    result: Some(result),
                    ..
                }) if relay_id.is_none_or(|id| id == result.relay_id) => {
                    return Ok(RelayDeliveryObservation::Accepted);
                }
                Some(saved) => (Some(saved.route), Some(saved.reservation)),
                None => (None, None),
            }
        };
        let services = match route {
            Some(Route::Fallback) => [self.fallback.as_deref(), Some(self.primary.as_ref())],
            _ => [Some(self.primary.as_ref()), self.fallback.as_deref()],
        };
        let mut all_unsent = true;
        for service in services.into_iter().flatten() {
            self.check_open(cancel)?;
            match service
                .verify(target_machine, dedupe_key, relay_id, cancel)
                .await
            {
                Ok(RelayDeliveryObservation::Accepted) => {
                    return Ok(RelayDeliveryObservation::Accepted)
                }
                Ok(RelayDeliveryObservation::KnownUnsent) => {}
                _ => all_unsent = false,
            }
        }
        if all_unsent {
            let mut state = lock(&self.outbound);
            if state.in_flight.contains(&key) {
                return Ok(RelayDeliveryObservation::Unknown);
            }
            if let Some(reservation) = reservation {
                if !self.clear_saved(&mut state, &key, &reservation)? {
                    return Ok(RelayDeliveryObservation::Unknown);
                }
            } else if self.read_saved(&state, &key)?.is_some() {
                return Ok(RelayDeliveryObservation::Unknown);
            }
            return Ok(RelayDeliveryObservation::KnownUnsent);
        }
        Ok(RelayDeliveryObservation::Unknown)
    }

    pub async fn poll(
        &self,
        kind: RelayPollKind,
        cancel: &CancellationToken,
    ) -> RelayResult<Vec<RelayInboundEvent>> {
        self.check_open(cancel)?;
        let healthy = self.try_primary();
        let primary = self.primary.poll(kind, cancel).await;
        let secondary = match (&self.fallback, self.claim_poll(kind, healthy)) {
            (Some(backend), Some(mut permit)) => {
                match kind {
                    RelayPollKind::Frames => &self.stats.polls,
                    RelayPollKind::Bundles => &self.stats.bundle_polls,
                }
                .fetch_add(1, Ordering::Relaxed);
                let answer = backend.poll(kind, cancel).await.map(|mut events| {
                    for event in &mut events {
                        event.transport_mode = "qq_fallback".into();
                    }
                    events
                });
                permit.finish(
                    answer.as_ref().is_ok_and(|events| !events.is_empty()),
                    answer.is_err(),
                );
                Some(answer)
            }
            _ => None,
        };
        match (primary, secondary) {
            (Ok(mut cloud), Some(Ok(mut qq))) => {
                cloud.append(&mut qq);
                let mut keys = HashSet::new();
                cloud.retain(|event| keys.insert(inbound_key(event)));
                Ok(cloud)
            }
            (Ok(events), _) | (Err(_), Some(Ok(events))) => Ok(events),
            (Err(_), Some(Err(error))) if !healthy => Err(error),
            (Err(error), _) => Err(error),
        }
    }

    fn claim_poll(&self, kind: RelayPollKind, healthy: bool) -> Option<PollPermit<'_>> {
        let fallback = self.fallback.as_ref()?;
        if kind == RelayPollKind::Bundles && !fallback.bundles_enabled() {
            return None;
        }
        let now = Instant::now();
        let mut schedule = lock(&self.schedule);
        if schedule.cloud_healthy && !healthy {
            for channel in [RelayPollKind::Frames, RelayPollKind::Bundles] {
                let slot = schedule.poll_state(channel);
                if slot.failures == 0 && !slot.active {
                    let next = select_degraded(&self.policy, channel);
                    slot.next = slot
                        .next
                        .min(now + jitter(next, self.policy.degraded_jitter));
                }
            }
        }
        schedule.cloud_healthy = healthy;
        let active = schedule.activity_until.is_some_and(|until| now < until);
        let (interval, ratio) = if active {
            (
                match kind {
                    RelayPollKind::Frames => self.policy.active_frames,
                    RelayPollKind::Bundles => self.policy.active_bundles,
                },
                self.policy.degraded_jitter,
            )
        } else if healthy {
            (
                match kind {
                    RelayPollKind::Frames => self.policy.idle_frames,
                    RelayPollKind::Bundles => self.policy.idle_bundles,
                },
                self.policy.idle_jitter,
            )
        } else {
            (
                select_degraded(&self.policy, kind),
                self.policy.degraded_jitter,
            )
        };
        let slot = schedule.poll_state(kind);
        if slot.active || interval.is_zero() || now < slot.next {
            return None;
        }
        slot.active = true;
        slot.next = now + jitter(interval, ratio);
        Some(PollPermit {
            owner: self,
            kind,
            finished: false,
        })
    }

    /// Explicitly starts the push fan-in. A pull consumer can instead use poll and its own cursor.
    pub fn start_inbound(self: &Arc<Self>) -> RelayResult<()> {
        self.check_open(&self.shutdown)?;
        let mut tasks = lock(&self.inbound_tasks);
        self.check_open(&self.shutdown)?;
        let runtime = tokio::runtime::Handle::try_current().map_err(|_| {
            RelayError::new(
                "relay_runtime_missing",
                "relay push requires an async runtime",
            )
        })?;
        if self.started.swap(true, Ordering::AcqRel) {
            return Ok(());
        }
        let sources = [
            (false, self.primary.subscribe()),
            (
                true,
                self.fallback
                    .as_ref()
                    .and_then(|service| service.subscribe()),
            ),
        ];
        for (from_fallback, source) in sources {
            if let Some(source) = source {
                tasks.push(runtime.spawn(forward_inbound(
                    Arc::downgrade(self),
                    self.shutdown.clone(),
                    source,
                    from_fallback,
                )));
            }
        }
        Ok(())
    }

    pub fn subscribe(&self) -> broadcast::Receiver<RelayInboundEvent> {
        self.inbound.subscribe()
    }

    pub async fn acknowledge(&self, event: &RelayInboundEvent) -> RelayResult<()> {
        if event.transport_mode == "qq_fallback" {
            if let Some(service) = &self.fallback {
                return service.acknowledge(event).await;
            }
        } else {
            return self.primary.acknowledge(event).await;
        }
        Ok(())
    }

    pub fn diagnostics(&self) -> Value {
        json!({
            "mode":if self.try_primary() { "cloud" } else if self.fallback.is_some() { "qq_fallback" } else { "unavailable" },
            "cloud":self.primary.diagnostics(),
            "fallback":self.fallback.as_ref().map(|service| service.diagnostics()),
            "cloud_sent":self.stats.primary_sent.load(Ordering::Relaxed),
            "fallback_sent":self.stats.fallback_sent.load(Ordering::Relaxed),
            "cloud_unknown":self.stats.unknown_sent.load(Ordering::Relaxed),
            "dual_channel_exhausted_errors":self.stats.exhausted.load(Ordering::Relaxed),
            "fallback_frames_polled":self.stats.polls.load(Ordering::Relaxed),
            "fallback_bundles_polled":self.stats.bundle_polls.load(Ordering::Relaxed),
            "inbound_duplicates":self.stats.inbound_duplicates.load(Ordering::Relaxed),
            "inbound_lagged":self.stats.inbound_lagged.load(Ordering::Relaxed),
            "closed":self.closed.load(Ordering::Relaxed),
        })
    }

    pub async fn close(&self) -> RelayResult<()> {
        if self.closed.swap(true, Ordering::AcqRel) {
            return Ok(());
        }
        self.shutdown.cancel();
        let tasks = std::mem::take(&mut *lock(&self.inbound_tasks));
        for task in tasks {
            let _ = task.await;
        }
        let (primary, fallback) = tokio::join!(self.primary.close(), async {
            match &self.fallback {
                Some(service) => service.close().await,
                None => Ok(()),
            }
        });
        primary.and(fallback)
    }
}

impl Drop for FallbackRelayTransport {
    fn drop(&mut self) {
        self.shutdown.cancel();
    }
}

impl RelayBackend for FallbackRelayTransport {
    fn send<'call>(
        &'call self,
        request: &'call RelaySendRequest,
        cancel: &'call CancellationToken,
    ) -> RelayFuture<'call, RelaySendResult> {
        Box::pin(FallbackRelayTransport::send(self, request, cancel))
    }

    fn send_bundle<'call>(
        &'call self,
        request: &'call RelaySendRequest,
        cancel: &'call CancellationToken,
    ) -> RelayFuture<'call, RelaySendResult> {
        Box::pin(FallbackRelayTransport::send_bundle(self, request, cancel))
    }

    fn send_for_route<'call>(
        &'call self,
        request: &'call RelaySendRequest,
        original: &'call super::RelayRouteIdentity,
        force_bundle: bool,
        cancel: &'call CancellationToken,
    ) -> RelayFuture<'call, RelaySendResult> {
        Box::pin(FallbackRelayTransport::send_for_route(
            self,
            request,
            original,
            force_bundle,
            cancel,
        ))
    }

    fn verify<'call>(
        &'call self,
        target: &'call str,
        dedupe: &'call str,
        relay_id: Option<&'call str>,
        cancel: &'call CancellationToken,
    ) -> RelayFuture<'call, RelayDeliveryObservation> {
        Box::pin(FallbackRelayTransport::verify(
            self, target, dedupe, relay_id, cancel,
        ))
    }

    fn poll<'call>(
        &'call self,
        kind: RelayPollKind,
        cancel: &'call CancellationToken,
    ) -> RelayFuture<'call, Vec<RelayInboundEvent>> {
        Box::pin(FallbackRelayTransport::poll(self, kind, cancel))
    }

    fn subscribe(&self) -> Option<broadcast::Receiver<RelayInboundEvent>> {
        Some(FallbackRelayTransport::subscribe(self))
    }
    fn acknowledge<'call>(&'call self, event: &'call RelayInboundEvent) -> RelayFuture<'call, ()> {
        Box::pin(FallbackRelayTransport::acknowledge(self, event))
    }
    fn configured_route(&self, target_machine: &str) -> Option<super::RelayRouteIdentity> {
        self.primary.configured_route(target_machine)
    }
    fn receipt_store(&self) -> Option<SharedRelayRingStore> {
        self.ledger.as_ref().map(OutboundLedger::ring)
    }
    fn healthy(&self) -> bool {
        !self.closed.load(Ordering::Acquire)
            && (self.try_primary()
                || self
                    .fallback
                    .as_ref()
                    .is_some_and(|service| service.healthy()))
    }
    fn diagnostics(&self) -> Value {
        FallbackRelayTransport::diagnostics(self)
    }
    fn close(&self) -> RelayFuture<'_, ()> {
        Box::pin(FallbackRelayTransport::close(self))
    }
}

struct SendClaim<'transport> {
    owner: &'transport FallbackRelayTransport,
    key: SendKey,
    digest: [u8; 32],
    reservation: String,
}

impl SendClaim<'_> {
    fn save(&self, route: Route, result: Option<RelaySendResult>) -> RelayResult<()> {
        let record = RecordedSend {
            route,
            digest: self.digest,
            result,
            reservation: self.reservation.clone(),
        };
        if let Some(ledger) = &self.owner.ledger {
            return ledger.write(&self.key, &record);
        }
        let mut state = lock(&self.owner.outbound);
        if !state.receipts.contains_key(&self.key) {
            if state.order.len() >= MAX_TRACKED_ROUTES {
                if let Some(old) = state.order.pop_front() {
                    state.receipts.remove(&old);
                }
            }
            state.order.push_back(self.key.clone());
        }
        state.receipts.insert(self.key.clone(), record);
        Ok(())
    }

    fn clear(&self) -> RelayResult<()> {
        let mut state = lock(&self.owner.outbound);
        if !self
            .owner
            .clear_saved(&mut state, &self.key, &self.reservation)?
        {
            return Err(unknown_receipt());
        }
        Ok(())
    }
}

impl Drop for SendClaim<'_> {
    fn drop(&mut self) {
        lock(&self.owner.outbound).in_flight.remove(&self.key);
    }
}

struct PollPermit<'transport> {
    owner: &'transport FallbackRelayTransport,
    kind: RelayPollKind,
    finished: bool,
}

impl PollPermit<'_> {
    fn finish(&mut self, found: bool, failed: bool) {
        let now = Instant::now();
        let mut schedule = lock(&self.owner.schedule);
        if found {
            schedule.activity_until = Some(now + self.owner.policy.active_window);
        }
        let slot = schedule.poll_state(self.kind);
        if failed {
            slot.failures = slot.failures.saturating_add(1);
            let pause = self
                .owner
                .policy
                .error_backoff_base
                .saturating_mul(1 << (slot.failures - 1).min(12))
                .min(self.owner.policy.error_backoff_max);
            slot.next = slot
                .next
                .max(now + jitter(pause, self.owner.policy.degraded_jitter));
        } else {
            slot.failures = 0;
        }
        slot.active = false;
        self.finished = true;
    }
}

impl Drop for PollPermit<'_> {
    fn drop(&mut self) {
        if !self.finished {
            lock(&self.owner.schedule).poll_state(self.kind).active = false;
        }
    }
}

async fn forward_inbound(
    relay: Weak<FallbackRelayTransport>,
    stop: CancellationToken,
    mut source: broadcast::Receiver<RelayInboundEvent>,
    from_fallback: bool,
) {
    loop {
        let pending =
            tokio::select! { _ = stop.cancelled() => return, answer = source.recv() => answer };
        let Some(relay) = relay.upgrade() else { return };
        match pending {
            Ok(mut event) => {
                if from_fallback {
                    event.transport_mode = "qq_fallback".into();
                }
                let key = inbound_key(&event);
                let send = {
                    let mut seen = lock(&relay.seen);
                    if !seen.keys.insert(key.clone()) {
                        false
                    } else {
                        if seen.order.len() >= MAX_SEEN {
                            if let Some(old) = seen.order.pop_front() {
                                seen.keys.remove(&old);
                            }
                        }
                        seen.order.push_back(key);
                        true
                    }
                };
                if send {
                    let _ = relay.inbound.send(event);
                } else {
                    relay
                        .stats
                        .inbound_duplicates
                        .fetch_add(1, Ordering::Relaxed);
                }
            }
            Err(broadcast::error::RecvError::Lagged(count)) => {
                relay
                    .stats
                    .inbound_lagged
                    .fetch_add(count, Ordering::Relaxed);
            }
            Err(broadcast::error::RecvError::Closed) => return,
        }
    }
}

fn inbound_key(event: &RelayInboundEvent) -> InboundKey {
    let key = if event.op == "processing_ack" {
        event
            .frame
            .pointer("/meta/origin_relay_id")
            .and_then(Value::as_str)
            .filter(|v| !v.is_empty())
            .map(|id| {
                format!(
                    "{id}:{}:{}",
                    event
                        .frame
                        .pointer("/meta/ack_seq")
                        .and_then(Value::as_i64)
                        .unwrap_or(0),
                    event
                        .frame
                        .pointer("/meta/local_message_id")
                        .and_then(Value::as_str)
                        .unwrap_or_default(),
                )
            })
            .unwrap_or_else(|| event.relay_id.clone())
    } else {
        event.relay_id.clone()
    };
    (event.from_machine.clone(), event.op.clone(), key)
}

fn lock<Inner>(mutex: &Mutex<Inner>) -> MutexGuard<'_, Inner> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn jitter(duration: Duration, ratio: f64) -> Duration {
    if ratio == 0.0 {
        duration
    } else {
        duration.mul_f64(1.0 + (rand::random::<f64>() * 2.0 - 1.0) * ratio)
    }
}

fn select_degraded(policy: &FallbackPolicy, kind: RelayPollKind) -> Duration {
    match kind {
        RelayPollKind::Frames => policy.degraded_frames,
        RelayPollKind::Bundles => policy.degraded_bundles,
    }
}

fn definite_pre_send(error: &RelayError) -> bool {
    error.known_unsent()
        || (error.request_sent.is_none()
            && !error.outcome_unknown
            && matches!(
                error.code.as_str(),
                "NO_ACTIVE_CLOUD_NODES"
                    | "POOL_CLOSED"
                    | "NOT_AUTHENTICATED"
                    | "NODE_DRAINING"
                    | "CERT_PIN_MISMATCH"
                    | "CERT_PIN_MISSING"
                    | "CONNECT_TIMEOUT"
            ))
}

fn local_error(error: &RelayError) -> bool {
    (error.known_unsent()
        && matches!(
            error.code.as_str(),
            "relay_transport_busy" | "relay_rate_limited"
        ))
        || matches!(
            error.code.as_str(),
            "relay_route_not_found"
                | "INVALID_ATTACHMENT"
                | "ABORT_ERR"
                | "AbortError"
                | "CANCELLED"
                | "ACCESS_PIN_INVALID"
                | "ACCESS_PIN_REQUIRED"
                | "ACCESS_TOKEN_INVALID"
                | "ACCESS_DENIED"
                | "FORBIDDEN"
                | "BUNDLE_CONFIG_INVALID"
                | "BUNDLE_READ_FAILED"
                | "BUNDLE_SIZE_MISMATCH"
                | "BUNDLE_HASH_MISMATCH"
                | "BUNDLE_TOO_LARGE"
                | "BUNDLE_CONFLICT"
                | "BUNDLE_ACCESS_DENIED"
                | "BUNDLE_WRITE_FAILED"
                | "BUNDLE_DEST_EXISTS"
                | "transport_closed"
                | "relay_frame_too_large"
                | "relay_bundle_too_large"
                | "relay_attachment_modified"
                | "relay_invalid_request"
                | "relay_config_invalid"
                | "relay_dedupe_conflict"
                | "relay_route_changed"
                | "ENVELOPE_INVALID"
                | "TOMBSTONED"
                | "E2E_REQUIRED"
        )
        || error.code.starts_with("E2E_")
}

fn require_route(
    service: &dyn RelayBackend,
    target: &str,
    expected: &super::RelayRouteIdentity,
) -> RelayResult<()> {
    if service.configured_route(target).as_ref() != Some(expected) {
        Err(RelayError::new(
            "relay_route_changed",
            "the original relay route is not available",
        )
        .before_send())
    } else {
        Ok(())
    }
}

fn ack_op(op: &str) -> bool {
    matches!(op, "delivery_ack" | "processing_ack")
}

fn idempotent_op(op: &str) -> bool {
    ack_op(op)
        || matches!(
            op,
            "status_query"
                | "status_reply"
                | "list_query"
                | "list_reply"
                | "directory_query"
                | "directory_reply"
                | "snapshot_query"
                | "snapshot_reply"
        )
}

fn oversized_frame(request: &RelaySendRequest, limit: usize) -> bool {
    let addresses = request
        .recipients
        .iter()
        .map(|item| {
            item.as_str().map(str::to_owned).unwrap_or_else(|| {
                format!(
                    "{}/{}/{}",
                    item["host"].as_str().unwrap_or_default(),
                    item["surface"].as_str().unwrap_or_default(),
                    item["conversation_id"].as_str().unwrap_or_default()
                )
            })
        })
        .collect::<Vec<_>>()
        .join(", ");
    let meta = if request.meta.is_object() {
        request.meta.to_string()
    } else {
        "{}".into()
    };
    let reply = request
        .in_reply_to
        .as_deref()
        .filter(|id| !id.is_empty())
        .map(|id| format!("in_reply_to: {id}\n"))
        .unwrap_or_default();
    let mut text = format!(
        "[COMM_RELAY_V1]\nrelay_id: rly_00000000-0000-0000-0000-000000000000\nop: {}\nfrom_machine: development\nto_machine: {}\nsource: {}\nrecipients: {addresses}\n{reply}body_sha256: {}\nmeta: {meta}\n---\n",
        request.op, request.target_machine, request.source, "0".repeat(64),
    );
    if !request.body.is_empty() {
        for line in request
            .body
            .replace("\r\n", "\n")
            .replace('\r', "\n")
            .split('\n')
        {
            text.push('|');
            if !line.is_empty() {
                text.push(' ');
                text.push_str(line);
            }
            text.push('\n');
        }
    }
    text.push_str("[END_COMM_RELAY_V1]");
    super::super::channels::relay_envelope::cq_encoded_length(&text) > limit
}

fn validate_request(request: &RelaySendRequest) -> RelayResult<()> {
    let bounded = |value: &str, max| {
        !value.trim().is_empty() && value.len() <= max && !value.chars().any(char::is_control)
    };
    if request.attachments.len() > super::MAX_RELAY_ATTACHMENTS {
        return Err(RelayError::new(
            "relay_invalid_request",
            format!(
                "relay attachment count {} exceeds limit ({})",
                request.attachments.len(),
                super::MAX_RELAY_ATTACHMENTS
            ),
        )
        .before_send());
    }
    if request.recipients.len() > 16 {
        return Err(RelayError::new(
            "relay_invalid_request",
            format!(
                "relay recipient count {} exceeds limit (16)",
                request.recipients.len()
            ),
        )
        .before_send());
    }
    if request.body.len() > 256 * 1024 {
        return Err(RelayError::new(
            "relay_invalid_request",
            format!(
                "relay body ({} bytes) exceeds 256 KiB limit",
                request.body.len()
            ),
        )
        .before_send());
    }
    if !bounded(&request.target_machine, 128)
        || !bounded(&request.op, 64)
        || !bounded(&request.dedupe_key, 512)
        || !bounded(&request.source, 2048)
        || !(request.meta.is_null() || request.meta.is_object())
    {
        return Err(RelayError::new(
            "relay_invalid_request",
            "relay request metadata or routing field is malformed",
        )
        .before_send());
    }
    Ok(())
}

fn invalid_attachment() -> RelayError {
    RelayError::new(
        "INVALID_ATTACHMENT",
        "relay attachment is not an authorized regular file",
    )
    .before_send()
}

fn unknown_receipt() -> RelayError {
    RelayError::new(
        "relay_outcome_unknown",
        "check the original relay receipt without resending",
    )
    .unknown()
}

fn dedupe_conflict() -> RelayError {
    RelayError::new(
        "relay_dedupe_conflict",
        "relay key already belongs to a different request",
    )
    .before_send()
}

fn beneath(path: &Path, root: &Path) -> bool {
    path != root && path.starts_with(root)
}

fn link_or_reparse(metadata: &std::fs::Metadata) -> bool {
    if metadata.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    false
}
