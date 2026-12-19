use crate::auth::{AccessFailure, TokenFailure};
use axum::{extract::Request, http::StatusCode, middleware::Next, response::Response};
use serde_json::{Value, json};
use std::{
    io::Write,
    sync::{
        LazyLock,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::sync::{Mutex, MutexGuard};

const PER_MINUTE: u32 = 60;
const PER_DAY: u32 = 4096;
const MINUTES_PER_DAY: u64 = 24 * 60;
static STARTED: LazyLock<Instant> = LazyLock::new(Instant::now);
static AUDIT: LazyLock<Audit> = LazyLock::new(Audit::default);

#[derive(Default)]
struct Budget {
    minute: u64,
    written: u32,
    daily: u32,
    needs_newline: bool,
}

impl Budget {
    fn take(&mut self, minute: u64) -> bool {
        if minute > self.minute {
            if minute / MINUTES_PER_DAY != self.minute / MINUTES_PER_DAY {
                self.daily = 0;
            }
            self.minute = minute;
            self.written = 0;
        }
        if self.written >= PER_MINUTE || self.daily >= PER_DAY {
            return false;
        }
        self.written += 1;
        self.daily += 1;
        true
    }
}

#[derive(Default)]
struct Audit {
    writer: Mutex<Budget>,
    suppressed: AtomicU64,
}

impl Audit {
    fn admit(&self, minute: u64) -> Option<(MutexGuard<'_, Budget>, u64)> {
        if let Ok(mut writer) = self.writer.try_lock()
            && writer.take(minute)
        {
            return Some((writer, self.suppressed.swap(0, Ordering::Relaxed)));
        }
        self.suppress(1);
        None
    }

    fn suppress(&self, amount: u64) {
        let _ = self
            .suppressed
            .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |count| {
                Some(count.saturating_add(amount))
            });
    }

    fn write(&self, writer: &mut Budget, mut output: impl Write, record: &Value, suppressed: u64) {
        let prefix = if writer.needs_newline { "\n" } else { "" };
        let line = format!("{prefix}superswarm_auth {record}\n");
        writer.needs_newline = output.write_all(line.as_bytes()).is_err();
        if writer.needs_newline {
            self.suppress(suppressed.saturating_add(1));
        }
    }
}

struct Failure {
    path: &'static str,
    status: u16,
    reason: &'static str,
    error: Option<&'static str>,
}

impl Failure {
    fn record(self, time_ms: u64, suppressed: u64) -> Value {
        let mut entry = json!({
            "time_ms": time_ms, "path": self.path, "status": self.status,
            "reason": self.reason, "error": self.error
        });
        if suppressed > 0 {
            entry["suppressed"] = json!(suppressed);
        }
        entry
    }
}

enum Endpoint {
    Mcp,
    Token,
}

impl Endpoint {
    fn from_path(path: &str) -> Option<Self> {
        match path {
            "/oauth/token" => Some(Self::Token),
            "/mcp" => Some(Self::Mcp),
            path if path.starts_with("/mcp/") => Some(Self::Mcp),
            _ => None,
        }
    }

    fn failure(&self, response: &Response) -> Option<Failure> {
        let status = response.status();
        let (path, reason, error) = match self {
            Self::Mcp if status == StatusCode::UNAUTHORIZED => (
                "/mcp",
                response
                    .extensions()
                    .get::<AccessFailure>()
                    .copied()
                    .map_or("request_rejected", AccessFailure::label),
                None,
            ),
            Self::Token if status.is_client_error() || status.is_server_error() => {
                let failure = response.extensions().get::<TokenFailure>();
                (
                    "/oauth/token",
                    failure.map_or("request_rejected", |failure| failure.reason),
                    failure.map(|failure| failure.error),
                )
            }
            _ => return None,
        };
        Some(Failure {
            path,
            status: status.as_u16(),
            reason,
            error,
        })
    }
}

pub(super) async fn observe(request: Request, next: Next) -> Response {
    let endpoint = Endpoint::from_path(request.uri().path());
    let response = next.run(request).await;
    if let Some(failure) = endpoint.and_then(|endpoint| endpoint.failure(&response))
        && let Some((writer, suppressed)) = AUDIT.admit(STARTED.elapsed().as_secs() / 60)
    {
        let record = failure.record(crate::now(), suppressed);
        let job = tokio::task::spawn_blocking(move || {
            let mut writer = writer;
            AUDIT.write(&mut writer, std::io::stderr().lock(), &record, suppressed);
            drop(writer);
        });
        let _ = tokio::time::timeout(Duration::from_millis(50), job).await;
    }
    response
}

#[cfg(test)]
mod tests {
    use super::{Audit, Endpoint, MINUTES_PER_DAY, PER_DAY, PER_MINUTE, StatusCode};
    use crate::{auth, sha, test_app};
    use anyhow::{Context, Result};
    use axum::{
        Extension,
        body::{Body, to_bytes},
        extract::State,
        http::{Request, header},
        response::IntoResponse,
    };
    use serde_json::{Value, json};
    use tower::ServiceExt;

    #[test]
    fn shared_budget_carries_suppressed_once_and_never_rolls_back() -> Result<()> {
        let audit = Audit::default();
        for _ in 0..PER_MINUTE {
            assert_eq!(audit.admit(0).context("first minute")?.1, 0);
        }
        for _ in 0..17 {
            assert!(audit.admit(0).is_none());
        }
        let skipped = audit.admit(1).context("next minute")?.1;
        let response = StatusCode::TOO_MANY_REQUESTS.into_response();
        let entry = Endpoint::Token
            .failure(&response)
            .context("429")?
            .record(61_123, skipped);
        assert_eq!(
            entry,
            json!({
                "path":"/oauth/token","status":429,"reason":"request_rejected",
                "error":null,"time_ms":61_123,"suppressed":17
            })
        );
        for _ in 1..PER_MINUTE {
            assert_eq!(audit.admit(1).context("second minute")?.1, 0);
        }
        assert!(audit.admit(0).is_none());
        assert!(audit.admit(1).is_none());
        assert_eq!(audit.admit(2).context("no double count")?.1, 2);
        Ok(())
    }

    #[test]
    fn slow_writer_never_queues_another_job_even_across_windows() -> Result<()> {
        let audit = Audit::default();
        let (writer, skipped) = audit.admit(0).context("initial writer")?;
        assert_eq!(skipped, 0);
        std::thread::scope(|scope| {
            for _ in 0..4 {
                scope.spawn(|| {
                    for _ in 0..250 {
                        assert!(audit.admit(1).is_none());
                    }
                });
            }
        });
        drop(writer);
        assert_eq!(audit.admit(1).context("resumed writer")?.1, 1_000);
        assert_eq!(audit.admit(1).context("later writer")?.1, 0);
        Ok(())
    }

    #[test]
    fn failed_output_keeps_its_budget_cost_and_restores_only_the_count() -> Result<()> {
        let audit = Audit::default();
        audit.suppress(7);
        let (mut writer, skipped) = audit.admit(0).context("first writer")?;
        assert_eq!(skipped, 7);
        assert!(audit.admit(0).is_none());
        let mut partial = [0; 4];
        audit.write(
            &mut writer,
            &mut partial[..],
            &json!({"suppressed":skipped}),
            skipped,
        );
        assert_eq!(&partial, b"supe");
        drop(writer);
        let (mut writer, recovered) = audit.admit(0).context("second writer")?;
        assert_eq!(recovered, 9);
        assert_eq!((writer.written, writer.daily), (2, 2));
        let mut output = Vec::new();
        audit.write(
            &mut writer,
            &mut output,
            &json!({"suppressed":recovered}),
            recovered,
        );
        assert_eq!(output, b"\nsuperswarm_auth {\"suppressed\":9}\n");
        assert!(!writer.needs_newline);
        drop(writer);
        assert_eq!(audit.admit(0).context("third writer")?.1, 0);
        Ok(())
    }

    #[test]
    fn daily_budget_bounds_many_minute_windows_and_resets_once() -> Result<()> {
        let audit = Audit::default();
        for index in 0..PER_DAY {
            let minute = u64::from(index / PER_MINUTE);
            assert_eq!(audit.admit(minute).context("within day")?.1, 0);
        }
        assert!(audit.admit(MINUTES_PER_DAY - 2).is_none());
        assert!(audit.admit(MINUTES_PER_DAY - 1).is_none());
        assert_eq!(audit.admit(MINUTES_PER_DAY).context("new day")?.1, 2);
        assert_eq!(audit.admit(MINUTES_PER_DAY).context("same day")?.1, 0);
        Ok(())
    }

    #[tokio::test]
    async fn mcp_401_uses_static_reasons_for_headers_paths_and_expired_access() -> Result<()> {
        let (_directory, app) = test_app()?;
        let expired_token = "private-expired-access";
        app.write(|tx| {
            tx.put(
                &format!("oauth:access:{}", sha(expired_token)),
                &json!({"grant_id": "private-grant", "scopes": ["read"], "expires_at": 1, "revoked_at": null}),
            )
        })?;
        let cases = [
            ("/mcp?private-query=secret", None, "missing_credential"),
            ("/mcp", Some("Basic private-header"), "invalid_credential"),
            ("/mcp/private-path-token", None, "unknown_credential"),
            (
                "/mcp",
                Some("Bearer private-expired-access"),
                "access_expired",
            ),
        ];
        for (uri, authorization, reason) in cases {
            let mut request = Request::post(uri);
            if let Some(authorization) = authorization {
                request = request.header(header::AUTHORIZATION, authorization);
            }
            let request = request.body(Body::from("private-request-body"))?;
            let endpoint = Endpoint::from_path(request.uri().path()).context("audit endpoint")?;
            let response = super::super::mcp(
                State(app.clone()),
                Extension(super::super::Limits {
                    counters: Default::default(),
                    per_minute: 1,
                }),
                request,
            )
            .await;
            assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
            assert!(response.headers().contains_key(header::WWW_AUTHENTICATE));
            assert_eq!(
                endpoint
                    .failure(&response)
                    .map(|failure| failure.record(100, 0)),
                Some(
                    json!({"time_ms":100,"path":"/mcp", "status":401, "reason":reason, "error":null})
                )
            );
        }
        Ok(())
    }

    #[tokio::test]
    async fn token_audit_uses_only_static_reasons_and_wire_error_codes() -> Result<()> {
        let (_directory, app) = test_app()?;
        let service = auth::router().with_state(app);
        let request = Request::post("/oauth/token?private-query=secret")
            .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
            .body(Body::from(
                "grant_type=refresh_token&client_id=private-client&client_secret=private-secret&refresh_token=private-refresh",
            ))?;
        let response = service.oneshot(request).await?;
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(
            Endpoint::Token
                .failure(&response)
                .map(|failure| failure.record(101, 0)),
            Some(
                json!({"time_ms":101,"path":"/oauth/token", "status":401, "reason":"invalid_client", "error":"invalid_client"})
            )
        );
        let body: Value = serde_json::from_slice(&to_bytes(response.into_body(), 4096).await?)?;
        assert_eq!(body["error"], "invalid_client");
        assert!(!body.to_string().contains("private-"));
        let rejected = StatusCode::PAYLOAD_TOO_LARGE.into_response();
        assert_eq!(
            Endpoint::Token
                .failure(&rejected)
                .map(|failure| failure.record(102, 0)),
            Some(
                json!({"time_ms":102,"path":"/oauth/token", "status":413, "reason":"request_rejected", "error":null})
            )
        );
        assert!(
            Endpoint::Token
                .failure(&StatusCode::OK.into_response())
                .is_none()
        );
        assert!(Endpoint::Mcp.failure(&rejected).is_none());
        assert!(Endpoint::from_path("/oauth/revoke").is_none());
        Ok(())
    }
}
