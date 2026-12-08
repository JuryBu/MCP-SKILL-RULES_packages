use std::{fs, path::PathBuf};

use comm_core::serve::store::{
    ContactAddress, ContactAlias, ContactBoardAddress, ContactCatalog, ContactEntryKind,
    ContactScope, ContactTarget, CoreStore, RenameContact, SaveContact, SharedContact, StoreError,
};
use rusqlite::{params, Connection};
use serde_json::json;

const FIRST: &str = "2026-12-08T12:00:00.000Z";
const SECOND: &str = "2026-12-08T12:01:00.000Z";
const THIRD: &str = "2026-12-08T12:02:00.000Z";
const FOURTH: &str = "2026-12-08T12:03:00.000Z";

fn address(conversation_id: &str) -> ContactAddress {
    ContactAddress {
        machine_id: "development".into(),
        host: "codex".into(),
        surface: "desktop".into(),
        conversation_id: conversation_id.into(),
    }
}

fn alias(display: &str, normalized_key: &str) -> ContactAlias {
    ContactAlias::from_normalized(display, normalized_key).unwrap()
}

fn shared(id: &str, name: &str) -> SharedContact {
    SharedContact {
        shared_id: id.into(),
        alias: alias(name, name),
        target: ContactTarget::Conversation(address(id)),
        note: format!("default note for {id}"),
        group: None,
    }
}

fn catalog(shared: Vec<SharedContact>) -> ContactCatalog {
    ContactCatalog::new(shared, vec![]).unwrap()
}

#[test]
fn lookup_is_read_only_and_book_open_uses_the_complete_identity() {
    let mut store = CoreStore::open_in_memory().unwrap();
    let owner = address("same-conversation");
    let same_id_other_host = ContactAddress {
        host: "antigravity".into(),
        ..owner.clone()
    };
    let same_id_other_surface = ContactAddress {
        surface: "cli".into(),
        ..owner.clone()
    };
    let same_id_other_machine = ContactAddress {
        machine_id: "training".into(),
        ..owner.clone()
    };
    let config = catalog(vec![shared("peer", "peer")]);

    let default = store
        .resolve_contact(&owner, &config, "peer")
        .unwrap()
        .unwrap();
    assert_eq!(
        serde_json::to_value(default).unwrap(),
        json!({
            "alias": "peer", "note": "default note for peer", "target": address("peer"),
            "scope": "shared", "shared_id": "peer", "entry_kind": "contact", "updated_at": null
        })
    );
    assert!(store
        .resolve_contact(&owner, &config, "missing")
        .unwrap()
        .is_none());
    assert!(store.contact_book(&owner).unwrap().is_none());

    let book = store.open_contact_book(&owner, FIRST).unwrap();
    assert_eq!(book.created_at, FIRST);
    assert_eq!(book.updated_at, FIRST);
    assert_eq!(store.open_contact_book(&owner, SECOND).unwrap(), book);
    assert!(store.contact_book(&same_id_other_host).unwrap().is_none());
    assert!(store
        .contact_book(&same_id_other_surface)
        .unwrap()
        .is_none());
    assert!(store
        .contact_book(&same_id_other_machine)
        .unwrap()
        .is_none());

    assert_eq!(
        store
            .list_contacts(&same_id_other_host, &config, SECOND)
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        store
            .contact_book(&same_id_other_host)
            .unwrap()
            .unwrap()
            .created_at,
        SECOND
    );
    assert!(store
        .contact_book(&same_id_other_surface)
        .unwrap()
        .is_none());
    assert!(store
        .contact_book(&same_id_other_machine)
        .unwrap()
        .is_none());
    assert_eq!(store.contact_book(&owner).unwrap().unwrap(), book);

    let wildcard = ContactAddress {
        conversation_id: "*".into(),
        ..owner
    };
    assert!(matches!(
        store.open_contact_book(&wildcard, FIRST),
        Err(StoreError::Invalid("invalid_contact_address"))
    ));
}

#[test]
fn personal_save_and_rename_preserve_target_and_never_cross_owner() {
    let mut store = CoreStore::open_in_memory().unwrap();
    let owner = address("first-owner");
    let other_owner = address("second-owner");
    let target = address("first-peer");
    let other_target = address("second-peer");
    let config = catalog(vec![shared("common", "common")]);
    let original = alias("　Ａ搭档　", "a搭档");
    let equivalent = alias("a搭档", "a搭档");
    let earlier = alias("aaa", "aaa");

    let saved = store
        .save_contact(
            &owner,
            &config,
            SaveContact {
                alias: &original,
                target: &target,
                note: Some("  原备注  "),
            },
            FIRST,
        )
        .unwrap();
    assert_eq!(saved.alias, "Ａ搭档");
    assert_eq!(saved.note, "原备注");
    assert_eq!(saved.target, ContactTarget::Conversation(target.clone()));
    assert_eq!(saved.scope, ContactScope::Personal);
    assert_eq!(saved.entry_kind, ContactEntryKind::Contact);

    let same_target = store
        .save_contact(
            &owner,
            &config,
            SaveContact {
                alias: &equivalent,
                target: &target,
                note: None,
            },
            SECOND,
        )
        .unwrap();
    assert_eq!(same_target.alias, "a搭档");
    assert_eq!(same_target.note, "原备注");
    assert_eq!(same_target.updated_at.as_deref(), Some(SECOND));
    assert!(matches!(
        store.save_contact(
            &owner,
            &config,
            SaveContact {
                alias: &original,
                target: &other_target,
                note: Some("must not replace")
            },
            THIRD
        ),
        Err(StoreError::Conflict("contact_alias_conflict"))
    ));
    assert_eq!(
        store
            .resolve_contact(&owner, &config, original.key())
            .unwrap(),
        Some(same_target)
    );

    store
        .save_contact(
            &other_owner,
            &config,
            SaveContact {
                alias: &original,
                target: &other_target,
                note: Some("other note"),
            },
            THIRD,
        )
        .unwrap();
    store
        .save_contact(
            &owner,
            &config,
            SaveContact {
                alias: &earlier,
                target: &target,
                note: None,
            },
            THIRD,
        )
        .unwrap();
    let renamed_alias = alias("zzz", "zzz");
    assert!(matches!(
        store.rename_contact(
            &owner,
            &config,
            RenameContact {
                current_alias_key: original.key(),
                new_alias: &earlier,
                note: None
            },
            FOURTH
        ),
        Err(StoreError::Conflict("contact_alias_conflict"))
    ));
    assert!(matches!(
        store.rename_contact(
            &owner,
            &config,
            RenameContact {
                current_alias_key: original.key(),
                new_alias: &alias("COMMON", "common"),
                note: None
            },
            FOURTH
        ),
        Err(StoreError::Conflict("shared_alias_reserved"))
    ));
    let renamed = store
        .rename_contact(
            &owner,
            &config,
            RenameContact {
                current_alias_key: original.key(),
                new_alias: &renamed_alias,
                note: Some(""),
            },
            FOURTH,
        )
        .unwrap();
    assert_eq!(renamed.target, ContactTarget::Conversation(target));
    assert_eq!(renamed.note, "");
    assert!(store
        .resolve_contact(&owner, &config, original.key())
        .unwrap()
        .is_none());
    let noted = store
        .set_contact_note(
            &owner,
            &config,
            renamed_alias.key(),
            "  updated locally  ",
            FOURTH,
        )
        .unwrap();
    assert_eq!(noted.note, "updated locally");
    assert_eq!(noted.target, renamed.target);
    let listed = store.list_contacts(&owner, &config, FOURTH).unwrap();
    assert_eq!(
        listed
            .iter()
            .map(|entry| entry.alias.as_str())
            .collect::<Vec<_>>(),
        ["common", "aaa", "zzz"]
    );

    let other = store
        .resolve_contact(&other_owner, &config, original.key())
        .unwrap()
        .unwrap();
    assert_eq!(other.target, ContactTarget::Conversation(other_target));
    assert_eq!(other.note, "other note");
    assert!(
        !store
            .remove_contact(&other_owner, &config, renamed_alias.key())
            .unwrap()
            .removed
    );
    assert!(
        store
            .remove_contact(&owner, &config, renamed_alias.key())
            .unwrap()
            .removed
    );
    assert!(store
        .resolve_contact(&other_owner, &config, original.key())
        .unwrap()
        .is_some());
}

#[test]
fn shared_alias_and_note_are_independent_and_default_reset_is_guarded() {
    let mut store = CoreStore::open_in_memory().unwrap();
    let owner = address("first-owner");
    let other_owner = address("second-owner");
    let config = catalog(vec![
        shared("common-id", "common"),
        shared("other-id", "other"),
    ]);
    let default_alias = alias("common", "common");
    let local_alias = alias("我的搭档", "我的搭档");

    let noted = store
        .set_contact_note(&owner, &config, "common", "  only mine  ", FIRST)
        .unwrap();
    assert_eq!(noted.note, "only mine");
    assert_eq!(noted.default_alias, None);
    let renamed = store
        .rename_contact(
            &owner,
            &config,
            RenameContact {
                current_alias_key: "common",
                new_alias: &local_alias,
                note: None,
            },
            SECOND,
        )
        .unwrap();
    assert_eq!(renamed.note, "only mine");
    assert_eq!(renamed.default_alias.as_deref(), Some("common"));
    assert_eq!(renamed.updated_at.as_deref(), Some(SECOND));
    assert!(store
        .resolve_contact(&owner, &config, "common")
        .unwrap()
        .is_none());
    assert!(matches!(
        store.rename_contact(
            &owner,
            &config,
            RenameContact {
                current_alias_key: local_alias.key(),
                new_alias: &alias("other", "other"),
                note: None
            },
            SECOND
        ),
        Err(StoreError::Conflict("shared_alias_reserved"))
    ));

    store
        .save_contact(
            &owner,
            &config,
            SaveContact {
                alias: &default_alias,
                target: &address("different-peer"),
                note: None,
            },
            THIRD,
        )
        .unwrap();
    let updated = store
        .set_contact_note(&owner, &config, local_alias.key(), "", THIRD)
        .unwrap();
    assert_eq!(updated.note, "");
    assert_eq!(updated.updated_at.as_deref(), Some(THIRD));
    assert!(matches!(
        store.remove_contact(&owner, &config, local_alias.key()),
        Err(StoreError::Conflict("contact_alias_conflict"))
    ));
    assert_eq!(
        store
            .resolve_contact(&owner, &config, local_alias.key())
            .unwrap(),
        Some(updated)
    );
    assert!(matches!(
        store.rename_contact(
            &owner,
            &config,
            RenameContact {
                current_alias_key: local_alias.key(),
                new_alias: &default_alias,
                note: None
            },
            FOURTH
        ),
        Err(StoreError::Conflict("contact_alias_conflict"))
    ));

    assert!(
        store
            .remove_contact(&owner, &config, "common")
            .unwrap()
            .removed
    );
    let reset = store
        .rename_contact(
            &owner,
            &config,
            RenameContact {
                current_alias_key: local_alias.key(),
                new_alias: &default_alias,
                note: None,
            },
            FOURTH,
        )
        .unwrap();
    assert_eq!(reset.note, "");
    assert_eq!(reset.updated_at.as_deref(), Some(THIRD));
    assert_eq!(reset.default_alias, None);
    let peer_default = store
        .resolve_contact(&other_owner, &config, "common")
        .unwrap()
        .unwrap();
    assert_eq!(peer_default.note, "default note for common-id");
    assert_eq!(peer_default.updated_at, None);
    assert!(store.contact_book(&other_owner).unwrap().is_none());

    let removed = store.remove_contact(&owner, &config, "common").unwrap();
    assert_eq!(removed.scope, Some(ContactScope::Shared));
    assert!(removed.removed);
    assert_eq!(
        store.resolve_contact(&owner, &config, "common").unwrap(),
        Some(peer_default)
    );
}

#[test]
fn catalog_drift_marks_existing_alias_conflicts_instead_of_retargeting() {
    let mut store = CoreStore::open_in_memory().unwrap();
    let owner = address("owner");
    let other_owner = address("bystander");
    let initial = catalog(vec![shared("old-id", "old")]);
    store
        .save_contact(
            &owner,
            &initial,
            SaveContact {
                alias: &alias("occupied", "occupied"),
                target: &address("personal"),
                note: None,
            },
            FIRST,
        )
        .unwrap();
    store
        .rename_contact(
            &owner,
            &initial,
            RenameContact {
                current_alias_key: "old",
                new_alias: &alias("later-default", "later-default"),
                note: None,
            },
            FIRST,
        )
        .unwrap();

    let changed = catalog(vec![
        shared("old-id", "old"),
        shared("new-id", "occupied"),
        shared("new-default", "later-default"),
    ]);
    let conflicted = store.list_contacts(&owner, &changed, SECOND).unwrap();
    assert_eq!(conflicted.len(), 4);
    assert!(conflicted.iter().all(|entry| entry.alias_conflict));
    assert!(conflicted
        .iter()
        .any(|entry| entry.scope == ContactScope::Personal
            && entry.target == ContactTarget::Conversation(address("personal"))));
    for key in ["occupied", "later-default"] {
        assert!(matches!(
            store.resolve_contact(&owner, &changed, key),
            Err(StoreError::Conflict("contact_alias_conflict"))
        ));
        assert!(matches!(
            store.set_contact_note(&owner, &changed, key, "blocked", THIRD),
            Err(StoreError::Conflict("contact_alias_conflict"))
        ));
        assert!(store
            .resolve_contact(&other_owner, &changed, key)
            .unwrap()
            .is_some());
    }
    assert!(
        store
            .remove_contact(&owner, &changed, "occupied")
            .unwrap()
            .removed
    );
    assert_eq!(
        store
            .resolve_contact(&owner, &changed, "occupied")
            .unwrap()
            .unwrap()
            .shared_id
            .as_deref(),
        Some("new-id")
    );

    let reserved = ContactCatalog::new(vec![], vec!["reserved".into()]).unwrap();
    let reserved_alias = alias("reserved", "reserved");
    store
        .save_contact(
            &owner,
            &initial,
            SaveContact {
                alias: &reserved_alias,
                target: &address("personal"),
                note: None,
            },
            FIRST,
        )
        .unwrap();
    assert!(matches!(
        store.resolve_contact(&owner, &reserved, "reserved"),
        Err(StoreError::Conflict("contact_alias_conflict"))
    ));
    let repaired = store
        .rename_contact(
            &owner,
            &reserved,
            RenameContact {
                current_alias_key: "reserved",
                new_alias: &alias("safe", "safe"),
                note: None,
            },
            THIRD,
        )
        .unwrap();
    assert_eq!(
        repaired.target,
        ContactTarget::Conversation(address("personal"))
    );
    assert!(matches!(
        store.resolve_contact(&owner, &reserved, "reserved"),
        Err(StoreError::Invalid("contact_group_not_direct_target"))
    ));
}

#[test]
fn orphan_alias_prune_is_bulk_per_owner_and_preserves_notes() {
    let mut store = CoreStore::open_in_memory().unwrap();
    let owner = address("owner");
    let other_owner = address("other-owner");
    let original = catalog(vec![
        shared("live-id", "live"),
        shared("one", "formerly-one"),
        shared("two", "formerly-two"),
        shared("three", "formerly-three"),
    ]);
    let current = catalog(vec![shared("live-id", "live")]);
    let reclaimed = alias("alias-three", "alias-three");

    for caller in [&owner, &other_owner] {
        for name in ["one", "two", "three"] {
            let display = format!("alias-{name}");
            store
                .rename_contact(
                    caller,
                    &original,
                    RenameContact {
                        current_alias_key: &format!("formerly-{name}"),
                        new_alias: &alias(&display, &display),
                        note: Some(name),
                    },
                    FIRST,
                )
                .unwrap();
        }
    }
    assert_eq!(
        store
            .prune_orphan_contact_aliases(&owner, &current)
            .unwrap(),
        3
    );
    assert_eq!(
        store
            .prune_orphan_contact_aliases(&owner, &current)
            .unwrap(),
        0
    );
    assert_eq!(
        store
            .resolve_contact(&owner, &original, "formerly-one")
            .unwrap()
            .unwrap()
            .note,
        "one"
    );
    assert!(store
        .resolve_contact(&owner, &original, "alias-two")
        .unwrap()
        .is_none());
    assert_eq!(
        store
            .resolve_contact(&other_owner, &original, "alias-two")
            .unwrap()
            .unwrap()
            .note,
        "two"
    );

    let renamed = store
        .rename_contact(
            &other_owner,
            &current,
            RenameContact {
                current_alias_key: "live",
                new_alias: &reclaimed,
                note: None,
            },
            SECOND,
        )
        .unwrap();
    assert_eq!(renamed.shared_id.as_deref(), Some("live-id"));
    assert_eq!(
        store
            .resolve_contact(&other_owner, &original, "formerly-three")
            .unwrap()
            .unwrap()
            .note,
        "three"
    );
    assert_eq!(
        store
            .resolve_contact(&owner, &original, "live")
            .unwrap()
            .unwrap()
            .default_alias,
        None
    );
}

#[test]
fn board_enrollment_is_stable_and_uses_the_same_caller_alias_space() {
    let mut store = CoreStore::open_in_memory().unwrap();
    let owner = address("owner");
    let other_owner = address("other-owner");
    let config = catalog(vec![shared("common", "common")]);
    let first = alias("board", "board");
    let second = alias("board#2", "board#2");
    let candidates = [
        alias("我的事件订阅", "我的事件订阅"),
        alias("common", "common"),
        first.clone(),
        second.clone(),
    ];
    let target = ContactBoardAddress {
        machine_id: "training".into(),
        board_id: "board-id".into(),
    };
    store
        .save_contact(
            &owner,
            &config,
            SaveContact {
                alias: &first,
                target: &address("personal"),
                note: None,
            },
            FIRST,
        )
        .unwrap();
    assert_eq!(
        store
            .enroll_contact_board(&owner, &config, &target, &candidates, FIRST)
            .unwrap()
            .as_deref(),
        Some("board#2")
    );
    assert_eq!(
        store
            .enroll_contact_board(&owner, &config, &target, &[], SECOND)
            .unwrap()
            .as_deref(),
        Some("board#2")
    );
    let saved_board = store
        .resolve_contact(&owner, &config, second.key())
        .unwrap()
        .unwrap();
    assert_eq!(
        serde_json::to_value(saved_board).unwrap(),
        json!({
            "alias": "board#2", "note": "", "target": { "machine_id": "training", "board_id": "board-id" },
            "scope": "personal", "entry_kind": "board", "updated_at": FIRST,
        })
    );
    assert!(matches!(
        store.save_contact(
            &owner,
            &config,
            SaveContact {
                alias: &second,
                target: &address("cannot-replace-board"),
                note: None
            },
            SECOND
        ),
        Err(StoreError::Conflict("contact_alias_conflict"))
    ));
    assert_eq!(
        store
            .enroll_contact_board(&other_owner, &config, &target, &candidates, THIRD)
            .unwrap()
            .as_deref(),
        Some("board")
    );
    let bad_board = ContactBoardAddress {
        board_id: "A/b".into(),
        ..target
    };
    assert!(matches!(
        store.enroll_contact_board(&other_owner, &config, &bad_board, &candidates, THIRD),
        Err(StoreError::Invalid("invalid_board_address"))
    ));
}

#[test]
fn contact_limit_is_per_caller_and_still_allows_edits_to_existing_rows() {
    let mut store = CoreStore::open_in_memory().unwrap();
    let config = ContactCatalog::default();
    let owner = address("full-owner");
    let other_owner = address("other-owner");
    let target = address("target");
    let board_target = ContactBoardAddress {
        machine_id: "development".into(),
        board_id: "existing".into(),
    };
    let board_alias = alias("existing-board", "existing-board");
    store
        .enroll_contact_board(&owner, &config, &board_target, &[board_alias], FIRST)
        .unwrap();
    for index in 0..511 {
        let name = format!("contact-{index:03}");
        store
            .save_contact(
                &owner,
                &config,
                SaveContact {
                    alias: &alias(&name, &name),
                    target: &target,
                    note: None,
                },
                FIRST,
            )
            .unwrap();
    }

    let new_alias = alias("overflow", "overflow");
    let extra = SaveContact {
        alias: &new_alias,
        target: &target,
        note: None,
    };
    assert!(matches!(
        store.save_contact(&owner, &config, extra, SECOND),
        Err(StoreError::Invalid("contact_limit"))
    ));
    assert_eq!(
        store
            .enroll_contact_board(
                &owner,
                &config,
                &ContactBoardAddress {
                    board_id: "other".into(),
                    ..board_target.clone()
                },
                &[new_alias.clone()],
                SECOND
            )
            .unwrap(),
        None
    );
    assert_eq!(
        store
            .enroll_contact_board(&owner, &config, &board_target, &[], THIRD)
            .unwrap()
            .as_deref(),
        Some("existing-board")
    );
    let edited = store
        .save_contact(
            &owner,
            &config,
            SaveContact {
                alias: &alias("contact-000", "contact-000"),
                target: &target,
                note: Some("updated"),
            },
            THIRD,
        )
        .unwrap();
    assert_eq!(edited.note, "updated");
    assert_eq!(
        store.list_contacts(&owner, &config, FOURTH).unwrap().len(),
        512
    );
    assert!(store
        .save_contact(&other_owner, &config, extra, FOURTH)
        .is_ok());
}

struct Fixture {
    root: PathBuf,
    path: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let root =
            std::env::temp_dir().join(format!("comm-core-contacts-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let path = root.join("contacts.sqlite");
        Self { root, path }
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        for file in [
            "contacts.sqlite-wal",
            "contacts.sqlite-shm",
            "contacts.sqlite-journal",
            "contacts.sqlite",
        ] {
            let _ = fs::remove_file(self.root.join(file));
        }
        let _ = fs::remove_dir(&self.root);
    }
}

#[test]
fn reopen_uses_js_owner_key_and_exact_json_and_writes_independent_shared_rows() {
    let fixture = Fixture::new();
    drop(CoreStore::open(&fixture.path).unwrap());
    let owner = address("同一对话");
    let other_owner = ContactAddress {
        surface: "cli".into(),
        ..owner.clone()
    };
    let peer = address("原地址");
    let config = catalog(vec![shared("shared-peer", "default")]);
    let js_owner_key = r#"["development","codex","desktop","同一对话"]"#;
    let js_target_json = r#"{"machine_id":"development","host":"codex","surface":"desktop","conversation_id":"原地址"}"#;
    {
        let sql = Connection::open(&fixture.path).unwrap();
        sql.execute(
            "INSERT INTO caller_books(owner_key, created_at, updated_at) VALUES (?1, ?2, ?2)",
            params![js_owner_key, FIRST],
        )
        .unwrap();
        sql.execute("INSERT INTO caller_contacts(owner_key, alias_key, alias, target_json, note, updated_at) VALUES (?1, 'a搭档', 'Ａ搭档', ?2, '原备注', ?3)", params![js_owner_key, js_target_json, FIRST]).unwrap();
        sql.execute("INSERT INTO caller_shared_notes(owner_key, shared_id, note, updated_at) VALUES (?1, 'shared-peer', '旧共有备注', ?2)", params![js_owner_key, FIRST]).unwrap();
    }
    {
        let mut store = CoreStore::open(&fixture.path).unwrap();
        let same_alias = alias("a搭档", "a搭档");
        let personal = store
            .save_contact(
                &owner,
                &config,
                SaveContact {
                    alias: &same_alias,
                    target: &peer,
                    note: None,
                },
                SECOND,
            )
            .unwrap();
        assert_eq!(personal.note, "原备注");
        store
            .rename_contact(
                &owner,
                &config,
                RenameContact {
                    current_alias_key: "default",
                    new_alias: &alias("mine", "mine"),
                    note: None,
                },
                THIRD,
            )
            .unwrap();
        store
            .save_contact(
                &other_owner,
                &config,
                SaveContact {
                    alias: &same_alias,
                    target: &address("其他地址"),
                    note: Some("other"),
                },
                SECOND,
            )
            .unwrap();
    }
    {
        let mut store = CoreStore::open(&fixture.path).unwrap();
        assert_eq!(
            store.contact_book(&owner).unwrap().unwrap().updated_at,
            FIRST
        );
        assert_eq!(
            store
                .resolve_contact(&owner, &config, "a搭档")
                .unwrap()
                .unwrap()
                .target,
            ContactTarget::Conversation(peer)
        );
        assert_eq!(
            store
                .resolve_contact(&other_owner, &config, "a搭档")
                .unwrap()
                .unwrap()
                .note,
            "other"
        );
        let shared = store
            .resolve_contact(&owner, &config, "mine")
            .unwrap()
            .unwrap();
        assert_eq!(shared.note, "旧共有备注");
        assert_eq!(shared.default_alias.as_deref(), Some("default"));
        assert_eq!(shared.updated_at.as_deref(), Some(THIRD));
        assert!(store
            .resolve_contact(&other_owner, &config, "mine")
            .unwrap()
            .is_none());
    }
    let sql = Connection::open(&fixture.path).unwrap();
    let raw: (String, String, String) = sql.query_row(
        "SELECT target_json, note, entry_kind FROM caller_contacts WHERE owner_key = ?1 AND alias_key = 'a搭档'",
        [js_owner_key], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    ).unwrap();
    assert_eq!(
        raw,
        (js_target_json.into(), "原备注".into(), "contact".into())
    );
    let shared_rows: (String, String, String, String) = sql.query_row(
        "SELECT aliases.alias, aliases.updated_at, notes.note, notes.updated_at FROM caller_shared_aliases AS aliases
         JOIN caller_shared_notes AS notes USING (owner_key, shared_id) WHERE aliases.owner_key = ?1 AND aliases.shared_id = 'shared-peer'",
        [js_owner_key], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
    ).unwrap();
    assert_eq!(
        shared_rows,
        (
            "mine".into(),
            THIRD.into(),
            "旧共有备注".into(),
            FIRST.into()
        )
    );
}

#[test]
fn shared_rename_and_orphan_prune_roll_back_if_note_write_fails() {
    let fixture = Fixture::new();
    let owner = address("owner");
    let original = catalog(vec![
        shared("keep-id", "keep"),
        shared("orphan-id", "orphan"),
    ]);
    let current = catalog(vec![shared("keep-id", "keep")]);
    let old_alias = alias("reclaimable", "reclaimable");
    let mut store = CoreStore::open(&fixture.path).unwrap();
    store
        .rename_contact(
            &owner,
            &original,
            RenameContact {
                current_alias_key: "orphan",
                new_alias: &old_alias,
                note: Some("survives"),
            },
            FIRST,
        )
        .unwrap();
    {
        let sql = Connection::open(&fixture.path).unwrap();
        sql.execute_batch(
            "CREATE TRIGGER contacts_fixture_reject_note BEFORE INSERT ON caller_shared_notes
            WHEN NEW.note = 'reject fixture' BEGIN SELECT RAISE(ABORT, 'fixture failure'); END;",
        )
        .unwrap();
    }
    let failed = store.rename_contact(
        &owner,
        &current,
        RenameContact {
            current_alias_key: "keep",
            new_alias: &old_alias,
            note: Some("reject fixture"),
        },
        SECOND,
    );
    assert!(matches!(failed, Err(StoreError::Sqlite(_))));
    let unchanged = store
        .resolve_contact(&owner, &original, old_alias.key())
        .unwrap()
        .unwrap();
    assert_eq!(unchanged.shared_id.as_deref(), Some("orphan-id"));
    assert_eq!(unchanged.note, "survives");
    assert_eq!(
        store
            .resolve_contact(&owner, &current, "keep")
            .unwrap()
            .unwrap()
            .default_alias,
        None
    );
}

#[test]
fn caller_book_and_entries_compose_with_an_outer_store_transaction() {
    let mut store = CoreStore::open_in_memory().unwrap();
    let owner = address("owner");
    let config = ContactCatalog::default();
    let peer = address("peer");
    let saved_alias = alias("saved", "saved");
    let conflicting_peer = address("other-peer");
    let outcome: Result<(), StoreError> = store.transaction(|store| {
        store.save_contact(
            &owner,
            &config,
            SaveContact {
                alias: &saved_alias,
                target: &peer,
                note: None,
            },
            FIRST,
        )?;
        assert!(matches!(
            store.save_contact(
                &owner,
                &config,
                SaveContact {
                    alias: &saved_alias,
                    target: &conflicting_peer,
                    note: None
                },
                SECOND
            ),
            Err(StoreError::Conflict("contact_alias_conflict"))
        ));
        assert_eq!(
            store
                .resolve_contact(&owner, &config, saved_alias.key())?
                .unwrap()
                .target,
            ContactTarget::Conversation(peer.clone())
        );
        Err(StoreError::Invalid("fixture_rolls_back_outer_transaction"))
    });
    assert!(matches!(
        outcome,
        Err(StoreError::Invalid("fixture_rolls_back_outer_transaction"))
    ));
    assert!(store.contact_book(&owner).unwrap().is_none());
    assert!(store
        .resolve_contact(&owner, &config, saved_alias.key())
        .unwrap()
        .is_none());
}
