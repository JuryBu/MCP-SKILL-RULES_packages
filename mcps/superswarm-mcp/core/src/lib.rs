use anyhow::{Result, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::time::{SystemTime, UNIX_EPOCH};

mod archive;
pub mod auth;
pub mod events;
pub mod gateway;
mod gemini;
mod ledger;
mod lifecycle;
pub mod local;
pub mod notice;
pub mod platform;
pub mod rpc;
pub mod runner;
mod sampling;
pub mod workspace;

pub use ledger::{App, Tx};

pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub fn uid(prefix: &str) -> String {
    format!("{prefix}{}", hex::encode(rand::random::<[u8; 16]>()))
}

pub fn sha(data: impl AsRef<[u8]>) -> String {
    hex::encode(Sha256::digest(data.as_ref()))
}

pub fn token() -> String {
    URL_SAFE_NO_PAD.encode(rand::random::<[u8; 32]>())
}

pub fn ident(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 96
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

pub fn text<'a>(value: &'a Value, key: &str) -> Result<&'a str> {
    let field = value.get(key).and_then(Value::as_str).unwrap_or_default();
    ensure!(!field.trim().is_empty(), "INVALID_ARGUMENT {key}");
    Ok(field)
}

pub fn phase(task: &Value) -> &str {
    task["internal_phase"].as_str().unwrap_or_default()
}

pub fn active(task: &Value) -> bool {
    matches!(
        phase(task),
        "queued"
            | "lease_reserved"
            | "send_permitted_unclaimed"
            | "claimed_by_model"
            | "unknown_needs_reconcile"
    )
}

#[cfg(test)]
pub fn test_app() -> Result<(tempfile::TempDir, App)> {
    let dir = tempfile::tempdir()?;
    let app = App::open(
        dir.path(),
        serde_json::json!({"logical_ingress_urls":["https://gateway.example.com"]}),
    )?;
    Ok((dir, app))
}
