use std::collections::{HashMap, HashSet};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use super::{CoreStore, StoreError, StoreIdentity, StoreResult};

const MAX_CONTACTS: i64 = 512;
const EVENT_SUBSCRIPTIONS_ALIAS: &str = "我的事件订阅";

/// A complete conversation address. The service binds the owner and fills any address defaults.
pub type ContactAddress = StoreIdentity;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ContactBoardAddress {
    pub machine_id: String,
    pub board_id: String,
}

impl ContactBoardAddress {
    fn validate(&self) -> StoreResult<()> {
        exact_address_part(&self.machine_id, 128)?;
        let mut bytes = self.board_id.bytes();
        if self.board_id.len() > 128
            || !bytes.next().is_some_and(board_alphanumeric)
            || !bytes.all(|byte| board_alphanumeric(byte) || matches!(byte, b'_' | b'-'))
        {
            return Err(StoreError::Invalid("invalid_board_address"));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ContactTarget {
    Conversation(ContactAddress),
    Board(ContactBoardAddress),
}

impl ContactTarget {
    fn validate(&self) -> StoreResult<()> {
        match self {
            Self::Conversation(address) => validate_address(address),
            Self::Board(address) => address.validate(),
        }
    }

    fn kind(&self) -> ContactEntryKind {
        match self {
            Self::Conversation(_) => ContactEntryKind::Contact,
            Self::Board(_) => ContactEntryKind::Board,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContactAlias {
    alias: String,
    alias_key: String,
}

impl ContactAlias {
    /// Accepts the service's canonical key: trim the display alias, then apply NFKC and Unicode lowercase.
    /// This store does not derive keys from untrusted request text.
    pub fn from_normalized(alias: &str, alias_key: &str) -> StoreResult<Self> {
        let display = checked_text(alias, 256, 64, "invalid_contact_alias")?;
        check_alias_key(alias_key)?;
        Ok(Self {
            alias: display.into(),
            alias_key: alias_key.into(),
        })
    }

    pub fn display(&self) -> &str {
        &self.alias
    }

    pub fn key(&self) -> &str {
        &self.alias_key
    }
}

#[derive(Debug, Clone)]
pub struct SharedContact {
    pub shared_id: String,
    pub alias: ContactAlias,
    pub target: ContactTarget,
    pub note: String,
    pub group: Option<String>,
}

/// A snapshot of the immutable configuration, not a set of caller-owned SQLite rows.
#[derive(Debug, Default)]
pub struct ContactCatalog {
    shared: Vec<SharedContact>,
    reserved_alias_keys: HashSet<String>,
}

impl ContactCatalog {
    pub fn new(
        mut shared: Vec<SharedContact>,
        reserved_group_alias_keys: Vec<String>,
    ) -> StoreResult<Self> {
        let mut reserved_alias_keys = HashSet::new();
        for alias_key in reserved_group_alias_keys {
            check_alias_key(&alias_key)?;
            reserved_alias_keys.insert(alias_key);
        }
        let mut ids = HashSet::new();
        let mut aliases = HashSet::new();
        for entry in &mut shared {
            entry.shared_id = checked_text(&entry.shared_id, 128, 128, "invalid_shared_id")?.into();
            entry.note = checked_note(&entry.note)?.into();
            entry.target.validate()?;
            if entry.alias.key() == EVENT_SUBSCRIPTIONS_ALIAS
                || reserved_alias_keys.contains(entry.alias.key())
                || !ids.insert(entry.shared_id.clone())
                || !aliases.insert(entry.alias.key().to_owned())
            {
                return Err(StoreError::Invalid("invalid_shared_contact_catalog"));
            }
        }
        Ok(Self {
            shared,
            reserved_alias_keys,
        })
    }

    fn reserved(&self, alias_key: &str) -> bool {
        alias_key == EVENT_SUBSCRIPTIONS_ALIAS || self.reserved_alias_keys.contains(alias_key)
    }

    fn contains_id(&self, shared_id: &str) -> bool {
        self.shared.iter().any(|entry| entry.shared_id == shared_id)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ContactBook {
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ContactEntryKind {
    Contact,
    Board,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ContactScope {
    Personal,
    Shared,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ContactEntry {
    pub alias: String,
    pub note: String,
    pub target: ContactTarget,
    pub scope: ContactScope,
    pub entry_kind: ContactEntryKind,
    pub updated_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shared_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_alias: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub alias_conflict: bool,
}

#[derive(Debug, Clone, Copy)]
pub struct SaveContact<'a> {
    pub alias: &'a ContactAlias,
    pub target: &'a ContactAddress,
    pub note: Option<&'a str>,
}

#[derive(Debug, Clone, Copy)]
pub struct RenameContact<'a> {
    pub current_alias_key: &'a str,
    pub new_alias: &'a ContactAlias,
    pub note: Option<&'a str>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RemoveContactResult {
    pub removed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope: Option<ContactScope>,
}

impl CoreStore {
    pub fn contact_book(&self, owner: &ContactAddress) -> StoreResult<Option<ContactBook>> {
        read_book(&self.conn, &owner_key(owner)?)
    }

    pub fn open_contact_book(
        &mut self,
        owner: &ContactAddress,
        now: &str,
    ) -> StoreResult<ContactBook> {
        let key = owner_key(owner)?;
        self.contact_transaction(|conn| {
            open_book(conn, &key, now)?;
            read_book(conn, &key)?.ok_or_else(|| missing_after_write("caller book"))
        })
    }

    /// Resolving an alias does not enroll its caller. Inputs are canonical alias keys.
    pub fn resolve_contact(
        &mut self,
        owner: &ContactAddress,
        catalog: &ContactCatalog,
        alias_key: &str,
    ) -> StoreResult<Option<ContactEntry>> {
        let key = owner_key(owner)?;
        check_alias_key(alias_key)?;
        if !self.conn.is_autocommit() {
            return read_resolved(&self.conn, &key, catalog, alias_key);
        }
        let tx = self.conn.transaction()?;
        let entry = read_resolved(&tx, &key, catalog, alias_key)?;
        tx.commit()?;
        Ok(entry)
    }

    /// Returns configured contacts in configuration order, then personal rows by alias key.
    pub fn list_contacts(
        &mut self,
        owner: &ContactAddress,
        catalog: &ContactCatalog,
        now: &str,
    ) -> StoreResult<Vec<ContactEntry>> {
        let key = owner_key(owner)?;
        self.contact_transaction(|conn| {
            open_book(conn, &key, now)?;
            let aliases = read_aliases(conn, &key)?;
            let notes = read_notes(conn, &key)?;
            let personal = list_personal(conn, &key)?;
            let personal_keys: HashSet<_> =
                personal.iter().map(|row| row.alias_key.as_str()).collect();
            let mut shared_counts = HashMap::new();
            for shared in &catalog.shared {
                *shared_counts
                    .entry(effective_key(&aliases, shared))
                    .or_insert(0) += 1;
            }
            let mut entries = Vec::with_capacity(catalog.shared.len() + personal.len());
            for shared in &catalog.shared {
                let alias_key = effective_key(&aliases, shared);
                let conflict = catalog.reserved(alias_key)
                    || personal_keys.contains(alias_key)
                    || shared_counts[alias_key] > 1;
                entries.push(project_shared(
                    shared,
                    &aliases,
                    notes.get(&shared.shared_id),
                    conflict,
                ));
            }
            for row in personal {
                let conflict = catalog.reserved(&row.alias_key)
                    || shared_counts.contains_key(row.alias_key.as_str());
                entries.push(row.project(conflict)?);
            }
            Ok(entries)
        })
    }

    pub fn save_contact(
        &mut self,
        owner: &ContactAddress,
        catalog: &ContactCatalog,
        input: SaveContact<'_>,
        now: &str,
    ) -> StoreResult<ContactEntry> {
        let key = owner_key(owner)?;
        validate_address(input.target)?;
        let target_json = serde_json::to_string(input.target)?;
        let note = input.note.map(checked_note).transpose()?;
        self.contact_transaction(|conn| {
            let aliases = read_aliases(conn, &key)?;
            ensure_writable_alias(catalog, &aliases, input.alias.key(), None)?;
            if read_personal(conn, &key, input.alias.key())?.is_none() && count_personal(conn, &key)? >= MAX_CONTACTS {
                return Err(StoreError::Invalid("contact_limit"));
            }
            open_book(conn, &key, now)?;
            let changed = conn.execute(
                "INSERT INTO caller_contacts(owner_key, alias_key, alias, target_json, note, updated_at)
                 VALUES (?1, ?2, ?3, ?4, COALESCE(?5, ''), ?6)
                 ON CONFLICT(owner_key, alias_key) DO UPDATE SET alias = excluded.alias,
                     note = COALESCE(?5, caller_contacts.note), updated_at = excluded.updated_at
                 WHERE caller_contacts.entry_kind = 'contact' AND caller_contacts.target_json = excluded.target_json",
                params![key, input.alias.key(), input.alias.display(), target_json, note, now],
            )?;
            if changed != 1 {
                return Err(alias_conflict());
            }
            reread_personal(conn, &key, input.alias.key())
        })
    }

    pub fn rename_contact(
        &mut self,
        owner: &ContactAddress,
        catalog: &ContactCatalog,
        patch: RenameContact<'_>,
        now: &str,
    ) -> StoreResult<ContactEntry> {
        let key = owner_key(owner)?;
        check_alias_key(patch.current_alias_key)?;
        let note = patch.note.map(checked_note).transpose()?;
        let new_key = patch.new_alias.key();
        let new_display = patch.new_alias.display();
        self.contact_transaction(|conn| {
            let aliases = read_aliases(conn, &key)?;
            let selected = select_contact(conn, &key, catalog, &aliases, patch.current_alias_key, true)?
                .ok_or(StoreError::Invalid("contact_not_found"))?;
            match selected {
                Selected::Personal(_) => {
                    ensure_writable_alias(catalog, &aliases, new_key, None)?;
                    if new_key != patch.current_alias_key && read_personal(conn, &key, new_key)?.is_some() {
                        return Err(alias_conflict());
                    }
                    let changed = conn.execute(
                        "UPDATE caller_contacts SET alias_key = ?1, alias = ?2, note = COALESCE(?3, note), updated_at = ?4
                         WHERE owner_key = ?5 AND alias_key = ?6",
                        params![new_key, new_display, note, now, key, patch.current_alias_key],
                    )?;
                    if changed != 1 {
                        return Err(missing_after_write("personal contact"));
                    }
                    reread_personal(conn, &key, new_key)
                }
                Selected::Shared(shared) => {
                    ensure_writable_alias(catalog, &aliases, new_key, Some(&shared.shared_id))?;
                    if read_personal(conn, &key, new_key)?.is_some() {
                        return Err(alias_conflict());
                    }
                    open_book(conn, &key, now)?;
                    prune_orphan_aliases(conn, &key, catalog)?;
                    if new_display == shared.alias.display() && new_key == shared.alias.key() {
                        delete_shared_alias(conn, &key, &shared.shared_id)?;
                    } else {
                        conn.execute(
                            "INSERT INTO caller_shared_aliases(owner_key, shared_id, alias_key, alias, updated_at)
                             VALUES (?1, ?2, ?3, ?4, ?5)
                             ON CONFLICT(owner_key, shared_id) DO UPDATE SET alias_key = excluded.alias_key,
                                 alias = excluded.alias, updated_at = excluded.updated_at",
                            params![key, shared.shared_id, new_key, new_display, now],
                        )?;
                    }
                    if let Some(note) = note {
                        write_note(conn, &key, &shared.shared_id, note, now)?;
                    }
                    reread_shared(conn, &key, shared)
                }
            }
        })
    }

    pub fn set_contact_note(
        &mut self,
        owner: &ContactAddress,
        catalog: &ContactCatalog,
        alias_key: &str,
        note: &str,
        now: &str,
    ) -> StoreResult<ContactEntry> {
        let key = owner_key(owner)?;
        check_alias_key(alias_key)?;
        let note = checked_note(note)?;
        self.contact_transaction(|conn| {
            let aliases = read_aliases(conn, &key)?;
            match select_contact(conn, &key, catalog, &aliases, alias_key, false)?
                .ok_or(StoreError::Invalid("contact_not_found"))?
            {
                Selected::Personal(_) => {
                    let changed = conn.execute(
                        "UPDATE caller_contacts SET note = ?1, updated_at = ?2 WHERE owner_key = ?3 AND alias_key = ?4",
                        params![note, now, key, alias_key],
                    )?;
                    if changed != 1 {
                        return Err(missing_after_write("personal contact"));
                    }
                    reread_personal(conn, &key, alias_key)
                }
                Selected::Shared(shared) => {
                    open_book(conn, &key, now)?;
                    write_note(conn, &key, &shared.shared_id, note, now)?;
                    let note = read_note(conn, &key, &shared.shared_id)?;
                    Ok(project_shared(shared, &aliases, note.as_ref(), false))
                }
            }
        })
    }

    pub fn remove_contact(
        &mut self,
        owner: &ContactAddress,
        catalog: &ContactCatalog,
        alias_key: &str,
    ) -> StoreResult<RemoveContactResult> {
        let key = owner_key(owner)?;
        check_alias_key(alias_key)?;
        self.contact_transaction(|conn| {
            if conn.execute(
                "DELETE FROM caller_contacts WHERE owner_key = ?1 AND alias_key = ?2",
                params![key, alias_key],
            )? == 1
            {
                return Ok(RemoveContactResult {
                    removed: true,
                    scope: None,
                });
            }
            let aliases = read_aliases(conn, &key)?;
            let matches = matching_shared(catalog, &aliases, alias_key);
            if let [shared] = matches.as_slice() {
                let default_key = shared.alias.key();
                if default_key != alias_key
                    && (matching_shared(catalog, &aliases, default_key)
                        .iter()
                        .any(|entry| entry.shared_id != shared.shared_id)
                        || read_personal(conn, &key, default_key)?.is_some())
                {
                    return Err(alias_conflict());
                }
                let removed_note = conn.execute(
                    "DELETE FROM caller_shared_notes WHERE owner_key = ?1 AND shared_id = ?2",
                    params![key, shared.shared_id],
                )?;
                let removed_alias = delete_shared_alias(conn, &key, &shared.shared_id)?;
                Ok(RemoveContactResult {
                    removed: removed_note + removed_alias > 0,
                    scope: Some(ContactScope::Shared),
                })
            } else if let Some((shared_id, _)) = aliases.iter().find(|(shared_id, row)| {
                row.alias_key == alias_key && !catalog.contains_id(shared_id)
            }) {
                let removed = delete_shared_alias(conn, &key, shared_id)?;
                Ok(RemoveContactResult {
                    removed: removed == 1,
                    scope: Some(ContactScope::Shared),
                })
            } else if catalog.reserved(alias_key) {
                Err(StoreError::Invalid("contact_group_not_direct_target"))
            } else {
                Ok(RemoveContactResult {
                    removed: false,
                    scope: None,
                })
            }
        })
    }

    /// Uses the complete current catalog, pruning only this caller's obsolete aliases, not notes.
    pub fn prune_orphan_contact_aliases(
        &mut self,
        owner: &ContactAddress,
        catalog: &ContactCatalog,
    ) -> StoreResult<usize> {
        let key = owner_key(owner)?;
        self.contact_transaction(|conn| prune_orphan_aliases(conn, &key, catalog))
    }

    /// Enrolls a board once per caller; the service supplies its title-derived aliases in preference order.
    /// `None` means the personal book is full, not that the board was rejected.
    pub fn enroll_contact_board(
        &mut self,
        owner: &ContactAddress,
        catalog: &ContactCatalog,
        target: &ContactBoardAddress,
        candidates: &[ContactAlias],
        now: &str,
    ) -> StoreResult<Option<String>> {
        let key = owner_key(owner)?;
        target.validate()?;
        let target_json = serde_json::to_string(target)?;
        self.contact_transaction(|conn| {
            let existing = conn.query_row(
                "SELECT alias FROM caller_contacts WHERE owner_key = ?1 AND entry_kind = 'board' AND target_json = ?2
                 ORDER BY alias_key LIMIT 1",
                params![key, target_json],
                |row| row.get(0),
            ).optional()?;
            if existing.is_some() {
                return Ok(existing);
            }
            if count_personal(conn, &key)? >= MAX_CONTACTS {
                return Ok(None);
            }
            let aliases = read_aliases(conn, &key)?;
            open_book(conn, &key, now)?;
            let mut insert = conn.prepare_cached(
                "INSERT INTO caller_contacts(owner_key, alias_key, alias, target_json, entry_kind, note, updated_at)
                 SELECT ?1, ?2, ?3, ?4, 'board', '', ?5
                 WHERE NOT EXISTS (SELECT 1 FROM caller_contacts WHERE owner_key = ?1 AND entry_kind = 'board' AND target_json = ?4)
                   AND (SELECT count(*) FROM caller_contacts WHERE owner_key = ?1) < ?6
                 ON CONFLICT(owner_key, alias_key) DO NOTHING RETURNING alias",
            )?;
            for alias in candidates {
                if alias_reserved(catalog, &aliases, alias.key(), None) {
                    continue;
                }
                let inserted = insert.query_row(
                    params![key, alias.key(), alias.display(), target_json, now, MAX_CONTACTS],
                    |row| row.get(0),
                ).optional()?;
                if inserted.is_some() {
                    return Ok(inserted);
                }
            }
            Err(alias_conflict())
        })
    }

    fn contact_transaction<T>(
        &mut self,
        run: impl FnOnce(&Connection) -> StoreResult<T>,
    ) -> StoreResult<T> {
        self.transaction(|store| run(&store.conn))
    }
}

fn validate_address(address: &ContactAddress) -> StoreResult<()> {
    exact_address_part(&address.machine_id, 128)?;
    exact_address_part(&address.host, 64)?;
    exact_address_part(&address.surface, 64)?;
    exact_address_part(&address.conversation_id, 256)
}

fn owner_key(owner: &ContactAddress) -> StoreResult<String> {
    validate_address(owner)?;
    Ok(serde_json::to_string(&[
        &owner.machine_id,
        &owner.host,
        &owner.surface,
        &owner.conversation_id,
    ])?)
}

fn is_false(value: &bool) -> bool {
    !value
}

fn board_alphanumeric(byte: u8) -> bool {
    byte.is_ascii_lowercase() || byte.is_ascii_digit()
}

fn js_trim(value: &str) -> &str {
    value.trim_matches(|character| {
        matches!(character,
            '\u{0009}'..='\u{000d}' | ' ' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}'
            | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'
        )
    })
}

fn has_control(value: &str) -> bool {
    value.bytes().any(|byte| byte.is_ascii_control())
}

fn exact_address_part(value: &str, max_bytes: usize) -> StoreResult<()> {
    if value.is_empty()
        || value.len() > max_bytes
        || value == "*"
        || js_trim(value) != value
        || has_control(value)
    {
        return Err(StoreError::Invalid("invalid_contact_address"));
    }
    Ok(())
}

fn checked_text<'a>(
    value: &'a str,
    max_bytes: usize,
    max_chars: usize,
    error: &'static str,
) -> StoreResult<&'a str> {
    let text = js_trim(value);
    if text.is_empty()
        || value.len() > max_bytes
        || text.chars().count() > max_chars
        || has_control(value)
    {
        return Err(StoreError::Invalid(error));
    }
    Ok(text)
}

fn checked_note(value: &str) -> StoreResult<&str> {
    if value.len() > 1024 || value.chars().count() > 256 || has_control(value) {
        return Err(StoreError::Invalid("invalid_contact_note"));
    }
    Ok(js_trim(value))
}

fn check_alias_key(value: &str) -> StoreResult<()> {
    if value.is_empty() || has_control(value) {
        return Err(StoreError::Invalid("invalid_contact_alias_key"));
    }
    Ok(())
}

fn alias_conflict() -> StoreError {
    StoreError::Conflict("contact_alias_conflict")
}

fn missing_after_write(kind: &str) -> StoreError {
    StoreError::Schema(format!("{kind} missing after write"))
}

fn open_book(conn: &Connection, owner_key: &str, now: &str) -> StoreResult<()> {
    conn.execute(
        "INSERT INTO caller_books(owner_key, created_at, updated_at) VALUES (?1, ?2, ?2)
         ON CONFLICT(owner_key) DO NOTHING",
        params![owner_key, now],
    )?;
    Ok(())
}

fn read_book(conn: &Connection, owner_key: &str) -> StoreResult<Option<ContactBook>> {
    Ok(conn
        .query_row(
            "SELECT created_at, updated_at FROM caller_books WHERE owner_key = ?1",
            [owner_key],
            |row| {
                Ok(ContactBook {
                    created_at: row.get(0)?,
                    updated_at: row.get(1)?,
                })
            },
        )
        .optional()?)
}

struct PersonalRow {
    alias_key: String,
    alias: String,
    target_json: String,
    entry_kind: String,
    note: String,
    updated_at: String,
}

impl PersonalRow {
    fn read(row: &rusqlite::Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            alias_key: row.get(0)?,
            alias: row.get(1)?,
            target_json: row.get(2)?,
            entry_kind: row.get(3)?,
            note: row.get(4)?,
            updated_at: row.get(5)?,
        })
    }

    fn project(self, alias_conflict: bool) -> StoreResult<ContactEntry> {
        let target = match self.entry_kind.as_str() {
            "contact" => ContactTarget::Conversation(serde_json::from_str(&self.target_json)?),
            "board" => ContactTarget::Board(serde_json::from_str(&self.target_json)?),
            _ => {
                return Err(StoreError::Schema(
                    "unknown caller contact entry_kind".into(),
                ))
            }
        };
        Ok(ContactEntry {
            alias: self.alias,
            note: self.note,
            entry_kind: target.kind(),
            target,
            scope: ContactScope::Personal,
            updated_at: Some(self.updated_at),
            shared_id: None,
            default_alias: None,
            group: None,
            alias_conflict,
        })
    }
}

fn read_personal(
    conn: &Connection,
    owner_key: &str,
    alias_key: &str,
) -> StoreResult<Option<PersonalRow>> {
    Ok(conn
        .query_row(
            "SELECT alias_key, alias, target_json, entry_kind, note, updated_at
         FROM caller_contacts WHERE owner_key = ?1 AND alias_key = ?2",
            params![owner_key, alias_key],
            PersonalRow::read,
        )
        .optional()?)
}

fn list_personal(conn: &Connection, owner_key: &str) -> StoreResult<Vec<PersonalRow>> {
    let mut query = conn.prepare(
        "SELECT alias_key, alias, target_json, entry_kind, note, updated_at
         FROM caller_contacts WHERE owner_key = ?1 ORDER BY alias_key",
    )?;
    let rows = query.query_map([owner_key], PersonalRow::read)?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

fn count_personal(conn: &Connection, owner_key: &str) -> StoreResult<i64> {
    Ok(conn.query_row(
        "SELECT count(*) FROM caller_contacts WHERE owner_key = ?1",
        [owner_key],
        |row| row.get(0),
    )?)
}

fn reread_personal(
    conn: &Connection,
    owner_key: &str,
    alias_key: &str,
) -> StoreResult<ContactEntry> {
    read_personal(conn, owner_key, alias_key)?
        .ok_or_else(|| missing_after_write("personal contact"))?
        .project(false)
}

struct AliasOverride {
    alias_key: String,
    alias: String,
    updated_at: String,
}

struct NoteOverride {
    note: String,
    updated_at: String,
}

type Aliases = HashMap<String, AliasOverride>;

fn read_aliases(conn: &Connection, owner_key: &str) -> StoreResult<Aliases> {
    let mut query = conn.prepare(
        "SELECT shared_id, alias_key, alias, updated_at FROM caller_shared_aliases WHERE owner_key = ?1",
    )?;
    let rows = query.query_map([owner_key], |row| {
        Ok((
            row.get(0)?,
            AliasOverride {
                alias_key: row.get(1)?,
                alias: row.get(2)?,
                updated_at: row.get(3)?,
            },
        ))
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

fn read_note(
    conn: &Connection,
    owner_key: &str,
    shared_id: &str,
) -> StoreResult<Option<NoteOverride>> {
    Ok(conn.query_row(
        "SELECT note, updated_at FROM caller_shared_notes WHERE owner_key = ?1 AND shared_id = ?2",
        params![owner_key, shared_id],
        |row| Ok(NoteOverride { note: row.get(0)?, updated_at: row.get(1)? }),
    ).optional()?)
}

fn read_notes(conn: &Connection, owner_key: &str) -> StoreResult<HashMap<String, NoteOverride>> {
    let mut query = conn.prepare(
        "SELECT shared_id, note, updated_at FROM caller_shared_notes WHERE owner_key = ?1",
    )?;
    let rows = query.query_map([owner_key], |row| {
        Ok((
            row.get(0)?,
            NoteOverride {
                note: row.get(1)?,
                updated_at: row.get(2)?,
            },
        ))
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

fn write_note(
    conn: &Connection,
    owner_key: &str,
    shared_id: &str,
    note: &str,
    now: &str,
) -> StoreResult<()> {
    conn.execute(
        "INSERT INTO caller_shared_notes(owner_key, shared_id, note, updated_at) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(owner_key, shared_id) DO UPDATE SET note = excluded.note, updated_at = excluded.updated_at",
        params![owner_key, shared_id, note, now],
    )?;
    Ok(())
}

fn delete_shared_alias(conn: &Connection, owner_key: &str, shared_id: &str) -> StoreResult<usize> {
    Ok(conn.execute(
        "DELETE FROM caller_shared_aliases WHERE owner_key = ?1 AND shared_id = ?2",
        params![owner_key, shared_id],
    )?)
}

fn prune_orphan_aliases(
    conn: &Connection,
    owner_key: &str,
    catalog: &ContactCatalog,
) -> StoreResult<usize> {
    let ids: Vec<_> = catalog
        .shared
        .iter()
        .map(|entry| &entry.shared_id)
        .collect();
    let active_ids = serde_json::to_string(&ids)?;
    Ok(conn.execute(
        "DELETE FROM caller_shared_aliases WHERE owner_key = ?1
         AND shared_id NOT IN (SELECT value FROM json_each(?2))",
        params![owner_key, active_ids],
    )?)
}

fn effective_key<'a>(aliases: &'a Aliases, shared: &'a SharedContact) -> &'a str {
    aliases
        .get(&shared.shared_id)
        .map_or(shared.alias.key(), |saved| &saved.alias_key)
}

fn matching_shared<'a>(
    catalog: &'a ContactCatalog,
    aliases: &Aliases,
    alias_key: &str,
) -> Vec<&'a SharedContact> {
    catalog
        .shared
        .iter()
        .filter(|shared| effective_key(aliases, shared) == alias_key)
        .collect()
}

fn alias_reserved(
    catalog: &ContactCatalog,
    aliases: &Aliases,
    alias_key: &str,
    excluding_shared: Option<&str>,
) -> bool {
    catalog.reserved(alias_key)
        || catalog.shared.iter().any(|entry| {
            Some(entry.shared_id.as_str()) != excluding_shared
                && effective_key(aliases, entry) == alias_key
        })
}

fn ensure_writable_alias(
    catalog: &ContactCatalog,
    aliases: &Aliases,
    alias_key: &str,
    excluding_shared: Option<&str>,
) -> StoreResult<()> {
    if alias_reserved(catalog, aliases, alias_key, excluding_shared) {
        return Err(StoreError::Conflict("shared_alias_reserved"));
    }
    Ok(())
}

enum Selected<'a> {
    Personal(PersonalRow),
    Shared(&'a SharedContact),
}

fn select_contact<'a>(
    conn: &Connection,
    owner_key: &str,
    catalog: &'a ContactCatalog,
    aliases: &Aliases,
    alias_key: &str,
    rename_reserved_personal: bool,
) -> StoreResult<Option<Selected<'a>>> {
    let personal = read_personal(conn, owner_key, alias_key)?;
    let shared = matching_shared(catalog, aliases, alias_key);
    if catalog.reserved(alias_key) {
        return match personal {
            Some(row) if rename_reserved_personal => Ok(Some(Selected::Personal(row))),
            Some(_) => Err(alias_conflict()),
            None if !shared.is_empty() => Err(alias_conflict()),
            None => Err(StoreError::Invalid("contact_group_not_direct_target")),
        };
    }
    match (personal, shared.as_slice()) {
        (Some(row), []) => Ok(Some(Selected::Personal(row))),
        (None, [entry]) => Ok(Some(Selected::Shared(entry))),
        (None, []) => Ok(None),
        _ => Err(alias_conflict()),
    }
}

fn project_shared(
    shared: &SharedContact,
    aliases: &Aliases,
    note: Option<&NoteOverride>,
    alias_conflict: bool,
) -> ContactEntry {
    let alias = aliases.get(&shared.shared_id);
    let updated_at = alias
        .map(|saved| &saved.updated_at)
        .max(note.map(|saved| &saved.updated_at));
    ContactEntry {
        alias: alias
            .map_or(shared.alias.display(), |saved| &saved.alias)
            .into(),
        note: note.map_or(&shared.note, |saved| &saved.note).clone(),
        target: shared.target.clone(),
        scope: ContactScope::Shared,
        entry_kind: shared.target.kind(),
        updated_at: updated_at.cloned(),
        shared_id: Some(shared.shared_id.clone()),
        default_alias: alias.map(|_| shared.alias.display().into()),
        group: shared.group.clone(),
        alias_conflict,
    }
}

fn reread_shared(
    conn: &Connection,
    owner_key: &str,
    shared: &SharedContact,
) -> StoreResult<ContactEntry> {
    let aliases = read_aliases(conn, owner_key)?;
    let note = read_note(conn, owner_key, &shared.shared_id)?;
    Ok(project_shared(shared, &aliases, note.as_ref(), false))
}

fn read_resolved(
    conn: &Connection,
    owner_key: &str,
    catalog: &ContactCatalog,
    alias_key: &str,
) -> StoreResult<Option<ContactEntry>> {
    let aliases = read_aliases(conn, owner_key)?;
    match select_contact(conn, owner_key, catalog, &aliases, alias_key, false)? {
        Some(Selected::Personal(row)) => Ok(Some(row.project(false)?)),
        Some(Selected::Shared(shared)) => {
            let note = read_note(conn, owner_key, &shared.shared_id)?;
            Ok(Some(project_shared(shared, &aliases, note.as_ref(), false)))
        }
        None => Ok(None),
    }
}
