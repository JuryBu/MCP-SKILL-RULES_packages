CREATE TABLE IF NOT EXISTS envelopes (
    msg_id TEXT PRIMARY KEY,
    dedupe_key TEXT NOT NULL,
    from_peer TEXT NOT NULL,
    target_entity TEXT NOT NULL,
    logical_entity TEXT NOT NULL DEFAULT '',
    origin_kind TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    bucket_id INTEGER NOT NULL,
    plain_sha256 TEXT NOT NULL,
    item_digest_blob BLOB NOT NULL,
    raw_envelope_json TEXT NOT NULL,
    byte_size INTEGER NOT NULL,
    local_cursor_seq INTEGER NOT NULL UNIQUE,
    inserted_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_envelopes_bucket_entity ON envelopes (bucket_id, target_entity);
CREATE INDEX IF NOT EXISTS idx_envelopes_entity_created ON envelopes (target_entity, created_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_envelopes_dedupe ON envelopes (from_peer, dedupe_key);
CREATE INDEX IF NOT EXISTS idx_envelopes_cursor ON envelopes (local_cursor_seq);

CREATE TABLE IF NOT EXISTS state_tracks (
    msg_id TEXT NOT NULL,
    reporter_peer TEXT NOT NULL,
    target_entity TEXT NOT NULL,
    from_peer TEXT NOT NULL,
    stage INTEGER NOT NULL,
    ack_seq INTEGER NOT NULL,
    result TEXT,
    note TEXT,
    meta_json TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    raw_state_json TEXT NOT NULL,
    PRIMARY KEY (msg_id, reporter_peer)
);
CREATE INDEX IF NOT EXISTS idx_state_tracks_entity ON state_tracks (target_entity, updated_at_ms DESC);

CREATE TABLE IF NOT EXISTS tombstones (
    kind TEXT NOT NULL,
    target_id TEXT NOT NULL,
    deleted_at_ms INTEGER NOT NULL,
    PRIMARY KEY (kind, target_id)
);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS conversation_prefs (
    entity_id TEXT PRIMARY KEY,
    read_cursor_seq INTEGER NOT NULL DEFAULT 0,
    read_until_ts_ms INTEGER NOT NULL DEFAULT 0,
    read_msg_id TEXT NOT NULL DEFAULT '',
    muted INTEGER NOT NULL DEFAULT 0,
    pinned INTEGER NOT NULL DEFAULT 0,
    updated_at_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS transfer_tombstones (
    file_id TEXT PRIMARY KEY,
    deleted_at_ms INTEGER NOT NULL,
    deleted_by_machine TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_transfer_tombstones_deleted ON transfer_tombstones (deleted_at_ms DESC);

CREATE TABLE IF NOT EXISTS upload_cache_entries (
    file_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    file_path TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    last_used_ms INTEGER NOT NULL,
    pin_until_ms INTEGER NOT NULL DEFAULT 0,
    scope TEXT NOT NULL DEFAULT 'upload'
);
CREATE INDEX IF NOT EXISTS idx_upload_cache_lru ON upload_cache_entries (last_used_ms ASC);

CREATE TABLE IF NOT EXISTS bundle_cache_entries (
    cache_key TEXT PRIMARY KEY,
    dir_path TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    last_used_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bundle_cache_lru ON bundle_cache_entries (last_used_ms ASC);

CREATE TABLE IF NOT EXISTS chat_thumbs (
    file_id TEXT PRIMARY KEY,
    mime_type TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    file_path TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    last_used_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chat_thumbs_lru ON chat_thumbs (last_used_ms ASC);

CREATE TABLE IF NOT EXISTS outbound_receipts (
    delivery_id TEXT PRIMARY KEY,
    message_id TEXT NOT NULL,
    receipt_id TEXT NOT NULL,
    persisted_at TEXT NOT NULL,
    route_key TEXT,
    receipt_json TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_outbound_receipts_created ON outbound_receipts (created_at_ms ASC);

CREATE TABLE IF NOT EXISTS delivery_trackers (
    msg_id TEXT PRIMARY KEY,
    core_message_id TEXT NOT NULL,
    target_entity TEXT NOT NULL,
    core_target_json TEXT,
    cursor TEXT,
    sent_stage4 INTEGER NOT NULL DEFAULT 0,
    processing_ack_seq INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'active',
    terminal_result TEXT,
    terminal_note TEXT,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    expires_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_delivery_trackers_status ON delivery_trackers (status, updated_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_delivery_trackers_entity_status ON delivery_trackers (target_entity, status, created_at_ms ASC);
