use crate::{App, Tx, ident, now, sha, token};
use anyhow::{Result, bail, ensure};
use axum::Router;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use subtle::ConstantTimeEq;

mod clients;
mod grants;
mod rate;
mod web;

pub(crate) use rate::RateLimiter;

#[cfg(test)]
mod tests;

const SCOPES: [&str; 3] = ["read", "work", "subscribe"];
const DEFAULT_OTP_TTL_SECONDS: u64 = 1_800;
pub(crate) const OTP_TTL_SECONDS_RANGE: std::ops::RangeInclusive<u64> = 60..=3_600;
pub(crate) const INVALID_OTP_TTL: &str = "INVALID_ARGUMENT ttl_seconds 须为 60 至 3600 秒的整数";

pub fn router() -> Router<App> {
    web::router()
}

#[derive(Clone, Copy, Debug)]
pub(crate) enum AccessFailure {
    MissingCredential,
    InvalidCredential,
    UnknownCredential,
    AccessExpired,
    AccessRevoked,
    GrantExpired,
    GrantRevoked,
    GrantUnavailable,
    AccountUnavailable,
    InternalError,
}

impl AccessFailure {
    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::MissingCredential => "missing_credential",
            Self::InvalidCredential => "invalid_credential",
            Self::UnknownCredential => "unknown_credential",
            Self::AccessExpired => "access_expired",
            Self::AccessRevoked => "access_revoked",
            Self::GrantExpired => "grant_expired",
            Self::GrantRevoked => "grant_revoked",
            Self::GrantUnavailable => "grant_unavailable",
            Self::AccountUnavailable => "account_unavailable",
            Self::InternalError => "internal_error",
        }
    }
}

impl std::fmt::Display for AccessFailure {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("UNAUTHORIZED")
    }
}

impl std::error::Error for AccessFailure {}

#[derive(Clone, Copy)]
pub(crate) struct TokenFailure {
    pub(crate) reason: &'static str,
    pub(crate) error: &'static str,
}

pub fn authenticate(app: &App, raw: &str) -> Result<Value> {
    ensure!(
        !raw.is_empty() && raw.len() <= 4096 && raw.bytes().all(|byte| byte.is_ascii_graphic()),
        AccessFailure::InvalidCredential
    );
    let digest = sha(raw);
    app.read(|tx| {
        let timestamp = now();
        if let Some((principal, scopes)) = grants::access_identity(tx, &digest, timestamp)? {
            return authorized_account(tx, &principal, Some(&scopes));
        }
        let Some(credential) = tx.get(&format!("static:{digest}"))? else {
            bail!(AccessFailure::UnknownCredential);
        };
        ensure!(
            credential
                .get("enabled")
                .is_none_or(|field| field.as_bool() == Some(true))
                && credential.get("revoked_at").is_none_or(Value::is_null),
            AccessFailure::AccessRevoked
        );
        ensure!(
            credential
                .get("expires_at")
                .is_none_or(|field| field.as_u64().is_some_and(|expiry| expiry > timestamp)),
            AccessFailure::AccessExpired
        );
        let Some(principal) = credential["principal_id"].as_str() else {
            bail!(AccessFailure::AccountUnavailable);
        };
        let restriction = credential.get("scopes").map(json_scopes).transpose()?;
        authorized_account(tx, principal, restriction.as_deref())
    })
}

pub fn issue_otp(tx: &mut Tx<'_>, principal_id: &str, ttl_seconds: Option<u64>) -> Result<Value> {
    let ttl_seconds = ttl_seconds.unwrap_or(DEFAULT_OTP_TTL_SECONDS);
    ensure!(
        OTP_TTL_SECONDS_RANGE.contains(&ttl_seconds),
        "{INVALID_OTP_TTL}"
    );
    ensure!(ident(principal_id), "INVALID_PRINCIPAL_ID");
    let account = authorized_account(tx, principal_id, None)?;
    let otp = token();
    let expires_at = now().saturating_add(ttl_seconds * 1_000);
    put_record(
        tx,
        &format!("oauth:otp:{}", sha(&otp)),
        &grants::ApprovalCode {
            principal_id: principal_id.to_owned(),
            scopes: json_scopes(&account["scopes"])?,
            expires_at,
        },
    )?;
    Ok(json!({"otp": otp, "expires_at": expires_at}))
}

fn account(tx: &Tx<'_>, principal_id: &str) -> Result<Option<(Value, Vec<String>)>> {
    if !ident(principal_id) {
        return Ok(None);
    }
    let Some(account) = tx.get(&format!("acct:{principal_id}"))? else {
        return Ok(None);
    };
    if account["enabled"].as_bool() != Some(true)
        || account["principal_id"].as_str() != Some(principal_id)
    {
        return Ok(None);
    }
    let scopes = json_scopes(&account["scopes"])?;
    Ok(Some((account, scopes)))
}

fn authorized_account(tx: &Tx<'_>, principal_id: &str, limit: Option<&[String]>) -> Result<Value> {
    let Some((mut account, mut scopes)) = account(tx, principal_id)? else {
        bail!(AccessFailure::AccountUnavailable);
    };
    if let Some(limit) = limit {
        scopes.retain(|scope| limit.contains(scope));
    }
    ensure!(!scopes.is_empty(), AccessFailure::AccountUnavailable);
    account["scopes"] = json!(scopes);
    Ok(account)
}

fn scope_list<'scope>(names: impl IntoIterator<Item = &'scope str>) -> Option<Vec<String>> {
    let mut scopes = Vec::new();
    for name in names {
        if !SCOPES.contains(&name) || scopes.iter().any(|scope| scope == name) {
            return None;
        }
        scopes.push(name.to_owned());
    }
    Some(scopes)
}

fn json_scopes(value: &Value) -> Result<Vec<String>> {
    let Some(names) = value.as_array() else {
        bail!("UNAUTHORIZED");
    };
    let Some(scopes) = scope_list(names.iter().map(|name| name.as_str().unwrap_or_default()))
    else {
        bail!("UNAUTHORIZED");
    };
    Ok(scopes)
}

fn equal_secret(left: &str, right: &str) -> bool {
    bool::from(left.as_bytes().ct_eq(right.as_bytes()))
}

fn opaque_secret(value: &str) -> bool {
    value.len() == 43
        && URL_SAFE_NO_PAD.decode(value).is_ok_and(|bytes| {
            bytes.len() == 32 && equal_secret(&URL_SAFE_NO_PAD.encode(bytes), value)
        })
}

fn get_record<Record: DeserializeOwned>(tx: &Tx<'_>, key: &str) -> Result<Option<Record>> {
    Ok(tx.get(key)?.map(serde_json::from_value).transpose()?)
}

fn put_record<Record: Serialize>(tx: &mut Tx<'_>, key: &str, value: &Record) -> Result<()> {
    tx.put(key, &serde_json::to_value(value)?)
}

type Outcome<Output> = std::result::Result<Output, Failure>;
type Fields = BTreeMap<String, String>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Failure {
    InvalidRequest,
    InvalidClientMetadata,
    InvalidRedirectUri,
    InvalidClient,
    InvalidScope,
    InvalidTarget,
    InvalidGrant,
    RefreshRace,
    RefreshReplay,
    RefreshExpired,
    RefreshRevoked,
    UnauthorizedClient,
    UnsupportedGrantType,
    UnsupportedResponseType,
    AccessDenied,
    ApprovalPageExpired,
    ApprovalCodeExpired,
    UnsupportedMediaType,
    RateLimited,
    ServerError,
}
