use comm_core::serve::relay::lan_direct::{
    is_private_lan_ipv4, is_safe_lan_bundle_id, LanBundlePush, LanDirectMesh, LanDirectOptions,
};
use comm_core::serve::relay::protocol::BUNDLE_UPLOAD_CHUNK_BYTES;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::net::{Ipv4Addr, SocketAddrV4};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::time::{self, Instant};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

const SECRET: &str = "synthetic-test-only-cat-relay-lan-secret";

const NODE_MESH: &str = r#"
import crypto from "node:crypto";
import readline from "node:readline";
import { pathToFileURL } from "node:url";
const { LanDirectMesh } = await import(pathToFileURL(process.env.LAN_TEST_MODULE).href);
const mesh = new LanDirectMesh({
  localMachineId: "node",
  localPeerId: "M_node",
  allowedPeers: ["rust-out", "rust-in"],
  computeAuthMac: (domain, msg) =>
    crypto.createHmac("sha256", process.env.LAN_TEST_KEY).update(domain + "|" + msg, "utf8").digest("hex"),
  stagingDir: process.env.LAN_TEST_STAGING,
  listenHost: "127.0.0.1",
  listenPort: 0,
  explicitAddresses: ["127.0.0.1"],
  allowLoopback: true,
  heartbeatIntervalMs: 100,
});
const reply = (data) => process.stdout.write(JSON.stringify(data) + "\n");
const commit = mesh.commitReceivedBundle.bind(mesh);
let holdAck = false;
let resumeAck;
mesh.commitReceivedBundle = async (...args) => {
  const result = await commit(...args);
  if (holdAck) {
    holdAck = false;
    await new Promise((resolve) => {
      resumeAck = resolve;
      reply({ event: "stored_before_ack" });
    });
  }
  return result;
};
try {
  reply(await mesh.start());
  for await (const line of readline.createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    try {
      const { op, ...args } = JSON.parse(line);
      if (op === "stop") {
        await mesh.close();
        reply({ stopped: true });
        break;
      }
      if (op === "announce") reply(mesh.updatePeerAnnouncement(args.payload, { autoDial: false }));
      else if (op === "push") reply(await mesh.pushBundleFile(args));
      else if (op === "claim") reply(await mesh.consumeStoredBundle(args.bundleId, args.sha256, args.path));
      else if (op === "diagnostics") reply(mesh.getDiagnostics());
      else if (op === "hold_ack") { holdAck = true; reply(true); }
      else if (op === "release_ack") { resumeAck(); reply(true); }
      else reply({ error: "unexpected fixture command" });
    } catch (error) {
      reply({ error: error.code ?? "fixture_failure" });
    }
  }
} finally {
  await mesh.close();
}
"#;

struct TempRoot(PathBuf);

impl TempRoot {
    fn new() -> Self {
        let parent = std::env::temp_dir()
            .canonicalize()
            .expect("temporary parent");
        let root = ordinary_path(parent).join(format!("comm-core-lan-{}", Uuid::new_v4()));
        std::fs::create_dir(&root).expect("create private test root");
        Self(root)
    }

    fn path(&self, name: &str) -> PathBuf {
        self.0.join(name)
    }
}

impl Drop for TempRoot {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn ordinary_path(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    if let Some(path) = path.to_str().and_then(|path| path.strip_prefix(r"\\?\")) {
        return PathBuf::from(path);
    }
    path
}

struct NodePeer {
    child: Child,
    input: ChildStdin,
    output: Lines<BufReader<ChildStdout>>,
}

impl NodePeer {
    async fn start(staging: &Path) -> (Self, Value) {
        let module = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../cloud-relay/src/lan-direct.mjs")
            .canonicalize()
            .expect("Node LAN reference module");
        let module = ordinary_path(module);
        let mut command = Command::new("node");
        command
            .args(["--input-type=module", "-e", NODE_MESH])
            .env_clear();
        for name in [
            "PATH",
            "Path",
            "PATHEXT",
            "SYSTEMROOT",
            "SystemRoot",
            "WINDIR",
        ] {
            if let Some(value) = std::env::var_os(name) {
                command.env(name, value);
            }
        }
        let mut child = command
            .env("LAN_TEST_MODULE", module)
            .env("LAN_TEST_STAGING", staging)
            .env("LAN_TEST_KEY", SECRET)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .kill_on_drop(true)
            .spawn()
            .expect("start installed Node executable for wire compatibility");
        let input = child.stdin.take().expect("Node stdin");
        let output = BufReader::new(child.stdout.take().expect("Node stdout")).lines();
        let mut peer = Self {
            child,
            input,
            output,
        };
        let announcement = peer.read().await;
        (peer, announcement)
    }

    async fn read(&mut self) -> Value {
        let line = time::timeout(Duration::from_secs(10), self.output.next_line())
            .await
            .expect("Node LAN response timeout")
            .expect("read Node output")
            .expect("Node exited before the LAN response");
        serde_json::from_str(&line).expect("Node emitted JSON")
    }

    async fn request(&mut self, value: Value) -> Value {
        let mut bytes = serde_json::to_vec(&value).unwrap();
        bytes.push(b'\n');
        self.input
            .write_all(&bytes)
            .await
            .expect("write Node request");
        self.input.flush().await.expect("flush Node request");
        self.read().await
    }

    async fn stop(mut self) {
        assert_eq!(
            self.request(json!({ "op": "stop" })).await,
            json!({ "stopped": true })
        );
        drop(self.input);
        assert!(time::timeout(Duration::from_secs(5), self.child.wait())
            .await
            .expect("Node did not exit after close")
            .expect("Node exit status")
            .success());
    }
}

fn options(machine: &str, peers: &[&str], directory: PathBuf) -> LanDirectOptions {
    let mut options = LanDirectOptions::new(machine, format!("M_{machine}"), SECRET, directory);
    options.bind_addr = SocketAddrV4::new(Ipv4Addr::LOCALHOST, 0);
    options.allow_loopback = true;
    options.heartbeat_interval = Duration::from_millis(100);
    options.allowed_peers = peers
        .iter()
        .map(|peer| (peer.to_string(), format!("M_{peer}")))
        .collect();
    options
}

fn announce(mesh: &LanDirectMesh) -> Value {
    serde_json::to_value(mesh.local_announcement().expect("running LAN announcement")).unwrap()
}

fn push<'request>(
    machine: &'request str,
    bundle_id: &'request str,
    path: &'request Path,
    sha: &'request str,
    total_bytes: usize,
) -> LanBundlePush<'request> {
    LanBundlePush {
        target_machine: machine,
        bundle_id,
        bundle_path: path,
        bundle_sha256: sha,
        total_bytes: total_bytes as u64,
        ttl_sec: 120,
    }
}

fn digest(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

async fn fixture(path: &Path, length: usize, seed: usize) -> (Vec<u8>, String) {
    let bytes: Vec<u8> = (0..length)
        .map(|offset| ((offset * 37 + seed * 13) % 251) as u8)
        .collect();
    let sha = digest(&bytes);
    tokio::fs::write(path, &bytes).await.unwrap();
    (bytes, sha)
}

async fn wait_until(mut predicate: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(4);
    while !predicate() {
        assert!(
            Instant::now() < deadline,
            "LAN state did not reach expected value"
        );
        time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn node_wire_interop_both_directions_and_tls_roles() {
    let work = TempRoot::new();
    let (mut node, node_announcement) = NodePeer::start(&work.path("node")).await;
    assert_eq!(node_announcement["addrs"], json!(["127.0.0.1"]));
    assert_eq!(node_announcement["v"], 1);
    let rust_out = LanDirectMesh::start(options("rust-out", &["node"], work.path("rust-out")))
        .await
        .unwrap();
    let cancellation = CancellationToken::new();
    assert!(rust_out.update_peer_announcement("node", &node_announcement, false));
    let source = work.path("rust-origin.v2");
    let (out_data, out_sha) = fixture(&source, BUNDLE_UPLOAD_CHUNK_BYTES * 2 + 177, 11).await;
    let receipt = rust_out
        .push_bundle_file(
            push("node", "Bnd_rust-out", &source, &out_sha, out_data.len()),
            &cancellation,
        )
        .await
        .unwrap();
    assert_eq!(
        (receipt.status, receipt.skipped_upload, receipt.transport),
        ("STORED", false, "lan_direct")
    );
    let node_received = work.path("node-received.v2");
    let response = node.request(json!({ "op": "claim", "bundleId": "Bnd_rust-out", "sha256": out_sha, "path": node_received })).await;
    assert_eq!(response["sha256"], out_sha);
    assert_eq!(response["bytes"], out_data.len());
    assert_eq!(tokio::fs::read(node_received).await.unwrap(), out_data);
    wait_until(|| {
        rust_out.diagnostics()["sessions"][0]["last_rtt_ms"]
            .as_u64()
            .is_some()
    })
    .await;
    assert_eq!(
        rust_out.diagnostics()["sessions"][0]["direction"],
        "outbound"
    );
    assert_eq!(
        node.request(json!({ "op": "diagnostics" })).await["sessions"][0]["direction"],
        "inbound"
    );

    assert_eq!(node.request(json!({ "op": "hold_ack" })).await, true);
    let cancelled_after_store = CancellationToken::new();
    let late = push("node", "Bnd_before_ack", &source, &out_sha, out_data.len());
    let (result, ()) = tokio::join!(
        rust_out.push_bundle_file(late, &cancelled_after_store),
        async {
            assert_eq!(node.read().await, json!({ "event": "stored_before_ack" }));
            cancelled_after_store.cancel();
        }
    );
    let uncertain = result.unwrap_err();
    assert!(uncertain.outcome_unknown);
    assert_eq!(uncertain.request_sent, Some(true));
    assert!(!uncertain.known_unsent());
    assert_eq!(node.request(json!({ "op": "release_ack" })).await, true);
    assert_eq!(
        node.request(json!({ "op": "diagnostics" })).await["stats"]["lan_bundles_received"],
        2
    );
    let held_path = work.path("node-received-before-ack.v2");
    let held = node.request(json!({ "op": "claim", "bundleId": "Bnd_before_ack", "sha256": out_sha, "path": held_path })).await;
    assert_eq!(held["sha256"], out_sha);
    assert_eq!(tokio::fs::read(held_path).await.unwrap(), out_data);
    rust_out.close().await;

    let rust_in =
        LanDirectMesh::start(options("rust-in", &["node", "other"], work.path("rust-in")))
            .await
            .unwrap();
    assert_eq!(
        node.request(json!({ "op": "announce", "payload": announce(&rust_in) }))
            .await,
        true
    );
    let source = work.path("node-origin.v2");
    let (in_data, in_sha) = fixture(&source, BUNDLE_UPLOAD_CHUNK_BYTES * 3 + 1, 21).await;
    let aborted = node
        .request(json!({
            "op": "push",
            "targetMachine": "rust-in",
            "bundlePath": source,
            "bundleId": "Bnd_cancelled",
            "bundleSha256": in_sha,
            "totalBytes": in_data.len() + 1,
        }))
        .await;
    assert_eq!(aborted["error"], "LAN_READ_EOF");
    wait_until(|| rust_in.diagnostics()["reserved_bytes"] == 0).await;
    assert_eq!(rust_in.diagnostics()["cache_entries"], 0);
    let response = node
        .request(json!({
            "op": "push",
            "targetMachine": "rust-in",
            "bundlePath": source,
            "bundleId": "Bnd_node-in",
            "bundleSha256": in_sha,
            "totalBytes": in_data.len(),
        }))
        .await;
    assert_eq!(response["status"], "STORED");
    assert_eq!(response["transport"], "lan_direct");
    assert_eq!(rust_in.diagnostics()["sessions"][0]["direction"], "inbound");
    let rust_received = work.path("rust-received.v2");
    assert!(rust_in
        .claim_cached_file("other", "Bnd_node-in", &in_sha, &rust_received)
        .await
        .unwrap()
        .is_none());
    let claim = rust_in
        .claim_cached_file("node", "Bnd_node-in", &in_sha, &rust_received)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(claim.bytes, in_data.len() as u64);
    assert_eq!(tokio::fs::read(&rust_received).await.unwrap(), in_data);
    assert!(rust_in
        .claim_cached_file("node", "Bnd_node-in", &in_sha, &work.path("second-claim"))
        .await
        .unwrap()
        .is_none());
    rust_in.close().await;
    node.stop().await;
}

#[tokio::test]
async fn announcements_pin_and_auth_fail_closed_before_transfer() {
    let work = TempRoot::new();
    let client = LanDirectMesh::start(options("sender", &["receiver"], work.path("client")))
        .await
        .unwrap();
    let server = LanDirectMesh::start(options("receiver", &["sender"], work.path("server")))
        .await
        .unwrap();
    let announcement = announce(&server);
    assert!(!client.update_peer_announcement("imposter", &announcement, true));
    let mut wrong = announcement.clone();
    wrong["peer_id"] = json!("not-M_receiver");
    assert!(!client.update_peer_announcement("receiver", &wrong, true));
    wrong = announcement.clone();
    wrong["addrs"] = json!(["198.18.0.1", "169.254.0.1", "100.64.0.1", "8.8.8.8"]);
    assert!(!client.update_peer_announcement("receiver", &wrong, true));
    wrong = announcement.clone();
    wrong["ts_ms"] = json!(announcement["ts_ms"].as_i64().unwrap() - 7_200_000);
    assert!(!client.update_peer_announcement("receiver", &wrong, true));
    wrong = announcement.clone();
    wrong["cert_sha256"] = json!("0".repeat(64));
    wrong["ts_ms"] = json!(announcement["ts_ms"].as_i64().unwrap() - 100);
    assert!(client.update_peer_announcement("receiver", &wrong, false));
    let cancellation = CancellationToken::new();
    let path = work.path("tiny.v2");
    let (bytes, sha) = fixture(&path, 17, 1).await;
    let query = push("receiver", "bnd_pin", &path, &sha, bytes.len());
    let error = client
        .push_bundle_file(query, &cancellation)
        .await
        .unwrap_err();
    assert_eq!(error.code, "LAN_CERT_PIN_MISMATCH");
    assert!(error.known_unsent());
    assert_eq!(server.diagnostics()["cache_entries"], 0);
    assert!(client.update_peer_announcement("receiver", &announcement, false));
    assert!(!client.update_peer_announcement("receiver", &wrong, false));
    assert_eq!(
        client
            .push_bundle_file(query, &cancellation)
            .await
            .unwrap()
            .status,
        "STORED"
    );

    let mut outsider = options("sender", &["receiver"], work.path("wrong-secret"));
    outsider.cluster_secret = "different synthetic test secret".into();
    let outsider = LanDirectMesh::start(outsider).await.unwrap();
    assert!(outsider.update_peer_announcement("receiver", &announcement, false));
    let error = outsider
        .push_bundle_file(
            push("receiver", "no_auth", &path, &sha, bytes.len()),
            &cancellation,
        )
        .await
        .unwrap_err();
    assert!(error.known_unsent());
    assert!(!outsider.has_active_session("receiver"));
    assert_eq!(server.diagnostics()["cache_entries"], 1);
    outsider.close().await;
    client.close().await;
    server.close().await;
}

#[tokio::test]
async fn cache_checks_hash_quota_ownership_and_reconnects_after_close() {
    let work = TempRoot::new();
    let cache_settings = || {
        let mut settings = options("receiver", &["sender"], work.path("cache"));
        settings.max_bundle_bytes = 800_000;
        settings.max_cache_bytes = 800_000;
        settings
    };
    let receiver = LanDirectMesh::start(cache_settings()).await.unwrap();
    match LanDirectMesh::start(cache_settings()).await {
        Err(error) => assert_eq!(error.code, "LAN_CACHE_IN_USE"),
        Ok(_) => panic!("cache unexpectedly accepted two live owners"),
    }
    let sender = LanDirectMesh::start(options("sender", &["receiver"], work.path("source")))
        .await
        .unwrap();
    assert!(sender.update_peer_announcement("receiver", &announce(&receiver), false));
    let cancellation = CancellationToken::new();
    let path = work.path("data");
    let (bytes, sha) = fixture(&path, BUNDLE_UPLOAD_CHUNK_BYTES * 2 + 9, 2).await;
    let false_hash = "1".repeat(64);
    let wrong = push("receiver", "bnd_bad_hash", &path, &false_hash, bytes.len());
    let error = sender
        .push_bundle_file(wrong, &cancellation)
        .await
        .unwrap_err();
    assert_eq!(error.code, "LAN_HASH_MISMATCH");
    assert!(error.known_unsent());
    assert_eq!(receiver.diagnostics()["reserved_bytes"], 0);
    assert_eq!(receiver.diagnostics()["cache_entries"], 0);

    let valid = push("receiver", "Bnd_kept", &path, &sha, bytes.len());
    assert_eq!(
        sender
            .push_bundle_file(valid, &cancellation)
            .await
            .unwrap()
            .status,
        "STORED"
    );
    let duplicate = sender.push_bundle_file(valid, &cancellation).await.unwrap();
    assert_eq!(duplicate.status, "ALREADY_EXISTS");
    assert!(duplicate.skipped_upload);
    assert_eq!(receiver.diagnostics()["cache_entries"], 1);
    let conflict = sender
        .push_bundle_file(
            push("receiver", "bNd_KEPT", &path, &sha, bytes.len()),
            &cancellation,
        )
        .await
        .unwrap_err();
    assert_eq!(conflict.code, "LAN_BUNDLE_ID_CONFLICT");
    let error = sender
        .push_bundle_file(
            push("receiver", "would_exceed_quota", &path, &sha, bytes.len()),
            &cancellation,
        )
        .await
        .unwrap_err();
    assert_eq!(error.code, "LAN_CACHE_QUOTA_EXCEEDED");
    let oversize_path = work.path("oversize");
    let (oversize, oversize_sha) = fixture(&oversize_path, 800_001, 3).await;
    let error = sender
        .push_bundle_file(
            push(
                "receiver",
                "oversize",
                &oversize_path,
                &oversize_sha,
                oversize.len(),
            ),
            &cancellation,
        )
        .await
        .unwrap_err();
    assert_eq!(error.code, "LAN_BUNDLE_TOO_LARGE");
    assert!(error.known_unsent());

    receiver.close().await;
    assert!(receiver.local_announcement().is_none());
    assert!(!receiver.has_active_session("sender"));
    wait_until(|| !sender.has_active_session("receiver")).await;
    let restarted = LanDirectMesh::start(cache_settings()).await.unwrap();
    assert_eq!(restarted.diagnostics()["cache_entries"], 1);
    assert!(sender.update_peer_announcement("receiver", &announce(&restarted), false));
    assert_eq!(
        sender
            .push_bundle_file(valid, &cancellation)
            .await
            .unwrap()
            .status,
        "ALREADY_EXISTS"
    );
    let target = work.path("claim-target");
    tokio::fs::write(&target, b"existing unrelated content")
        .await
        .unwrap();
    assert!(restarted
        .claim_cached_file("sender", "Bnd_kept", &sha, &target)
        .await
        .is_err());
    assert_eq!(
        tokio::fs::read(&target).await.unwrap(),
        b"existing unrelated content"
    );
    let target = work.path("verified-target");
    assert!(restarted
        .claim_cached_file("sender", "Bnd_kept", &false_hash, &target)
        .await
        .unwrap()
        .is_none());
    let first_copy = work.path("durable-copy-one");
    let second_copy = work.path("durable-copy-two");
    let (first, second) = tokio::join!(
        restarted.copy_cached_file("sender", "Bnd_kept", &sha, &first_copy),
        restarted.copy_cached_file("sender", "Bnd_kept", &sha, &second_copy),
    );
    assert_eq!(first.unwrap(), second.unwrap());
    assert_eq!(tokio::fs::read(&first_copy).await.unwrap(), bytes);
    tokio::fs::write(&first_copy, b"one consumer changed its own copy")
        .await
        .unwrap();
    assert_eq!(tokio::fs::read(&second_copy).await.unwrap(), bytes);
    assert_eq!(restarted.diagnostics()["cache_entries"], 1);
    assert!(restarted
        .claim_cached_file("sender", "Bnd_kept", &sha, &target)
        .await
        .unwrap()
        .is_some());
    assert_eq!(tokio::fs::read(&target).await.unwrap(), bytes);
    assert_eq!(restarted.diagnostics()["cache_entries"], 0);
    let unavailable = work.path("after-consume");
    assert!(restarted
        .copy_cached_file("sender", "Bnd_kept", &sha, &unavailable)
        .await
        .unwrap()
        .is_none());
    assert!(!unavailable.exists());

    let cancel = CancellationToken::new();
    cancel.cancel();
    assert!(sender
        .push_bundle_file(valid, &cancel)
        .await
        .unwrap_err()
        .known_unsent());
    sender.close().await;
    restarted.close().await;
}

#[test]
fn rejects_non_lan_addresses_and_windows_unsafe_bundle_names() {
    assert!(is_private_lan_ipv4(Ipv4Addr::new(10, 1, 2, 3), false));
    assert!(is_private_lan_ipv4(Ipv4Addr::new(172, 31, 2, 3), false));
    assert!(is_private_lan_ipv4(Ipv4Addr::new(192, 168, 2, 3), false));
    assert!(is_private_lan_ipv4(Ipv4Addr::LOCALHOST, true));
    assert!(!is_private_lan_ipv4(Ipv4Addr::LOCALHOST, false));
    assert!(!is_private_lan_ipv4(Ipv4Addr::new(172, 32, 2, 3), true));
    assert!(!is_private_lan_ipv4(Ipv4Addr::new(198, 19, 0, 1), true));
    for value in [
        "",
        ".",
        "..",
        "../bundle",
        "folder\\bundle",
        "evil.",
        "NUL.x",
        "COM0",
        "Lpt9.dat",
        "c:a",
    ] {
        assert!(!is_safe_lan_bundle_id(value), "{value}");
    }
    assert!(is_safe_lan_bundle_id("bnd_hello-239.V_2"));
}

#[tokio::test]
async fn concurrent_pushes_share_one_bidirectional_socket_and_expire_normally() {
    let work = TempRoot::new();
    let mut left_options = options("left", &["right"], work.path("left"));
    let mut right_options = options("right", &["left"], work.path("right"));
    left_options.heartbeat_interval = Duration::from_millis(20);
    right_options.heartbeat_interval = Duration::from_millis(20);
    right_options.bundle_ttl = Duration::from_secs(1);
    let left = LanDirectMesh::start(left_options).await.unwrap();
    let right = LanDirectMesh::start(right_options).await.unwrap();
    assert!(left.update_peer_announcement("right", &announce(&right), true));
    wait_until(|| left.has_active_session("right") && right.has_active_session("left")).await;

    let outgoing = work.path("left-source");
    let incoming = work.path("right-source");
    let (out_bytes, out_sha) = fixture(&outgoing, BUNDLE_UPLOAD_CHUNK_BYTES * 12 + 1, 7).await;
    let (in_bytes, in_sha) = fixture(&incoming, BUNDLE_UPLOAD_CHUNK_BYTES * 12 + 3, 8).await;
    let mut left_push = push("right", "left_bnd", &outgoing, &out_sha, out_bytes.len());
    left_push.ttl_sec = 0;
    let right_push = push("left", "right_bnd", &incoming, &in_sha, in_bytes.len());
    let cancellation = CancellationToken::new();
    let (sent_left, sent_right) = tokio::join!(
        left.push_bundle_file(left_push, &cancellation),
        right.push_bundle_file(right_push, &cancellation),
    );
    assert_eq!(sent_left.unwrap().status, "STORED");
    assert_eq!(sent_right.unwrap().status, "STORED");
    for mesh in [&left, &right] {
        assert_eq!(mesh.diagnostics()["sessions"].as_array().unwrap().len(), 1);
        assert_eq!(mesh.diagnostics()["cache_entries"], 1);
    }
    let first = work.path("right-first-copy");
    let first_attempt = right
        .copy_cached_file("left", "left_bnd", &out_sha, &first)
        .await
        .unwrap();
    assert!(first_attempt.is_some());
    assert_eq!(tokio::fs::read(&first).await.unwrap(), out_bytes);
    time::sleep(Duration::from_millis(1050)).await;
    let expired = work.path("right-expired-copy");
    assert!(right
        .copy_cached_file("left", "left_bnd", &out_sha, &expired)
        .await
        .unwrap()
        .is_none());
    assert!(!expired.exists());
    assert_eq!(right.diagnostics()["cache_entries"], 0);
    let dest = work.path("left-copy");
    assert!(left
        .copy_cached_file("right", "right_bnd", &in_sha, &dest)
        .await
        .unwrap()
        .is_some());
    assert_eq!(tokio::fs::read(dest).await.unwrap(), in_bytes);
    left.close().await;
    right.close().await;
}

#[tokio::test]
async fn reconnects_automatically_after_transient_drop_and_flags_reannounce_on_cert_rotation() {
    use tokio::io::copy_bidirectional;
    use tokio::net::{TcpListener, TcpStream};

    let work = TempRoot::new();
    let mut left_opts = options("left", &["right"], work.path("left-heal"));
    left_opts.reconnect_check_interval = Duration::from_millis(120);
    let left = LanDirectMesh::start(left_opts).await.unwrap();

    let mut right_opts = options("right", &["left"], work.path("right-heal"));
    right_opts.reconnect_check_interval = Duration::from_millis(120);
    let right = LanDirectMesh::start(right_opts).await.unwrap();
    let right_port = right.listen_port();

    // 1) Put a controllable loopback TCP relay in front of `right` so we can sever the live
    //    socket (simulating TUN rebuild dropping :19443 while :443 stays connected and cert is unchanged).
    let proxy_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let proxy_port = proxy_listener.local_addr().unwrap().port();
    let drop_first = CancellationToken::new();
    let drop_first_clone = drop_first.clone();
    let proxy_stop = CancellationToken::new();
    let proxy_stop_clone = proxy_stop.clone();
    let proxy_task = tokio::spawn(async move {
        let mut conn_idx = 0usize;
        loop {
            let accepted = tokio::select! {
                _ = proxy_stop_clone.cancelled() => break,
                res = proxy_listener.accept() => res,
            };
            let Ok((mut inbound, _)) = accepted else {
                break;
            };
            conn_idx += 1;
            let this_idx = conn_idx;
            let drop_tok = drop_first_clone.clone();
            let stop_tok = proxy_stop_clone.clone();
            tokio::spawn(async move {
                let Ok(mut outbound) = TcpStream::connect(("127.0.0.1", right_port)).await else {
                    return;
                };
                if this_idx == 1 {
                    tokio::select! {
                        _ = drop_tok.cancelled() => {},
                        _ = stop_tok.cancelled() => {},
                        _ = copy_bidirectional(&mut inbound, &mut outbound) => {},
                    }
                } else {
                    tokio::select! {
                        _ = stop_tok.cancelled() => {},
                        _ = copy_bidirectional(&mut inbound, &mut outbound) => {},
                    }
                }
            });
        }
    });

    let mut proxied_ann = announce(&right);
    proxied_ann["port"] = json!(proxy_port);
    assert!(left.update_peer_announcement("right", &proxied_ann, true));
    wait_until(|| left.has_active_session("right") && right.has_active_session("left")).await;
    assert!(
        !left.peer_needs_reannounce("right"),
        "healthy active LAN session must NEVER request cloud re-announce"
    );

    // Sever the live TCP socket without sending any new cloud announcement!
    drop_first.cancel();
    wait_until(|| !left.has_active_session("right")).await;

    // Self-healing supervisor/post-exit reconnector MUST re-establish :19443 automatically!
    wait_until(|| left.has_active_session("right") && right.has_active_session("left")).await;
    assert!(!left.peer_needs_reannounce("right"));

    // 2) Now simulate peer restart with a brand-new self-signed cert on the same port:
    //    `left` must detect `LAN_CERT_PIN_MISMATCH` and raise `peer_needs_reannounce("right") == true`,
    //    then immediately heal once the fresh announcement arrives!
    proxy_stop.cancel();
    let _ = proxy_task.await;
    right.close().await;

    let mut rotated_opts = options("right", &["left"], work.path("right-rotated"));
    rotated_opts.bind_addr = std::net::SocketAddrV4::new(std::net::Ipv4Addr::LOCALHOST, proxy_port);
    rotated_opts.strict_port = true;
    rotated_opts.reconnect_check_interval = Duration::from_millis(120);
    let right_rotated = LanDirectMesh::start(rotated_opts).await.unwrap();

    wait_until(|| left.peer_needs_reannounce("right")).await;

    assert!(left.update_peer_announcement("right", &announce(&right_rotated), true));
    wait_until(|| left.has_active_session("right") && right_rotated.has_active_session("left"))
        .await;
    assert!(!left.peer_needs_reannounce("right"));

    left.close().await;
    right_rotated.close().await;
}

#[cfg(windows)]
#[tokio::test]
async fn auto_detects_private_lan_ipv4_when_bound_unspecified() {
    let work = TempRoot::new();
    let mut opts = LanDirectOptions::new(
        "dev-auto",
        "M_dev-auto",
        "cluster-secret-auto-lan-detect",
        work.path("auto"),
    );
    opts.bind_addr = SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, 0);
    opts.allowed_peers
        .insert("peer-b".to_string(), "M_peer-b".to_string());
    let mesh = LanDirectMesh::start(opts).await.unwrap();
    let detected = comm_core::serve::relay::lan_direct::detect_private_lan_ipv4s();
    assert!(
        !detected.is_empty(),
        "expected at least one local private LAN IPv4 address on Windows host"
    );
    for ip in &detected {
        assert!(
            comm_core::serve::relay::lan_direct::is_private_lan_ipv4(*ip, false),
            "non-private IP leaked into LAN announcement: {ip}"
        );
    }
    let ann = mesh
        .local_announcement()
        .expect("announcement must be populated automatically for 0.0.0.0 bind");
    assert_eq!(ann.addrs, detected);
    mesh.close().await;
}
