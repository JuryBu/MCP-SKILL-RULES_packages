use super::paths::invalid_windows_component;
use super::{error, BundleCompression, BundleEntry, BundleLimits, RelayError, RelayResult};
use flate2::write::DeflateEncoder;
use flate2::{Compression, Decompress, FlushDecompress, Status};
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom, Write};

pub(super) const MAGIC_V2: &[u8] = b"CATRELAY-PURE-DATA-V2\n";
const MAGIC_V1: &[u8] = b"NAPCAT-PURE-DATA-V1\n";
pub(super) const CHUNK_BYTES: usize = 64 * 1024;
const MAX_LZ4_WRITE: u64 = 4 * 1024 * 1024;
const MAX_LZ4_READ: u64 = 2 * MAX_LZ4_WRITE;
const TRAILER_BYTES: u64 = 4;
pub(super) const MIN_ARCHIVE_BYTES: u64 = MAGIC_V1.len() as u64 + TRAILER_BYTES;
const HMAC_DOMAIN: &[u8] = b"CATRELAY-PURE-DATA-V2-MANIFEST\0";

pub(super) fn validate_name(name: &str) -> RelayResult<()> {
    let js_whitespace = |character: char| matches!(character, '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}');
    if name.len() > 255
        || invalid_windows_component(name)
        || name.trim_matches(js_whitespace) != name
    {
        return Err(error(
            "RELAY_BUNDLE_NAME_INVALID",
            "unsafe bundle entry name",
        ));
    }
    Ok(())
}

pub(super) fn check_unique(name: &str, names: &mut HashSet<String>) -> RelayResult<()> {
    validate_name(name)?;
    if !names.insert(name.to_lowercase()) {
        return Err(error(
            "RELAY_BUNDLE_DUPLICATE_NAME",
            "duplicate bundle entry name",
        ));
    }
    Ok(())
}

pub(super) fn is_hash(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

pub(super) fn too_large() -> RelayError {
    error(
        "RELAY_BUNDLE_TOO_LARGE",
        "bundle exceeds the configured size limit",
    )
}

pub(super) fn extracted_too_large() -> RelayError {
    error(
        "RELAY_BUNDLE_EXTRACTED_TOO_LARGE",
        "extracted bytes exceed the configured size limit",
    )
}

fn invalid_manifest() -> RelayError {
    error(
        "RELAY_BUNDLE_MANIFEST_INVALID",
        "invalid or noncanonical bundle manifest",
    )
}

fn invalid_compression() -> RelayError {
    error(
        "RELAY_BUNDLE_COMPRESSION_INVALID",
        "invalid compressed bundle entry",
    )
}

fn size_mismatch() -> RelayError {
    error(
        "RELAY_BUNDLE_ENTRY_SIZE_MISMATCH",
        "decoded bundle entry size differs from manifest",
    )
}

fn read_error(err: io::Error) -> RelayError {
    if err.kind() == io::ErrorKind::UnexpectedEof {
        error("RELAY_BUNDLE_TRUNCATED", "unexpected end of bundle input")
    } else {
        err.into()
    }
}

#[derive(Serialize)]
struct ManifestV2View<'entry> {
    version: u8,
    entries: &'entry [BundleEntry],
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ManifestV2 {
    version: u8,
    entries: Vec<BundleEntry>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct LegacyEntry {
    name: String,
    bytes: u64,
    sha256: String,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct ManifestV1 {
    entries: Vec<LegacyEntry>,
}

pub(super) fn manifest_bytes(entries: &[BundleEntry]) -> RelayResult<Vec<u8>> {
    Ok(serde_json::to_vec(&ManifestV2View {
        version: 2,
        entries,
    })?)
}

pub(super) struct ArchiveManifest {
    pub(super) version: u8,
    pub(super) header: &'static [u8],
    pub(super) encoded: Vec<u8>,
    pub(super) trailer: [u8; TRAILER_BYTES as usize],
    pub(super) entries: Vec<BundleEntry>,
}

pub(super) fn read_manifest(
    input: &mut File,
    file_bytes: u64,
    limits: &BundleLimits,
) -> RelayResult<ArchiveManifest> {
    let bad_format = || {
        error(
            "RELAY_BUNDLE_FORMAT_INVALID",
            "invalid bundle magic or file size",
        )
    };
    if file_bytes <= MIN_ARCHIVE_BYTES {
        return Err(bad_format());
    }
    let mut probe = [0; MAGIC_V2.len()];
    input.read_exact(&mut probe).map_err(read_error)?;
    let (version, header) = if probe.starts_with(MAGIC_V2) {
        (2, MAGIC_V2)
    } else if probe.starts_with(MAGIC_V1) {
        (1, MAGIC_V1)
    } else {
        return Err(bad_format());
    };

    let trailer_offset = file_bytes - TRAILER_BYTES;
    let mut trailer = [0; TRAILER_BYTES as usize];
    input.seek(SeekFrom::Start(trailer_offset))?;
    input.read_exact(&mut trailer).map_err(read_error)?;
    let manifest_len = u32::from_be_bytes(trailer) as usize;
    if manifest_len == 0 || manifest_len > limits.max_manifest_bytes {
        return Err(invalid_manifest());
    }
    let manifest_offset = trailer_offset
        .checked_sub(manifest_len as u64)
        .filter(|offset| *offset >= header.len() as u64)
        .ok_or_else(invalid_manifest)?;
    let mut encoded = vec![0; manifest_len];
    input.seek(SeekFrom::Start(manifest_offset))?;
    input.read_exact(&mut encoded).map_err(read_error)?;

    let entries = if version == 2 {
        let manifest: ManifestV2 =
            serde_json::from_slice(&encoded).map_err(|_| invalid_manifest())?;
        if manifest.version != version {
            return Err(invalid_manifest());
        }
        manifest.entries
    } else {
        let manifest: ManifestV1 =
            serde_json::from_slice(&encoded).map_err(|_| invalid_manifest())?;
        if encoded != serde_json::to_vec(&manifest)? {
            return Err(invalid_manifest());
        }
        manifest
            .entries
            .into_iter()
            .map(|entry| BundleEntry {
                name: entry.name,
                raw_bytes: entry.bytes,
                stored_bytes: entry.bytes,
                compression: BundleCompression::None,
                sha256: entry.sha256,
            })
            .collect()
    };
    if entries.is_empty() || entries.len() > limits.max_files {
        return Err(invalid_manifest());
    }
    let mut remaining = manifest_offset - header.len() as u64;
    let mut names = HashSet::new();
    let mut extracted = 0u64;
    for entry in &entries {
        check_unique(&entry.name, &mut names)?;
        if !is_hash(&entry.sha256)
            || (entry.compression == BundleCompression::None
                && entry.stored_bytes != entry.raw_bytes)
        {
            return Err(invalid_manifest());
        }
        if entry.raw_bytes > limits.max_file_bytes {
            return Err(error(
                "RELAY_BUNDLE_ENTRY_TOO_LARGE",
                "bundle entry exceeds the configured file size limit",
            ));
        }
        extracted = extracted
            .checked_add(entry.raw_bytes)
            .filter(|sum| *sum <= limits.max_extracted_bytes)
            .ok_or_else(extracted_too_large)?;
        if entry.compression == BundleCompression::Lz4
            && (entry.raw_bytes > MAX_LZ4_READ || entry.stored_bytes > MAX_LZ4_READ)
        {
            return Err(too_large());
        }
        remaining = remaining
            .checked_sub(entry.stored_bytes)
            .ok_or_else(invalid_manifest)?;
    }
    if remaining != 0 || (version == 2 && encoded != manifest_bytes(&entries)?) {
        return Err(invalid_manifest());
    }
    input.seek(SeekFrom::Start(header.len() as u64))?;
    Ok(ArchiveManifest {
        version,
        header,
        encoded,
        trailer,
        entries,
    })
}

fn entry_extension(name: &str) -> String {
    match name.rfind('.') {
        Some(index) if index != 0 => name[index..].to_ascii_lowercase(),
        _ => String::new(),
    }
}

pub(super) fn detect_compression(
    input: &mut File,
    name: &str,
    raw: u64,
    mode: BundleCompression,
    scratch: &mut [u8],
) -> RelayResult<BundleCompression> {
    use BundleCompression::{Deflate, Lz4, None};
    if mode == None || raw < 128 {
        return Ok(None);
    }
    let extension = entry_extension(name);
    match extension.as_str() {
        ".txt" | ".md" | ".markdown" | ".json" | ".jsonl" | ".ndjson" | ".js" | ".mjs" | ".cjs"
        | ".ts" | ".tsx" | ".jsx" | ".rs" | ".py" | ".go" | ".java" | ".c" | ".cc" | ".cpp"
        | ".h" | ".hpp" | ".cs" | ".rb" | ".php" | ".sh" | ".bash" | ".zsh" | ".bat" | ".cmd"
        | ".yaml" | ".yml" | ".toml" | ".ini" | ".cfg" | ".conf" | ".env" | ".xml" | ".html"
        | ".htm" | ".css" | ".scss" | ".less" | ".svg" | ".csv" | ".tsv" | ".sql" | ".log"
        | ".diff" | ".patch" | ".lock" => {
            return Ok(if mode == Lz4 && raw <= MAX_LZ4_WRITE {
                Lz4
            } else {
                Deflate
            });
        }
        ".png" | ".jpg" | ".jpeg" | ".webp" | ".gif" | ".avif" | ".heic" | ".ico" | ".bmp"
        | ".mp3" | ".mp4" | ".mkv" | ".mov" | ".avi" | ".webm" | ".ogg" | ".flac" | ".aac"
        | ".m4a" | ".wav" | ".zip" | ".gz" | ".tgz" | ".7z" | ".rar" | ".bz2" | ".xz" | ".zst"
        | ".lz4" | ".br" | ".pdf" | ".docx" | ".xlsx" | ".pptx" | ".woff" | ".woff2" | ".jar"
        | ".apk" | ".wasm" => return Ok(None),
        _ if raw < 4096 => return Ok(None),
        _ => {}
    }
    let sample_len = raw.min(scratch.len() as u64) as usize;
    input
        .read_exact(&mut scratch[..sample_len])
        .map_err(read_error)?;
    input.seek(SeekFrom::Start(0))?;
    let mut encoder = DeflateEncoder::new(Vec::new(), Compression::fast());
    encoder.write_all(&scratch[..sample_len])?;
    let compressed = encoder.finish()?;
    Ok(if compressed.len() * 100 < sample_len * 82 {
        Deflate
    } else {
        None
    })
}

pub(super) struct ArchiveWriter<'file> {
    file: &'file mut File,
    digest: Sha256,
    pub(super) bytes: u64,
    limit: u64,
    over_limit: bool,
}

impl<'file> ArchiveWriter<'file> {
    pub(super) fn new(file: &'file mut File, limit: u64) -> Self {
        Self {
            file,
            limit,
            digest: Sha256::new(),
            bytes: 0,
            over_limit: false,
        }
    }

    pub(super) fn append(&mut self, bytes: &[u8]) -> RelayResult<()> {
        self.write_all(bytes).map_err(|err| self.failure(err))
    }

    fn failure(&self, err: io::Error) -> RelayError {
        if self.over_limit {
            too_large()
        } else {
            read_error(err)
        }
    }

    pub(super) fn finish(self) -> RelayResult<(u64, [u8; 32])> {
        self.file.sync_all()?;
        if self.file.metadata()?.len() != self.bytes {
            return Err(error(
                "RELAY_BUNDLE_SIZE_MISMATCH",
                "stored bundle length differs from bytes written",
            ));
        }
        Ok((self.bytes, self.digest.finalize().into()))
    }
}

impl Write for ArchiveWriter<'_> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if bytes.len() as u64 > self.limit - self.bytes {
            self.over_limit = true;
            return Err(io::Error::other("bundle capacity exceeded"));
        }
        let written = self.file.write(bytes)?;
        self.bytes += written as u64;
        self.digest.update(&bytes[..written]);
        Ok(written)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.file.flush()
    }
}

fn stream_input(
    input: &mut File,
    output: &mut impl Write,
    mut remaining: u64,
    scratch: &mut [u8],
    hash: &mut Sha256,
) -> io::Result<()> {
    while remaining != 0 {
        let chunk = remaining.min(scratch.len() as u64) as usize;
        input.read_exact(&mut scratch[..chunk])?;
        output.write_all(&scratch[..chunk])?;
        hash.update(&scratch[..chunk]);
        remaining -= chunk as u64;
    }
    Ok(())
}

pub(super) fn pack_entry(
    input: &mut File,
    archive: &mut ArchiveWriter<'_>,
    raw_bytes: u64,
    compression: BundleCompression,
    scratch: &mut [u8],
) -> RelayResult<(u64, String)> {
    let start = archive.bytes;
    let mut digest = Sha256::new();
    match compression {
        BundleCompression::None => stream_input(input, archive, raw_bytes, scratch, &mut digest)
            .map_err(|err| archive.failure(err))?,
        BundleCompression::Deflate => {
            let compression_result = (|| -> io::Result<()> {
                let mut encoder = DeflateEncoder::new(&mut *archive, Compression::fast());
                stream_input(input, &mut encoder, raw_bytes, scratch, &mut digest)?;
                encoder.finish()?;
                Ok(())
            })();
            compression_result.map_err(|err| archive.failure(err))?;
        }
        BundleCompression::Lz4 => {
            let mut plain = Vec::with_capacity(raw_bytes as usize);
            stream_input(input, &mut plain, raw_bytes, scratch, &mut digest).map_err(read_error)?;
            let encoded = lz4_flex::block::compress_prepend_size(&plain);
            for chunk in encoded.chunks(CHUNK_BYTES) {
                archive.append(chunk)?;
            }
        }
    }
    Ok((archive.bytes - start, hex::encode(digest.finalize())))
}

fn unpack_deflate(
    input: &mut File,
    raw: &mut File,
    entry: &BundleEntry,
    archive_digest: &mut Sha256,
    entry_digest: &mut Sha256,
    compressed: &mut [u8],
    plain: &mut [u8],
) -> RelayResult<()> {
    let mut decoder = Decompress::new(false);
    let mut remaining = entry.stored_bytes;
    let (mut start, mut end) = (0, 0);
    loop {
        if start == end && remaining > 0 {
            end = remaining.min(compressed.len() as u64) as usize;
            input
                .read_exact(&mut compressed[..end])
                .map_err(read_error)?;
            archive_digest.update(&compressed[..end]);
            remaining -= end as u64;
            start = 0;
        }
        let old_in = decoder.total_in();
        let old_out = decoder.total_out();
        let status = decoder
            .decompress(&compressed[start..end], plain, FlushDecompress::None)
            .map_err(|_| invalid_compression())?;
        let used = (decoder.total_in() - old_in) as usize;
        let produced = (decoder.total_out() - old_out) as usize;
        if decoder.total_out() > entry.raw_bytes {
            return Err(size_mismatch());
        }
        raw.write_all(&plain[..produced])?;
        entry_digest.update(&plain[..produced]);
        start += used;
        if status == Status::StreamEnd {
            if start != end || remaining != 0 {
                return Err(invalid_compression());
            }
            return if decoder.total_out() == entry.raw_bytes {
                Ok(())
            } else {
                Err(size_mismatch())
            };
        }
        if used == 0 && produced == 0 {
            return Err(invalid_compression());
        }
    }
}

pub(super) fn extract_entry(
    input: &mut File,
    raw: &mut File,
    entry: &BundleEntry,
    archive_digest: &mut Sha256,
    scratch: &mut [u8],
    plain: &mut [u8],
) -> RelayResult<()> {
    let mut entry_digest = Sha256::new();
    match entry.compression {
        BundleCompression::None => {
            let mut remaining = entry.stored_bytes;
            while remaining != 0 {
                let chunk = remaining.min(scratch.len() as u64) as usize;
                let bytes = &mut scratch[..chunk];
                input.read_exact(bytes).map_err(read_error)?;
                raw.write_all(bytes)?;
                entry_digest.update(&*bytes);
                archive_digest.update(&*bytes);
                remaining -= chunk as u64;
            }
        }
        BundleCompression::Deflate => unpack_deflate(
            input,
            raw,
            entry,
            archive_digest,
            &mut entry_digest,
            scratch,
            plain,
        )?,
        BundleCompression::Lz4 => {
            let mut stored = vec![0; entry.stored_bytes as usize];
            for chunk in stored.chunks_mut(CHUNK_BYTES) {
                input.read_exact(chunk).map_err(read_error)?;
                archive_digest.update(chunk);
            }
            let length = stored
                .get(..4)
                .and_then(|prefix| prefix.try_into().ok())
                .map(u32::from_le_bytes)
                .ok_or_else(invalid_compression)?;
            if u64::from(length) != entry.raw_bytes {
                return Err(size_mismatch());
            }
            if length == 0 {
                if stored.len() != 4 {
                    return Err(invalid_compression());
                }
            } else {
                let mut decoded = vec![0; length as usize];
                let actual = lz4_flex::block::decompress_into(&stored[4..], &mut decoded)
                    .map_err(|_| invalid_compression())?;
                if actual != decoded.len() {
                    return Err(size_mismatch());
                }
                for chunk in decoded.chunks(CHUNK_BYTES) {
                    raw.write_all(chunk)?;
                    entry_digest.update(chunk);
                }
            }
        }
    }
    if hex::encode(entry_digest.finalize()) != entry.sha256 {
        return Err(error(
            "RELAY_BUNDLE_ENTRY_HASH_MISMATCH",
            "bundle entry content does not match its SHA-256",
        ));
    }
    if raw.metadata()?.len() != entry.raw_bytes {
        return Err(size_mismatch());
    }
    raw.sync_all()?;
    Ok(())
}

fn manifest_mac(
    key: &[u8],
    encoded: &[u8],
    archive_digest: &[u8; 32],
) -> RelayResult<Hmac<Sha256>> {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).map_err(|_| auth_error())?;
    if key.is_empty() {
        return Err(auth_error());
    }
    mac.update(HMAC_DOMAIN);
    mac.update(archive_digest);
    mac.update(encoded);
    Ok(mac)
}

pub(super) fn auth_error() -> RelayError {
    error(
        "RELAY_BUNDLE_HMAC_INVALID",
        "bundle manifest authentication failed",
    )
}

pub(super) fn authenticate(
    key: &[u8],
    encoded: &[u8],
    archive_digest: &[u8; 32],
) -> RelayResult<String> {
    Ok(hex::encode(
        manifest_mac(key, encoded, archive_digest)?
            .finalize()
            .into_bytes(),
    ))
}

pub(super) fn verify_mac(
    key: &[u8],
    tag: &str,
    encoded: &[u8],
    archive_digest: &[u8; 32],
) -> RelayResult<()> {
    if !is_hash(tag) {
        return Err(auth_error());
    }
    let mut decoded = [0; 32];
    hex::decode_to_slice(tag, &mut decoded).map_err(|_| auth_error())?;
    manifest_mac(key, encoded, archive_digest)?
        .verify_slice(&decoded)
        .map_err(|_| auth_error())
}
