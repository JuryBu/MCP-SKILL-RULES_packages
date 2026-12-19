use super::paths::{self, Dir, Grant, IO_ERROR, Root};
use super::storage::{self, CHUNK_BYTES, FILE_BYTES};
use crate::{App, sha, text};
use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use image::{DynamicImage, ImageFormat, ImageReader, Limits, codecs::jpeg::JpegEncoder};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::collections::VecDeque;
use std::fs;
use std::io::{self, BufReader, Read, Seek, SeekFrom, Write};
use std::sync::{Arc, Mutex};

const MAX_LIST: usize = 256;
const LIST_SCAN: usize = 4096;
const IMAGE_ENCODED: usize = 192 * 1024;
const IMAGE_BYTES: usize = IMAGE_ENCODED / 4 * 3;
const IMAGE_INPUT_BYTES: u64 = 16 * 1024 * 1024;
const IMAGE_ALLOC_BYTES: u64 = 16 * 1024 * 1024;
const IMAGE_PIXELS: u64 = 4_194_304;

fn permitted_file(parent: &Dir, name: &str) -> Result<Option<fs::File>> {
    match paths::file_open(parent, name, false, true) {
        Ok(file) => Ok(file),
        Err(error) if error.to_string().starts_with("WORKSPACE_OUT_OF_BOUNDS") => Ok(None),
        Err(error) => Err(error),
    }
}

fn visible(
    dir: &Dir,
    prefix: &str,
    grant: &Grant,
    depth: usize,
    budget: &mut usize,
) -> Result<bool> {
    if grant.permits(prefix) {
        return Ok(true);
    }
    if depth >= 48 || *budget == 0 {
        return Ok(false);
    }
    for entry in fs::read_dir(dir.path()).context(IO_ERROR)? {
        if *budget == 0 {
            return Ok(false);
        }
        *budget -= 1;
        let entry = entry.context(IO_ERROR)?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        let path = format!("{prefix}/{name}");
        if paths::relative(&path).is_err() {
            continue;
        }
        let meta = fs::symlink_metadata(entry.path()).context(IO_ERROR)?;
        if paths::redirected(&meta) {
            continue;
        }
        if meta.is_dir() {
            if let Some(child) = dir.child(name, false)?
                && visible(&child, &path, grant, depth + 1, budget)?
            {
                return Ok(true);
            }
        } else if meta.is_file() && grant.permits(&path) && permitted_file(dir, name)?.is_some() {
            return Ok(true);
        }
    }
    Ok(false)
}

pub(super) fn list(app: &App, task: &Value, args: &Value) -> Result<Value> {
    let root = Root::parse(text(args, "root")?)?;
    let subdir = match args.get("subdir") {
        Some(value) => value.as_str().context("INVALID_ARGUMENT subdir")?,
        None => "",
    };
    if !subdir.is_empty() {
        paths::relative(subdir)?;
    }
    let mut entries = BTreeMap::new();
    let mut truncated = false;
    let prefix = if subdir.is_empty() {
        String::new()
    } else {
        format!("{subdir}/")
    };
    if root == Root::Workspace {
        let grant = Grant::open(app, task, false)?;
        grant.check_list()?;
        if let Some(dir) = grant.dir.subdir(subdir, false)? {
            let mut budget = LIST_SCAN;
            for entry in fs::read_dir(dir.path()).context(IO_ERROR)? {
                if entries.len() == MAX_LIST || budget == 0 {
                    truncated = true;
                    break;
                }
                budget -= 1;
                let entry = entry.context(IO_ERROR)?;
                let name = entry.file_name();
                let Some(name) = name.to_str() else { continue };
                let path = format!("{prefix}{name}");
                if paths::relative(&path).is_err() {
                    continue;
                }
                let meta = fs::symlink_metadata(entry.path()).context(IO_ERROR)?;
                if paths::redirected(&meta) {
                    continue;
                }
                if meta.is_dir() {
                    let child = dir.child(name, false)?.context(IO_ERROR)?;
                    if visible(&child, &path, &grant, 0, &mut budget)? {
                        entries
                            .insert(path.clone(), json!({"rel_path": path, "kind": "directory"}));
                    }
                } else if meta.is_file()
                    && grant.permits(&path)
                    && permitted_file(&dir, name)?.is_some()
                {
                    entries.insert(
                        path.clone(),
                        json!({"rel_path": path, "kind": "file", "total_bytes": meta.len()}),
                    );
                }
            }
            truncated |= budget == 0;
        }
    } else if let Some(dir) = paths::root_for(app, task, root, false)?
        && let Some(dir) = dir.subdir(subdir, false)?
    {
        for entry in storage::manifest(task, root)? {
            if root == Root::Outbox && !storage::root_of(entry) {
                continue;
            }
            let path = paths::relative(text(entry, "rel_path")?)?;
            let Some(rest) = path.strip_prefix(&prefix).filter(|name| !name.is_empty()) else {
                continue;
            };
            let (name, is_dir) = rest
                .split_once('/')
                .map_or((rest, false), |(name, _)| (name, true));
            let child = format!("{prefix}{name}");
            if entries.contains_key(&child) {
                continue;
            }
            if entries.len() == MAX_LIST {
                truncated = true;
                break;
            }
            if is_dir {
                if dir.child(name, false)?.is_some() {
                    entries.insert(
                        child.clone(),
                        json!({"rel_path": child, "kind": "directory"}),
                    );
                }
            } else if paths::file_open(&dir, name, false, false)?.is_some() {
                entries.insert(
                    child.clone(),
                    json!({
                        "rel_path": child, "kind": "file", "total_bytes": entry["total_bytes"],
                        "sha256": entry["sha256"],
                    }),
                );
            }
        }
    }
    Ok(
        json!({"root": root.name(), "subdir": subdir, "entries": entries.into_values().collect::<Vec<_>>(), "truncated": truncated}),
    )
}

const BLOCK_BYTES: usize = 32 * 1024;
const VERIFIED_FILES: usize = 64;
type BlockMap = Arc<Vec<[u8; 32]>>;
static VERIFIED: Mutex<VecDeque<(String, BlockMap)>> = Mutex::new(VecDeque::new());

fn verified_blocks(digest: &str) -> Option<BlockMap> {
    VERIFIED
        .lock()
        .ok()?
        .iter()
        .find(|(key, _)| key == digest)
        .map(|(_, blocks)| blocks.clone())
}

fn remember_blocks(cache: &mut VecDeque<(String, BlockMap)>, digest: String, blocks: BlockMap) {
    cache.retain(|(key, _)| key != &digest);
    if cache.len() == VERIFIED_FILES {
        cache.pop_back();
    }
    cache.push_front((digest, blocks));
}

#[cfg(test)]
mod cache_tests;

pub(super) fn chunk(app: &App, task: &Value, args: &Value) -> Result<(Value, super::IoEffect)> {
    let root = Root::parse(text(args, "root")?)?;
    let path = paths::relative(text(args, "rel_path")?)?;
    let offset = storage::number(args, "offset")?;
    let length = storage::number(args, "length")?;
    ensure!(length <= CHUNK_BYTES as u64, "CHUNK_TOO_LARGE");
    let encoding = match args.get("encoding") {
        Some(_) => text(args, "encoding")?,
        None => "base64",
    };
    ensure!(
        matches!(encoding, "utf8" | "base64"),
        "INVALID_ARGUMENT encoding"
    );
    let mut file = storage::open_record(app, task, root, path)?;
    let meta = file.metadata().context(IO_ERROR)?;
    ensure!(meta.len() <= FILE_BYTES, "FILE_TOO_LARGE");
    ensure!(
        offset <= meta.len(),
        "WORKSPACE_RANGE_INVALID 起点超出文件长度"
    );
    let total = meta.len();
    let expected = if root != Root::Workspace {
        let record = storage::record(task, root, path)?.context("WORKSPACE_NOT_FOUND")?;
        ensure!(
            record["total_bytes"].as_u64() == Some(total) && meta.permissions().readonly(),
            "ARTIFACT_CHECKSUM_MISMATCH"
        );
        Some(storage::hash_arg(record, "sha256")?)
    } else {
        None
    };
    let verified = expected.and_then(verified_blocks);
    let end = (offset + length).min(total);
    let mut requested = Vec::with_capacity(length as usize);
    let mut buffer = [0u8; BLOCK_BYTES];
    let mut position = if verified.is_some() {
        offset / (BLOCK_BYTES as u64) * BLOCK_BYTES as u64
    } else {
        0
    };
    let until = if verified.is_some() { end } else { total };
    let mut checksums = Vec::new();
    let mut hash = Sha256::new();
    file.seek(SeekFrom::Start(position)).context(IO_ERROR)?;
    while position < until {
        let size = (total - position).min(BLOCK_BYTES as u64) as usize;
        file.read_exact(&mut buffer[..size]).context(IO_ERROR)?;
        let next = position + size as u64;
        if let Some(blocks) = &verified {
            let actual: [u8; 32] = Sha256::digest(&buffer[..size]).into();
            ensure!(
                blocks.get(position as usize / BLOCK_BYTES) == Some(&actual),
                "ARTIFACT_CHECKSUM_MISMATCH"
            );
        } else {
            hash.update(&buffer[..size]);
            if expected.is_some() {
                checksums.push(Sha256::digest(&buffer[..size]).into());
            }
        }
        let start = position.max(offset);
        let stop = next.min(end);
        if start < stop {
            requested.extend_from_slice(
                &buffer[(start - position) as usize..(stop - position) as usize],
            );
        }
        position = next;
    }
    let current = file.metadata().context(IO_ERROR)?;
    ensure!(
        meta.len() == total
            && current.len() == total
            && meta.modified().ok() == current.modified().ok(),
        "WORKSPACE_FILE_CHANGED 读取期间文件发生变化"
    );
    let file_hash = if let (Some(digest), Some(_)) = (expected, verified) {
        digest.to_owned()
    } else {
        let digest = hex::encode(hash.finalize());
        if let Some(expected) = expected {
            ensure!(digest == expected, "ARTIFACT_CHECKSUM_MISMATCH");
            if let Ok(mut cache) = VERIFIED.lock() {
                remember_blocks(&mut cache, digest.clone(), Arc::new(checksums));
            }
        }
        digest
    };
    let chunk_hash = sha(&requested);
    let actual = requested.len() as u64;
    let data = match encoding {
        "utf8" => String::from_utf8(requested)
            .context("WORKSPACE_UTF8_INVALID 该字节区间不是完整 UTF-8，请改用 base64")?,
        _ => STANDARD.encode(requested),
    };
    let effect = if actual == 0 {
        super::IoEffect::None
    } else {
        super::IoEffect::Activity
    };
    Ok((
        json!({
            "data": data, "offset": offset, "length": actual, "total_bytes": total,
            "eof": offset + actual == total, "chunk_sha256": chunk_hash, "file_sha256": file_hash,
        }),
        effect,
    ))
}

struct PreviewBytes {
    bytes: Vec<u8>,
    full: bool,
}

impl Write for PreviewBytes {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if self.bytes.len() + bytes.len() > IMAGE_BYTES {
            self.full = true;
            return Err(io::Error::other("IMAGE_TOO_LARGE"));
        }
        self.bytes.extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn jpeg(mut image: DynamicImage, mut dim: u32) -> Result<(Vec<u8>, u32, u32)> {
    if image.width().max(image.height()) > dim {
        image = image.thumbnail(dim, dim);
    }
    if image.has_alpha() {
        let mut rgba = image.into_rgba8();
        for pixel in rgba.pixels_mut() {
            let alpha = u32::from(pixel[3]);
            for channel in &mut pixel.0[..3] {
                *channel = ((u32::from(*channel) * alpha + 255 * (255 - alpha) + 127) / 255) as u8;
            }
            pixel[3] = 255;
        }
        image = DynamicImage::ImageRgba8(rgba);
    }
    let mut rgb = image.into_rgb8();
    dim = rgb.width().max(rgb.height());
    loop {
        for quality in [86, 70, 54, 40] {
            let mut target = PreviewBytes {
                bytes: Vec::new(),
                full: false,
            };
            let result = JpegEncoder::new_with_quality(&mut target, quality).encode_image(&rgb);
            if result.is_ok() {
                return Ok((target.bytes, rgb.width(), rgb.height()));
            }
            ensure!(target.full, "IMAGE_ENCODING_ERROR");
        }
        ensure!(dim > 1, "IMAGE_TOO_LARGE");
        dim = (dim * 3 / 4).max(1);
        rgb = DynamicImage::ImageRgb8(rgb).thumbnail(dim, dim).into_rgb8();
    }
}

pub(super) fn image(app: &App, task: &Value, args: &Value) -> Result<Value> {
    let root = Root::parse(text(args, "root")?)?;
    let path = paths::relative(text(args, "rel_path")?)?;
    let max_dim = if args.get("max_dim").is_some() {
        storage::number(args, "max_dim")?
    } else {
        1536
    };
    ensure!((1..=2048).contains(&max_dim), "INVALID_ARGUMENT max_dim");
    let mut file = storage::open_record(app, task, root, path)?;
    let original_meta = file.metadata().context(IO_ERROR)?;
    ensure!(
        original_meta.len() <= IMAGE_INPUT_BYTES,
        "IMAGE_TOO_LARGE 原图过大，请分块读取原文件"
    );
    let mut prefix = [0u8; 16];
    let read = file.read(&mut prefix).context(IO_ERROR)?;
    let format = image::guess_format(&prefix[..read]).context("IMAGE_FORMAT_UNSUPPORTED")?;
    let original_mime = match format {
        ImageFormat::Png => "image/png",
        ImageFormat::Jpeg => "image/jpeg",
        ImageFormat::WebP => "image/webp",
        ImageFormat::Gif => "image/gif",
        _ => bail!("IMAGE_FORMAT_UNSUPPORTED"),
    };
    let (size, checksum) = storage::digest(&mut file, IMAGE_INPUT_BYTES, None)?;
    if root != Root::Workspace {
        let manifest = storage::record(task, root, path)?.context("WORKSPACE_NOT_FOUND")?;
        ensure!(
            manifest["sha256"] == checksum && manifest["total_bytes"].as_u64() == Some(size),
            "ARTIFACT_CHECKSUM_MISMATCH"
        );
    }
    file.seek(SeekFrom::Start(0)).context(IO_ERROR)?;
    let mut limits = Limits::default();
    limits.max_image_width = Some(8_192);
    limits.max_image_height = Some(8_192);
    limits.max_alloc = Some(IMAGE_ALLOC_BYTES);
    let mut reader = ImageReader::with_format(BufReader::new(&mut file), format);
    reader.limits(limits.clone());
    let (width, height) = reader.into_dimensions().context("IMAGE_DECODE_ERROR")?;
    ensure!(
        width != 0 && height != 0 && u64::from(width) * u64::from(height) <= IMAGE_PIXELS,
        "IMAGE_TOO_LARGE 原图像素数超出预览上限，请分块读取原文件"
    );
    file.seek(SeekFrom::Start(0)).context(IO_ERROR)?;
    let mut reader = ImageReader::with_format(BufReader::new(&mut file), format);
    reader.limits(limits);
    let decoded = reader.decode().context("IMAGE_DECODE_ERROR")?;
    let (preview, mime, preview_width, preview_height) =
        if size <= IMAGE_BYTES as u64 && u64::from(width.max(height)) <= max_dim {
            drop(decoded);
            file.seek(SeekFrom::Start(0)).context(IO_ERROR)?;
            let mut bytes = Vec::with_capacity(size as usize);
            (&mut file)
                .take(size + 1)
                .read_to_end(&mut bytes)
                .context(IO_ERROR)?;
            ensure!(sha(&bytes) == checksum, "WORKSPACE_FILE_CHANGED");
            (bytes, original_mime, width, height)
        } else {
            let (bytes, final_width, final_height) = jpeg(decoded, max_dim as u32)?;
            (bytes, "image/jpeg", final_width, final_height)
        };
    let current = file.metadata().context(IO_ERROR)?;
    ensure!(
        original_meta.len() == size
            && current.len() == size
            && original_meta.modified().ok() == current.modified().ok(),
        "WORKSPACE_FILE_CHANGED"
    );
    let data = STANDARD.encode(preview);
    ensure!(data.len() <= IMAGE_ENCODED, "IMAGE_TOO_LARGE");
    let mut result = json!({
        "rel_path": path, "width": width, "height": height, "mime_type": original_mime,
        "total_bytes": size, "file_sha256": checksum,
        "preview_width": preview_width, "preview_height": preview_height,
        "_image": {"type": "image", "data": data, "mimeType": mime},
    });
    if task["provider"] == "gemini_web" {
        result["warning"] = json!(
            "Gemini 网页端可能只传回图片信息。若看不到图像，请勿猜测或用 Base64 填充上下文；请尽快调用 release_task，建议用 attachments 传图或改派 dot。"
        );
    }
    Ok(result)
}
