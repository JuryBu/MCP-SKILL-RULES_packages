-- table: board_file_ops
CREATE TABLE board_file_ops (
  op_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  op_id TEXT NOT NULL UNIQUE,
  board_id TEXT NOT NULL,
  op_kind TEXT NOT NULL CHECK (op_kind IN ('stage_file', 'move_to_archive', 'restore_from_archive', 'purge_archived_dir')),
  staging_name TEXT,
  file_id TEXT,
  safe_name TEXT,
  expected_sha256 TEXT,
  expected_bytes INTEGER,
  state_version INTEGER NOT NULL CHECK (state_version >= 0),
  status TEXT NOT NULL CHECK (status IN ('pending', 'done', 'superseded')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

-- table: board_file_sync_queue
CREATE TABLE board_file_sync_queue (
  board_id TEXT NOT NULL REFERENCES boards(board_id) ON DELETE CASCADE,
  file_id TEXT NOT NULL,
  peer_machine_id TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq >= 1),
  status TEXT NOT NULL CHECK (status IN ('pending', 'sending', 'acked', 'failed', 'not_applicable')),
  retry_count INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  next_retry_at INTEGER NOT NULL DEFAULT 0 CHECK (next_retry_at >= 0),
  last_error TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (board_id, file_id, peer_machine_id)
) STRICT;

-- table: board_members
CREATE TABLE board_members (
  board_id TEXT NOT NULL REFERENCES boards(board_id) ON DELETE CASCADE,
  member_key TEXT NOT NULL,
  machine_id TEXT NOT NULL,
  host TEXT NOT NULL,
  surface TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  subscription_state TEXT NOT NULL DEFAULT 'active' CHECK (subscription_state IN ('active', 'unsubscribed')),
  delivery_mode TEXT NOT NULL DEFAULT 'poll' CHECK (delivery_mode IN ('poll', 'event')),
  filter_mode TEXT NOT NULL DEFAULT 'all' CHECK (filter_mode IN ('all', 'only', 'mute')),
  filter_targets_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(filter_targets_json)),
  last_read_seq INTEGER NOT NULL DEFAULT 0 CHECK (last_read_seq >= 0),
  last_notified_seq INTEGER NOT NULL DEFAULT 0 CHECK (last_notified_seq >= 0),
  joined_at TEXT NOT NULL,
  PRIMARY KEY (board_id, member_key)
) STRICT;

-- table: board_notifications
CREATE TABLE board_notifications (
  dedupe_key TEXT PRIMARY KEY NOT NULL,
  board_id TEXT NOT NULL,
  member_key TEXT NOT NULL,
  member_json TEXT NOT NULL CHECK (json_valid(member_json)),
  kind TEXT NOT NULL CHECK (kind IN ('poll_digest', 'event_post', 'dissolved')),
  state_version INTEGER NOT NULL DEFAULT 0 CHECK (state_version >= 0),
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  status TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'failed', 'cancelled')),
  retry_count INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  next_retry_at INTEGER NOT NULL DEFAULT 0 CHECK (next_retry_at >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

-- table: board_posts
CREATE TABLE board_posts (
  board_id TEXT NOT NULL REFERENCES boards(board_id) ON DELETE CASCADE,
  seq INTEGER NOT NULL CHECK (seq >= 1),
  author_key TEXT NOT NULL,
  author_json TEXT NOT NULL CHECK (json_valid(author_json)),
  body TEXT NOT NULL,
  mentions_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(mentions_json)),
  files_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(files_json)),
  created_at TEXT NOT NULL,
  origin_client_post_id TEXT NOT NULL,
  PRIMARY KEY (board_id, seq),
  UNIQUE (board_id, author_key, origin_client_post_id)
) STRICT;

-- table: board_remote_outbox
CREATE TABLE board_remote_outbox (
  local_post_id TEXT PRIMARY KEY NOT NULL,
  dedupe_key TEXT NOT NULL UNIQUE,
  board_id TEXT NOT NULL,
  host_machine_id TEXT NOT NULL,
  author_key TEXT NOT NULL,
  op_kind TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  status TEXT NOT NULL CHECK (status IN ('pending', 'dispatching', 'unknown', 'sent', 'acked', 'rejected_archived', 'rejected_deleted', 'dead_letter')),
  retry_count INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  next_retry_at INTEGER NOT NULL DEFAULT 0 CHECK (next_retry_at >= 0),
  last_error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

-- table: board_sync_state
CREATE TABLE board_sync_state (
  board_id TEXT NOT NULL REFERENCES boards(board_id) ON DELETE CASCADE,
  peer_machine_id TEXT NOT NULL,
  last_acked_seq INTEGER NOT NULL DEFAULT 0 CHECK (last_acked_seq >= 0),
  last_acked_state_version INTEGER NOT NULL DEFAULT 0 CHECK (last_acked_state_version >= 0),
  last_acked_meta_version INTEGER NOT NULL DEFAULT 0 CHECK (last_acked_meta_version >= 0),
  last_notified_dissolve_version INTEGER NOT NULL DEFAULT 0 CHECK (last_notified_dissolve_version >= 0),
  last_synced_at TEXT,
  PRIMARY KEY (board_id, peer_machine_id)
) STRICT;

-- table: board_tombstone_sync
CREATE TABLE board_tombstone_sync (
  board_id TEXT NOT NULL,
  peer_machine_id TEXT NOT NULL,
  final_state_version INTEGER NOT NULL CHECK (final_state_version >= 1),
  acked INTEGER NOT NULL DEFAULT 0 CHECK (acked IN (0, 1)),
  next_retry_at INTEGER NOT NULL DEFAULT 0 CHECK (next_retry_at >= 0),
  PRIMARY KEY (board_id, peer_machine_id)
) STRICT;

-- table: board_tombstones
CREATE TABLE board_tombstones (
  board_id TEXT PRIMARY KEY NOT NULL,
  host_machine_id TEXT NOT NULL,
  final_state_version INTEGER NOT NULL CHECK (final_state_version >= 1),
  deleted_by_key TEXT NOT NULL,
  deleted_at TEXT NOT NULL
) STRICT;

-- table: boards
CREATE TABLE boards (
  board_id TEXT PRIMARY KEY NOT NULL,
  host_machine_id TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'archived')),
  state_version INTEGER NOT NULL DEFAULT 0 CHECK (state_version >= 0),
  meta_version INTEGER NOT NULL DEFAULT 1 CHECK (meta_version >= 1),
  archive_version INTEGER NOT NULL DEFAULT 0 CHECK (archive_version >= 0),
  archive_reason TEXT CHECK (archive_reason IS NULL OR archive_reason IN ('manual_dissolve', 'auto_inactive_31d')),
  archive_format TEXT NOT NULL DEFAULT 'dir' CHECK (archive_format IN ('dir', 'tar_gz')),
  settings_json TEXT NOT NULL CHECK (json_valid(settings_json)),
  board_seq INTEGER NOT NULL DEFAULT 0 CHECK (board_seq >= 0),
  creator_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_active_at TEXT NOT NULL,
  archived_at TEXT,
  dissolved_by_key TEXT
) STRICT;

-- table: caller_books
CREATE TABLE caller_books (
        owner_key TEXT NOT NULL PRIMARY KEY,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;

-- table: caller_contacts
CREATE TABLE caller_contacts (
        owner_key TEXT NOT NULL REFERENCES caller_books(owner_key),
        alias_key TEXT NOT NULL,
        alias TEXT NOT NULL,
        target_json TEXT NOT NULL CHECK (json_valid(target_json)),
        entry_kind TEXT NOT NULL DEFAULT 'contact' CHECK (entry_kind IN ('contact', 'board')),
        note TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (owner_key, alias_key)
      ) STRICT;

-- table: caller_shared_aliases
CREATE TABLE caller_shared_aliases (
        owner_key TEXT NOT NULL REFERENCES caller_books(owner_key),
        shared_id TEXT NOT NULL,
        alias_key TEXT NOT NULL,
        alias TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (owner_key, shared_id),
        UNIQUE (owner_key, alias_key)
      ) STRICT;

-- table: caller_shared_notes
CREATE TABLE caller_shared_notes (
        owner_key TEXT NOT NULL REFERENCES caller_books(owner_key),
        shared_id TEXT NOT NULL,
        note TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (owner_key, shared_id)
      ) STRICT;

-- table: channel_bindings
CREATE TABLE channel_bindings (
          window_key TEXT PRIMARY KEY NOT NULL
            CHECK (length(CAST(window_key AS BLOB)) BETWEEN 1 AND 4096),
          owner_key TEXT NOT NULL
            CHECK (length(CAST(owner_key AS BLOB)) BETWEEN 1 AND 4096),
          generation INTEGER NOT NULL CHECK (generation BETWEEN 1 AND 9007199254740991),
          deleted INTEGER NOT NULL CHECK (deleted IN (0, 1)),
          record_json TEXT NOT NULL CHECK (
            length(CAST(record_json AS BLOB)) <= 65536
            AND json_valid(record_json) AND json_type(record_json) IS 'object'
            AND json_type(record_json, '$.window_key') IS 'text'
            AND json_extract(record_json, '$.window_key') IS window_key
            AND json_type(record_json, '$.owner_key') IS 'text'
            AND json_extract(record_json, '$.owner_key') IS owner_key
            AND json_type(record_json, '$.generation') IS 'integer'
            AND json_extract(record_json, '$.generation') IS generation
            AND json_type(record_json, '$.deleted') IS CASE deleted WHEN 1 THEN 'true' ELSE 'false' END
          )
        ) STRICT;

-- table: channel_ingress_state
CREATE TABLE channel_ingress_state (
          window_key TEXT PRIMARY KEY NOT NULL
            CHECK (length(CAST(window_key AS BLOB)) BETWEEN 1 AND 4096),
          record_json TEXT NOT NULL CHECK (
            length(CAST(record_json AS BLOB)) <= 65536
            AND json_valid(record_json) AND json_type(record_json) IS 'object'
            AND json_type(record_json, '$.window_key') IS 'text'
            AND json_extract(record_json, '$.window_key') IS window_key
          )
        ) STRICT;

-- table: conversation_bindings
CREATE TABLE conversation_bindings (
          binding_id TEXT PRIMARY KEY NOT NULL
            CHECK (length(CAST(binding_id AS BLOB)) BETWEEN 1 AND 128),
          identity_key TEXT NOT NULL UNIQUE
            CHECK (length(CAST(identity_key AS BLOB)) BETWEEN 1 AND 4096),
          binding_generation INTEGER NOT NULL CHECK (binding_generation BETWEEN 1 AND 9007199254740991),
          record_json TEXT NOT NULL CHECK (
            length(CAST(record_json AS BLOB)) <= 65536
            AND json_valid(record_json) AND json_type(record_json) IS 'object'
            AND json_type(record_json, '$.binding_id') IS 'text'
            AND json_extract(record_json, '$.binding_id') IS binding_id
            AND json_type(record_json, '$.binding_generation') IS 'integer'
            AND json_extract(record_json, '$.binding_generation') IS binding_generation
          )
        ) STRICT;

-- table: deliveries
CREATE TABLE deliveries (
          delivery_id TEXT PRIMARY KEY NOT NULL,
          message_id TEXT NOT NULL UNIQUE REFERENCES messages (message_id),
          target_key TEXT NOT NULL,
          status TEXT NOT NULL,
          created_at TEXT NOT NULL,
          record_json TEXT NOT NULL CHECK (json_valid(record_json))
        ) STRICT;

-- table: event_deliveries
CREATE TABLE event_deliveries (
  delivery_uid TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL REFERENCES event_subscriptions(subscription_id) ON DELETE CASCADE,
  event_uid TEXT NOT NULL REFERENCES event_records(event_uid) ON DELETE CASCADE,
  target_key TEXT NOT NULL,
  target_json TEXT NOT NULL CHECK (json_valid(target_json)),
  delivery_policy TEXT NOT NULL CHECK (delivery_policy IN ('next_model_boundary','when_idle')),
  status TEXT NOT NULL CHECK (status IN ('pending','coalescing','delivering','accepted','expired','failed')),
  batch_key TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  window_ms INTEGER NOT NULL,
  next_retry_at INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER,
  core_message_id TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(subscription_id,event_uid,target_key)
) STRICT;

-- table: event_poll_state
CREATE TABLE event_poll_state (
  source_key TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  state_json TEXT NOT NULL CHECK (json_valid(state_json)),
  updated_at TEXT NOT NULL
) STRICT;

-- table: event_records
CREATE TABLE event_records (
  event_uid TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL REFERENCES event_subscriptions(subscription_id) ON DELETE CASCADE,
  external_event_id TEXT NOT NULL,
  topic TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json) AND length(CAST(payload_json AS BLOB)) <= 16384),
  trace_id TEXT,
  hop_count INTEGER NOT NULL DEFAULT 0 CHECK (hop_count BETWEEN 0 AND 4),
  occurred_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(subscription_id,external_event_id)
) STRICT;

-- table: event_subscriptions
CREATE TABLE event_subscriptions (
  subscription_id TEXT PRIMARY KEY,
  owner_key TEXT NOT NULL,
  owner_json TEXT NOT NULL CHECK (json_valid(owner_json)),
  alias TEXT NOT NULL,
  alias_key TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  provider TEXT NOT NULL CHECK (provider IN ('github','local_file','local_event','timer','http_poll','webhook')),
  source_json TEXT NOT NULL CHECK (json_valid(source_json)),
  source_key TEXT NOT NULL,
  match_json TEXT NOT NULL CHECK (json_valid(match_json)),
  match_state_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(match_state_json)),
  targets_json TEXT NOT NULL CHECK (json_valid(targets_json)),
  notify_mode TEXT NOT NULL DEFAULT 'instant' CHECK (notify_mode IN ('instant','digest','silent')),
  delivery_policy TEXT NOT NULL DEFAULT 'next_model_boundary' CHECK (delivery_policy IN ('next_model_boundary','when_idle')),
  coalesce_ms INTEGER NOT NULL DEFAULT 4000,
  digest_interval_ms INTEGER NOT NULL DEFAULT 0,
  misfire_policy TEXT NOT NULL DEFAULT 'coalesce_once' CHECK (misfire_policy IN ('coalesce_once','skip')),
  ttl_ms INTEGER,
  poll_interval_ms INTEGER NOT NULL DEFAULT 60000,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused')),
  dedupe_key TEXT,
  cursor_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(cursor_json)),
  next_poll_at INTEGER NOT NULL DEFAULT 0,
  last_poll_at INTEGER,
  last_event_at INTEGER,
  consecutive_errors INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  trigger_count INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL, owner_principal_id TEXT,
  UNIQUE (owner_key, alias_key),
  UNIQUE (owner_key, dedupe_key)
) STRICT;

-- table: local_service_board_seed
CREATE TABLE local_service_board_seed (board_id TEXT PRIMARY KEY, sha256 TEXT NOT NULL);

-- table: message_batches
CREATE TABLE message_batches (
        batch_id TEXT NOT NULL PRIMARY KEY,
        source_key TEXT NOT NULL,
        dedupe_key TEXT NOT NULL,
        batch_payload_hash TEXT NOT NULL,
        record_json TEXT NOT NULL CHECK (json_valid(record_json)),
        created_at TEXT NOT NULL,
        UNIQUE(source_key, dedupe_key)
      ) STRICT;

-- table: message_events
CREATE TABLE message_events (
          message_id TEXT NOT NULL REFERENCES messages (message_id),
          sequence INTEGER NOT NULL CHECK (sequence BETWEEN 1 AND 9007199254740991),
          kind TEXT NOT NULL,
          data_json TEXT NOT NULL CHECK (json_valid(data_json)),
          created_at TEXT NOT NULL,
          PRIMARY KEY (message_id, sequence)
        ) STRICT;

-- table: messages
CREATE TABLE messages (
          message_id TEXT PRIMARY KEY NOT NULL,
          source_key TEXT NOT NULL,
          target_key TEXT NOT NULL,
          dedupe_key TEXT NOT NULL,
          payload_hash TEXT NOT NULL,
          record_json TEXT NOT NULL CHECK (json_valid(record_json)),
          UNIQUE (source_key, dedupe_key)
        ) STRICT;

-- table: relay_dispatches
CREATE TABLE relay_dispatches (
        request_id TEXT NOT NULL PRIMARY KEY,
        phase TEXT NOT NULL CHECK (phase IN ('prepared','submitting','relayed','unknown')),
        record_json TEXT NOT NULL CHECK (json_valid(record_json))
      ) STRICT;

-- table: relay_inbound_map
CREATE TABLE relay_inbound_map (
        local_message_id TEXT NOT NULL PRIMARY KEY REFERENCES messages(message_id),
        route_json TEXT NOT NULL CHECK (json_valid(route_json)),
        ack_seq INTEGER NOT NULL DEFAULT 0 CHECK (ack_seq >= 0),
        last_processing TEXT NOT NULL DEFAULT 'pending' CHECK (last_processing IN ('pending','processing','done','failed'))
      ) STRICT;

-- table: relay_outbox
CREATE TABLE relay_outbox (
        event_id TEXT NOT NULL PRIMARY KEY,
        local_message_id TEXT NOT NULL REFERENCES relay_inbound_map(local_message_id),
        ack_seq INTEGER NOT NULL CHECK (ack_seq > 0),
        record_json TEXT NOT NULL CHECK (json_valid(record_json)),
        state TEXT NOT NULL CHECK (state IN ('prepared','dispatching','sent','unknown','dead_letter')),
        attempt INTEGER NOT NULL DEFAULT 0,
        due_ms INTEGER NOT NULL,
        updated_ms INTEGER NOT NULL,
        UNIQUE(local_message_id, ack_seq)
      ) STRICT;

-- table: reply_overdue_alerts
CREATE TABLE reply_overdue_alerts (
          message_id TEXT NOT NULL REFERENCES messages (message_id),
          alert_kind TEXT NOT NULL CHECK (alert_kind IN ('unanswered_timeout', 'done_without_reply')),
          alerted_at TEXT NOT NULL,
          alert_message_id TEXT,
          root_cause TEXT NOT NULL,
          PRIMARY KEY (message_id, alert_kind)
        ) STRICT;

-- table: reply_overdue_state
CREATE TABLE reply_overdue_state (
          key TEXT PRIMARY KEY NOT NULL,
          value TEXT NOT NULL
        ) STRICT;

-- index: channel_bindings_owner_window
CREATE INDEX channel_bindings_owner_window ON channel_bindings (owner_key, window_key);

-- index: deliveries_created
CREATE INDEX deliveries_created ON deliveries (created_at);

-- index: deliveries_status_created_message
CREATE INDEX deliveries_status_created_message ON deliveries (status, created_at, message_id);

-- index: deliveries_status_id
CREATE INDEX deliveries_status_id ON deliveries (status, delivery_id);

-- index: deliveries_target
CREATE INDEX deliveries_target ON deliveries (target_key);

-- index: deliveries_target_created
CREATE INDEX deliveries_target_created ON deliveries (target_key, created_at);

-- index: deliveries_target_status_id
CREATE INDEX deliveries_target_status_id ON deliveries (target_key, status, delivery_id);

-- index: event_deliveries_batch_idx
CREATE INDEX event_deliveries_batch_idx ON event_deliveries(batch_key) WHERE batch_key IS NOT NULL;

-- index: event_deliveries_due_idx
CREATE INDEX event_deliveries_due_idx ON event_deliveries(status,next_retry_at);

-- index: event_deliveries_event_idx
CREATE INDEX event_deliveries_event_idx ON event_deliveries(event_uid,status);

-- index: event_subscriptions_due_idx
CREATE INDEX event_subscriptions_due_idx ON event_subscriptions(status,next_poll_at,source_key);

-- index: idx_board_file_ops_pending
CREATE INDEX idx_board_file_ops_pending ON board_file_ops(board_id, state_version, op_seq) WHERE status = 'pending';

-- index: idx_board_file_ops_status_updated
CREATE INDEX idx_board_file_ops_status_updated ON board_file_ops(status, updated_at) WHERE status IN ('done', 'superseded');

-- index: idx_board_file_sync_due
CREATE INDEX idx_board_file_sync_due ON board_file_sync_queue(status, peer_machine_id, next_retry_at);

-- index: idx_board_members_machine
CREATE INDEX idx_board_members_machine ON board_members(machine_id, subscription_state, board_id);

-- index: idx_board_members_member
CREATE INDEX idx_board_members_member ON board_members(member_key, subscription_state, board_id);

-- index: idx_board_notifications_due
CREATE INDEX idx_board_notifications_due ON board_notifications(status, next_retry_at);

-- index: idx_board_outbox_due
CREATE INDEX idx_board_outbox_due ON board_remote_outbox(status, host_machine_id, next_retry_at);

-- index: idx_board_remote_outbox_board
CREATE INDEX idx_board_remote_outbox_board ON board_remote_outbox(board_id, status);

-- index: idx_board_tombstone_sync_due
CREATE INDEX idx_board_tombstone_sync_due ON board_tombstone_sync(peer_machine_id, next_retry_at, board_id) WHERE acked = 0;

-- index: idx_boards_status_active
CREATE INDEX idx_boards_status_active ON boards(status, last_active_at);

-- index: messages_target
CREATE INDEX messages_target ON messages (target_key);

-- index: relay_outbox_due
CREATE INDEX relay_outbox_due ON relay_outbox(state, due_ms, event_id);
