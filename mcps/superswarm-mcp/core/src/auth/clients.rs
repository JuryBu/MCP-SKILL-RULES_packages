use super::{Failure, Fields, Outcome, SCOPES, equal_secret, get_record, put_record, scope_list};
use crate::{App, Tx, ident, sha, token, uid};
use anyhow::{Result, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use url::Url;

pub(super) const CLIENT_METHODS: [&str; 3] = ["none", "client_secret_basic", "client_secret_post"];
pub(super) const GRANT_TYPES: [&str; 2] = ["authorization_code", "refresh_token"];

#[derive(Clone, Copy, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum ClientMethod {
    None,
    ClientSecretBasic,
    ClientSecretPost,
}

#[derive(Deserialize, Serialize)]
pub(super) struct Client {
    pub(super) client_id: String,
    pub(super) client_name: String,
    pub(super) redirect_uris: Vec<String>,
    pub(super) grant_types: Vec<String>,
    pub(super) scopes: Option<Vec<String>>,
    method: ClientMethod,
    secret_hash: Option<String>,
    created_at: u64,
}

#[derive(Deserialize)]
struct Registration {
    redirect_uris: Vec<String>,
    client_name: Option<String>,
    grant_types: Option<Vec<String>>,
    response_types: Option<Vec<String>>,
    token_endpoint_auth_method: Option<ClientMethod>,
    scope: Option<String>,
}

pub(super) fn register(tx: &mut Tx<'_>, bytes: &[u8], timestamp: u64) -> Result<Outcome<Value>> {
    let Ok(input) = serde_json::from_slice::<Registration>(bytes) else {
        return Ok(Err(Failure::InvalidClientMetadata));
    };
    if input
        .response_types
        .as_ref()
        .is_some_and(|types| types.len() != 1 || types[0] != "code")
    {
        return Ok(Err(Failure::InvalidClientMetadata));
    }
    let grant_types = input
        .grant_types
        .unwrap_or_else(|| GRANT_TYPES.into_iter().map(str::to_owned).collect());
    if !grant_types.iter().any(|kind| kind == "authorization_code")
        || grant_types.iter().enumerate().any(|(index, kind)| {
            !GRANT_TYPES.contains(&kind.as_str()) || grant_types[..index].contains(kind)
        })
    {
        return Ok(Err(Failure::InvalidClientMetadata));
    }
    let client_name = input
        .client_name
        .unwrap_or_else(|| "OAuth 客户端".to_owned());
    if client_name.trim().is_empty()
        || client_name.len() > 256
        || client_name.chars().any(char::is_control)
    {
        return Ok(Err(Failure::InvalidClientMetadata));
    }
    if input.redirect_uris.is_empty()
        || input.redirect_uris.len() > 16
        || input.redirect_uris.iter().enumerate().any(|(index, uri)| {
            input.redirect_uris[..index].contains(uri)
                || checked_url(uri).is_none_or(|url| {
                    url.query_pairs().any(|(name, _value)| {
                        matches!(
                            name.as_ref(),
                            "code" | "state" | "error" | "error_description" | "error_uri"
                        )
                    })
                })
        })
    {
        return Ok(Err(Failure::InvalidRedirectUri));
    }
    let scopes = if let Some(scope) = input.scope {
        let Some(scopes) = scope_list(scope.split(' ')) else {
            return Ok(Err(Failure::InvalidScope));
        };
        Some(scopes)
    } else {
        None
    };
    let method = input
        .token_endpoint_auth_method
        .unwrap_or(ClientMethod::ClientSecretBasic);
    let secret = (method != ClientMethod::None).then(token);
    let client = Client {
        client_id: uid("oauth_"),
        client_name,
        redirect_uris: input.redirect_uris,
        grant_types,
        scopes,
        method,
        secret_hash: secret.as_deref().map(sha),
        created_at: timestamp,
    };
    put_record(tx, &format!("oauth:client:{}", client.client_id), &client)?;
    let mut response = json!({
        "client_id": client.client_id,
        "client_name": client.client_name,
        "redirect_uris": client.redirect_uris,
        "grant_types": client.grant_types,
        "response_types": ["code"],
        "token_endpoint_auth_method": method,
    });
    if let Some(scopes) = &client.scopes {
        response["scope"] = json!(scopes.join(" "));
    }
    if let Some(secret) = secret {
        response["client_secret"] = json!(secret);
        response["client_secret_expires_at"] = json!(0);
    }
    Ok(Ok(response))
}

pub(super) fn client(tx: &Tx<'_>, client_id: &str) -> Result<Option<Client>> {
    if !ident(client_id) {
        return Ok(None);
    }
    Ok(
        get_record::<Client>(tx, &format!("oauth:client:{client_id}"))?
            .filter(|record| record.client_id == client_id),
    )
}

pub(super) fn authenticated_client(
    tx: &Tx<'_>,
    fields: &Fields,
    basic: Option<(&str, &str)>,
) -> Result<Outcome<Client>> {
    let body_id = fields.get("client_id").map(String::as_str);
    let body_secret = fields.get("client_secret").map(String::as_str);
    let (client_id, method, secret) = match basic {
        Some((client_id, secret)) => {
            if body_id.is_some_and(|body_id| body_id != client_id) || body_secret.is_some() {
                return Ok(Err(Failure::InvalidClient));
            }
            (
                Some(client_id),
                ClientMethod::ClientSecretBasic,
                Some(secret),
            )
        }
        None if body_secret.is_some() => (body_id, ClientMethod::ClientSecretPost, body_secret),
        None => (body_id, ClientMethod::None, None),
    };
    let Some(client_id) = client_id else {
        return Ok(Err(Failure::InvalidClient));
    };
    let Some(client) = client(tx, client_id)? else {
        return Ok(Err(Failure::InvalidClient));
    };
    if client.method != method
        || !match (&client.secret_hash, secret) {
            (None, None) => true,
            (Some(expected), Some(secret)) => equal_secret(expected, &sha(secret)),
            _ => false,
        }
    {
        return Ok(Err(Failure::InvalidClient));
    }
    Ok(Ok(client))
}

pub(super) fn checked_url(raw: &str) -> Option<Url> {
    if raw.len() > 2048
        || raw.bytes().any(|byte| {
            !byte.is_ascii_graphic()
                || matches!(
                    byte,
                    b'\\' | b'#' | b'"' | b'<' | b'>' | b'^' | b'\x60' | b'{' | b'|' | b'}'
                )
        })
        || raw.as_bytes().iter().enumerate().any(|(index, byte)| {
            *byte == b'%'
                && !raw
                    .as_bytes()
                    .get(index + 1..index + 3)
                    .is_some_and(|pair| pair.iter().all(u8::is_ascii_hexdigit))
        })
    {
        return None;
    }
    let (scheme, rest) = raw.split_once("://")?;
    let authority = rest.split(['/', '?']).next()?;
    if authority.is_empty() || authority.contains(['@', '%']) || authority.ends_with(':') {
        return None;
    }
    let parsed = Url::parse(raw).ok()?;
    if parsed.host_str().is_none() || parsed.port() == Some(0) {
        return None;
    }
    match scheme {
        "https" => Some(parsed),
        "http" => {
            let raw_host = authority.split(':').next()?;
            if raw_host == "127.0.0.1" || raw_host.eq_ignore_ascii_case("localhost") {
                Some(parsed)
            } else {
                None
            }
        }
        _ => None,
    }
}

pub(super) fn ingress_urls(app: &App, tx: &Tx<'_>) -> Result<Vec<String>> {
    let configured = tx
        .get("config:ingress")?
        .unwrap_or_else(|| app.config["logical_ingress_urls"].clone());
    let Some(urls) = configured.as_array() else {
        bail!("INVALID_INGRESS");
    };
    ensure!(!urls.is_empty(), "INVALID_INGRESS");
    urls.iter()
        .map(|url| {
            let Some(raw) = url.as_str() else {
                bail!("INVALID_INGRESS");
            };
            let Some(parsed) = checked_url(raw) else {
                bail!("INVALID_INGRESS");
            };
            ensure!(
                parsed.path() == "/" && parsed.query().is_none(),
                "INVALID_INGRESS"
            );
            let base = raw.strip_suffix('/').unwrap_or(raw);
            ensure!(
                !base
                    .split_once("://")
                    .is_some_and(|(_, rest)| rest.contains('/')),
                "INVALID_INGRESS"
            );
            Ok(base.to_owned())
        })
        .collect()
}

pub(super) fn selected_ingress<'urls>(
    urls: &'urls [String],
    host: Option<&str>,
) -> Result<&'urls str> {
    let matched = host.and_then(|host| {
        urls.iter().find(|base| {
            base.split_once("://")
                .is_some_and(|(_, authority)| authority.eq_ignore_ascii_case(host))
        })
    });
    let Some(base) = matched.or_else(|| urls.first()) else {
        bail!("INVALID_INGRESS");
    };
    Ok(base)
}

pub(super) fn authorization_metadata(base: &str) -> Value {
    json!({
        "issuer": base,
        "authorization_endpoint": format!("{base}/oauth/authorize"),
        "token_endpoint": format!("{base}/oauth/token"),
        "registration_endpoint": format!("{base}/oauth/register"),
        "revocation_endpoint": format!("{base}/oauth/revoke"),
        "scopes_supported": SCOPES,
        "response_types_supported": ["code"],
        "grant_types_supported": GRANT_TYPES,
        "token_endpoint_auth_methods_supported": CLIENT_METHODS,
        "revocation_endpoint_auth_methods_supported": CLIENT_METHODS,
        "code_challenge_methods_supported": ["S256"],
    })
}

pub(super) fn resource_metadata(base: &str) -> Value {
    json!({
        "resource": format!("{base}/mcp"),
        "authorization_servers": [base],
        "bearer_methods_supported": ["header"],
        "scopes_supported": SCOPES,
    })
}
