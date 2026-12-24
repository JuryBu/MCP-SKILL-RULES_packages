use std::path::{Path, PathBuf};

use serde::Deserialize;
use serde_json::Value;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use super::{
    bundle::{
        extract_bundle, pack_bundle, BundleCompression, BundleExpectation, BundleFileSpec,
        BundleLimits, PackedBundle,
    },
    lan_direct::{is_safe_lan_bundle_id, LanBundlePush, LanDirectMesh},
    node_conn::{BundleDownloadRequest, BundleUploadRequest},
    pool::CloudRelayPool,
    RelayAttachmentRef, RelayError, RelayInboundAttachment, RelayResult,
};

#[derive(Debug, Clone, Deserialize)]
pub(super) struct BundleReference {
    pub bundle_id: String,
    pub bundle_sha256: String,
    pub total_bytes: u64,
    pub node_id: Option<String>,
    #[serde(default)]
    pub transport: Option<String>,
    #[serde(default)]
    pub original_names: std::collections::BTreeMap<String, String>,
}

impl BundleReference {
    pub(super) fn parse(raw: &Value, limit: u64, max_files: usize) -> RelayResult<Option<Self>> {
        if raw.is_null() {
            return Ok(None);
        }
        let reference: Self = serde_json::from_value(raw.clone()).map_err(|_| {
            RelayError::new(
                "RELAY_BUNDLE_REFERENCE_INVALID",
                "invalid authenticated bundle reference",
            )
        })?;
        if !is_safe_lan_bundle_id(&reference.bundle_id)
            || reference.total_bytes == 0
            || reference.total_bytes > limit
            || reference.bundle_sha256.len() != 64
            || !reference
                .bundle_sha256
                .bytes()
                .all(|byte| byte.is_ascii_hexdigit())
            || !matches!(
                reference.transport.as_deref(),
                None | Some("cloud" | "lan_direct")
            )
            || reference.original_names.len() > max_files
        {
            return Err(RelayError::new(
                "RELAY_BUNDLE_REFERENCE_INVALID",
                "invalid authenticated bundle reference",
            ));
        }
        Ok(Some(reference))
    }
}

pub(super) struct OwnedDirectory {
    root: PathBuf,
    pub path: PathBuf,
}

impl OwnedDirectory {
    pub(super) fn new(root: &Path, tag: &str) -> RelayResult<Self> {
        let root = root.canonicalize()?;
        let path = root.join(format!("{tag}-{}", Uuid::new_v4()));
        std::fs::create_dir(&path)?;
        Ok(Self { root, path })
    }
}

impl Drop for OwnedDirectory {
    fn drop(&mut self) {
        if self
            .path
            .canonicalize()
            .is_ok_and(|actual| actual == self.path && actual.parent() == Some(self.root.as_path()))
        {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }
}

pub(super) struct OutgoingArchive {
    _staging: OwnedDirectory,
    pub packed: PackedBundle,
    original_names: std::collections::BTreeMap<String, String>,
}

pub(super) struct IncomingArchive {
    _staging: OwnedDirectory,
    pub attachments: Vec<RelayInboundAttachment>,
    pub release: Option<(String, String)>,
}

pub(super) async fn pack_attachments(
    root: &Path,
    allowed_roots: &[PathBuf],
    attachments: &[RelayAttachmentRef],
    limits: BundleLimits,
) -> RelayResult<OutgoingArchive> {
    let root = root.to_owned();
    let permitted = allowed_roots.to_vec();
    let attachments = attachments.to_vec();
    tokio::task::spawn_blocking(move || {
        let staging = OwnedDirectory::new(&root, "outbound")?;
        let mut original_names = std::collections::BTreeMap::new();
        let files = attachments
            .iter()
            .enumerate()
            .map(|(index, attachment)| {
                let label = format!("{index:02}__{}", safe_name(&attachment.original_name, 170));
                original_names.insert(label.clone(), attachment.original_name.clone());
                BundleFileSpec {
                    path: attachment.file_path.clone(),
                    name: label,
                }
            })
            .collect::<Vec<_>>();
        let packed = pack_bundle(
            &staging.path,
            &files,
            &permitted,
            BundleCompression::Deflate,
            &limits,
        )?;
        Ok(OutgoingArchive {
            _staging: staging,
            packed,
            original_names,
        })
    })
    .await
    .map_err(|_| {
        RelayError::new(
            "relay_bundle_worker",
            "attachment preparation worker stopped",
        )
        .before_send()
    })?
}

pub(super) struct BundleRoute<'route> {
    pub peer_id: &'route str,
    pub target_machine: &'route str,
    pub bundle_id: &'route str,
    pub access_token: Option<&'route str>,
}

pub(super) async fn transmit_attachment(
    path: &OutgoingArchive,
    route: BundleRoute<'_>,
    pool: &CloudRelayPool,
    lan: Option<&LanDirectMesh>,
    cancel: &CancellationToken,
) -> RelayResult<(Value, &'static str, Option<String>)> {
    let packed = &path.packed;
    if let Some(mesh) = lan {
        let request = LanBundlePush {
            target_machine: route.target_machine,
            bundle_id: route.bundle_id,
            bundle_path: &packed.bundle_path,
            bundle_sha256: &packed.bundle_sha256,
            total_bytes: packed.total_bytes,
            ttl_sec: 7200,
        };
        match mesh.push_bundle_file(request, cancel).await {
            Ok(receipt)
                if receipt.bundle_id == route.bundle_id
                    && receipt.bundle_sha256 == packed.bundle_sha256
                    && receipt.total_bytes == packed.total_bytes =>
            {
                return Ok((
                    serde_json::json!({
                        "bundle_id":route.bundle_id,"bundle_sha256":packed.bundle_sha256,"total_bytes":packed.total_bytes,
                        "node_id":null,"transport":"lan_direct","original_names":path.original_names,
                    }),
                    "lan",
                    None,
                ));
            }
            _ if cancel.is_cancelled() => {
                return Err(RelayError::new(
                    "ABORT_ERR",
                    "relay attachment cancelled before envelope submission",
                )
                .before_send());
            }
            _ => mesh.record_fallback(),
        }
    }
    let mut request = BundleUploadRequest::new(
        route.bundle_id,
        packed.bundle_path.clone(),
        &packed.bundle_sha256,
        packed.total_bytes,
        route.peer_id,
    );
    request.expected_receivers = vec![route.peer_id.to_owned()];
    request.access_token = route.access_token.map(str::to_owned);
    let sent = pool
        .upload_bundle(&request, None, cancel)
        .await
        .map_err(|mut error| {
            error.request_sent = Some(false);
            error.outcome_unknown = false;
            error
        })?;
    Ok((
        serde_json::json!({
            "bundle_id":route.bundle_id,"bundle_sha256":packed.bundle_sha256,"total_bytes":packed.total_bytes,
            "node_id":sent.node_id,"transport":"cloud","original_names":path.original_names,
        }),
        "cloud",
        Some(sent.node_id),
    ))
}

pub(super) async fn materialize_attachment(
    root: &Path,
    reference: BundleReference,
    from_machine: &str,
    pool: &CloudRelayPool,
    lan: Option<&LanDirectMesh>,
    limits: BundleLimits,
    cancel: &CancellationToken,
) -> RelayResult<IncomingArchive> {
    let directory = OwnedDirectory::new(root, "inbound")?;
    let archive = directory.path.join("bundle.v2");
    let mut local_hit = false;
    if reference.transport.as_deref() == Some("lan_direct") {
        if let Some(mesh) = lan {
            for delay in [0, 250, 500] {
                if delay > 0 {
                    tokio::select! {
                        _ = cancel.cancelled() => return Err(RelayError::new("ABORT_ERR","bundle receive cancelled")),
                        _ = tokio::time::sleep(std::time::Duration::from_millis(delay)) => {}
                    }
                }
                if mesh
                    .copy_cached_file(
                        from_machine,
                        &reference.bundle_id,
                        &reference.bundle_sha256,
                        &archive,
                    )
                    .await?
                    .is_some()
                {
                    local_hit = true;
                    break;
                }
            }
        }
        if !local_hit && reference.node_id.is_none() {
            return Err(RelayError::new(
                "LAN_BUNDLE_NOT_FOUND",
                "authenticated LAN bundle is not in the local cache",
            ));
        }
    }
    let release = if local_hit {
        None
    } else {
        let request = BundleDownloadRequest::new(
            &reference.bundle_id,
            &archive,
            &reference.bundle_sha256,
            reference.total_bytes,
        );
        let result = pool
            .download_bundle(&request, reference.node_id.as_deref(), cancel)
            .await?;
        Some((result.bundle_id, result.node_id))
    };
    tokio::task::spawn_blocking(move || {
        let expected = BundleExpectation {
            bytes: Some(reference.total_bytes),
            sha256: Some(reference.bundle_sha256),
        };
        let result = extract_bundle(
            &archive,
            &directory.path.join("files"),
            std::slice::from_ref(&directory.path),
            Some(&expected),
            &limits,
        )?;
        let _ = std::fs::remove_file(&archive);
        let attachments = result
            .files
            .into_iter()
            .map(|item| {
                let original_name = reference
                    .original_names
                    .get(&item.name)
                    .filter(|candidate| safe_name(candidate, 255) == **candidate)
                    .cloned()
                    .unwrap_or(item.name);
                RelayInboundAttachment {
                    original_name,
                    local_path: item.file_path,
                    bytes: item.bytes,
                    sha256: item.sha256,
                }
            })
            .collect();
        Ok(IncomingArchive {
            _staging: directory,
            attachments,
            release,
        })
    })
    .await
    .map_err(|_| RelayError::new("relay_bundle_worker", "attachment receive worker stopped"))?
}

fn safe_name(source: &str, maximum: usize) -> String {
    let mut name = String::new();
    for character in source.chars() {
        let character = if character.is_control() || "\\/:<>\"|?*".contains(character) {
            '_'
        } else {
            character
        };
        if name.len() + character.len_utf8() > maximum {
            break;
        }
        name.push(character);
    }
    let name = name.trim_end_matches([' ', '.']);
    if name.is_empty() {
        "file".into()
    } else {
        name.to_owned()
    }
}
