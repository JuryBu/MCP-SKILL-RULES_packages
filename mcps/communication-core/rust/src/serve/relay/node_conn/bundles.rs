use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tokio::io::AsyncReadExt;
use tokio::task::spawn_blocking;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

use super::super::protocol::{
    decode_hybrid_frame_payload, encode_hybrid_frame, encode_json_frame, frame_type,
    BUNDLE_UPLOAD_CHUNK_BYTES,
};
use super::super::tls::parse_sha256_hex;
use super::super::{RelayError, RelayResult};
use super::session::{definitive_rejection, remote_error, Key, Shared};
use super::{deadline, invalid_ack, request_id, CloudNodeConnection};

const DEFAULT_IDLE_UPLOAD: Duration = Duration::from_secs(45);
const DEFAULT_IDLE_DOWNLOAD: Duration = Duration::from_secs(30);
const MAX_ACTIVE_UPLOADS: usize = 4;

#[derive(Clone)]
pub struct BundleUploadRequest {
    pub bundle_id: String,
    pub bundle_path: PathBuf,
    pub bundle_sha256: String,
    pub total_bytes: u64,
    pub target_entity: String,
    pub expected_receivers: Vec<String>,
    pub access_token: Option<String>,
    pub ttl_sec: u64,
    pub timeout: Option<Duration>,
    pub idle_timeout: Option<Duration>,
    pub(crate) complete_timeout: Option<Duration>,
}

impl BundleUploadRequest {
    pub fn new(
        bundle_id: impl Into<String>,
        bundle_path: impl Into<PathBuf>,
        bundle_sha256: impl Into<String>,
        total_bytes: u64,
        target_entity: impl Into<String>,
    ) -> Self {
        Self {
            bundle_id: bundle_id.into(),
            bundle_path: bundle_path.into(),
            bundle_sha256: bundle_sha256.into(),
            total_bytes,
            target_entity: target_entity.into(),
            expected_receivers: Vec::new(),
            access_token: None,
            ttl_sec: 172_800,
            timeout: None,
            idle_timeout: None,
            complete_timeout: None,
        }
    }
}

#[derive(Clone, Debug)]
pub struct BundleDownloadRequest {
    pub bundle_id: String,
    pub out_file_path: PathBuf,
    pub expected_sha256: String,
    pub total_bytes: u64,
    pub timeout: Option<Duration>,
    pub idle_timeout: Option<Duration>,
}

impl BundleDownloadRequest {
    pub fn new(
        bundle_id: impl Into<String>,
        out_file_path: impl Into<PathBuf>,
        expected_sha256: impl Into<String>,
        total_bytes: u64,
    ) -> Self {
        Self {
            bundle_id: bundle_id.into(),
            out_file_path: out_file_path.into(),
            expected_sha256: expected_sha256.into(),
            total_bytes,
            timeout: None,
            idle_timeout: None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BundleDownloadResult {
    pub bundle_id: String,
    pub out_file_path: PathBuf,
    pub total_bytes: u64,
    pub sha256: String,
    pub node_id: String,
}

impl CloudNodeConnection {
    pub async fn upload_bundle_file(
        &self,
        options: &BundleUploadRequest,
        cancel: &CancellationToken,
    ) -> RelayResult<Value> {
        let expected_hash = bundle_hash(&options.bundle_id, &options.bundle_sha256)?;
        if options.target_entity.trim().is_empty() {
            return Err(local_error(
                "BUNDLE_CONFIG_INVALID",
                "missing bundle target entity",
            ));
        }
        let session = &self.inner.session;
        let until = deadline(
            options
                .timeout
                .unwrap_or_else(|| transfer_timeout(options.total_bytes)),
        );
        let idle = options.idle_timeout.unwrap_or(DEFAULT_IDLE_UPLOAD);
        session
            .check_open(until, cancel)
            .map_err(RelayError::before_send)?;
        let _upload = ActiveUpload::new(&session.shared, &options.bundle_id)?;

        let file = session
            .until(until, cancel, tokio::fs::File::open(&options.bundle_path))
            .await
            .map_err(RelayError::before_send)?;
        let mut file =
            file.map_err(|_| local_error("BUNDLE_READ_FAILED", "could not open bundle input"))?;
        let metadata = session
            .until(until, cancel, file.metadata())
            .await
            .map_err(RelayError::before_send)?
            .map_err(|_| local_error("BUNDLE_READ_FAILED", "could not inspect bundle input"))?;
        if !metadata.is_file() || metadata.len() != options.total_bytes {
            return Err(local_error(
                "BUNDLE_SIZE_MISMATCH",
                "bundle input size did not match",
            ));
        }

        let sha256 = hex::encode(expected_hash);
        let mut init = json!({
            "bundle_id": options.bundle_id,
            "bundle_sha256": sha256,
            "total_bytes": options.total_bytes,
            "target_entity": options.target_entity,
            "expected_receivers": options.expected_receivers,
            "ttl_sec": options.ttl_sec,
        });
        if let Some(token) = options
            .access_token
            .as_ref()
            .filter(|token| !token.is_empty())
        {
            init["access_token"] = Value::String(token.clone());
        }
        let init_reply = self
            .request_json(
                "binit",
                frame_type::BUNDLE_UPLOAD_INIT,
                frame_type::BUNDLE_COMPLETE,
                &init,
                until.min(deadline(idle.min(Duration::from_secs(60)))),
                cancel,
            )
            .await
            .map_err(|error| label_timeout(error, "BUNDLE_UPLOAD_TIMEOUT"))?;
        check_bundle_reply(
            &init_reply,
            &options.bundle_id,
            &expected_hash,
            options.total_bytes,
        )?;
        match status(&init_reply) {
            Some("ALREADY_EXISTS") => return Ok(self.upload_reply(init_reply, true)),
            Some("READY_TO_STREAM") => {}
            Some("ERROR") => {
                let error = remote_error(&init_reply, "error_code");
                return Err(match error.code.as_str() {
                    "NODE_DRAINING" | "BUNDLE_TOO_LARGE" => error.before_send(),
                    "ACCESS_PIN_REQUIRED" | "BUNDLE_CONFLICT" => definitive_rejection(error),
                    _ => error.unknown(),
                });
            }
            _ => return Err(invalid_ack("unexpected bundle initialization status")),
        }

        let started = Instant::now();
        let mut hasher = Sha256::new();
        let mut chunk = vec![0; BUNDLE_UPLOAD_CHUNK_BYTES];
        let mut offset = 0u64;
        while offset < options.total_bytes {
            let remaining = (options.total_bytes - offset).min(chunk.len() as u64) as usize;
            let progress_until = until.min(deadline(idle));
            let num_read = session
                .until(progress_until, cancel, file.read(&mut chunk[..remaining]))
                .await
                .map_err(|error| upload_progress_error(error, progress_until, until))?
                .map_err(|_| {
                    RelayError::new("BUNDLE_READ_FAILED", "could not read bundle input").unknown()
                })?;
            if num_read == 0 {
                return Err(
                    RelayError::new("BUNDLE_SIZE_MISMATCH", "bundle input was truncated").unknown(),
                );
            }
            hasher.update(&chunk[..num_read]);
            let header = json!({"bundle_id": options.bundle_id, "offset": offset});
            session
                .write(progress_until, cancel, || {
                    encode_hybrid_frame(frame_type::BUNDLE_CHUNK, &header, &chunk[..num_read])
                })
                .await
                .map_err(|error| upload_progress_error(error, progress_until, until))?;
            offset += num_read as u64;
        }
        let progress_until = until.min(deadline(idle));
        let extra = session
            .until(progress_until, cancel, file.read(&mut chunk[..1]))
            .await
            .map_err(|error| upload_progress_error(error, progress_until, until))?
            .map_err(|_| {
                RelayError::new("BUNDLE_READ_FAILED", "could not read bundle input").unknown()
            })?;
        if extra != 0 {
            return Err(
                RelayError::new("BUNDLE_SIZE_MISMATCH", "bundle input grew during upload")
                    .unknown(),
            );
        }
        let actual: [u8; 32] = hasher.finalize().into();
        if !bool::from(actual.ct_eq(&expected_hash)) {
            return Err(RelayError::new(
                "BUNDLE_HASH_MISMATCH",
                "bundle input SHA-256 did not match",
            )
            .unknown());
        }
        let complete_cap = options
            .complete_timeout
            .or(options.idle_timeout)
            .map_or(Duration::from_secs(180), |limit| {
                limit.min(Duration::from_secs(180))
            });
        let completed = self
            .request_json(
                "bfin",
                frame_type::BUNDLE_COMPLETE,
                frame_type::BUNDLE_COMPLETE,
                &json!({"bundle_id": options.bundle_id, "finish": true}),
                until.min(deadline(complete_cap)),
                cancel,
            )
            .await
            .map_err(|error| label_timeout(error, "BUNDLE_UPLOAD_TIMEOUT").unknown())?;
        check_bundle_reply(
            &completed,
            &options.bundle_id,
            &expected_hash,
            options.total_bytes,
        )?;
        match status(&completed) {
            Some("STORED" | "ALREADY_EXISTS") => {
                if options.total_bytes > 0 {
                    let sample =
                        options.total_bytes as f64 / started.elapsed().as_secs_f64().max(0.001);
                    let mut metrics = session.shared.metrics.lock().unwrap();
                    metrics.ewma_upload_bps = Some(
                        metrics
                            .ewma_upload_bps
                            .map_or(sample, |prior| prior * 0.6 + sample * 0.4),
                    );
                }
                Ok(self.upload_reply(completed, false))
            }
            Some("ERROR") => Err(remote_error(&completed, "error_code").unknown()),
            _ => Err(invalid_ack("unexpected bundle completion status")),
        }
    }

    pub async fn download_bundle_file(
        &self,
        options: &BundleDownloadRequest,
        cancel: &CancellationToken,
    ) -> RelayResult<BundleDownloadResult> {
        let expected_hash = bundle_hash(&options.bundle_id, &options.expected_sha256)?;
        let session = &self.inner.session;
        let until = deadline(
            options
                .timeout
                .unwrap_or_else(|| transfer_timeout(options.total_bytes)),
        );
        let idle = options.idle_timeout.unwrap_or(DEFAULT_IDLE_DOWNLOAD);
        session
            .check_open(until, cancel)
            .map_err(RelayError::before_send)?;
        let dest = options.out_file_path.clone();
        let mut part = spawn_blocking(move || PartFile::create(&dest))
            .await
            .map_err(|_| local_error("BUNDLE_WRITE_FAILED", "bundle part creation failed"))?
            .map_err(RelayError::before_send)?;
        let request_id = request_id("bdl");
        let request = json!({"req_id": request_id, "bundle_id": options.bundle_id, "offset": 0});
        let mut response = session
            .request(
                Key::Request(request_id),
                frame_type::BUNDLE_DOWNLOAD_RES,
                until.min(deadline(idle)),
                cancel,
                || encode_json_frame(frame_type::BUNDLE_DOWNLOAD_REQ, &request),
            )
            .await
            .map_err(|error| label_timeout(error, "BUNDLE_DOWNLOAD_TIMEOUT"))?;

        let mut offset = 0u64;
        let mut hasher = Sha256::new();
        loop {
            let progress_until = until.min(deadline(idle));
            let frame = response
                .frame(progress_until, cancel)
                .await
                .map_err(|error| label_timeout(error, "BUNDLE_DOWNLOAD_TIMEOUT"))?;
            let (header, data) =
                decode_hybrid_frame_payload(&frame.payload).map_err(RelayError::unknown)?;
            if header.get("bundle_id").and_then(Value::as_str) != Some(options.bundle_id.as_str()) {
                return Err(invalid_ack("download bundle identity did not match"));
            }
            if header.get("offset").and_then(Value::as_u64) != Some(offset) {
                return Err(RelayError::new(
                    "BUNDLE_OFFSET_MISMATCH",
                    "download chunk was out of order",
                )
                .unknown());
            }
            let next = offset.checked_add(data.len() as u64);
            if header.get("total_bytes").and_then(Value::as_u64) != Some(options.total_bytes)
                || next.map_or(true, |next| next > options.total_bytes)
            {
                return Err(RelayError::new(
                    "BUNDLE_SIZE_MISMATCH",
                    "download total did not match",
                )
                .unknown());
            }
            let Some(eof) = header.get("eof").and_then(Value::as_bool) else {
                return Err(invalid_ack("download chunk is missing its end flag"));
            };
            if eof && next != Some(options.total_bytes) {
                return Err(RelayError::new(
                    "BUNDLE_SIZE_MISMATCH",
                    "download ended before its declared total",
                )
                .unknown());
            }
            if !eof && data.is_empty() {
                return Err(invalid_ack("download chunk made no progress"));
            }
            if !data.is_empty() {
                hasher.update(data);
                let data_start = frame.payload.len() - data.len();
                part = spawn_blocking(move || {
                    part.append(&frame.payload[data_start..])?;
                    Ok::<_, RelayError>(part)
                })
                .await
                .map_err(|_| {
                    RelayError::new("BUNDLE_WRITE_FAILED", "bundle part writer failed").unknown()
                })?
                .map_err(RelayError::unknown)?;
                offset = next.expect("checked download offset");
            }
            check_download_deadline(until, cancel)?;
            if eof {
                break;
            }
        }
        drop(response);
        let actual: [u8; 32] = hasher.finalize().into();
        if !bool::from(actual.ct_eq(&expected_hash)) {
            return Err(RelayError::new(
                "BUNDLE_SHA256_MISMATCH",
                "downloaded bundle SHA-256 did not match",
            )
            .unknown());
        }

        part = spawn_blocking(move || {
            part.sync_and_close()?;
            Ok::<_, RelayError>(part)
        })
        .await
        .map_err(|_| RelayError::new("BUNDLE_WRITE_FAILED", "bundle part sync failed").unknown())?
        .map_err(RelayError::unknown)?;
        check_download_deadline(until, cancel)?;
        let dest = options.out_file_path.clone();
        spawn_blocking(move || part.publish(&dest))
            .await
            .map_err(|_| {
                RelayError::new("BUNDLE_WRITE_FAILED", "bundle publication failed").unknown()
            })?
            .map_err(RelayError::unknown)?;
        Ok(BundleDownloadResult {
            bundle_id: options.bundle_id.clone(),
            out_file_path: options.out_file_path.clone(),
            total_bytes: offset,
            sha256: hex::encode(actual),
            node_id: self.node_id().to_owned(),
        })
    }

    pub async fn send_bundle_release_ack(
        &self,
        bundle_id: &str,
        receiver_peer: &str,
        cancel: &CancellationToken,
    ) -> RelayResult<()> {
        validate_id(bundle_id)?;
        if receiver_peer != self.inner.peer_id {
            return Err(local_error(
                "BUNDLE_CONFIG_INVALID",
                "release receiver is not the authenticated peer",
            ));
        }
        self.inner
            .session
            .write(deadline(self.inner.request_timeout), cancel, || {
                encode_json_frame(
                    frame_type::BUNDLE_RELEASE_ACK,
                    &json!({"bundle_id": bundle_id, "receiver_peer": receiver_peer}),
                )
            })
            .await
    }

    fn upload_reply(&self, mut value: Value, skipped: bool) -> Value {
        value["node_id"] = json!(self.node_id());
        value["skippedUpload"] = json!(skipped);
        value
    }
}

fn check_download_deadline(until: Instant, cancel: &CancellationToken) -> RelayResult<()> {
    if cancel.is_cancelled() {
        Err(super::session::cancelled().unknown())
    } else if Instant::now() >= until {
        Err(RelayError::new("BUNDLE_DOWNLOAD_TIMEOUT", "bundle deadline exceeded").unknown())
    } else {
        Ok(())
    }
}

fn check_bundle_reply(value: &Value, id: &str, hash: &[u8; 32], bytes: u64) -> RelayResult<()> {
    if value.get("bundle_id").and_then(Value::as_str) != Some(id) {
        return Err(invalid_ack("bundle response identity did not match"));
    }
    if value
        .get("total_bytes")
        .filter(|value| !value.is_null())
        .is_some_and(|value| value.as_u64() != Some(bytes))
        || value
            .get("bundle_sha256")
            .filter(|value| !value.is_null())
            .is_some_and(|value| {
                value
                    .as_str()
                    .and_then(parse_sha256_hex)
                    .map_or(true, |digest| !bool::from(digest.ct_eq(hash)))
            })
    {
        return Err(invalid_ack(
            "bundle response data did not match the requested bundle",
        ));
    }
    Ok(())
}

fn status(value: &Value) -> Option<&str> {
    value.get("status").and_then(Value::as_str)
}

fn bundle_hash(id: &str, sha256: &str) -> RelayResult<[u8; 32]> {
    validate_id(id)?;
    parse_sha256_hex(sha256)
        .ok_or_else(|| local_error("BUNDLE_CONFIG_INVALID", "invalid bundle SHA-256"))
}

fn validate_id(id: &str) -> RelayResult<()> {
    let stem = id
        .split('.')
        .next()
        .unwrap_or_default()
        .to_ascii_uppercase();
    let numbered_device = (stem.starts_with("COM") || stem.starts_with("LPT"))
        && matches!(stem.as_bytes(), [_, _, _, b'1'..=b'9']);
    if id.is_empty()
        || id.len() > 128
        || id.contains("..")
        || id.ends_with('.')
        || !id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
        || matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || numbered_device
    {
        return Err(local_error(
            "BUNDLE_CONFIG_INVALID",
            "invalid bundle identifier",
        ));
    }
    Ok(())
}

pub(crate) fn transfer_timeout(bytes: u64) -> Duration {
    let seconds = bytes.saturating_add(204_799) / 204_800;
    Duration::from_secs(60 + seconds.min(840))
}

fn upload_progress_error(error: RelayError, progress_until: Instant, until: Instant) -> RelayError {
    label_timeout(
        error,
        if progress_until < until {
            "BUNDLE_UPLOAD_STALLED"
        } else {
            "BUNDLE_UPLOAD_TIMEOUT"
        },
    )
    .unknown()
}

fn label_timeout(mut error: RelayError, code: &'static str) -> RelayError {
    if error.code == "REQUEST_TIMEOUT" {
        error.code = code.to_string();
    }
    error
}

fn local_error(code: &str, message: &str) -> RelayError {
    RelayError::new(code, message).before_send()
}

struct ActiveUpload<'connection> {
    shared: &'connection Shared,
    id: &'connection str,
}

impl<'connection> ActiveUpload<'connection> {
    fn new(shared: &'connection Shared, id: &'connection str) -> RelayResult<Self> {
        let mut uploads = shared.uploads.lock().unwrap();
        if uploads.len() >= MAX_ACTIVE_UPLOADS || !uploads.insert(id.to_owned()) {
            return Err(local_error(
                "NODE_BUSY",
                "relay bundle upload limit or duplicate",
            ));
        }
        Ok(Self { shared, id })
    }
}

impl Drop for ActiveUpload<'_> {
    fn drop(&mut self) {
        self.shared.uploads.lock().unwrap().remove(self.id);
    }
}

struct PartFile {
    path: PathBuf,
    file: Option<File>,
    published: bool,
}

impl PartFile {
    fn create(destination: &Path) -> RelayResult<Self> {
        if destination.file_name().is_none() {
            return Err(local_error(
                "BUNDLE_CONFIG_INVALID",
                "invalid bundle output path",
            ));
        }
        let path =
            destination.with_file_name(format!(".crly-{}.part", uuid::Uuid::new_v4().simple()));
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let file = options.open(&path).map_err(|_| {
            RelayError::new("BUNDLE_WRITE_FAILED", "could not create bundle part file")
        })?;
        Ok(Self {
            path,
            file: Some(file),
            published: false,
        })
    }

    fn append(&mut self, bytes: &[u8]) -> RelayResult<()> {
        self.file
            .as_mut()
            .expect("part file open")
            .write_all(bytes)
            .map_err(|_| RelayError::new("BUNDLE_WRITE_FAILED", "could not write bundle part file"))
    }

    fn sync_and_close(&mut self) -> RelayResult<()> {
        self.file
            .take()
            .expect("part file open")
            .sync_all()
            .map_err(|_| RelayError::new("BUNDLE_WRITE_FAILED", "could not sync bundle part file"))
    }

    fn publish(mut self, destination: &Path) -> RelayResult<()> {
        fs::rename(&self.path, destination).map_err(|_| {
            RelayError::new("BUNDLE_WRITE_FAILED", "could not publish verified bundle")
        })?;
        self.published = true;
        Ok(())
    }
}

impl Drop for PartFile {
    fn drop(&mut self) {
        drop(self.file.take());
        if !self.published {
            let _ = fs::remove_file(&self.path);
        }
    }
}
