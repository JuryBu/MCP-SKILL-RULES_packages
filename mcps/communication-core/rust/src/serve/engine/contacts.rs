//! Shared & personal address book engine (`src/conversation-address-book.mjs` parity).
//! Supports hierarchical nested shared groups (e.g. `本机维护对话 -> MCP维护对话`),
//! virtual `我的事件订阅` collapsed folder, personal alias overrides for shared contacts,
//! and strictly respects the owner's "no over-verification on local shared host facades" rule.

use std::collections::{HashMap, HashSet};

use chrono::{SecondsFormat, Utc};
use serde_json::{json, Value};

use crate::serve::config::{PrincipalConfig, SharedAddressBookFile};
use crate::serve::engine::auth::{
    has_control_chars, is_local_shared_host_principal, nfkc_lower, parse_identity,
    validate_conversation_id_for_host,
};
use crate::serve::engine::errors::EngineError;
use crate::serve::store::{
    ContactAddress, ContactAlias, ContactBoardAddress, ContactCatalog, ContactEntry,
    ContactTarget, CoreStore, RenameContact, SaveContact, SharedContact, StoreIdentity,
};

pub const EVENT_SUBSCRIPTIONS_GROUP_NAME: &str = "我的事件订阅";

#[derive(Debug, Clone)]
pub struct SharedGroupMeta {
    pub name: String,
    pub key: String,
    pub description: String,
    pub parent: Option<String>,
    pub parent_key: Option<String>,
}

/// Immutable compiled shared address book catalog loaded from `address_book_file`.
#[derive(Debug)]
pub struct AddressBookState {
    pub machine_id: String,
    pub catalog: ContactCatalog,
    pub groups: HashMap<String, SharedGroupMeta>,
    pub group_order: Vec<String>,
    pub child_groups: HashMap<String, Vec<String>>,
    pub machine_routes: Vec<Value>,
}

impl AddressBookState {
    pub fn from_file(file: &SharedAddressBookFile) -> Result<Self, String> {
        let mut groups: HashMap<String, SharedGroupMeta> = HashMap::new();
        let mut group_order: Vec<String> = Vec::new();
        let event_key = nfkc_lower(EVENT_SUBSCRIPTIONS_GROUP_NAME);

        for g in &file.groups {
            let name = g.name.trim().to_string();
            let key = nfkc_lower(&name);
            if name.is_empty() || key == event_key || groups.contains_key(&key) {
                return Err(format!("invalid or duplicate shared group: {name}"));
            }
            let parent_name = g.parent.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
            let parent_key = parent_name.as_deref().map(nfkc_lower);
            groups.insert(
                key.clone(),
                SharedGroupMeta {
                    name,
                    key: key.clone(),
                    description: g.description.trim().to_string(),
                    parent: parent_name,
                    parent_key,
                },
            );
            group_order.push(key);
        }

        // Normalize parent display names & validate nesting depth <= 4
        let keys_snapshot: Vec<String> = groups.keys().cloned().collect();
        for k in &keys_snapshot {
            if let Some(pk) = groups.get(k).and_then(|g| g.parent_key.clone()) {
                let p_name = groups
                    .get(&pk)
                    .map(|p| p.name.clone())
                    .ok_or_else(|| format!("missing parent group for {k}"))?;
                if let Some(g) = groups.get_mut(k) {
                    g.parent = Some(p_name);
                }
            }
            let mut seen = HashSet::new();
            let mut cur = Some(k.clone());
            let mut depth = 0usize;
            while let Some(curr_key) = cur {
                if !seen.insert(curr_key.clone()) {
                    return Err(format!("cyclic group nesting at {curr_key}"));
                }
                depth += 1;
                if depth > 4 {
                    return Err("shared group nesting exceeds max depth 4".to_string());
                }
                cur = groups.get(&curr_key).and_then(|g| g.parent_key.clone());
            }
        }

        let mut shared_entries = Vec::with_capacity(file.entries.len());
        let mut populated_groups: HashSet<String> = HashSet::new();

        for raw in &file.entries {
            let alias_str = raw.alias.trim();
            let alias_key = nfkc_lower(alias_str);
            let alias = ContactAlias::from_normalized(alias_str, &alias_key)
                .map_err(|e| format!("invalid shared alias {}: {e}", raw.alias))?;
            let target = if raw.entry_kind == "board" {
                let obj = raw
                    .target
                    .as_object()
                    .ok_or_else(|| format!("invalid board target for {}", raw.id))?;
                let machine_id = obj
                    .get("machine_id")
                    .and_then(Value::as_str)
                    .unwrap_or(&file.machine_id)
                    .to_string();
                let board_id = obj
                    .get("board_id")
                    .and_then(Value::as_str)
                    .ok_or_else(|| format!("missing board_id for {}", raw.id))?
                    .to_string();
                ContactTarget::Board(ContactBoardAddress { machine_id, board_id })
            } else {
                let addr = parse_identity(&raw.target, &file.machine_id)
                    .map_err(|e| format!("invalid shared target {}: {}", raw.id, e.message))?;
                ContactTarget::Conversation(addr)
            };

            let mut group_display = None;
            if let Some(ref raw_group) = raw.group {
                let g_trimmed = raw_group.trim();
                if !g_trimmed.is_empty() {
                    let g_key = nfkc_lower(g_trimmed);
                    if !groups.contains_key(&g_key) {
                        groups.insert(
                            g_key.clone(),
                            SharedGroupMeta {
                                name: g_trimmed.to_string(),
                                key: g_key.clone(),
                                description: String::new(),
                                parent: None,
                                parent_key: None,
                            },
                        );
                        group_order.push(g_key.clone());
                    }
                    group_display = Some(groups[&g_key].name.clone());
                    let mut cur = Some(g_key);
                    while let Some(ck) = cur {
                        populated_groups.insert(ck.clone());
                        cur = groups.get(&ck).and_then(|g| g.parent_key.clone());
                    }
                }
            }

            shared_entries.push(SharedContact {
                shared_id: raw.id.clone(),
                alias,
                target,
                note: raw.note.trim().to_string(),
                group: group_display,
            });
        }

        // Remove unpopulated groups and build child index
        groups.retain(|k, _| populated_groups.contains(k));
        group_order.retain(|k| groups.contains_key(k));
        let mut child_groups: HashMap<String, Vec<String>> = HashMap::new();
        for k in &group_order {
            if let Some(ref pk) = groups[k].parent_key {
                child_groups.entry(pk.clone()).or_default().push(k.clone());
            }
        }

        let reserved_group_keys: Vec<String> = groups.keys().cloned().collect();
        let catalog = ContactCatalog::new(shared_entries, reserved_group_keys)
            .map_err(|e| format!("build ContactCatalog failed: {e}"))?;

        Ok(Self {
            machine_id: file.machine_id.clone(),
            catalog,
            groups,
            group_order,
            child_groups,
            machine_routes: file.machine_routes.clone(),
        })
    }

    pub fn is_group_key(&self, key: &str) -> bool {
        self.groups.contains_key(key) || key == nfkc_lower(EVENT_SUBSCRIPTIONS_GROUP_NAME)
    }

    fn group_path(&self, group_key: &str) -> Vec<String> {
        let mut path = Vec::new();
        let mut cur = Some(group_key.to_string());
        while let Some(k) = cur {
            if let Some(meta) = self.groups.get(&k) {
                path.push(meta.name.clone());
                cur = meta.parent_key.clone();
            } else {
                break;
            }
        }
        path.reverse();
        path
    }
}

fn ensure_writable_personal_book(
    principal: &PrincipalConfig,
    caller: &StoreIdentity,
    local_machine_id: &str,
) -> Result<(), EngineError> {
    let bound = principal.address_book_identity_bound && principal.caller_scope.is_none();
    let shared_host = is_local_shared_host_principal(principal, local_machine_id);
    if !bound && !shared_host {
        return Err(EngineError::new(
            "caller_unverified",
            "当前入口只能查看共有通讯录；个人通讯录需要能核实具体对话的连接",
        ));
    }
    if caller.machine_id != local_machine_id {
        return Err(EngineError::forbidden("只能操作本机自己的通讯录"));
    }
    Ok(())
}

fn check_alias_input(raw: &Value, field: &str) -> Result<ContactAlias, EngineError> {
    let text = raw
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 256 && s.chars().count() <= 64 && !has_control_chars(s))
        .ok_or_else(|| EngineError::invalid_input(format!("{field} 格式无效或过长")))?;
    let key = nfkc_lower(text);
    ContactAlias::from_normalized(text, &key).map_err(EngineError::from_store)
}

fn check_optional_note(args: &Value) -> Result<Option<String>, EngineError> {
    let Some(val) = args.get("note") else {
        return Ok(None);
    };
    if val.is_null() {
        return Ok(None);
    }
    let s = val
        .as_str()
        .ok_or_else(|| EngineError::invalid_input("note 必须是字符串"))?;
    if s.len() > 1024 || s.chars().count() > 256 || has_control_chars(s) {
        return Err(EngineError::invalid_input("备注必须是大小受限的一行文本"));
    }
    Ok(Some(s.trim().to_string()))
}

fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

pub fn resolve_contact_alias(
    store: &mut CoreStore,
    ab: &AddressBookState,
    caller: &StoreIdentity,
    contact_alias: &str,
) -> Result<ContactEntry, EngineError> {
    let key = nfkc_lower(contact_alias);
    if ab.is_group_key(&key) {
        return Err(EngineError::new(
            "contact_group_not_direct_target",
            "这是通讯录分组，请先用 communication_contacts 展开选择具体对话，不能直接作为目标或收件人",
        ));
    }
    let entry = store
        .resolve_contact(caller, &ab.catalog, &key)
        .map_err(EngineError::from_store)?
        .ok_or_else(|| {
            EngineError::new("contact_not_found", format!("通讯录里没有找到「{contact_alias}」"))
        })?;
    if entry.alias_conflict {
        return Err(EngineError::new(
            "contact_alias_conflict",
            format!("联系人别名「{contact_alias}」存在冲突，请先用 communication_contacts 核对"),
        ));
    }
    Ok(entry)
}

/// Handle all `communication_contacts` tool actions (`list`, `get`/`resolve`, `save`,
/// `rename`, `remove`, `set_note`, `save_sender`/`save_from_message`).
pub fn handle_contacts_tool(
    store: &mut CoreStore,
    ab: Option<&AddressBookState>,
    principal: &PrincipalConfig,
    caller: &StoreIdentity,
    args: &Value,
) -> Result<Value, EngineError> {
    let Some(ab) = ab else {
        return Err(EngineError::new("contacts_unavailable", "本机通讯录尚未启用"));
    };
    let action = args
        .get("action")
        .and_then(Value::as_str)
        .ok_or_else(|| EngineError::invalid_input("缺少必填的 action"))?;

    let now = now_iso();
    match action {
        "list" => {
            let group_filter = args
                .get("group")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let include_grouped = args
                .get("expand_groups")
                .or_else(|| args.get("include_grouped"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let include_routes = args
                .get("include_machine_routes")
                .and_then(Value::as_bool)
                .unwrap_or(true);
            let entries = store
                .list_contacts(caller, &ab.catalog, &now)
                .map_err(EngineError::from_store)?;

            // Collect caller's personal event subscriptions for virtual `我的事件订阅` group
            let owner_key = crate::serve::store::identity_key(caller).map_err(EngineError::from_store)?;
            let sub_page = store
                .list_event_subscriptions(&owner_key, None, 100, None)
                .unwrap_or_else(|_| crate::serve::store::EventSubscriptionPage {
                    subscriptions: Vec::new(),
                    next_cursor: None,
                });

            if let Some(group_name) = group_filter {
                return expand_contact_group(ab, &entries, &sub_page.subscriptions, group_name);
            }

            // Root listing: ungrouped entries + top-level group summaries (+ virtual subscriptions group if non-empty)
            let top_group_keys: Vec<String> = ab
                .group_order
                .iter()
                .filter(|k| ab.groups[*k].parent_key.is_none())
                .cloned()
                .collect();
            let mut group_summaries = build_group_summaries(ab, &entries, &top_group_keys);
            if !sub_page.subscriptions.is_empty() {
                group_summaries.push(json!({
                    "name": EVENT_SUBSCRIPTIONS_GROUP_NAME,
                    "description": "本对话的事件订阅（用 communication_contacts(action=\"get\", contact=\"我的事件订阅\") 展开）",
                    "parent": Value::Null,
                    "path": [EVENT_SUBSCRIPTIONS_GROUP_NAME],
                    "entry_count": sub_page.subscriptions.len(),
                    "direct_count": sub_page.subscriptions.len(),
                    "subgroups": [],
                }));
            }

            let visible_entries: Vec<&ContactEntry> = if include_grouped {
                entries.iter().collect()
            } else {
                entries.iter().filter(|e| e.group.is_none()).collect()
            };

            let mut resp = json!({
                "machine_id": ab.machine_id,
                "groups": group_summaries,
                "entries": visible_entries,
            });
            if include_routes {
                resp["machine_routes"] = json!(ab.machine_routes);
            }
            Ok(resp)
        }
        "get" | "resolve" => {
            let name_str = args
                .get("contact")
                .or_else(|| args.get("alias"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| EngineError::invalid_input("get 需要提供 contact"))?;
            let key = nfkc_lower(name_str);
            if ab.is_group_key(&key) {
                let entries = store
                    .list_contacts(caller, &ab.catalog, &now)
                    .map_err(EngineError::from_store)?;
                let owner_key = crate::serve::store::identity_key(caller).map_err(EngineError::from_store)?;
                let sub_page = store
                    .list_event_subscriptions(&owner_key, None, 100, None)
                    .unwrap_or_else(|_| crate::serve::store::EventSubscriptionPage {
                        subscriptions: Vec::new(),
                        next_cursor: None,
                    });
                return expand_contact_group(ab, &entries, &sub_page.subscriptions, name_str);
            }
            let entry = resolve_contact_alias(store, ab, caller, name_str)?;
            Ok(json!({
                "machine_id": ab.machine_id,
                "entry": entry,
            }))
        }
        "save" => {
            ensure_writable_personal_book(principal, caller, &ab.machine_id)?;
            let alias = check_alias_input(
                args.get("alias").ok_or_else(|| EngineError::invalid_input("save 需要 alias"))?,
                "alias",
            )?;
            let target_val = args
                .get("target")
                .ok_or_else(|| EngineError::invalid_input("save 需要 target"))?;
            let target_addr: ContactAddress = parse_identity(target_val, &ab.machine_id)?;
            validate_conversation_id_for_host(&target_addr.host, &target_addr.conversation_id)?;
            let note = check_optional_note(args)?;
            let entry = store
                .save_contact(
                    caller,
                    &ab.catalog,
                    SaveContact {
                        alias: &alias,
                        target: &target_addr,
                        note: note.as_deref(),
                    },
                    &now,
                )
                .map_err(EngineError::from_store)?;
            Ok(json!({
                "machine_id": ab.machine_id,
                "entry": entry,
            }))
        }
        "rename" => {
            ensure_writable_personal_book(principal, caller, &ab.machine_id)?;
            // Official MCP schema: `contact` (old name) + `alias` (new name);
            // also preserve fallback compatibility with `alias` (old) + `new_alias` (new).
            let (old_alias, new_val) = if let Some(contact_old) = args.get("contact").and_then(Value::as_str) {
                let new_v = args
                    .get("alias")
                    .or_else(|| args.get("new_alias"))
                    .ok_or_else(|| EngineError::invalid_input("rename 需要新名字 alias"))?;
                (contact_old, new_v)
            } else {
                let old_a = args
                    .get("alias")
                    .and_then(Value::as_str)
                    .ok_or_else(|| EngineError::invalid_input("rename 需要原名字 contact"))?;
                let new_v = args
                    .get("new_alias")
                    .ok_or_else(|| EngineError::invalid_input("rename 需要新名字 alias"))?;
                (old_a, new_v)
            };
            let new_alias = check_alias_input(new_val, "alias")?;
            let note = check_optional_note(args)?;
            let old_key = nfkc_lower(old_alias);
            let entry = store
                .rename_contact(
                    caller,
                    &ab.catalog,
                    RenameContact {
                        current_alias_key: &old_key,
                        new_alias: &new_alias,
                        note: note.as_deref(),
                    },
                    &now,
                )
                .map_err(EngineError::from_store)?;
            Ok(json!({
                "machine_id": ab.machine_id,
                "entry": entry,
            }))
        }
        "set_note" => {
            ensure_writable_personal_book(principal, caller, &ab.machine_id)?;
            let alias_str = args
                .get("contact")
                .or_else(|| args.get("alias"))
                .and_then(Value::as_str)
                .ok_or_else(|| EngineError::invalid_input("set_note 需要 contact"))?;
            let note = check_optional_note(args)?
                .ok_or_else(|| EngineError::invalid_input("set_note 需要 note"))?;
            let key = nfkc_lower(alias_str);
            let entry = store
                .set_contact_note(caller, &ab.catalog, &key, &note, &now)
                .map_err(EngineError::from_store)?;
            Ok(json!({
                "machine_id": ab.machine_id,
                "entry": entry,
            }))
        }
        "remove" => {
            ensure_writable_personal_book(principal, caller, &ab.machine_id)?;
            let alias_str = args
                .get("contact")
                .or_else(|| args.get("alias"))
                .and_then(Value::as_str)
                .ok_or_else(|| EngineError::invalid_input("remove 需要 contact"))?;
            let key = nfkc_lower(alias_str);
            let result = store
                .remove_contact(caller, &ab.catalog, &key)
                .map_err(EngineError::from_store)?;
            Ok(json!({
                "machine_id": ab.machine_id,
                "removed": result.removed,
                "scope": result.scope,
            }))
        }
        "save_sender" | "save_from_message" => {
            ensure_writable_personal_book(principal, caller, &ab.machine_id)?;
            let msg_id = args
                .get("message_id")
                .and_then(Value::as_str)
                .ok_or_else(|| EngineError::invalid_input("save_sender 需要 message_id"))?;
            let alias = check_alias_input(
                args.get("alias").ok_or_else(|| EngineError::invalid_input("save_sender 需要 alias"))?,
                "alias",
            )?;
            let note = check_optional_note(args)?;
            let caller_key = crate::serve::store::identity_key(caller).map_err(EngineError::from_store)?;
            let msg = store
                .get_message(msg_id)
                .map_err(EngineError::from_store)?
                .ok_or_else(|| EngineError::new("message_not_recipient", "未找到对应消息"))?;
            if msg.get("target_key").and_then(Value::as_str) != Some(caller_key.as_str()) {
                return Err(EngineError::new(
                    "message_not_recipient",
                    "当前对话无权收录这封原信的发件人",
                ));
            }
            let sender_val = msg
                .pointer("/envelope/caller")
                .ok_or_else(|| EngineError::new("message_not_recipient", "原信缺少可核实的发件对话"))?;
            let sender = parse_identity(sender_val, &ab.machine_id)?;
            let entry = store
                .save_contact(
                    caller,
                    &ab.catalog,
                    SaveContact {
                        alias: &alias,
                        target: &sender,
                        note: note.as_deref(),
                    },
                    &now,
                )
                .map_err(EngineError::from_store)?;
            Ok(json!({
                "machine_id": ab.machine_id,
                "entry": entry,
            }))
        }
        _ => Err(EngineError::invalid_input(format!("不支持的通讯录操作: {action}"))),
    }
}

fn expand_contact_group(
    ab: &AddressBookState,
    entries: &[ContactEntry],
    subscriptions: &[crate::serve::store::EventSubscription],
    group_name: &str,
) -> Result<Value, EngineError> {
    let g_key = nfkc_lower(group_name);
    let event_group_key = nfkc_lower(EVENT_SUBSCRIPTIONS_GROUP_NAME);
    if g_key == event_group_key {
        let sub_entries: Vec<Value> = subscriptions
            .iter()
            .map(|s| {
                json!({
                    "alias": s.alias,
                    "note": s.note,
                    "scope": "personal",
                    "entry_kind": "subscription",
                    "subscription_id": s.subscription_id,
                    "provider": s.provider,
                    "status": s.status,
                    "updated_at": s.updated_at,
                })
            })
            .collect();
        return Ok(json!({
            "machine_id": ab.machine_id,
            "group": {
                "name": EVENT_SUBSCRIPTIONS_GROUP_NAME,
                "description": "本对话已创建的通用事件订阅（只读展示，管理请使用 communication_events）",
                "parent": Value::Null,
                "path": [EVENT_SUBSCRIPTIONS_GROUP_NAME],
                "direct_count": sub_entries.len(),
                "total_count": sub_entries.len(),
            },
            "groups": [],
            "entries": sub_entries,
        }));
    }

    let Some(meta) = ab.groups.get(&g_key) else {
        return Err(EngineError::new(
            "contact_not_found",
            format!("未找到通讯录分组「{group_name}」"),
        ));
    };
    let direct_entries: Vec<&ContactEntry> = entries
        .iter()
        .filter(|e| e.group.as_deref().map(nfkc_lower).as_deref() == Some(g_key.as_str()))
        .collect();
    let child_summaries = build_group_summaries(
        ab,
        entries,
        ab.child_groups.get(&g_key).map(Vec::as_slice).unwrap_or(&[]),
    );
    Ok(json!({
        "machine_id": ab.machine_id,
        "group": {
            "name": meta.name,
            "description": meta.description,
            "parent": meta.parent,
            "path": ab.group_path(&g_key),
            "direct_count": direct_entries.len(),
        },
        "groups": child_summaries,
        "entries": direct_entries,
    }))
}

fn build_group_summaries(
    ab: &AddressBookState,
    entries: &[ContactEntry],
    group_keys: &[String],
) -> Vec<Value> {
    let mut direct_counts: HashMap<String, usize> = HashMap::new();
    let mut total_counts: HashMap<String, usize> = HashMap::new();

    for e in entries {
        if let Some(ref g) = e.group {
            let gk = nfkc_lower(g);
            *direct_counts.entry(gk.clone()).or_insert(0) += 1;
            let mut cur = Some(gk);
            while let Some(ck) = cur {
                *total_counts.entry(ck.clone()).or_insert(0) += 1;
                cur = ab.groups.get(&ck).and_then(|m| m.parent_key.clone());
            }
        }
    }

    group_keys
        .iter()
        .filter_map(|k| {
            let meta = ab.groups.get(k)?;
            let subgroups: Vec<Value> = ab
                .child_groups
                .get(k)
                .map(|kids| {
                    kids.iter()
                        .filter_map(|ck| {
                            let cm = ab.groups.get(ck)?;
                            Some(json!({
                                "name": cm.name,
                                "description": cm.description,
                                "entry_count": total_counts.get(ck).copied().unwrap_or(0),
                            }))
                        })
                        .collect()
                })
                .unwrap_or_default();
            Some(json!({
                "name": meta.name,
                "description": meta.description,
                "parent": meta.parent,
                "path": ab.group_path(k),
                "direct_count": direct_counts.get(k).copied().unwrap_or(0),
                "entry_count": total_counts.get(k).copied().unwrap_or(0),
                "subgroups": subgroups,
            }))
        })
        .collect()
}
