use super::clients::{Client, GRANT_TYPES, checked_url, client, ingress_urls, selected_ingress};
use super::{
    AccessFailure, Failure, Fields, Outcome, account, equal_secret, get_record, opaque_secret,
    put_record, scope_list,
};
use crate::platform::{open_secret, seal};
use crate::{App, Tx, ident, sha, token, uid};
use anyhow::{Result, bail, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use url::form_urlencoded::Serializer;

const APPROVAL_LIFETIME_MS: u64 = 10 * 60_000;
const CODE_LIFETIME_MS: u64 = 2 * 60_000;
const CODE_REPLAY_WINDOW_MS: u64 = 2 * 60_000;
const CODE_EXPIRY_PREFIX: &str = "oauth:code_expiry:";
const ACCESS_LIFETIME_MS: u64 = 2 * 60 * 60_000;
const REFRESH_LIFETIME_MS: u64 = 30 * 24 * 60 * 60_000;
pub(super) const REFRESH_RACE_WINDOW_MS: u64 = 15_000;
const GRANT_LIFETIME_MS: u64 = 90 * 24 * 60 * 60_000;
const APPROVAL_PURPOSE: &str = "superswarm-oauth-approval-v1";
pub(super) const APPROVAL_FORM_LIMIT: usize = 16_384;

#[derive(Deserialize, Serialize)]
pub(super) struct ApprovalCode {
    pub(super) principal_id: String,
    pub(super) scopes: Vec<String>,
    pub(super) expires_at: u64,
}

#[derive(Deserialize, Serialize)]
struct Authorization {
    client_id: String,
    redirect_uri: String,
    code_challenge: String,
    principal_hint: Option<String>,
    state: Option<String>,
    scopes: Option<Vec<String>>,
    resource: String,
}

#[derive(Deserialize, Serialize)]
struct PendingApproval {
    purpose: String,
    request: Authorization,
    expires_at: u64,
}

pub(super) struct ApprovalPage {
    pub(super) approval_id: String,
    pub(super) client_name: String,
    pub(super) redirect_origin: String,
    pub(super) scopes: Option<Vec<String>>,
}

#[derive(Deserialize, Serialize)]
struct Code {
    principal_id: String,
    client_id: String,
    scopes: Vec<String>,
    resource: String,
    redirect_uri: String,
    code_challenge: String,
    expires_at: u64,
    grant_id: Option<String>,
}

#[derive(Deserialize, Serialize)]
struct Grant {
    principal_id: String,
    client_id: String,
    scopes: Vec<String>,
    resource: String,
    current_refresh_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    previous_refresh_hash: Option<String>,
    expires_at: u64,
    revoked_at: Option<u64>,
}

#[derive(Deserialize, Serialize)]
struct Refresh {
    grant_id: String,
    expires_at: u64,
    consumed_at: Option<u64>,
}

#[derive(Deserialize, Serialize)]
struct Access {
    grant_id: String,
    scopes: Vec<String>,
    expires_at: u64,
    revoked_at: Option<u64>,
}

fn field<'fields>(fields: &'fields Fields, name: &str) -> Option<&'fields str> {
    fields.get(name).map(String::as_str)
}

fn requested_scopes(fields: &Fields) -> Outcome<Option<Vec<String>>> {
    field(fields, "scope")
        .map(|scope| scope_list(scope.split(' ')).ok_or(Failure::InvalidScope))
        .transpose()
}

fn effective_scopes(
    requested: Option<Vec<String>>,
    permitted: Vec<String>,
) -> Outcome<Vec<String>> {
    let granted = match requested {
        Some(mut requested) => {
            requested.retain(|scope| permitted.contains(scope));
            requested
        }
        None => permitted,
    };
    if granted.is_empty() {
        return Err(Failure::InvalidScope);
    }
    Ok(granted)
}

fn valid_resource(fields: &Fields, bound_resource: &str) -> bool {
    field(fields, "resource").is_none_or(|resource| resource == bound_resource)
}

fn authorization(
    app: &App,
    tx: &Tx<'_>,
    fields: &Fields,
    host: Option<&str>,
) -> Result<Outcome<(Authorization, Client)>> {
    if field(fields, "response_type") != Some("code") {
        return Ok(Err(Failure::UnsupportedResponseType));
    }
    let Some(client_id) = field(fields, "client_id") else {
        return Ok(Err(Failure::InvalidRequest));
    };
    let Some(client) = client(tx, client_id)? else {
        return Ok(Err(Failure::InvalidRequest));
    };
    let Some(redirect_uri) = field(fields, "redirect_uri").filter(|uri| {
        client
            .redirect_uris
            .iter()
            .any(|registered| registered.as_str() == *uri)
    }) else {
        return Ok(Err(Failure::InvalidRedirectUri));
    };
    let Some(challenge) = field(fields, "code_challenge").filter(|value| opaque_secret(value))
    else {
        return Ok(Err(Failure::InvalidRequest));
    };
    if field(fields, "code_challenge_method") != Some("S256") {
        return Ok(Err(Failure::InvalidRequest));
    }
    let principal_hint = field(fields, "principal_id");
    let state = field(fields, "state");
    if principal_hint.is_some_and(|value| !ident(value))
        || state.is_some_and(|value| {
            value.is_empty() || value.len() > 2048 || value.chars().any(char::is_control)
        })
    {
        return Ok(Err(Failure::InvalidRequest));
    }
    let scopes = match requested_scopes(fields) {
        Ok(scopes) => scopes,
        Err(failure) => return Ok(Err(failure)),
    };
    if let (Some(scopes), Some(registered)) = (&scopes, &client.scopes) {
        if scopes.iter().any(|scope| !registered.contains(scope)) {
            return Ok(Err(Failure::InvalidScope));
        }
    }
    let ingress = ingress_urls(app, tx)?;
    let resource = match field(fields, "resource") {
        Some(resource) if ingress.iter().any(|base| format!("{base}/mcp") == resource) => {
            resource.to_owned()
        }
        Some(_) => return Ok(Err(Failure::InvalidTarget)),
        None => format!("{}/mcp", selected_ingress(&ingress, host)?),
    };
    Ok(Ok((
        Authorization {
            client_id: client_id.to_owned(),
            redirect_uri: redirect_uri.to_owned(),
            code_challenge: challenge.to_owned(),
            principal_hint: principal_hint.map(ToOwned::to_owned),
            state: state.map(ToOwned::to_owned),
            scopes,
            resource,
        },
        client,
    )))
}

pub(super) fn prepare(
    app: &App,
    tx: &Tx<'_>,
    fields: &Fields,
    host: Option<&str>,
    timestamp: u64,
) -> Result<Outcome<ApprovalPage>> {
    if fields.contains_key("otp") || fields.contains_key("approval_id") {
        return Ok(Err(Failure::InvalidRequest));
    }
    let (request, client) = match authorization(app, tx, fields, host)? {
        Ok(request) => request,
        Err(failure) => return Ok(Err(failure)),
    };
    let Some(redirect) = checked_url(&request.redirect_uri) else {
        bail!("INVALID_CLIENT_RECORD");
    };
    let scopes = request.scopes.clone().or(client.scopes);
    let approval_id = seal(
        app,
        &serde_json::to_vec(&PendingApproval {
            purpose: APPROVAL_PURPOSE.to_owned(),
            request,
            expires_at: timestamp.saturating_add(APPROVAL_LIFETIME_MS),
        })?,
    )?;
    ensure!(
        approval_id.len() <= APPROVAL_FORM_LIMIT,
        "APPROVAL_FORM_TOO_LARGE"
    );
    let answer = ApprovalPage {
        approval_id,
        client_name: client.client_name,
        redirect_origin: redirect.origin().ascii_serialization(),
        scopes,
    };
    Ok(Ok(answer))
}

pub(super) fn approve(
    app: &App,
    tx: &mut Tx<'_>,
    fields: &Fields,
    host: Option<&str>,
    timestamp: u64,
) -> Result<Outcome<String>> {
    let Some(otp) = field(fields, "otp").filter(|value| opaque_secret(value)) else {
        return Ok(Err(Failure::AccessDenied));
    };
    let (request, client) = if let Some(approval_id) = field(fields, "approval_id") {
        if fields.len() != 2 || approval_id.len() > APPROVAL_FORM_LIMIT {
            return Ok(Err(Failure::InvalidRequest));
        }
        let Some(pending) = open_secret(app, approval_id)
            .ok()
            .and_then(|raw| serde_json::from_slice::<PendingApproval>(&raw).ok())
        else {
            return Ok(Err(Failure::AccessDenied));
        };
        if pending.purpose != APPROVAL_PURPOSE {
            return Ok(Err(Failure::AccessDenied));
        }
        if pending.expires_at <= timestamp {
            return Ok(Err(Failure::ApprovalPageExpired));
        }
        let Some(client) = client(tx, &pending.request.client_id)? else {
            return Ok(Err(Failure::InvalidRequest));
        };
        if !client.redirect_uris.contains(&pending.request.redirect_uri) {
            return Ok(Err(Failure::InvalidRedirectUri));
        }
        if !ingress_urls(app, tx)?
            .iter()
            .any(|base| format!("{base}/mcp") == pending.request.resource)
        {
            return Ok(Err(Failure::InvalidTarget));
        }
        (pending.request, client)
    } else {
        match authorization(app, tx, fields, host)? {
            Ok(approved) => approved,
            Err(failure) => return Ok(Err(failure)),
        }
    };
    let otp_key = format!("oauth:otp:{}", sha(otp));
    let Some(approval) = get_record::<ApprovalCode>(tx, &otp_key)? else {
        return Ok(Err(Failure::AccessDenied));
    };
    let wrong_principal = request
        .principal_hint
        .as_deref()
        .is_some_and(|hint| hint != approval.principal_id.as_str());
    if approval.expires_at <= timestamp {
        tx.del(&otp_key)?;
        return Ok(Err(if wrong_principal {
            Failure::AccessDenied
        } else {
            Failure::ApprovalCodeExpired
        }));
    }
    if wrong_principal {
        return Ok(Err(Failure::AccessDenied));
    }
    let Some((_account, mut permitted)) = account(tx, &approval.principal_id)? else {
        return Ok(Err(Failure::AccessDenied));
    };
    permitted.retain(|scope| {
        approval.scopes.contains(scope)
            && client
                .scopes
                .as_ref()
                .is_none_or(|registered| registered.contains(scope))
    });
    let scopes = match effective_scopes(request.scopes, permitted) {
        Ok(scopes) => scopes,
        Err(failure) => return Ok(Err(failure)),
    };
    let code = token();
    let mut query = Serializer::new(String::new());
    query.append_pair("code", &code);
    if let Some(state) = request.state {
        query.append_pair("state", &state);
    }
    let separator = match request.redirect_uri.split_once('?') {
        None => "?",
        Some((_, "")) => "",
        Some(_) => "&",
    };
    let location = format!("{}{separator}{}", request.redirect_uri, query.finish());
    purge_expired_codes(tx, timestamp)?;
    save_code(
        tx,
        &sha(&code),
        &Code {
            principal_id: approval.principal_id,
            client_id: request.client_id,
            scopes,
            resource: request.resource,
            redirect_uri: request.redirect_uri,
            code_challenge: request.code_challenge,
            expires_at: timestamp.saturating_add(CODE_LIFETIME_MS),
            grant_id: None,
        },
    )?;
    tx.del(&otp_key)?;
    Ok(Ok(location))
}

fn code_expiry_key(expires_at: u64, digest: &str) -> String {
    format!("{CODE_EXPIRY_PREFIX}{expires_at:020}:{digest}")
}

fn save_code(tx: &mut Tx<'_>, digest: &str, code: &Code) -> Result<()> {
    put_record(tx, &format!("oauth:code:{digest}"), code)?;
    tx.put(&code_expiry_key(code.expires_at, digest), &Value::Null)
}

fn purge_expired_codes(tx: &mut Tx<'_>, timestamp: u64) -> Result<()> {
    for (index, _) in tx.page(CODE_EXPIRY_PREFIX, CODE_EXPIRY_PREFIX, 32)? {
        let Some((expiry, digest)) = index
            .strip_prefix(CODE_EXPIRY_PREFIX)
            .and_then(|suffix| suffix.split_once(':'))
        else {
            bail!("INVALID_CODE_EXPIRY_INDEX");
        };
        let Ok(expiry) = expiry.parse::<u64>() else {
            bail!("INVALID_CODE_EXPIRY_INDEX");
        };
        if expiry > timestamp {
            break;
        }
        let key = format!("oauth:code:{digest}");
        if get_record::<Code>(tx, &key)?.is_some_and(|code| code.expires_at == expiry) {
            tx.del(&key)?;
        }
        tx.del(&index)?;
    }
    Ok(())
}

fn valid_verifier(verifier: &str, challenge: &str) -> bool {
    (43..=128).contains(&verifier.len())
        && verifier
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~'))
        && equal_secret(&URL_SAFE_NO_PAD.encode(Sha256::digest(verifier)), challenge)
}

pub(super) fn exchange(
    tx: &mut Tx<'_>,
    client: &Client,
    fields: &Fields,
    timestamp: u64,
) -> Result<Outcome<Value>> {
    purge_expired_codes(tx, timestamp)?;
    let Some(grant_type) = field(fields, "grant_type") else {
        return Ok(Err(Failure::InvalidRequest));
    };
    if !GRANT_TYPES.contains(&grant_type) {
        return Ok(Err(Failure::UnsupportedGrantType));
    }
    if !client
        .grant_types
        .iter()
        .any(|allowed| allowed == grant_type)
    {
        return Ok(Err(Failure::UnauthorizedClient));
    }
    if grant_type == "authorization_code" {
        exchange_code(tx, client, fields, timestamp)
    } else {
        refresh(tx, client, fields, timestamp)
    }
}

fn exchange_code(
    tx: &mut Tx<'_>,
    client: &Client,
    fields: &Fields,
    timestamp: u64,
) -> Result<Outcome<Value>> {
    let (Some(code), Some(redirect), Some(verifier)) = (
        field(fields, "code"),
        field(fields, "redirect_uri"),
        field(fields, "code_verifier"),
    ) else {
        return Ok(Err(Failure::InvalidRequest));
    };
    if !opaque_secret(code) {
        return Ok(Err(Failure::InvalidGrant));
    }
    let digest = sha(code);
    let Some(mut code) = get_record::<Code>(tx, &format!("oauth:code:{digest}"))? else {
        return Ok(Err(Failure::InvalidGrant));
    };
    if code.client_id != client.client_id
        || code.redirect_uri != redirect
        || code.expires_at <= timestamp
        || !valid_verifier(verifier, &code.code_challenge)
    {
        return Ok(Err(Failure::InvalidGrant));
    }
    if !valid_resource(fields, &code.resource) {
        return Ok(Err(Failure::InvalidTarget));
    }
    if let Some(grant_id) = &code.grant_id {
        revoke_grant(tx, grant_id, &client.client_id, timestamp)?;
        return Ok(Err(Failure::InvalidGrant));
    }
    let Some((_account, mut permitted)) = account(tx, &code.principal_id)? else {
        return Ok(Err(Failure::InvalidGrant));
    };
    permitted.retain(|scope| code.scopes.contains(scope));
    let requested = match requested_scopes(fields)
        .and_then(|requested| effective_scopes(requested, permitted))
    {
        Ok(requested) => requested,
        Err(failure) => return Ok(Err(failure)),
    };
    let with_refresh = client
        .grant_types
        .iter()
        .any(|kind| kind == "refresh_token");
    let lifetime = if with_refresh {
        GRANT_LIFETIME_MS
    } else {
        ACCESS_LIFETIME_MS
    };
    let mut grant = Grant {
        principal_id: code.principal_id.clone(),
        client_id: client.client_id.clone(),
        scopes: requested.clone(),
        resource: code.resource.clone(),
        current_refresh_hash: None,
        previous_refresh_hash: None,
        expires_at: timestamp.saturating_add(lifetime),
        revoked_at: None,
    };
    let grant_id = uid("grant_");
    let tokens = issue_tokens(
        tx,
        &grant_id,
        &mut grant,
        requested,
        timestamp,
        with_refresh,
    )?;
    tx.del(&code_expiry_key(code.expires_at, &digest))?;
    code.grant_id = Some(grant_id);
    code.expires_at = timestamp.saturating_add(CODE_REPLAY_WINDOW_MS);
    save_code(tx, &digest, &code)?;
    Ok(Ok(tokens))
}

fn refresh(
    tx: &mut Tx<'_>,
    client: &Client,
    fields: &Fields,
    timestamp: u64,
) -> Result<Outcome<Value>> {
    let Some(raw) = field(fields, "refresh_token") else {
        return Ok(Err(Failure::InvalidRequest));
    };
    if !opaque_secret(raw) {
        return Ok(Err(Failure::InvalidGrant));
    }
    let digest = sha(raw);
    let key = format!("oauth:refresh:{digest}");
    let Some(mut credential) = get_record::<Refresh>(tx, &key)? else {
        return Ok(Err(Failure::InvalidGrant));
    };
    let grant_key = format!("oauth:grant:{}", credential.grant_id);
    let Some(mut grant) = get_record::<Grant>(tx, &grant_key)? else {
        return Ok(Err(Failure::InvalidGrant));
    };
    if grant.client_id != client.client_id {
        return Ok(Err(Failure::InvalidGrant));
    }
    if grant.revoked_at.is_some() {
        return Ok(Err(Failure::RefreshRevoked));
    }
    if grant.expires_at <= timestamp {
        return Ok(Err(Failure::RefreshExpired));
    }
    if credential.consumed_at.is_some()
        || grant.current_refresh_hash.as_deref() != Some(digest.as_str())
    {
        if credential
            .consumed_at
            .and_then(|consumed_at| timestamp.checked_sub(consumed_at))
            .is_some_and(|age| age < REFRESH_RACE_WINDOW_MS)
            && grant
                .current_refresh_hash
                .as_deref()
                .is_some_and(|current| current != digest.as_str())
            && grant.previous_refresh_hash.as_deref() == Some(digest.as_str())
            && valid_resource(fields, &grant.resource)
            && grant_requested_scopes(fields, &grant).is_ok()
        {
            return Ok(Err(Failure::RefreshRace));
        }
        grant.revoked_at = Some(timestamp);
        put_record(tx, &grant_key, &grant)?;
        return Ok(Err(Failure::RefreshReplay));
    }
    if credential.expires_at <= timestamp {
        return Ok(Err(Failure::RefreshExpired));
    }
    let scopes = match refresh_scopes(tx, &grant, fields)? {
        Ok(scopes) => scopes,
        Err(failure) => return Ok(Err(failure)),
    };
    credential.consumed_at = Some(timestamp);
    put_record(tx, &key, &credential)?;
    grant.previous_refresh_hash = Some(digest);
    Ok(Ok(issue_tokens(
        tx,
        &credential.grant_id,
        &mut grant,
        scopes,
        timestamp,
        true,
    )?))
}

fn grant_requested_scopes(fields: &Fields, grant: &Grant) -> Outcome<Option<Vec<String>>> {
    let requested = requested_scopes(fields)?;
    if requested
        .as_ref()
        .is_some_and(|names| names.iter().any(|name| !grant.scopes.contains(name)))
    {
        return Err(Failure::InvalidScope);
    }
    Ok(requested)
}

fn refresh_scopes(tx: &Tx<'_>, grant: &Grant, fields: &Fields) -> Result<Outcome<Vec<String>>> {
    if !valid_resource(fields, &grant.resource) {
        return Ok(Err(Failure::InvalidTarget));
    }
    let Some((_account, mut permitted)) = account(tx, &grant.principal_id)? else {
        return Ok(Err(Failure::InvalidGrant));
    };
    permitted.retain(|scope| grant.scopes.contains(scope));
    Ok(grant_requested_scopes(fields, grant)
        .and_then(|requested| effective_scopes(requested, permitted)))
}

fn issue_tokens(
    tx: &mut Tx<'_>,
    grant_id: &str,
    grant: &mut Grant,
    scopes: Vec<String>,
    timestamp: u64,
    with_refresh: bool,
) -> Result<Value> {
    let access_token = token();
    let expires_at = timestamp
        .saturating_add(ACCESS_LIFETIME_MS)
        .min(grant.expires_at);
    let mut output = json!({
        "access_token": access_token,
        "token_type": "Bearer",
        "expires_in": (expires_at - timestamp) / 1000,
        "scope": scopes.join(" "),
    });
    put_record(
        tx,
        &format!("oauth:access:{}", sha(&access_token)),
        &Access {
            grant_id: grant_id.to_owned(),
            scopes,
            expires_at,
            revoked_at: None,
        },
    )?;
    if with_refresh {
        let refresh_token = token();
        let digest = sha(&refresh_token);
        put_record(
            tx,
            &format!("oauth:refresh:{digest}"),
            &Refresh {
                grant_id: grant_id.to_owned(),
                expires_at: timestamp
                    .saturating_add(REFRESH_LIFETIME_MS)
                    .min(grant.expires_at),
                consumed_at: None,
            },
        )?;
        grant.current_refresh_hash = Some(digest);
        output["refresh_token"] = json!(refresh_token);
    }
    put_record(tx, &format!("oauth:grant:{grant_id}"), grant)?;
    Ok(output)
}

pub(super) fn access_identity(
    tx: &Tx<'_>,
    digest: &str,
    timestamp: u64,
) -> Result<Option<(String, Vec<String>)>> {
    let Some(access) = get_record::<Access>(tx, &format!("oauth:access:{digest}"))? else {
        return Ok(None);
    };
    ensure!(access.revoked_at.is_none(), AccessFailure::AccessRevoked);
    ensure!(access.expires_at > timestamp, AccessFailure::AccessExpired);
    let Some(grant) = get_record::<Grant>(tx, &format!("oauth:grant:{}", access.grant_id))? else {
        bail!(AccessFailure::GrantUnavailable);
    };
    ensure!(grant.revoked_at.is_none(), AccessFailure::GrantRevoked);
    ensure!(grant.expires_at > timestamp, AccessFailure::GrantExpired);
    let mut scopes = access.scopes;
    scopes.retain(|scope| grant.scopes.contains(scope));
    Ok(Some((grant.principal_id, scopes)))
}

fn revoke_grant(tx: &mut Tx<'_>, grant_id: &str, client_id: &str, timestamp: u64) -> Result<()> {
    let key = format!("oauth:grant:{grant_id}");
    if let Some(mut grant) = get_record::<Grant>(tx, &key)? {
        if grant.client_id == client_id && grant.revoked_at.is_none() {
            grant.revoked_at = Some(timestamp);
            put_record(tx, &key, &grant)?;
        }
    }
    Ok(())
}

pub(super) fn revoke(
    tx: &mut Tx<'_>,
    client: &Client,
    fields: &Fields,
    timestamp: u64,
) -> Result<Outcome<()>> {
    let Some(raw) = field(fields, "token").filter(|value| !value.is_empty()) else {
        return Ok(Err(Failure::InvalidRequest));
    };
    if !opaque_secret(raw) {
        return Ok(Ok(()));
    }
    let digest = sha(raw);
    if let Some(refresh) = get_record::<Refresh>(tx, &format!("oauth:refresh:{digest}"))? {
        revoke_grant(tx, &refresh.grant_id, &client.client_id, timestamp)?;
    } else {
        let key = format!("oauth:access:{digest}");
        if let Some(mut access) = get_record::<Access>(tx, &key)? {
            let grant = get_record::<Grant>(tx, &format!("oauth:grant:{}", access.grant_id))?;
            if grant.is_some_and(|grant| grant.client_id == client.client_id)
                && access.revoked_at.is_none()
            {
                access.revoked_at = Some(timestamp);
                put_record(tx, &key, &access)?;
            }
        }
    }
    Ok(Ok(()))
}
