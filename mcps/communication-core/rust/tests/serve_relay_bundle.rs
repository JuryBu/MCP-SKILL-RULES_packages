use comm_core::serve::relay::bundle::{
    extract_bundle, extract_bundle_authenticated, extract_bundle_for_frame, pack_bundle,
    pack_bundle_authenticated, BundleCompression, BundleEntry, BundleExpectation, BundleFileSpec,
    BundleLimits, BundleManifestAuth,
};
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;
use uuid::Uuid;

const V2: &[u8] = b"CATRELAY-PURE-DATA-V2\n";
const V1: &[u8] = b"NAPCAT-PURE-DATA-V1\n";
const KEY: &[u8] = b"synthetic-bundle-fixture-key";

struct Fixture(PathBuf);

impl Fixture {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!("serve-relay-bundle-{}", Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        Self(root)
    }

    fn dir(&self, name: &str) -> PathBuf {
        let path = self.0.join(name);
        fs::create_dir(&path).unwrap();
        path
    }

    fn path(&self, name: &str) -> PathBuf {
        self.0.join(name)
    }

    fn roots(&self) -> Vec<PathBuf> {
        vec![self.0.clone()]
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        if self.0.parent() == Some(std::env::temp_dir().as_path()) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
}

fn sha(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn put_file(dir: &Path, name: &str, content: &[u8]) -> BundleFileSpec {
    let path = dir.join(name);
    fs::write(&path, content).unwrap();
    BundleFileSpec {
        path,
        name: name.into(),
    }
}

fn no_partial(parent: &Path) {
    assert!(
        fs::read_dir(parent).unwrap().all(|entry| {
            let name = entry.unwrap().file_name();
            !name.to_string_lossy().ends_with(".part")
        }),
        "partial directory left under {parent:?}"
    );
}

#[derive(Serialize)]
struct TestManifest<'entries> {
    version: u8,
    entries: &'entries [BundleEntry],
}

fn store_test_archive(path: &Path, magic: &[u8], stored: &[u8], manifest: &[u8]) {
    let mut output = fs::File::create(path).unwrap();
    output.write_all(magic).unwrap();
    output.write_all(stored).unwrap();
    output.write_all(manifest).unwrap();
    output
        .write_all(&(manifest.len() as u32).to_be_bytes())
        .unwrap();
}

fn store_v2(path: &Path, stored: &[u8], entries: &[BundleEntry]) {
    let manifest = serde_json::to_vec(&TestManifest {
        version: 2,
        entries,
    })
    .unwrap();
    store_test_archive(path, V2, stored, &manifest);
}

fn entry(
    name: &str,
    raw: &[u8],
    stored_bytes: usize,
    compression: BundleCompression,
) -> BundleEntry {
    BundleEntry {
        name: name.into(),
        raw_bytes: raw.len() as u64,
        stored_bytes: stored_bytes as u64,
        compression,
        sha256: sha(raw),
    }
}

fn node(script: &str, args: &[&Path], other: &[&str]) -> Value {
    let module =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../cloud-relay/src/pure-data-bundle.mjs");
    assert!(module.is_file());
    let result = Command::new("node")
        .args([
            "--max-old-space-size=64",
            "--input-type=module",
            "--eval",
            script,
            "--",
        ])
        .arg(module)
        .args(args)
        .args(other)
        .output()
        .expect("Node must be installed for the wire interoperability test");
    assert!(
        result.status.success(),
        "Node fixture failed: {}",
        String::from_utf8_lossy(&result.stderr)
    );
    serde_json::from_slice(&result.stdout).unwrap()
}

fn wire_fixtures(dir: &Path) -> (Vec<BundleFileSpec>, Vec<(Vec<u8>, BundleCompression)>) {
    let mut seed = 0x5934_2aa7_u32;
    let noise: Vec<_> = (0..96 * 1024)
        .map(|_| {
            seed ^= seed << 13;
            seed ^= seed >> 17;
            seed ^= seed << 5;
            seed as u8
        })
        .collect();
    let equality = [
        (
            "说明.txt",
            b"bounded binary interoperability\n".repeat(9_000),
            BundleCompression::Lz4,
        ),
        (
            "data.bin",
            b"unknown extension gets a compressibility probe".repeat(6_000),
            BundleCompression::Deflate,
        ),
        ("picture.png", vec![13; 164_001], BundleCompression::None),
        ("opaque.part01", noise, BundleCompression::None),
        ("empty.txt", Vec::new(), BundleCompression::None),
        (
            "large.log",
            vec![42; 4 * 1024 * 1024 + 17],
            BundleCompression::Deflate,
        ),
    ];
    equality
        .into_iter()
        .map(|(name, contents, mode)| (put_file(dir, name, &contents), (contents, mode)))
        .unzip()
}

#[test]
fn node_packs_v2_rust_extracts_bytes_and_preserves_the_frame() {
    let fixture = Fixture::new();
    let inputs = fixture.dir("inputs");
    let work = fixture.dir("node-work");
    let (specs, equality) = wire_fixtures(&inputs);
    let names =
        serde_json::to_string(&specs.iter().map(|spec| &spec.name).collect::<Vec<_>>()).unwrap();
    let receipt = node(
        r#"
        import {pathToFileURL} from 'node:url';
        import path from 'node:path';
        const [module, input, work, names] = process.argv.slice(1);
        const {packPureDataBundle} = await import(pathToFileURL(module));
        const files = JSON.parse(names).map(name => ({name,filePath:path.join(input,name)}));
        const archive = await packPureDataBundle({workDir:work,files,compress:'lz4'});
        console.log(JSON.stringify(archive));
    "#,
        &[&inputs, &work],
        &[&names],
    );
    let path = PathBuf::from(receipt["bundlePath"].as_str().unwrap());
    let frame = json!({
        "op":"send", "raw_payload_json":{"body":"保留原文", "nested":[1, {"flag":true}]},
        "bundle_ref":{
            "bundle_id":"bnd_synthetic", "transport":"lan_direct", "node_id":null,
            "bundle_sha256":receipt["bundleSha256"], "total_bytes":receipt["totalBytes"],
            "original_names":{"说明.txt":"原名.txt"}, "extension":{"generation":3},
        },
    });
    let result = extract_bundle_for_frame(
        &path,
        &fixture.path("rust-files"),
        &fixture.roots(),
        frame.clone(),
        &BundleLimits::default(),
    )
    .unwrap();
    assert_eq!(result.frame, frame);
    assert_eq!(result.original_name("说明.txt"), "原名.txt");
    assert_eq!(result.original_name("large.log"), "large.log");
    assert_eq!(result.bundle.version, 2);
    assert_eq!(result.bundle.total_bytes, fs::metadata(path).unwrap().len());
    assert_eq!(
        result.bundle.bundle_sha256,
        receipt["bundleSha256"].as_str().unwrap()
    );
    assert_eq!(result.bundle.files.len(), specs.len());
    for (file, (contents, mode)) in result.bundle.files.iter().zip(equality) {
        assert_eq!(file.compression, mode);
        assert_eq!(file.bytes, contents.len() as u64);
        assert_eq!(file.sha256, sha(&contents));
        assert_eq!(fs::read(&file.file_path).unwrap(), contents);
    }
    no_partial(&fixture.0);
}

#[test]
fn rust_packs_v2_node_extracts_and_independently_computes_the_detached_tag() {
    let fixture = Fixture::new();
    let input = fixture.dir("input");
    let work = fixture.dir("rust-work");
    let (specs, equality) = wire_fixtures(&input);
    let archive = pack_bundle_authenticated(
        &work,
        &specs,
        &fixture.roots(),
        BundleCompression::Lz4,
        &BundleLimits::default(),
        KEY,
    )
    .unwrap();
    let wired = archive.bind_frame(json!({
        "meta":{"unchanged":true},
        "bundle_ref":{"node_id":null, "bundle_id":"bnd_kept", "extra":[1,2], "original_names":{"说明.txt":"别名"}},
    })).unwrap();
    let archive = wired.bundle;
    assert_eq!(wired.frame["meta"]["unchanged"], true);
    assert!(wired.frame["bundle_ref"]["node_id"].is_null());
    assert_eq!(wired.frame["bundle_ref"]["bundle_id"], "bnd_kept");
    assert_eq!(wired.frame["bundle_ref"]["extra"], json!([1, 2]));
    assert_eq!(
        wired.frame["bundle_ref"]["original_names"]["说明.txt"],
        "别名"
    );
    assert_eq!(
        wired.frame["bundle_ref"]["bundle_sha256"],
        archive.bundle_sha256
    );
    let size = archive.total_bytes.to_string();
    let out = fixture.path("node-files");
    let result = node(
        r#"
        import {pathToFileURL} from 'node:url';
        import {createHash,createHmac} from 'node:crypto';
        import {readFile} from 'node:fs/promises';
        const [module,bundlePath,outDir,sha256,bytes,key] = process.argv.slice(1);
        const {extractPureDataBundle} = await import(pathToFileURL(module));
        const extracted = await extractPureDataBundle({bundlePath,outDir,expected:{sha256,bytes:Number(bytes)}});
        const archive = await readFile(bundlePath);
        const trailer = archive.length - 4;
        const manifest = archive.subarray(trailer - archive.readUInt32BE(trailer),trailer);
        const manifestSha = createHash('sha256').update(manifest).digest('hex');
        const manifestMac = createHmac('sha256',key).update('CATRELAY-PURE-DATA-V2-MANIFEST\0').update(Buffer.from(sha256,'hex')).update(manifest).digest('hex');
        console.log(JSON.stringify({extracted, manifestSha, manifestMac}));
    "#,
        &[&archive.bundle_path, &out],
        &[
            &archive.bundle_sha256,
            &size,
            std::str::from_utf8(KEY).unwrap(),
        ],
    );
    assert_eq!(result["manifestSha"], archive.manifest_sha256);
    assert_eq!(
        result["manifestMac"].as_str(),
        archive.manifest_hmac.as_deref()
    );
    assert_eq!(result["extracted"]["bundleSha256"], archive.bundle_sha256);
    let files = result["extracted"]["files"].as_array().unwrap();
    assert_eq!(files.len(), specs.len());
    for (index, ((file, spec), (contents, mode))) in
        files.iter().zip(specs).zip(equality).enumerate()
    {
        assert_eq!(file["name"], spec.name);
        assert_eq!(archive.entries[index].compression, mode);
        assert_eq!(file["bytes"], contents.len() as u64);
        assert_eq!(file["sha256"], sha(&contents));
        assert_eq!(fs::read(out.join(&spec.name)).unwrap(), contents);
    }
    no_partial(&work);
}

#[test]
fn rejects_unsafe_names_and_case_insensitive_duplicates_before_publish() {
    let fixture = Fixture::new();
    let work = fixture.dir("work");
    let safe = put_file(&fixture.0, "source.txt", b"fixture");
    let archive = fixture.path("bad.v2");
    let out = fixture.path("out");
    let limits = BundleLimits::default();
    for bad in [
        "../escape.txt",
        "a/b.txt",
        "a\\b.txt",
        "CON",
        "NUL.log",
        "COM¹.log",
        "CONOUT$",
        "data.txt:stream",
        "bad\0name",
        "trail.",
        " trail",
        "name\u{7f}",
        "\u{feff}name",
    ] {
        let spec = BundleFileSpec {
            name: bad.into(),
            ..safe.clone()
        };
        let err = pack_bundle(
            &work,
            &[spec],
            &fixture.roots(),
            BundleCompression::None,
            &limits,
        )
        .unwrap_err();
        assert!(err.known_unsent());
        assert_eq!(err.code, "RELAY_BUNDLE_NAME_INVALID", "{bad:?}");
        store_v2(
            &archive,
            b"",
            &[entry(bad, b"", 0, BundleCompression::None)],
        );
        assert_eq!(
            extract_bundle(&archive, &out, &fixture.roots(), None, &limits)
                .unwrap_err()
                .code,
            "RELAY_BUNDLE_NAME_INVALID",
            "{bad:?}"
        );
    }
    let duplicate = BundleFileSpec {
        name: "SOURCE.TXT".into(),
        ..safe.clone()
    };
    assert_eq!(
        pack_bundle(
            &work,
            &[safe, duplicate],
            &fixture.roots(),
            BundleCompression::None,
            &limits
        )
        .unwrap_err()
        .code,
        "RELAY_BUNDLE_DUPLICATE_NAME"
    );
    store_v2(
        &archive,
        b"",
        &[
            entry("One.txt", b"", 0, BundleCompression::None),
            entry("one.txt", b"", 0, BundleCompression::None),
        ],
    );
    assert_eq!(
        extract_bundle(&archive, &out, &fixture.roots(), None, &limits)
            .unwrap_err()
            .code,
        "RELAY_BUNDLE_DUPLICATE_NAME"
    );
    assert!(!out.exists());
    assert!(!fixture.path("escape.txt").exists());
    assert_eq!(fs::read_dir(&work).unwrap().count(), 0);
    no_partial(&fixture.0);
}

#[test]
fn checks_actual_sizes_hash_and_authentication_and_cleans_staged_files() {
    let fixture = Fixture::new();
    let work = fixture.dir("work");
    let first_bytes = vec![73; 70 * 1024];
    let first = put_file(&fixture.0, "first.png", &first_bytes);
    let second = put_file(&fixture.0, "second.png", b"synthetic payload");
    let specs = [first, second];
    let limits = BundleLimits::default();
    let roots = fixture.roots();
    let archive =
        pack_bundle_authenticated(&work, &specs, &roots, BundleCompression::None, &limits, KEY)
            .unwrap();
    let ok = extract_bundle_authenticated(
        &archive.bundle_path,
        &fixture.path("authenticated"),
        &roots,
        Some(&archive.expectation()),
        &limits,
        BundleManifestAuth {
            key: KEY,
            tag: archive.manifest_hmac.as_deref().unwrap(),
        },
    )
    .unwrap();
    assert_eq!(ok.files[0].bytes, first_bytes.len() as u64);
    assert_eq!(ok.manifest_sha256, archive.manifest_sha256);
    assert_eq!(fs::read(&ok.files[0].file_path).unwrap(), first_bytes);
    let out = fixture.path("should-not-exist");
    let bad = BundleExpectation {
        bytes: Some(archive.total_bytes),
        sha256: Some("0".repeat(64)),
    };
    assert_eq!(
        extract_bundle(&archive.bundle_path, &out, &roots, Some(&bad), &limits)
            .unwrap_err()
            .code,
        "RELAY_BUNDLE_HASH_MISMATCH"
    );
    let mut bad = archive.expectation();
    bad.bytes = Some(archive.total_bytes + 1);
    assert_eq!(
        extract_bundle(&archive.bundle_path, &out, &roots, Some(&bad), &limits)
            .unwrap_err()
            .code,
        "RELAY_BUNDLE_SIZE_MISMATCH"
    );
    let tag = archive.manifest_hmac.as_deref().unwrap();
    let wrong_tag = "0".repeat(64);
    for auth in [
        BundleManifestAuth {
            key: b"other synthetic key",
            tag,
        },
        BundleManifestAuth {
            key: KEY,
            tag: &wrong_tag,
        },
    ] {
        assert_eq!(
            extract_bundle_authenticated(&archive.bundle_path, &out, &roots, None, &limits, auth)
                .unwrap_err()
                .code,
            "RELAY_BUNDLE_HMAC_INVALID"
        );
        no_partial(&fixture.0);
    }

    let tampered = fixture.path("tampered.v2");
    let mut data = fs::read(&archive.bundle_path).unwrap();
    data[V2.len() + first_bytes.len() + 1] ^= 0x11;
    fs::write(&tampered, data).unwrap();
    assert_eq!(
        extract_bundle(&tampered, &out, &roots, None, &limits)
            .unwrap_err()
            .code,
        "RELAY_BUNDLE_ENTRY_HASH_MISMATCH"
    );
    assert!(!out.exists());
    no_partial(&fixture.0);

    for (strict, code) in [
        (
            BundleLimits {
                max_file_bytes: 32,
                ..limits
            },
            "RELAY_BUNDLE_ENTRY_TOO_LARGE",
        ),
        (
            BundleLimits {
                max_extracted_bytes: first_bytes.len() as u64,
                ..limits
            },
            "RELAY_BUNDLE_EXTRACTED_TOO_LARGE",
        ),
        (
            BundleLimits {
                max_bundle_bytes: archive.total_bytes - 1,
                ..limits
            },
            "RELAY_BUNDLE_TOO_LARGE",
        ),
    ] {
        assert_eq!(
            extract_bundle(&archive.bundle_path, &out, &roots, None, &strict)
                .unwrap_err()
                .code,
            code
        );
        let err = pack_bundle(&work, &specs, &roots, BundleCompression::None, &strict).unwrap_err();
        assert_eq!(err.code, code);
        assert!(err.known_unsent());
        assert!(!out.exists());
        no_partial(&work);
    }
    let manifest_capped = BundleLimits {
        max_manifest_bytes: 64,
        ..limits
    };
    assert_eq!(
        pack_bundle(
            &work,
            &specs,
            &roots,
            BundleCompression::None,
            &manifest_capped
        )
        .unwrap_err()
        .code,
        "RELAY_BUNDLE_TOO_LARGE"
    );
    assert_eq!(
        extract_bundle(&archive.bundle_path, &out, &roots, None, &manifest_capped)
            .unwrap_err()
            .code,
        "RELAY_BUNDLE_MANIFEST_INVALID"
    );
    let count_capped = BundleLimits {
        max_files: 1,
        ..limits
    };
    assert_eq!(
        pack_bundle(
            &work,
            &specs,
            &roots,
            BundleCompression::None,
            &count_capped
        )
        .unwrap_err()
        .code,
        "RELAY_BUNDLE_FILE_COUNT"
    );
    assert_eq!(
        extract_bundle(&archive.bundle_path, &out, &roots, None, &count_capped)
            .unwrap_err()
            .code,
        "RELAY_BUNDLE_MANIFEST_INVALID"
    );
    assert_eq!(fs::read_dir(&work).unwrap().count(), 1);
    no_partial(&work);
}

#[test]
fn rejects_noncanonical_manifest_and_invalid_deflate_or_lz4_boundaries() {
    let fixture = Fixture::new();
    let archive = fixture.path("invalid.v2");
    let out = fixture.path("out");
    let root = fixture.roots();
    let limits = BundleLimits::default();
    let good = entry("fixture.txt", b"hello", 5, BundleCompression::None);
    let mut manifest = serde_json::to_vec(&TestManifest {
        version: 2,
        entries: &[good],
    })
    .unwrap();
    manifest.insert(0, b' ');
    store_test_archive(&archive, V2, b"hello", &manifest);
    assert_eq!(
        extract_bundle(&archive, &out, &root, None, &limits)
            .unwrap_err()
            .code,
        "RELAY_BUNDLE_MANIFEST_INVALID"
    );

    let large = vec![0x71; 256 * 1024];
    let mut compressor =
        flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::fast());
    compressor.write_all(&large).unwrap();
    let deflated = compressor.finish().unwrap();
    store_v2(
        &archive,
        &deflated,
        &[entry(
            "small.txt",
            &large[..1],
            deflated.len(),
            BundleCompression::Deflate,
        )],
    );
    assert_eq!(
        extract_bundle(&archive, &out, &root, None, &limits)
            .unwrap_err()
            .code,
        "RELAY_BUNDLE_ENTRY_SIZE_MISMATCH"
    );
    let truncated = &deflated[..deflated.len() - 1];
    store_v2(
        &archive,
        truncated,
        &[entry(
            "truncated.txt",
            &large,
            truncated.len(),
            BundleCompression::Deflate,
        )],
    );
    assert_eq!(
        extract_bundle(&archive, &out, &root, None, &limits)
            .unwrap_err()
            .code,
        "RELAY_BUNDLE_COMPRESSION_INVALID"
    );
    let mut trailing = deflated;
    trailing.push(0xff);
    store_v2(
        &archive,
        &trailing,
        &[entry(
            "trailing.txt",
            &large,
            trailing.len(),
            BundleCompression::Deflate,
        )],
    );
    assert_eq!(
        extract_bundle(&archive, &out, &root, None, &limits)
            .unwrap_err()
            .code,
        "RELAY_BUNDLE_COMPRESSION_INVALID"
    );

    let too_big_lz4 = u32::MAX.to_le_bytes();
    store_v2(
        &archive,
        &too_big_lz4,
        &[entry("lz4.txt", b"", 4, BundleCompression::Lz4)],
    );
    assert_eq!(
        extract_bundle(&archive, &out, &root, None, &limits)
            .unwrap_err()
            .code,
        "RELAY_BUNDLE_ENTRY_SIZE_MISMATCH"
    );
    assert!(!out.exists());
    no_partial(&fixture.0);
    let empty_lz4 = 0u32.to_le_bytes();
    store_v2(
        &archive,
        &empty_lz4,
        &[entry("empty.txt", b"", 4, BundleCompression::Lz4)],
    );
    let verified = extract_bundle(&archive, &out, &root, None, &limits).unwrap();
    assert_eq!(verified.files[0].bytes, 0);
    assert!(fs::read(&verified.files[0].file_path).unwrap().is_empty());
}

#[test]
fn accepts_node_legacy_v1_and_does_not_clobber_existing_output() {
    let fixture = Fixture::new();
    let archive = fixture.path("legacy.v1");
    let legacy = b"synthetic V1";
    let manifest = format!(
        r#"{{"entries":[{{"name":"legacy.txt","bytes":{},"sha256":"{}"}}]}}"#,
        legacy.len(),
        sha(legacy)
    );
    store_test_archive(&archive, V1, legacy, manifest.as_bytes());
    let out = fixture.dir("existing");
    fs::write(out.join("sentinel.txt"), b"do not modify").unwrap();
    let limits = BundleLimits::default();
    assert_eq!(
        extract_bundle(&archive, &out, &fixture.roots(), None, &limits)
            .unwrap_err()
            .code,
        "RELAY_BUNDLE_OUTPUT_EXISTS"
    );
    assert_eq!(
        fs::read(out.join("sentinel.txt")).unwrap(),
        b"do not modify"
    );
    assert_eq!(fs::read_dir(out).unwrap().count(), 1);
    let result = extract_bundle(
        &archive,
        &fixture.path("new"),
        &fixture.roots(),
        None,
        &limits,
    )
    .unwrap();
    assert_eq!(result.version, 1);
    assert_eq!(fs::read(&result.files[0].file_path).unwrap(), legacy);
    no_partial(&fixture.0);
}

#[test]
fn concurrent_extractors_publish_once_without_leaving_partial_outputs() {
    use std::sync::{Arc, Barrier};

    let fixture = Fixture::new();
    let input = fixture.dir("input");
    let work = fixture.dir("work");
    let content = vec![57; 1024 * 1024 + 7];
    let spec = put_file(&input, "raw.bin", &content);
    let limits = BundleLimits::default();
    let roots = fixture.roots();
    let packed = pack_bundle(&work, &[spec], &roots, BundleCompression::None, &limits).unwrap();
    let out = fixture.path("published");
    let barrier = Arc::new(Barrier::new(2));
    let result = std::thread::scope(|scope| {
        let contenders: Vec<_> = (0..2)
            .map(|_| {
                let barrier = Arc::clone(&barrier);
                let roots = &roots;
                let out = &out;
                let packed = &packed;
                scope.spawn(move || {
                    barrier.wait();
                    extract_bundle(
                        &packed.bundle_path,
                        out,
                        roots,
                        Some(&packed.expectation()),
                        &limits,
                    )
                })
            })
            .collect();
        contenders
            .into_iter()
            .map(|contender| contender.join().unwrap())
            .collect::<Vec<_>>()
    });
    assert_eq!(result.iter().filter(|value| value.is_ok()).count(), 1);
    let rejection = result
        .iter()
        .find_map(|value| value.as_ref().err())
        .unwrap();
    assert_eq!(rejection.code, "RELAY_BUNDLE_OUTPUT_EXISTS");
    assert_eq!(fs::read(out.join("raw.bin")).unwrap(), content);
    no_partial(&fixture.0);
}

#[test]
fn requires_explicit_roots_and_rejects_adjacent_paths() {
    let fixture = Fixture::new();
    let allowed = fixture.dir("allowed");
    let adjacent = fixture.dir("allowed-neighbor");
    let legitimate = put_file(&allowed, "ok.txt", b"known root");
    let foreign = put_file(&adjacent, "outside.txt", b"synthetic adjacent content");
    let work = fixture.dir("work");
    let roots = vec![allowed.clone()];
    let limits = BundleLimits::default();
    let rejected =
        pack_bundle(&work, &[foreign], &roots, BundleCompression::None, &limits).unwrap_err();
    assert_eq!(rejected.code, "relay_attachment_path_not_allowed");
    let unlisted = BundleFileSpec::new(
        fixture.path("unlisted-missing").join("fixture.txt"),
        "fixture.txt",
    );
    let rejected =
        pack_bundle(&work, &[unlisted], &roots, BundleCompression::None, &limits).unwrap_err();
    assert_eq!(rejected.code, "relay_attachment_path_not_allowed");
    // Plan 16: empty roots allows packing ordinary non-sensitive local files while STILL
    // rejecting sensitive credentials (`.env`, `.sqlite`) and STILL rejecting empty roots on extract!
    let packed_unrestricted = pack_bundle(
        &work,
        &[legitimate.clone()],
        &[],
        BundleCompression::None,
        &limits,
    )
    .unwrap();
    let sensitive = put_file(&allowed, ".env", b"SECRET_TOKEN=demo");
    let rejected_sensitive = pack_bundle(
        &work,
        &[sensitive],
        &[],
        BundleCompression::None,
        &limits,
    )
    .unwrap_err();
    assert_eq!(rejected_sensitive.code, "relay_attachment_path_not_allowed");
    let rejected_extract_empty = extract_bundle(
        &packed_unrestricted.bundle_path,
        &fixture.path("out-empty"),
        &[],
        None,
        &limits,
    )
    .unwrap_err();
    assert_eq!(
        rejected_extract_empty.code,
        "relay_attachment_path_not_allowed"
    );
    let relative = BundleFileSpec {
        path: PathBuf::from("relative.txt"),
        name: "fixture.txt".into(),
    };
    assert_eq!(
        pack_bundle(&work, &[relative], &roots, BundleCompression::None, &limits)
            .unwrap_err()
            .code,
        "RELAY_BUNDLE_PATH_INVALID"
    );
    let packed = pack_bundle(
        &work,
        &[legitimate],
        &roots,
        BundleCompression::None,
        &limits,
    )
    .unwrap();
    let after = extract_bundle(
        &packed.bundle_path,
        &fixture.path("out"),
        &roots,
        None,
        &limits,
    )
    .unwrap_err();
    assert_eq!(after.code, "relay_attachment_path_not_allowed");
    no_partial(&work);
    no_partial(&fixture.0);
}

#[cfg(any(windows, unix))]
#[test]
fn rejects_directory_reparse_paths_for_read_and_write() {
    let fixture = Fixture::new();
    let allowed = fixture.dir("allowed");
    let outside = fixture.dir("outside");
    put_file(&outside, "example.txt", b"temporary fixture only");
    let link = allowed.join("redirect");
    #[cfg(windows)]
    {
        let session = Command::new("powershell")
            .args(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "$ErrorActionPreference='Stop'; New-Item -ItemType Junction -Path $env:COMM_TEST_JUNCTION -Target $env:COMM_TEST_TARGET | Out-Null"])
            .env("COMM_TEST_JUNCTION", &link)
            .env("COMM_TEST_TARGET", &outside)
            .output().unwrap();
        assert!(
            session.status.success(),
            "junction fixture failed: {}",
            String::from_utf8_lossy(&session.stderr)
        );
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside, &link).unwrap();

    let spec = BundleFileSpec {
        path: link.join("example.txt"),
        name: "example.txt".into(),
    };
    let limits = BundleLimits::default();
    let work = fixture.dir("work");
    let error =
        pack_bundle(&work, &[spec], &[allowed], BundleCompression::None, &limits).unwrap_err();
    assert_eq!(error.code, "RELAY_BUNDLE_UNSAFE_PATH");
    let spec = put_file(&fixture.0, "source.txt", b"fixture");
    let packed = pack_bundle(
        &work,
        &[spec],
        &fixture.roots(),
        BundleCompression::None,
        &limits,
    )
    .unwrap();
    let target = link.join("must-not-appear");
    assert_eq!(
        extract_bundle(
            &packed.bundle_path,
            &target,
            &fixture.roots(),
            None,
            &limits
        )
        .unwrap_err()
        .code,
        "RELAY_BUNDLE_UNSAFE_PATH"
    );
    assert!(!outside.join("must-not-appear").exists());
    #[cfg(windows)]
    fs::remove_dir(&link).unwrap();
    #[cfg(unix)]
    fs::remove_file(&link).unwrap();
    no_partial(&work);
}

#[cfg(any(windows, unix))]
#[test]
fn rejects_a_hard_link_alias_under_an_authorized_root() {
    let fixture = Fixture::new();
    let allowed = fixture.dir("allowed");
    let outside = fixture.dir("outside");
    let source = put_file(&outside, "original.txt", b"temporary original");
    let alias = allowed.join("alias.txt");
    fs::hard_link(&source.path, &alias).unwrap();
    let specs = [BundleFileSpec::new(alias, "alias.txt")];
    let work = fixture.dir("work");
    let result = pack_bundle(
        &work,
        &specs,
        &[allowed],
        BundleCompression::None,
        &BundleLimits::default(),
    );
    assert_eq!(result.unwrap_err().code, "RELAY_BUNDLE_UNSAFE_PATH");
    assert_eq!(fs::read(source.path).unwrap(), b"temporary original");
    assert_eq!(fs::read_dir(&work).unwrap().count(), 0);
}

#[cfg(windows)]
#[test]
fn windows_pack_does_not_read_through_an_active_writer() {
    let fixture = Fixture::new();
    let work = fixture.dir("work");
    let spec = put_file(&fixture.0, "source.txt", b"temporary writable source");
    let writer = fs::OpenOptions::new().write(true).open(&spec.path).unwrap();
    let result = pack_bundle(
        &work,
        std::slice::from_ref(&spec),
        &fixture.roots(),
        BundleCompression::None,
        &BundleLimits::default(),
    );
    assert!(result.unwrap_err().known_unsent());
    assert_eq!(fs::read_dir(&work).unwrap().count(), 0);
    drop(writer);
    let published = pack_bundle(
        &work,
        &[spec],
        &fixture.roots(),
        BundleCompression::None,
        &BundleLimits::default(),
    )
    .unwrap();
    assert!(published.bundle_path.is_file());
}

#[test]
fn extract_allows_staging_dir_under_gemini_private_while_pack_still_blocks_it() {
    let fixture = Fixture::new();
    let payload_root = fixture.dir("normal-source");
    let source = put_file(
        &payload_root,
        "audit_380_axioms.txt",
        b"training to dev cross-machine attachment payload\n",
    );
    let pack_work = fixture.dir("pack-work");
    let limits = BundleLimits::default();
    let packed = pack_bundle(
        &pack_work,
        std::slice::from_ref(&source),
        &[],
        BundleCompression::Deflate,
        &limits,
    )
    .expect("pack_bundle with empty roots should accept ordinary source file");

    // Simulate development host stagingRoot located inside `.gemini/private/cloud-relay/dev-cloud-staging/inbound-...`
    let staging_inbound = fixture
        .0
        .join(".gemini")
        .join("private")
        .join("cloud-relay")
        .join("dev-cloud-staging")
        .join("inbound-live-repro");
    fs::create_dir_all(&staging_inbound).unwrap();
    let downloaded_archive = staging_inbound.join("bundle.v2");
    fs::copy(&packed.bundle_path, &downloaded_archive).unwrap();

    // Positive: extract_bundle MUST succeed when caller explicitly anchors allowed_roots to its staging dir,
    // even if an ancestor matches `.gemini/private`.
    let out_dir = staging_inbound.join("files");
    let extracted = extract_bundle(
        &downloaded_archive,
        &out_dir,
        std::slice::from_ref(&staging_inbound),
        Some(&packed.expectation()),
        &limits,
    )
    .expect("extract_bundle must not self-block staging_root under .gemini/private");
    assert_eq!(extracted.files.len(), 1);
    assert_eq!(
        fs::read(&extracted.files[0].file_path).unwrap(),
        b"training to dev cross-machine attachment payload\n"
    );

    // Negative 1: pack_bundle MUST STILL block user source files under `.gemini/private`
    // both with empty roots and with explicit roots containing that private dir!
    let private_secret = put_file(
        &staging_inbound,
        "cluster-secret-note.txt",
        b"private-secret-material",
    );
    let err_empty = pack_bundle(
        &pack_work,
        std::slice::from_ref(&private_secret),
        &[],
        BundleCompression::None,
        &limits,
    )
    .unwrap_err();
    assert_eq!(err_empty.code, "relay_attachment_path_not_allowed");

    let err_explicit = pack_bundle(
        &pack_work,
        std::slice::from_ref(&private_secret),
        std::slice::from_ref(&staging_inbound),
        BundleCompression::None,
        &limits,
    )
    .unwrap_err();
    assert_eq!(err_explicit.code, "relay_attachment_path_not_allowed");

    // Negative 2: extract_bundle MUST STILL reject empty allowed_roots and out-of-root archives.
    let err_extract_empty = extract_bundle(
        &downloaded_archive,
        &staging_inbound.join("out-empty"),
        &[],
        Some(&packed.expectation()),
        &limits,
    )
    .unwrap_err();
    assert_eq!(err_extract_empty.code, "relay_attachment_path_not_allowed");

    let err_extract_outside = extract_bundle(
        &downloaded_archive,
        &staging_inbound.join("out-outside"),
        std::slice::from_ref(&payload_root),
        Some(&packed.expectation()),
        &limits,
    )
    .unwrap_err();
    assert_eq!(err_extract_outside.code, "relay_attachment_path_not_allowed");
}
