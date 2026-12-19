mod format;
mod paths;

use super::{RelayError, RelayResult};
use format::{ArchiveWriter, CHUNK_BYTES, MAGIC_V2};
use paths::{AuthorizedRoots, HeldDir, Stage};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use uuid::Uuid;

const MIB: u64 = 1024 * 1024;
const GIB: u64 = 1024 * MIB;
const BUNDLE_FILE_NAME: &str = "bundle.v2.data";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BundleFileSpec {
    pub path: PathBuf,
    pub name: String,
}

impl BundleFileSpec {
    pub fn new(path: impl Into<PathBuf>, name: impl Into<String>) -> Self {
        Self {
            path: path.into(),
            name: name.into(),
        }
    }
}

#[derive(Debug, Copy, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BundleCompression {
    None,
    Lz4,
    #[default]
    Deflate,
}

#[derive(Debug, Copy, Clone, PartialEq, Eq)]
pub struct BundleLimits {
    pub max_file_bytes: u64,
    pub max_bundle_bytes: u64,
    pub max_extracted_bytes: u64,
    pub max_manifest_bytes: usize,
    pub max_files: usize,
}

impl Default for BundleLimits {
    fn default() -> Self {
        Self {
            max_file_bytes: GIB,
            max_bundle_bytes: 512 * MIB,
            max_extracted_bytes: GIB,
            max_manifest_bytes: 256 * 1024,
            max_files: 1024,
        }
    }
}

impl BundleLimits {
    fn validate(&self) -> RelayResult<()> {
        if !(1..=8 * GIB).contains(&self.max_file_bytes)
            || !(1..=4 * GIB).contains(&self.max_bundle_bytes)
            || !(1..=8 * GIB).contains(&self.max_extracted_bytes)
            || !(1..=4 * MIB as usize).contains(&self.max_manifest_bytes)
            || !(1..=16_384).contains(&self.max_files)
        {
            return Err(error("RELAY_BUNDLE_LIMIT_INVALID", "invalid bundle limits"));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct BundleExpectation {
    pub bytes: Option<u64>,
    pub sha256: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BundleEntry {
    pub name: String,
    pub raw_bytes: u64,
    pub stored_bytes: u64,
    pub compression: BundleCompression,
    pub sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PackedBundle {
    pub version: u8,
    pub directory: PathBuf,
    pub bundle_path: PathBuf,
    pub entries: Vec<BundleEntry>,
    pub total_bytes: u64,
    pub bundle_sha256: String,
    pub manifest_sha256: String,
    pub manifest_hmac: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExtractedBundleFile {
    pub name: String,
    pub file_path: PathBuf,
    pub bytes: u64,
    pub stored_bytes: u64,
    pub compression: BundleCompression,
    pub sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExtractedBundle {
    pub version: u8,
    pub out_dir: PathBuf,
    pub files: Vec<ExtractedBundleFile>,
    pub total_bytes: u64,
    pub bundle_sha256: String,
    pub manifest_sha256: String,
}

pub struct BundleManifestAuth<'key> {
    pub key: &'key [u8],
    pub tag: &'key str,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FramedBundle<Bundle> {
    pub bundle: Bundle,
    pub frame: Value,
}

impl PackedBundle {
    pub fn expectation(&self) -> BundleExpectation {
        BundleExpectation {
            bytes: Some(self.total_bytes),
            sha256: Some(self.bundle_sha256.clone()),
        }
    }

    /// Populates the wire digest and size before the caller authenticates the frame.
    pub fn bind_frame(&self, mut frame: Value) -> RelayResult<FramedBundle<&Self>> {
        let frame_object = frame.as_object_mut().ok_or_else(invalid_frame)?;
        let reference = frame_object
            .entry("bundle_ref")
            .or_insert_with(|| Value::Object(Map::new()));
        if reference.is_null() {
            *reference = Value::Object(Map::new());
        }
        let reference = reference.as_object_mut().ok_or_else(invalid_frame)?;
        reference.insert(
            "bundle_sha256".into(),
            Value::String(self.bundle_sha256.clone()),
        );
        reference.insert("total_bytes".into(), Value::from(self.total_bytes));
        Ok(FramedBundle {
            bundle: self,
            frame,
        })
    }
}

impl FramedBundle<ExtractedBundle> {
    /// Returns a display label, not a path to open or create.
    pub fn original_name<'view>(&'view self, archive_name: &'view str) -> &'view str {
        self.frame
            .get("bundle_ref")
            .and_then(|reference| reference.get("original_names"))
            .and_then(|names| names.get(archive_name))
            .and_then(Value::as_str)
            .unwrap_or(archive_name)
    }
}

fn invalid_frame() -> RelayError {
    error(
        "RELAY_BUNDLE_FRAME_INVALID",
        "relay frame has invalid bundle metadata",
    )
}

fn error(code: &'static str, message: &'static str) -> RelayError {
    RelayError::new(code, message)
}

/// Packs authorized files in an existing or new caller-controlled work directory.
/// The caller owns the returned directory and decides when to remove the archive.
pub fn pack_bundle(
    work_dir: &Path,
    files: &[BundleFileSpec],
    allowed_roots: &[PathBuf],
    compression: BundleCompression,
    limits: &BundleLimits,
) -> RelayResult<PackedBundle> {
    pack_inner(work_dir, files, allowed_roots, compression, limits, None)
        .map_err(RelayError::before_send)
}

/// Adds a detached authentication tag without changing the Node archive bytes.
pub fn pack_bundle_authenticated(
    work_dir: &Path,
    files: &[BundleFileSpec],
    allowed_roots: &[PathBuf],
    compression: BundleCompression,
    limits: &BundleLimits,
    key: &[u8],
) -> RelayResult<PackedBundle> {
    pack_inner(
        work_dir,
        files,
        allowed_roots,
        compression,
        limits,
        Some(key),
    )
    .map_err(RelayError::before_send)
}

fn pack_inner(
    work_dir: &Path,
    files: &[BundleFileSpec],
    allowed_roots: &[PathBuf],
    compression: BundleCompression,
    limits: &BundleLimits,
    key: Option<&[u8]>,
) -> RelayResult<PackedBundle> {
    limits.validate()?;
    if key.is_some_and(<[u8]>::is_empty) {
        return Err(format::auth_error());
    }
    if files.is_empty() || files.len() > limits.max_files {
        return Err(error(
            "RELAY_BUNDLE_FILE_COUNT",
            "invalid bundle file count",
        ));
    }
    let mut names = HashSet::new();
    for spec in files {
        format::check_unique(&spec.name, &mut names)?;
    }

    let roots = AuthorizedRoots::open_for_pack(allowed_roots)?;
    let work = HeldDir::open(work_dir, true)?;
    let directory = work.canonical.join(format!("pack-{}", Uuid::new_v4()));
    let mut stage = Stage::new(&work)?;
    let mut output = stage.create_file(BUNDLE_FILE_NAME)?;
    let mut archive = ArchiveWriter::new(&mut output, limits.max_bundle_bytes);
    archive.append(MAGIC_V2)?;
    let mut scratch = vec![0; CHUNK_BYTES];
    let mut entries = Vec::with_capacity(files.len());
    let mut total_raw = 0u64;
    for spec in files {
        let mut source = roots.open_file(&spec.path)?;
        let raw_bytes = source.bytes();
        if raw_bytes > limits.max_file_bytes {
            return Err(error(
                "RELAY_BUNDLE_ENTRY_TOO_LARGE",
                "bundle input exceeds the configured file size limit",
            ));
        }
        total_raw = total_raw
            .checked_add(raw_bytes)
            .filter(|total| *total <= limits.max_extracted_bytes)
            .ok_or_else(format::extracted_too_large)?;
        let compression = format::detect_compression(
            &mut source.file,
            &spec.name,
            raw_bytes,
            compression,
            &mut scratch,
        )?;
        let (stored_bytes, sha256) = format::pack_entry(
            &mut source.file,
            &mut archive,
            raw_bytes,
            compression,
            &mut scratch,
        )?;
        source.verify_unchanged()?;
        entries.push(BundleEntry {
            name: spec.name.clone(),
            raw_bytes,
            stored_bytes,
            compression,
            sha256,
        });
    }

    let manifest = format::manifest_bytes(&entries)?;
    if manifest.len() > limits.max_manifest_bytes {
        return Err(format::too_large());
    }
    archive.append(&manifest)?;
    archive.append(&(manifest.len() as u32).to_be_bytes())?;
    let (total_bytes, digest) = archive.finish()?;
    let manifest_hmac = key
        .map(|key| format::authenticate(key, &manifest, &digest))
        .transpose()?;
    drop(output);
    stage.publish(&directory)?;

    Ok(PackedBundle {
        version: 2,
        bundle_path: directory.join(BUNDLE_FILE_NAME),
        directory,
        entries,
        total_bytes,
        bundle_sha256: hex::encode(digest),
        manifest_sha256: hex::encode(Sha256::digest(&manifest)),
        manifest_hmac,
    })
}

/// Extracts an authorized archive. `out_dir` must not exist and is published atomically
/// under its existing, caller-controlled parent.
pub fn extract_bundle(
    bundle_path: &Path,
    out_dir: &Path,
    allowed_roots: &[PathBuf],
    expected: Option<&BundleExpectation>,
    limits: &BundleLimits,
) -> RelayResult<ExtractedBundle> {
    extract_inner(bundle_path, out_dir, allowed_roots, expected, limits, None)
}

/// Requires the detached tag from the sender in addition to the archive checks.
pub fn extract_bundle_authenticated(
    bundle_path: &Path,
    out_dir: &Path,
    allowed_roots: &[PathBuf],
    expected: Option<&BundleExpectation>,
    limits: &BundleLimits,
    auth: BundleManifestAuth<'_>,
) -> RelayResult<ExtractedBundle> {
    extract_inner(
        bundle_path,
        out_dir,
        allowed_roots,
        expected,
        limits,
        Some(auth),
    )
}

/// Carries the authenticated relay frame alongside the files, without rewriting it.
pub fn extract_bundle_for_frame(
    bundle_path: &Path,
    out_dir: &Path,
    allowed_roots: &[PathBuf],
    frame: Value,
    limits: &BundleLimits,
) -> RelayResult<FramedBundle<ExtractedBundle>> {
    let reference = frame
        .get("bundle_ref")
        .and_then(Value::as_object)
        .ok_or_else(invalid_frame)?;
    let bytes = reference
        .get("total_bytes")
        .filter(|value| !value.is_null())
        .map(|value| value.as_u64().ok_or_else(invalid_frame))
        .transpose()?;
    let sha256 = reference
        .get("bundle_sha256")
        .filter(|value| !value.is_null())
        .map(|value| value.as_str().map(str::to_owned).ok_or_else(invalid_frame))
        .transpose()?;
    let expected = BundleExpectation { bytes, sha256 };
    let bundle = extract_bundle(bundle_path, out_dir, allowed_roots, Some(&expected), limits)?;
    Ok(FramedBundle { bundle, frame })
}

fn extract_inner(
    bundle_path: &Path,
    out_dir: &Path,
    allowed_roots: &[PathBuf],
    expected: Option<&BundleExpectation>,
    limits: &BundleLimits,
    auth: Option<BundleManifestAuth<'_>>,
) -> RelayResult<ExtractedBundle> {
    limits.validate()?;
    let expected_sha = expected.and_then(|value| value.sha256.as_deref());
    let expected_bytes = expected.and_then(|value| value.bytes);
    if expected_sha.is_some_and(|sha| !format::is_hash(sha))
        || expected_bytes.is_some_and(|size| size <= format::MIN_ARCHIVE_BYTES)
    {
        return Err(error(
            "RELAY_BUNDLE_EXPECTATION_INVALID",
            "invalid expected bundle size or SHA-256",
        ));
    }
    if auth
        .as_ref()
        .is_some_and(|auth| auth.key.is_empty() || !format::is_hash(auth.tag))
    {
        return Err(format::auth_error());
    }
    let roots = AuthorizedRoots::open_for_extract(allowed_roots)?;
    let mut input = roots.open_file(bundle_path)?;
    let total_bytes = input.bytes();
    if total_bytes > limits.max_bundle_bytes {
        return Err(format::too_large());
    }
    if expected_bytes.is_some_and(|expected| expected != total_bytes) {
        return Err(error(
            "RELAY_BUNDLE_SIZE_MISMATCH",
            "bundle size differs from expected size",
        ));
    }
    let manifest = format::read_manifest(&mut input.file, total_bytes, limits)?;
    let verified_expected_mac = if let (Some(auth), Some(sha256)) = (auth.as_ref(), expected_sha) {
        let mut claimed_digest = [0; 32];
        hex::decode_to_slice(sha256, &mut claimed_digest).map_err(|_| format::auth_error())?;
        format::verify_mac(auth.key, auth.tag, &manifest.encoded, &claimed_digest)?;
        true
    } else {
        false
    };
    let (output_parent, target) = paths::output_dir_target(out_dir)?;
    let mut stage = Stage::new(&output_parent)?;
    let mut archive_digest = Sha256::new();
    archive_digest.update(manifest.header);
    let mut scratch = vec![0; CHUNK_BYTES];
    let mut plain = vec![0; CHUNK_BYTES];
    let mut files = Vec::with_capacity(manifest.entries.len());
    for entry in manifest.entries {
        let mut output = stage.create_file(&entry.name)?;
        format::extract_entry(
            &mut input.file,
            &mut output,
            &entry,
            &mut archive_digest,
            &mut scratch,
            &mut plain,
        )?;
        files.push(ExtractedBundleFile {
            file_path: target.join(&entry.name),
            name: entry.name,
            bytes: entry.raw_bytes,
            stored_bytes: entry.stored_bytes,
            compression: entry.compression,
            sha256: entry.sha256,
        });
    }
    input.verify_unchanged()?;
    archive_digest.update(&manifest.encoded);
    archive_digest.update(manifest.trailer);
    let digest = archive_digest.finalize().into();
    let bundle_sha256 = hex::encode(digest);
    if expected_sha.is_some_and(|expected| expected != bundle_sha256) {
        return Err(error(
            "RELAY_BUNDLE_HASH_MISMATCH",
            "bundle does not match its expected SHA-256",
        ));
    }
    if let Some(auth) = auth.filter(|_| !verified_expected_mac) {
        format::verify_mac(auth.key, auth.tag, &manifest.encoded, &digest)?;
    }
    stage.publish(&target)?;
    Ok(ExtractedBundle {
        version: manifest.version,
        out_dir: target,
        files,
        total_bytes,
        bundle_sha256,
        manifest_sha256: hex::encode(Sha256::digest(manifest.encoded)),
    })
}
