use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};
use tokio::fs::File;
use tokio::io::AsyncReadExt;
use url::Url;

use super::FacadeArgs;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct InvalidConfig;

#[derive(Clone, Deserialize, Serialize, Hash, Eq, PartialEq)]
#[serde(deny_unknown_fields)]
pub(super) struct Identity {
    machine_id: String,
    host: String,
    surface: String,
    conversation_id: String,
}

#[derive(Clone, Deserialize, Serialize, Hash, Eq, PartialEq)]
#[serde(deny_unknown_fields)]
struct Scope {
    machine_id: String,
    host: String,
    surface: String,
}

impl Identity {
    fn scope(&self) -> Scope {
        Scope {
            machine_id: self.machine_id.clone(),
            host: self.host.clone(),
            surface: self.surface.clone(),
        }
    }

    fn valid(&self) -> bool {
        self.scope().valid() && bounded(&self.conversation_id, 256)
    }
}

impl Scope {
    fn valid(&self) -> bool {
        bounded(&self.machine_id, 128) && bounded(&self.host, 64) && bounded(&self.surface, 64)
    }
}

fn bounded(value: &str, max: usize) -> bool {
    value.len() <= max
        && !value
            .trim_matches(|character: char| character.is_whitespace() || character == '\u{feff}')
            .is_empty()
}

fn path_key(path: &Path) -> Result<String, InvalidConfig> {
    if !path.is_absolute() {
        return Err(InvalidConfig);
    }
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            _ => normalized.push(component.as_os_str()),
        }
    }
    let normalized = normalized
        .into_os_string()
        .into_string()
        .map_err(|_| InvalidConfig)?;
    if normalized.contains('\0') {
        return Err(InvalidConfig);
    }
    Ok(if cfg!(windows) {
        normalized.to_lowercase()
    } else {
        normalized
    })
}

fn hash(value: &str) -> String {
    hex::encode(Sha256::digest(value.as_bytes()))
}

async fn canonical_path(path: &Path) -> Result<PathBuf, InvalidConfig> {
    path_key(path)?;
    tokio::fs::canonicalize(path)
        .await
        .map_err(|_| InvalidConfig)
}

async fn read_json(
    path: &Path,
    maximum: u64,
    allow_bom: bool,
) -> Result<(Value, String), InvalidConfig> {
    path_key(path)?;
    let file = File::open(path).await.map_err(|_| InvalidConfig)?;
    let stat = file.metadata().await.map_err(|_| InvalidConfig)?;
    if !stat.is_file() || stat.len() == 0 || stat.len() > maximum {
        return Err(InvalidConfig);
    }
    let mut bytes = Vec::with_capacity(stat.len() as usize);
    file.take(maximum + 1)
        .read_to_end(&mut bytes)
        .await
        .map_err(|_| InvalidConfig)?;
    if bytes.len() as u64 > maximum {
        return Err(InvalidConfig);
    }
    let text = String::from_utf8_lossy(&bytes);
    let text = match text.strip_prefix('\u{feff}') {
        Some(unmarked) if allow_bom => unmarked,
        Some(_) => return Err(InvalidConfig),
        None => &text,
    };
    let parsed = serde_json::from_str(text).map_err(|_| InvalidConfig)?;
    Ok((parsed, hash(text)))
}

fn token_valid(token: &str) -> bool {
    if token.is_empty() || token.len() > 4096 {
        return false;
    }
    let (body, suffix) = token.split_once('=').unwrap_or((token, ""));
    !body.is_empty()
        && body.bytes().all(|byte| {
            byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'~' | b'+' | b'/' | b'-')
        })
        && suffix.bytes().all(|byte| byte == b'=')
}

fn endpoint_url(value: &str) -> Result<Url, InvalidConfig> {
    let authority = value
        .strip_prefix("http://")
        .and_then(|suffix| suffix.strip_suffix("/mcp"))
        .ok_or(InvalidConfig)?;
    let (host, port) = authority.split_once(':').unwrap_or((authority, "80"));
    if !matches!(host, "127.0.0.1" | "localhost")
        || !(1..=5).contains(&port.len())
        || !port.bytes().all(|byte| byte.is_ascii_digit())
        || !port.parse::<u16>().is_ok_and(|number| number > 0)
    {
        return Err(InvalidConfig);
    }
    Url::parse(value).map_err(|_| InvalidConfig)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RegistryFile {
    version: u64,
    connections: Vec<RegistryItem>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RegistryItem {
    connection_file: PathBuf,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ProfileFile {
    endpoint_file: PathBuf,
    identity: Identity,
    token: String,
    caller_scope: Option<Scope>,
}

#[derive(Deserialize)]
struct EndpointFile {
    version: u64,
    state: String,
    owner_id: String,
    pid: u64,
    endpoint_file: PathBuf,
    config_path: PathBuf,
    state_dir: PathBuf,
    started_at: String,
    url: String,
}

pub(super) struct Connection {
    pub key: String,
    pub url: Url,
    pub token: String,
    identity: Identity,
    scope: Option<Scope>,
}

pub(super) struct Registry {
    path: PathBuf,
    pinned_registry: Option<PathBuf>,
    expected_connection: Option<PathBuf>,
}

impl Registry {
    pub async fn from_args(args: &FacadeArgs) -> Result<Self, InvalidConfig> {
        let path = args.registry.clone().ok_or(InvalidConfig)?;
        path_key(&path)?;
        let pinned_registry = if args.expect_registry.is_some() || args.expect_connection.is_some()
        {
            let actual = canonical_path(&path).await?;
            if let Some(expected) = &args.expect_registry {
                if canonical_path(expected).await? != actual {
                    return Err(InvalidConfig);
                }
            }
            Some(actual)
        } else {
            None
        };
        let expected_connection = match &args.expect_connection {
            Some(expected) => Some(canonical_path(expected).await?),
            None => None,
        };
        Ok(Self {
            path,
            pinned_registry,
            expected_connection,
        })
    }

    pub async fn read(&self) -> Result<Vec<Connection>, InvalidConfig> {
        let scoped = self.pinned_registry.is_some();
        let registry_path = match &self.pinned_registry {
            Some(expected) => {
                let actual = canonical_path(&self.path).await?;
                if &actual != expected {
                    return Err(InvalidConfig);
                }
                actual
            }
            None => self.path.clone(),
        };
        let maximum_registry_bytes = if scoped { 2_048 } else { 1_048_576 };
        let (json, _) = read_json(&registry_path, maximum_registry_bytes, !scoped).await?;
        let registry: RegistryFile = serde_json::from_value(json).map_err(|_| InvalidConfig)?;
        if registry.version != 1 || !(1..=128).contains(&registry.connections.len()) {
            return Err(InvalidConfig);
        }
        if self.expected_connection.is_some() && registry.connections.len() != 1 {
            return Err(InvalidConfig);
        }
        let mut paths = HashSet::new();
        let mut identities = HashSet::new();
        let mut scopes = HashSet::new();
        let mut tokens = HashSet::new();
        let mut connections = Vec::with_capacity(registry.connections.len());
        for item in registry.connections {
            let profile_file = match &self.expected_connection {
                Some(expected) => {
                    let actual = canonical_path(&item.connection_file).await?;
                    if &actual != expected {
                        return Err(InvalidConfig);
                    }
                    actual
                }
                None => item.connection_file,
            };
            let profile_path = path_key(&profile_file)?;
            if !paths.insert(profile_path.clone()) {
                return Err(InvalidConfig);
            }
            let (profile, fingerprint) = read_json(&profile_file, 65_536, true).await?;
            if profile.get("caller_scope").is_some_and(Value::is_null) {
                return Err(InvalidConfig);
            }
            let profile: ProfileFile =
                serde_json::from_value(profile).map_err(|_| InvalidConfig)?;
            if !profile.identity.valid()
                || !identities.insert(profile.identity.clone())
                || !token_valid(&profile.token)
                || !tokens.insert(hash(&profile.token))
            {
                return Err(InvalidConfig);
            }
            match &profile.caller_scope {
                Some(scope)
                    if profile.identity.conversation_id == "*"
                        && scope.valid()
                        && *scope == profile.identity.scope()
                        && scopes.insert(scope.clone()) => {}
                None if profile.identity.conversation_id != "*" => {}
                _ => return Err(InvalidConfig),
            }
            let (endpoint, _) = read_json(&profile.endpoint_file, 65_536, true).await?;
            let endpoint: EndpointFile =
                serde_json::from_value(endpoint).map_err(|_| InvalidConfig)?;
            if endpoint.version != 1
                || endpoint.state != "listening"
                || !bounded(&endpoint.owner_id, 256)
                || !(1..=9_007_199_254_740_991).contains(&endpoint.pid)
                || path_key(&endpoint.endpoint_file)? != path_key(&profile.endpoint_file)?
                || !bounded(&endpoint.started_at, 128)
            {
                return Err(InvalidConfig);
            }
            let url = endpoint_url(&endpoint.url)?;
            let key = hash(
                &serde_json::json!([
                    profile_path,
                    fingerprint,
                    &profile.identity,
                    endpoint.owner_id,
                    endpoint.pid,
                    url.as_str(),
                    path_key(&endpoint.config_path)?,
                    path_key(&endpoint.state_dir)?,
                    endpoint.started_at
                ])
                .to_string(),
            );
            connections.push(Connection {
                key,
                url,
                token: profile.token,
                identity: profile.identity,
                scope: profile.caller_scope,
            });
        }
        Ok(connections)
    }
}

pub(super) fn select<'network>(
    connections: &'network [Connection],
    caller: &Value,
) -> Option<(Identity, &'network Connection)> {
    let host = caller.get("host")?.as_str()?;
    let conversation_id = caller.get("conversation_id")?.as_str()?;
    if conversation_id == "*" {
        return None;
    }
    let field = |key: &str| match caller.get(key) {
        None => Some(None),
        Some(value) => value.as_str().map(Some),
    };
    let machine_id = field("machine_id")?;
    let surface = field("surface")?;
    let completed = match (machine_id, surface) {
        (Some(machine_id), Some(surface)) => Identity {
            machine_id: machine_id.to_owned(),
            host: host.to_owned(),
            surface: surface.to_owned(),
            conversation_id: conversation_id.to_owned(),
        },
        _ => {
            let mut candidates = HashSet::new();
            for connection in connections {
                let identity = &connection.identity;
                if identity.host == host
                    && machine_id.is_none_or(|id| id == identity.machine_id)
                    && surface.is_none_or(|kind| kind == identity.surface)
                    && (connection.scope.is_some() || identity.conversation_id == conversation_id)
                {
                    candidates.insert(Identity {
                        conversation_id: conversation_id.to_owned(),
                        ..identity.clone()
                    });
                }
            }
            if candidates.len() != 1 {
                return None;
            }
            candidates.into_iter().next()?
        }
    };
    if !completed.valid() {
        return None;
    }
    let scope = completed.scope();
    let connection = connections
        .iter()
        .find(|connection| connection.scope.as_ref() == Some(&scope))
        .or_else(|| {
            connections
                .iter()
                .find(|connection| connection.scope.is_none() && connection.identity == completed)
        })?;
    Some((completed, connection))
}

#[cfg(test)]
mod tests {
    use super::{endpoint_url, select, token_valid, Connection, Identity};
    use serde_json::json;

    fn fixture(machine: &str, host: &str, surface: &str, cid: &str, scoped: bool) -> Connection {
        let identity = Identity {
            machine_id: machine.into(),
            host: host.into(),
            surface: surface.into(),
            conversation_id: cid.into(),
        };
        Connection {
            key: format!("{machine}-{host}-{surface}-{cid}"),
            url: endpoint_url("http://127.0.0.1:8080/mcp").unwrap(),
            token: format!("fixture-token-{cid}"),
            scope: scoped.then(|| identity.scope()),
            identity,
        }
    }

    #[test]
    fn exact_and_host_scope_resolve_only_one_approved_placement() {
        let profiles = [
            fixture("isolated", "codex", "desktop", "original", false),
            fixture("isolated", "codex", "desktop", "*", true),
            fixture("isolated", "antigravity", "desktop", "known", false),
        ];
        let partial = json!({ "host": "codex", "conversation_id": "original" });
        let (caller, connection) = select(&profiles, &partial).unwrap();
        assert_eq!(caller.conversation_id, "original");
        assert_eq!(caller.machine_id, "isolated");
        assert_eq!(connection.token, "fixture-token-*");
        assert!(select(
            &profiles,
            &json!({ "host": "codex", "conversation_id": "fresh" })
        )
        .is_some());
        assert!(select(
            &profiles,
            &json!({ "host": "antigravity", "conversation_id": "fresh" })
        )
        .is_none());
        assert!(select(
            &profiles,
            &json!({ "host": "codex", "conversation_id": "*" })
        )
        .is_none());
        let ambiguous = [
            fixture("isolated", "codex", "desktop", "*", true),
            fixture("other", "codex", "desktop", "*", true),
        ];
        assert!(select(&ambiguous, &partial).is_none());
        let explicit = json!({ "machine_id": "other", "host": "codex", "surface": "desktop", "conversation_id": "real" });
        assert_eq!(select(&ambiguous, &explicit).unwrap().0.machine_id, "other");
    }

    #[test]
    fn endpoint_and_token_shapes_dont_admit_other_destinations_or_header_data() {
        assert!(endpoint_url("http://localhost:40312/mcp").is_ok());
        assert!(endpoint_url("http://127.0.0.1/mcp").is_ok());
        for value in [
            "https://localhost/mcp",
            "http://127.0.0.1:0/mcp",
            "http://127.0.0.1:65536/mcp",
            "http://localhost/mcp?test=1",
            "http://localhost:8080/other",
            "http://example.test/mcp",
        ] {
            assert!(endpoint_url(value).is_err());
        }
        assert!(token_valid("fixture.Valid_~+/-=="));
        assert!(!token_valid("fixture bad"));
        assert!(!token_valid("fixture\r\n"));
        assert!(!token_valid("fixture=invalid"));
        assert!(!token_valid("===="));
    }
}
