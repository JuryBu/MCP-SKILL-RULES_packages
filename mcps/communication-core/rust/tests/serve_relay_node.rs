use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::time::Duration;

use comm_core::serve::relay::node_conn::{
    BundleDownloadRequest, BundleUploadRequest, CloudNodeConnection, NodeAuthConfig, NodeEndpoint,
};
use comm_core::serve::relay::protocol::{decode_json_frame_payload, frame_type};
use rustls::server::{ClientHello, ResolvesServerCert};
use rustls::sign::{CertifiedKey, Signer, SigningKey};
use rustls::{SignatureAlgorithm, SignatureScheme};
use rustls_pki_types::CertificateDer;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines};
use tokio::net::TcpListener;
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::broadcast;
use tokio::time::timeout;
use tokio_rustls::TlsAcceptor;
use tokio_util::sync::CancellationToken;

const SECRET: &str = "m4-loopback-fixture-secret";
const TOKEN: &str = "m4-loopback-fixture-token";
const SNI: &str = "edge.relay-fixture.test";
const ALPN: &str = "cat-relay-fixture";
const WAIT: Duration = Duration::from_secs(5);

const NODE: &str = r#"
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import tls from 'node:tls';
import { createInterface } from 'node:readline';
import { computeAuthHmac, sha256Hex } from './src/crypto.mjs';
import {
  BUNDLE_CHUNK_BYTES, BUNDLE_UPLOAD_CHUNK_BYTES, FRAME_TYPES as FT,
  PROTOCOL_VERSION, WIRE_PREFACE, WireFrameDecoder,
  encodeJsonFrame, encodeHybridFrame, decodeJsonFramePayload, decodeHybridFramePayload
} from './src/protocol.mjs';

const secret = 'm4-loopback-fixture-secret';
const token = 'm4-loopback-fixture-token';
const challenge = '000102030405060708090a0b0c0d0e0f';
const extra = 'fixture-private-value-must-not-leak';
const emit = (value) => console.log(JSON.stringify(value));

function der(tag, ...inputs) {
  const content = Buffer.concat(inputs);
  const count = content.length;
  const size = count < 128 ? [count] : count < 256 ? [0x81, count] : [0x82, count >>> 8, count & 255];
  return Buffer.concat([Buffer.from([tag, ...size]), content]);
}
function certificate() {
  const pair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const alg = der(0x30, Buffer.from('06082a8648ce3d040302', 'hex'));
  const cn = der(0x0c, Buffer.from('unrelated.relay-fixture.test'));
  const name = der(0x30, der(0x31, der(0x30, Buffer.from('0603550403', 'hex'), cn)));
  const validity = der(0x30,
    der(0x17, Buffer.from('250101000000Z')), der(0x17, Buffer.from('490101000000Z')));
  const spki = pair.publicKey.export({ type: 'spki', format: 'der' });
  const record = der(0x30,
    der(0xa0, der(0x02, Buffer.from([2]))), der(0x02, Buffer.from([1])),
    alg, name, validity, name, spki);
  const signature = crypto.sign('sha256', record, pair.privateKey);
  const leaf = der(0x30, record, alg, der(0x03, Buffer.from([0]), signature));
  return {
    leaf,
    key: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }),
    cert: '-----BEGIN CERTIFICATE-----\n'
      + leaf.toString('base64').match(/.{1,64}/g).join('\n')
      + '\n-----END CERTIFICATE-----\n'
  };
}

const {leaf, key, cert} = certificate();
const stats = { prefaces: [], auths: 0, ping: 0, states: [], envelopes: [], release: [], finishes: [], chunks: [] };
const sockets = new Set();
const staged = new Map();
const stored = new Map();
const transmitted = Buffer.from('synthetic-bundle-contents');
const server = tls.createServer({
  key, cert, minVersion: 'TLSv1.3', ALPNProtocols: ['cat-relay-fixture']
}, socket => {
  sockets.add(socket);
  socket.on('close', () => sockets.delete(socket));
  socket.on('error', () => {});
  let phase = 'preface';
  let prefix = Buffer.alloc(0);
  let stale = null;
  const decoder = new WireFrameDecoder();
  const send = (type, body) => socket.write(encodeJsonFrame(type, body));
  const download = (id, reqId, offset, total, eof, data) => {
    socket.write(encodeHybridFrame(FT.BUNDLE_DOWNLOAD_RES, {
      bundle_id: id, req_id: reqId, offset, total_bytes: total, eof
    }, data));
  };
  socket.on('data', (incoming) => {
    if (phase === 'preface') {
      prefix = Buffer.concat([prefix, incoming]);
      if (prefix.length < WIRE_PREFACE.length) return;
      assert(prefix.subarray(0, WIRE_PREFACE.length).equals(WIRE_PREFACE));
      stats.prefaces.push({ sni: socket.servername || null, alpn: socket.alpnProtocol || null });
      incoming = prefix.subarray(WIRE_PREFACE.length);
      phase = 'auth';
      send(FT.SERVER_HELLO, {
        protocol: PROTOCOL_VERSION, challenge, node_id: 'node-fixture', node_state: 'ACTIVE', epoch: 7
      });
    }
    for (const frame of decoder.push(incoming)) {
      if (frame.frameType === FT.BUNDLE_CHUNK) {
        assert.equal(phase, 'ready');
        const { header, data } = decodeHybridFramePayload(frame.payload);
        const record = staged.get(header.bundle_id);
        assert.equal(header.offset, record.offset);
        assert(data.length > 0 && data.length <= BUNDLE_UPLOAD_CHUNK_BYTES);
        record.offset += data.length;
        record.chunks.push(data);
        stats.chunks.push(data.length);
        continue;
      }
      const body = decodeJsonFramePayload(frame.payload);
      if (phase === 'auth') {
        assert.equal(frame.frameType, FT.CLIENT_AUTH);
        assert.equal(body.protocol, PROTOCOL_VERSION);
        assert.equal(body.peer_id, 'peer-fixture');
        assert.equal(body.machine_id, 'machine-fixture');
        assert.equal(body.role, 'machine');
        assert.equal(body.known_epoch, 6);
        assert.deepEqual(body.subscribed_entities, ['entity-fixture']);
        assert.deepEqual(body.access_tokens, { 'entity-fixture': token });
        assert(Math.abs(Date.now() - body.timestamp_ms) < 30_000);
        assert.equal(body.hmac, computeAuthHmac(secret, { ...body, challenge }));
        stats.auths += 1;
        phase = 'ready';
        send(FT.AUTH_OK, {
          ok: true, node_id: 'node-fixture', node_state: 'ACTIVE', epoch: 7,
          manifest: { epoch: 7, nodes: [] }
        });
        send(FT.PEER_PRESENCE, { reason: 'authentication-welcome' });
        continue;
      }
      assert.equal(phase, 'ready');
      switch (frame.frameType) {
        case FT.PING:
          stats.ping += 1;
          send(FT.PONG, { ...body, seq: body.seq + 99, free_bytes: 0 });
          send(FT.PONG, { ...body, node_state: 'ACTIVE', free_bytes: 1234 });
          break;
        case FT.STATE_TRACK_UPDATE:
          stats.states.push(body);
          break;
        case FT.RANGE_SYNC_REQ:
          send(FT.ENVELOPE_ACK, { req_id: body.req_id, status: 'CLOUD_STORED' });
          send(FT.RANGE_SYNC_RES, { req_id: body.req_id, phase: body.phase, buckets: [] });
          send(FT.TOPOLOGY_UPDATE, { epoch: 8, nodes: [] });
          send(FT.DRAIN_NOTICE, { epoch: 9, node_state: 'DRAINING' });
          send(FT.PING, { seq: 999, client_ts_ms: 12 });
          break;
        case FT.PONG:
          assert.equal(body.seq, 999);
          assert.equal(body.client_ts_ms, 12);
          break;
        case FT.RELAY_ENVELOPE: {
          const ack = {
            req_id: body.req_id, msg_id: body.msg_id, dedupe_key: body.dedupe_key,
            status: 'CLOUD_STORED', node_id: 'node-fixture', node_seq: 1
          };
          stats.envelopes.push(ack);
          if (body.msg_id === 'after-cancel' && !stale) {
            stale = ack;
            send(FT.PEER_PRESENCE, { reason: 'received-cancel-target' });
          } else if (body.msg_id === 'after-cancel') {
            assert.notEqual(ack.req_id, stale.req_id);
            send(FT.ENVELOPE_ACK, stale);
            send(FT.RANGE_SYNC_RES, { req_id: ack.req_id, bad: true });
            send(FT.ENVELOPE_ACK, { ...ack, status: 'DUPLICATE', msg_id: 'original-message' });
          } else if (body.msg_id === 'close-without-ack') {
            socket.destroy();
          } else if (body.msg_id === 'draining') {
            send(FT.ENVELOPE_ACK, { ...ack, status: 'REJECTED', error_code: 'NODE_DRAINING', error_message: extra });
          } else if (body.msg_id === 'storage-error') {
            send(FT.ENVELOPE_ACK, { ...ack, status: 'REJECTED', error_code: 'STORAGE_ERROR', error_message: extra });
          } else if (body.msg_id === 'tombstoned') {
            send(FT.ENVELOPE_ACK, { ...ack, status: 'REJECTED', error_code: 'TOMBSTONED', error_message: extra });
          } else if (body.msg_id === 'wrong-ack') {
            send(FT.ENVELOPE_ACK, { ...ack, dedupe_key: 'unrelated' });
          } else if (body.msg_id === 'never-ack') {
            break;
          } else {
            send(FT.ENVELOPE_ACK, ack);
          }
          break;
        }
        case FT.BUNDLE_UPLOAD_INIT: {
          const id = body.bundle_id;
          if (stored.has(id)) {
            assert.equal(body.bundle_sha256, stored.get(id).hash);
            send(FT.BUNDLE_COMPLETE, { req_id: body.req_id, bundle_id: id, status: 'ALREADY_EXISTS' });
            break;
          }
          assert.equal(body.target_entity, 'entity-fixture');
          assert.equal(body.ttl_sec, 172800);
          assert.deepEqual(body.expected_receivers, ['peer-fixture']);
          assert.equal(body.access_token, token);
          staged.set(id, { ...body, offset: 0, chunks: [] });
          send(FT.BUNDLE_COMPLETE, { req_id: body.req_id, bundle_id: id, status: 'READY_TO_STREAM' });
          break;
        }
        case FT.BUNDLE_COMPLETE: {
          const id = body.bundle_id;
          assert.equal(body.finish, true);
          const record = staged.get(id);
          const data = Buffer.concat(record.chunks);
          const hash = sha256Hex(data);
          assert.equal(hash, record.bundle_sha256);
          assert.equal(data.length, record.total_bytes);
          staged.delete(id);
          stored.set(id, { data, hash });
          stats.finishes.push(id);
          send(FT.BUNDLE_COMPLETE, {
            req_id: body.req_id, bundle_id: id, status: 'STORED', total_bytes: data.length, bundle_sha256: hash
          });
          break;
        }
        case FT.BUNDLE_DOWNLOAD_REQ: {
          const id = body.bundle_id;
          assert.equal(body.offset, 0);
          if (id === 'rejected') {
            send(FT.ERROR_FRAME, { req_id: body.req_id, code: 'BUNDLE_NOT_FOUND', message: extra });
            break;
          }
          if (id === 'wrong-id' || id === 'wrong-offset' || id === 'early-end' || id === 'stalled') {
            const partial = (id === 'early-end' || id === 'stalled');
            download(id === 'wrong-id' ? 'other' : id, body.req_id,
              id === 'wrong-offset' ? 2 : 0, transmitted.length, id !== 'stalled',
              partial ? transmitted.subarray(0, 8) : transmitted);
            if (id === 'stalled') send(FT.PEER_PRESENCE, { reason: 'download-part-sent' });
            break;
          }
          const bytes = stored.get(id)?.data ?? transmitted;
          if (!bytes.length) download(id, body.req_id, 0, 0, true, bytes);
          for (let offset = 0; offset < bytes.length; offset += BUNDLE_CHUNK_BYTES) {
            const end = Math.min(offset + BUNDLE_CHUNK_BYTES, bytes.length);
            download(id, body.req_id, offset, bytes.length, end === bytes.length, bytes.subarray(offset, end));
          }
          break;
        }
        case FT.BUNDLE_RELEASE_ACK:
          stats.release.push(body);
          break;
        default:
          assert.fail('unexpected fixture frame type');
      }
    }
  });
});
server.on('tlsClientError', () => {});
server.listen(0, '127.0.0.1', () => emit({
  port: server.address().port, pin: sha256Hex(leaf), leaf: leaf.toString('hex')
}));
const lines = createInterface({ input: process.stdin });
lines.on('line', (line) => {
  if (line === 'stats') emit(stats);
  if (line === 'stop') {
    lines.close();
    for (const socket of sockets) socket.destroy();
    server.close(() => process.exit(0));
  }
});
"#;

struct NodeFixture {
    child: Child,
    inputs: ChildStdin,
    outputs: Lines<BufReader<ChildStdout>>,
    endpoint: NodeEndpoint,
    leaf: Vec<u8>,
}

impl NodeFixture {
    async fn start() -> Self {
        let node_root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../cloud-relay");
        let mut child = Command::new("node")
            .current_dir(node_root)
            .env_remove("NODE_OPTIONS")
            .env_remove("NODE_PATH")
            .args(["--input-type=module", "-e", NODE])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .kill_on_drop(true)
            .spawn()
            .expect("Node is required for the wire compatibility test");
        let inputs = child.stdin.take().expect("fixture input");
        let mut outputs = BufReader::new(child.stdout.take().expect("fixture output")).lines();
        let initial = Self::read(&mut outputs).await;
        let endpoint = NodeEndpoint {
            node_id: "node-fixture".to_owned(),
            host: "127.0.0.1".to_owned(),
            port: initial["port"].as_u64().unwrap().try_into().unwrap(),
            server_name: Some(SNI.to_owned()),
            cert_sha256: initial["pin"].as_str().unwrap().to_owned(),
        };
        Self {
            child,
            inputs,
            outputs,
            endpoint,
            leaf: hex::decode(initial["leaf"].as_str().unwrap()).unwrap(),
        }
    }

    fn auth() -> NodeAuthConfig {
        NodeAuthConfig {
            subscribed_entities: vec!["entity-fixture".to_owned()],
            access_tokens: BTreeMap::from([("entity-fixture".to_owned(), TOKEN.to_owned())]),
            known_epoch: 6,
            alpn_protocols: vec![ALPN.to_owned()],
            ping_interval: Duration::ZERO,
            ..NodeAuthConfig::new(SECRET, "peer-fixture", "machine-fixture")
        }
    }

    async fn connect(&self, cancel: &CancellationToken) -> CloudNodeConnection {
        CloudNodeConnection::connect(&self.endpoint, &Self::auth(), cancel)
            .await
            .expect("pinned Node fixture connection")
    }

    async fn stats(&mut self) -> Value {
        self.inputs.write_all(b"stats\n").await.unwrap();
        Self::read(&mut self.outputs).await
    }

    async fn read(output: &mut Lines<BufReader<ChildStdout>>) -> Value {
        let line = timeout(WAIT, output.next_line())
            .await
            .expect("fixture output deadline")
            .expect("fixture read")
            .expect("fixture quit unexpectedly");
        serde_json::from_str(&line).expect("fixture JSON")
    }

    async fn stop(mut self) {
        self.inputs.write_all(b"stop\n").await.unwrap();
        assert!(timeout(WAIT, self.child.wait())
            .await
            .unwrap()
            .unwrap()
            .success());
    }
}

fn envelope(id: &str) -> Value {
    json!({"req_id": "same-caller-request", "msg_id": id, "dedupe_key": format!("dedupe-{id}")})
}

async fn next(
    events: &mut broadcast::Receiver<comm_core::serve::relay::protocol::WireFrame>,
    expected: u8,
) -> Value {
    let frame = timeout(WAIT, events.recv()).await.unwrap().unwrap();
    assert_eq!(frame.frame_type, expected);
    decode_json_frame_payload(&frame.payload).unwrap()
}

#[tokio::test]
async fn node_tls_uses_the_pin_before_application_bytes_and_exact_explicit_sni() {
    let mut node = NodeFixture::start().await;
    let cancel = CancellationToken::new();
    let mut bad = node.endpoint.clone();
    bad.cert_sha256 = "01".repeat(32);
    let mismatch = CloudNodeConnection::connect(&bad, &NodeFixture::auth(), &cancel)
        .await
        .err()
        .expect("wrong pin");
    assert_eq!(mismatch.code, "CERT_PIN_MISMATCH");
    assert!(mismatch.known_unsent());
    let rejected = node.stats().await;
    assert_eq!(rejected["prefaces"], json!([]));
    assert_eq!(rejected["auths"], 0);

    let conn = node.connect(&cancel).await;
    assert!(conn.is_authenticated());
    assert_eq!(conn.node_id(), "node-fixture");
    assert_eq!(conn.manifest()["epoch"], 7);
    assert_eq!(conn.diagnostics()["node_state"], "ACTIVE");
    assert!(!conn.diagnostics().to_string().contains(SECRET));
    assert!(!conn.diagnostics().to_string().contains(TOKEN));
    assert_eq!(conn.ping(&cancel).await.unwrap()["free_bytes"], 1234);
    assert_eq!(conn.diagnostics()["free_bytes"], 1234);
    let mut events = conn.subscribe();
    assert_eq!(
        next(&mut events, frame_type::PEER_PRESENCE).await["reason"],
        "authentication-welcome"
    );
    conn.send_state_update(&json!({"msg_id": "state-fixture", "stage": 2}), &cancel)
        .await
        .unwrap();
    let range = conn
        .send_range_sync_req(&json!({"phase": "SUMMARY"}), &cancel)
        .await
        .unwrap();
    assert_eq!(range["phase"], "SUMMARY");
    assert_eq!(
        next(&mut events, frame_type::TOPOLOGY_UPDATE).await["epoch"],
        8
    );
    assert_eq!(
        next(&mut events, frame_type::DRAIN_NOTICE).await["node_state"],
        "DRAINING"
    );
    assert_eq!(conn.diagnostics()["epoch"], 9);
    assert_eq!(conn.manifest()["epoch"], 8);
    conn.close().await.unwrap();
    assert!(matches!(
        events.recv().await,
        Err(broadcast::error::RecvError::Closed)
    ));

    node.endpoint.server_name = Some("127.0.0.1".to_owned());
    let no_sni = node.connect(&cancel).await;
    no_sni.close().await.unwrap();
    node.endpoint.server_name = None;
    node.endpoint.cert_sha256.make_ascii_uppercase();
    let absent_sni = node.connect(&cancel).await;
    absent_sni.close().await.unwrap();
    let stats = node.stats().await;
    assert_eq!(
        stats["prefaces"],
        json!([
            {"sni": SNI, "alpn": ALPN}, {"sni": null, "alpn": ALPN},
            {"sni": null, "alpn": ALPN}
        ])
    );
    assert_eq!(
        stats["states"],
        json!([{"msg_id": "state-fixture", "stage": 2}])
    );
    assert_eq!(stats["auths"], 3);
    node.stop().await;
}

#[derive(Debug)]
struct WrongCertificateSignature(Arc<AtomicBool>);

impl SigningKey for WrongCertificateSignature {
    fn choose_scheme(&self, offered: &[SignatureScheme]) -> Option<Box<dyn Signer>> {
        offered
            .contains(&SignatureScheme::ECDSA_NISTP256_SHA256)
            .then(|| Box::new(Self(self.0.clone())) as Box<dyn Signer>)
    }

    fn algorithm(&self) -> SignatureAlgorithm {
        SignatureAlgorithm::ECDSA
    }
}

impl Signer for WrongCertificateSignature {
    fn sign(&self, _message: &[u8]) -> Result<Vec<u8>, rustls::Error> {
        self.0.store(true, Ordering::Release);
        Ok(vec![0x30, 0x06, 0x02, 0x01, 0x01, 0x02, 0x01, 0x01])
    }

    fn scheme(&self) -> SignatureScheme {
        SignatureScheme::ECDSA_NISTP256_SHA256
    }
}

#[derive(Debug)]
struct OnlyCertificate(Arc<CertifiedKey>);

impl ResolvesServerCert for OnlyCertificate {
    fn resolve(&self, _hello: ClientHello<'_>) -> Option<Arc<CertifiedKey>> {
        Some(self.0.clone())
    }
}

#[tokio::test]
async fn node_tls_rejects_invalid_handshake_signature_even_with_correct_der_pin() {
    let node = NodeFixture::start().await;
    let called_sign = Arc::new(AtomicBool::new(false));
    let certified = CertifiedKey::new(
        vec![CertificateDer::from(node.leaf.clone())],
        Arc::new(WrongCertificateSignature(called_sign.clone())),
    );
    let config = rustls::ServerConfig::builder_with_provider(Arc::new(
        rustls::crypto::ring::default_provider(),
    ))
    .with_protocol_versions(&[&rustls::version::TLS13])
    .unwrap()
    .with_no_client_auth()
    .with_cert_resolver(Arc::new(OnlyCertificate(Arc::new(certified))));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut endpoint = node.endpoint.clone();
    endpoint.port = listener.local_addr().unwrap().port();
    let server = tokio::spawn(async move {
        let (socket, _) = listener.accept().await.unwrap();
        assert!(TlsAcceptor::from(Arc::new(config))
            .accept(socket)
            .await
            .is_err());
    });
    let mut auth = NodeFixture::auth();
    auth.alpn_protocols.clear();
    let cancel = CancellationToken::new();
    let error = CloudNodeConnection::connect(&endpoint, &auth, &cancel)
        .await
        .err()
        .expect("invalid CertificateVerify signature");
    assert_eq!(error.code, "TLS_CONNECT_ERROR");
    assert!(error.known_unsent());
    assert!(called_sign.load(Ordering::Acquire));
    timeout(WAIT, server).await.unwrap().unwrap();
    node.stop().await;
}

#[tokio::test]
async fn node_correlates_responses_and_distinguishes_unsent_from_uncertain() {
    let mut node = NodeFixture::start().await;
    let live = CancellationToken::new();
    let conn = node.connect(&live).await;
    let ended = CancellationToken::new();
    ended.cancel();
    let unsent = conn
        .send_envelope(&envelope("before-cancel"), &ended)
        .await
        .unwrap_err();
    assert_eq!(unsent.code, "ABORT_ERR");
    assert!(unsent.known_unsent());
    assert_eq!(node.stats().await["envelopes"], json!([]));
    let mut events = conn.subscribe();
    assert_eq!(
        next(&mut events, frame_type::PEER_PRESENCE).await["reason"],
        "authentication-welcome"
    );
    let mid = CancellationToken::new();
    let repeated = envelope("after-cancel");
    let (first, _) = tokio::join!(conn.send_envelope(&repeated, &mid), async {
        let seen = next(&mut events, frame_type::PEER_PRESENCE).await;
        assert_eq!(seen["reason"], "received-cancel-target");
        mid.cancel();
    },);
    let error = first.unwrap_err();
    assert_eq!(error.code, "ABORT_ERR");
    assert_eq!(error.request_sent, Some(true));
    assert!(error.outcome_unknown);
    let retry = conn.send_envelope(&repeated, &live).await.unwrap();
    assert_eq!(retry["status"], "DUPLICATE");
    assert_eq!(retry["msg_id"], "original-message");
    let drained = conn
        .send_envelope(&envelope("draining"), &live)
        .await
        .unwrap_err();
    assert!(drained.known_unsent());
    assert_eq!(drained.code, "NODE_DRAINING");
    assert!(!drained.to_string().contains("fixture-private-value"));
    let tombstoned = conn
        .send_envelope(&envelope("tombstoned"), &live)
        .await
        .unwrap_err();
    assert_eq!(tombstoned.code, "TOMBSTONED");
    assert_eq!(tombstoned.request_sent, Some(true));
    assert!(!tombstoned.known_unsent());
    assert!(!tombstoned.outcome_unknown);
    let storage = conn
        .send_envelope(&envelope("storage-error"), &live)
        .await
        .unwrap_err();
    assert!(storage.outcome_unknown);
    let wrong = conn
        .send_envelope(&envelope("wrong-ack"), &live)
        .await
        .unwrap_err();
    assert_eq!(wrong.code, "INVALID_RESPONSE");
    assert!(wrong.outcome_unknown);
    let lost = conn
        .send_envelope(&envelope("close-without-ack"), &live)
        .await
        .unwrap_err();
    assert_eq!(lost.code, "CONNECTION_CLOSED");
    assert!(lost.outcome_unknown);
    assert!(matches!(
        events.recv().await,
        Err(broadcast::error::RecvError::Closed)
    ));
    assert!(!conn.is_authenticated());
    assert_eq!(conn.diagnostics()["pending_request_count"], 0);
    conn.close().await.unwrap();
    node.stop().await;
}

#[tokio::test]
async fn node_timeout_after_a_real_send_is_unknown_and_is_not_retried() {
    let mut node = NodeFixture::start().await;
    let cancel = CancellationToken::new();
    let auth = NodeAuthConfig {
        request_timeout: Duration::from_millis(400),
        ..NodeFixture::auth()
    };
    let conn = CloudNodeConnection::connect(&node.endpoint, &auth, &cancel)
        .await
        .unwrap_or_else(|error| panic!("pinned Node fixture connection: {error}"));
    let error = conn
        .send_envelope(&envelope("never-ack"), &cancel)
        .await
        .unwrap_err();
    assert_eq!(error.code, "REQUEST_TIMEOUT");
    assert_eq!(error.request_sent, Some(true));
    assert!(error.outcome_unknown);
    assert!(conn.is_authenticated());
    assert_eq!(conn.diagnostics()["pending_request_count"], 0);
    let stats = node.stats().await;
    assert_eq!(stats["envelopes"].as_array().unwrap().len(), 1);
    assert_eq!(stats["envelopes"][0]["msg_id"], "never-ack");
    conn.close().await.unwrap();
    node.stop().await;
}

struct Scratch(PathBuf);

impl Scratch {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("m4-node-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&path).unwrap();
        Self(path)
    }

    fn join(&self, name: &str) -> PathBuf {
        self.0.join(name)
    }

    fn assert_clean(&self) {
        assert!(std::fs::read_dir(&self.0).unwrap().all(|entry| {
            entry
                .unwrap()
                .path()
                .extension()
                .and_then(std::ffi::OsStr::to_str)
                != Some("part")
        }));
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        if let Ok(entries) = std::fs::read_dir(&self.0) {
            for entry in entries.flatten() {
                let _ = std::fs::remove_file(entry.path());
            }
        }
        let _ = std::fs::remove_dir(&self.0);
    }
}

fn digest(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

#[tokio::test]
async fn node_streams_verified_bundles_and_cleans_failed_parts() {
    let mut node = NodeFixture::start().await;
    let root = Scratch::new();
    let live = CancellationToken::new();
    let conn = node.connect(&live).await;
    let output = root.join("out.bin");
    let source = root.join("in.bin");
    let data: Vec<u8> = (0..262_937).map(|index| (index % 251) as u8).collect();
    std::fs::write(&source, &data).unwrap();
    let mut upload = BundleUploadRequest::new(
        "staged",
        source,
        digest(&data),
        data.len() as u64,
        "entity-fixture",
    );
    upload.access_token = Some(TOKEN.to_owned());
    upload.expected_receivers.push("peer-fixture".to_owned());
    let stored = conn.upload_bundle_file(&upload, &live).await.unwrap();
    assert_eq!(stored["status"], "STORED");
    assert_eq!(stored["skippedUpload"], false);
    assert_eq!(
        conn.upload_bundle_file(&upload, &live).await.unwrap()["skippedUpload"],
        true
    );
    let expected = BundleDownloadRequest::new("staged", &output, digest(&data), data.len() as u64);
    let downloaded = conn.download_bundle_file(&expected, &live).await.unwrap();
    assert_eq!(downloaded.sha256, digest(&data));
    assert_eq!(downloaded.total_bytes, data.len() as u64);
    assert_eq!(std::fs::read(&output).unwrap(), data);
    conn.send_bundle_release_ack("staged", "peer-fixture", &live)
        .await
        .unwrap();
    conn.ping(&live).await.unwrap();
    let stats = node.stats().await;
    let chunks = stats["chunks"].as_array().unwrap();
    assert!(chunks.len() >= 2);
    assert!(chunks
        .iter()
        .all(|value| value.as_u64().is_some_and(|bytes| bytes <= 262144)));
    assert_eq!(
        chunks.iter().filter_map(Value::as_u64).sum::<u64>(),
        data.len() as u64
    );
    assert_eq!(stats["finishes"], json!(["staged"]));
    assert_eq!(
        stats["release"],
        json!([{"bundle_id": "staged", "receiver_peer": "peer-fixture"}])
    );
    let mut invalid_upload = upload.clone();
    invalid_upload.bundle_id = "bad-local-hash".to_owned();
    invalid_upload.bundle_sha256 = "ab".repeat(32);
    let failure = conn
        .upload_bundle_file(&invalid_upload, &live)
        .await
        .unwrap_err();
    assert_eq!(failure.code, "BUNDLE_HASH_MISMATCH");
    assert!(failure.outcome_unknown);
    conn.ping(&live).await.unwrap();
    assert_eq!(node.stats().await["finishes"], json!(["staged"]));

    let fallback = b"synthetic-bundle-contents";
    for (id, code) in [
        ("wrong-id", "INVALID_RESPONSE"),
        ("wrong-offset", "BUNDLE_OFFSET_MISMATCH"),
        ("early-end", "BUNDLE_SIZE_MISMATCH"),
        ("bad-hash", "BUNDLE_SHA256_MISMATCH"),
        ("rejected", "BUNDLE_NOT_FOUND"),
    ] {
        let hash = if id == "bad-hash" {
            "aa".repeat(32)
        } else {
            digest(fallback)
        };
        let failed = BundleDownloadRequest::new(id, &output, hash, fallback.len() as u64);
        let error = conn.download_bundle_file(&failed, &live).await.unwrap_err();
        assert_eq!(error.code, code);
        assert!(!error.to_string().contains("fixture-private-value"));
        assert_eq!(std::fs::read(&output).unwrap(), data);
        root.assert_clean();
    }
    let invisible = root.join("invisible.bin");
    let stalled = BundleDownloadRequest::new(
        "stalled",
        &invisible,
        digest(fallback),
        fallback.len() as u64,
    );
    let mut events = conn.subscribe();
    assert_eq!(
        next(&mut events, frame_type::PEER_PRESENCE).await["reason"],
        "authentication-welcome"
    );
    let abort = CancellationToken::new();
    let (stopped, _) = tokio::join!(conn.download_bundle_file(&stalled, &abort), async {
        assert_eq!(
            next(&mut events, frame_type::PEER_PRESENCE).await["reason"],
            "download-part-sent"
        );
        abort.cancel();
    },);
    assert_eq!(stopped.unwrap_err().code, "ABORT_ERR");
    assert!(!invisible.exists());
    root.assert_clean();
    let mut stalled = stalled;
    stalled.idle_timeout = Some(Duration::from_millis(80));
    let timeout = conn
        .download_bundle_file(&stalled, &live)
        .await
        .unwrap_err();
    assert_eq!(timeout.code, "BUNDLE_DOWNLOAD_TIMEOUT");
    assert!(!invisible.exists());
    root.assert_clean();
    assert!(conn.is_authenticated());
    conn.close().await.unwrap();
    node.stop().await;
}
