use rusqlite::{params, Params};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::{
    integer, integer_field, limit, object, read_record, text, text_field, CoreStore, StoreError,
    StoreResult, MAX_DIRECTORY_KEY, MAX_DIRECTORY_RECORD, MAX_SAFE_INTEGER,
};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StoreIdentity {
    pub machine_id: String,
    pub host: String,
    pub surface: String,
    pub conversation_id: String,
}

impl StoreIdentity {
    pub fn from_key(key: &str) -> StoreResult<Self> {
        let [machine_id, host, surface, conversation_id]: [String; 4] = serde_json::from_str(key)?;
        Ok(Self {
            machine_id,
            host,
            surface,
            conversation_id,
        })
    }
}

pub fn identity_key(identity: &StoreIdentity) -> StoreResult<String> {
    for (value, max) in [
        (identity.machine_id.as_str(), 128),
        (identity.host.as_str(), 64),
        (identity.surface.as_str(), 64),
        (identity.conversation_id.as_str(), 256),
    ] {
        text(value, "identity", max)?;
    }
    Ok(serde_json::to_string(&[
        &identity.machine_id,
        &identity.host,
        &identity.surface,
        &identity.conversation_id,
    ])?)
}

impl CoreStore {
    pub fn get_binding(&self, binding_id: &str) -> StoreResult<Option<Value>> {
        directory_text(binding_id, "binding_id", 128)?;
        read_record(
            &self.conn,
            "SELECT json_set(record_json, '$.binding_generation', binding_generation)
             FROM conversation_bindings WHERE binding_id = ?",
            [binding_id],
        )
    }

    pub fn find_binding_by_identity(&self, key: &str) -> StoreResult<Option<Value>> {
        directory_text(key, "identity_key", MAX_DIRECTORY_KEY)?;
        read_record(
            &self.conn,
            "SELECT json_set(record_json, '$.binding_generation', binding_generation)
             FROM conversation_bindings WHERE identity_key = ?",
            [key],
        )
    }

    pub fn put_binding(&mut self, record: &Value, expected_generation: i64) -> StoreResult<Value> {
        integer(expected_generation, "expected_generation", 0)?;
        let binding_id = text_field(record, "binding_id", 128)?;
        directory_text(binding_id, "binding_id", 128)?;
        integer_field(record, "binding_generation", 1)?;
        let identity: StoreIdentity = serde_json::from_value(record.clone())?;
        for value in [
            &identity.machine_id,
            &identity.host,
            &identity.surface,
            &identity.conversation_id,
        ] {
            if value.contains('\0') {
                return Err(StoreError::Invalid("identity"));
            }
        }
        let key = identity_key(&identity)?;
        directory_text(&key, "identity_key", MAX_DIRECTORY_KEY)?;
        if record
            .get("identity_key")
            .is_some_and(|value| value.as_str() != Some(&key))
        {
            return Err(StoreError::Invalid("identity_key"));
        }
        let mut updated = record.clone();
        directory_record(&updated)?;
        self.transaction(|store| {
            let saved = store.get_binding(binding_id)?;
            let generation = check_generation(expected_generation, saved.as_ref(), "binding_generation")?;
            if store.find_binding_by_identity(&key)?.is_some_and(|prior| prior["binding_id"] != binding_id) {
                return Err(StoreError::Conflict("binding_conflict"));
            }
            updated["binding_generation"] = generation.into();
            if saved.as_ref() == Some(&updated) {
                return Ok(updated);
            }
            let next = integer(generation + 1, "binding_generation", 1)?;
            updated["binding_generation"] = next.into();
            store.conn.prepare_cached(
                "INSERT INTO conversation_bindings (binding_id, identity_key, binding_generation, record_json)
                 VALUES (?, ?, ?, ?) ON CONFLICT(binding_id) DO UPDATE SET identity_key = excluded.identity_key,
                 binding_generation = excluded.binding_generation, record_json = excluded.record_json",
            )?.execute(params![binding_id, key, next, directory_record(&updated)?])?;
            Ok(updated)
        })
    }

    pub fn list_bindings(
        &self,
        page_size: usize,
        after_id: Option<&str>,
    ) -> StoreResult<Vec<Value>> {
        if let Some(marker) = after_id {
            directory_text(marker, "afterId", 128)?;
        }
        self.directory_page(
            "SELECT json_set(record_json, '$.binding_generation', binding_generation) FROM conversation_bindings
             WHERE binding_id > ? ORDER BY binding_id LIMIT ?",
            params![after_id.unwrap_or_default(), limit(page_size, 100)?],
        )
    }

    pub fn get_channel_binding(&self, window_key: &str) -> StoreResult<Option<Value>> {
        directory_text(window_key, "window_key", MAX_DIRECTORY_KEY)?;
        read_record(
            &self.conn,
            "SELECT record_json FROM channel_bindings WHERE window_key = ?",
            [window_key],
        )
    }

    pub fn put_channel_binding(
        &mut self,
        record: &Value,
        owner_key: &str,
        expected_generation: i64,
        claim_released: bool,
    ) -> StoreResult<Value> {
        directory_text(owner_key, "owner_key", MAX_DIRECTORY_KEY)?;
        integer(expected_generation, "expected_generation", 0)?;
        let window_key = text_field(record, "window_key", MAX_DIRECTORY_KEY)?;
        directory_text(window_key, "window_key", MAX_DIRECTORY_KEY)?;
        if record
            .get("owner_key")
            .is_some_and(|value| value.as_str() != Some(owner_key))
            || record
                .get("deleted")
                .is_some_and(|value| !value.is_boolean())
        {
            return Err(StoreError::Invalid("channel_binding"));
        }
        if record.get("generation").is_some() {
            integer_field(record, "generation", 1)?;
        }
        directory_record(record)?;
        self.transaction(|store| {
            let saved = store.get_channel_binding(window_key)?;
            if let Some(prior) = &saved {
                let deleted = prior["deleted"] == true;
                if (claim_released || prior["owner_key"] != owner_key) && !(claim_released && deleted) {
                    return Err(StoreError::Conflict("channel_binding_conflict"));
                }
            }
            let next = integer(check_generation(expected_generation, saved.as_ref(), "generation")? + 1, "generation", 1)?;
            let mut updated = record.clone();
            updated["owner_key"] = owner_key.into();
            updated["generation"] = next.into();
            updated["deleted"] = false.into();
            store.conn.prepare_cached(
                "INSERT INTO channel_bindings (window_key, owner_key, generation, deleted, record_json) VALUES (?, ?, ?, 0, ?)
                 ON CONFLICT(window_key) DO UPDATE SET owner_key = excluded.owner_key, generation = excluded.generation,
                 deleted = excluded.deleted, record_json = excluded.record_json",
            )?.execute(params![window_key, owner_key, next, directory_record(&updated)?])?;
            Ok(updated)
        })
    }

    pub fn delete_channel_binding(
        &mut self,
        window_key: &str,
        owner_key: &str,
        expected_generation: i64,
    ) -> StoreResult<Option<Value>> {
        directory_text(window_key, "window_key", MAX_DIRECTORY_KEY)?;
        directory_text(owner_key, "owner_key", MAX_DIRECTORY_KEY)?;
        self.transaction(|store| {
            let saved = store.get_channel_binding(window_key)?;
            if saved.as_ref().is_some_and(|prior| prior["owner_key"] != owner_key) {
                return Err(StoreError::Conflict("channel_binding_conflict"));
            }
            let generation = check_generation(expected_generation, saved.as_ref(), "generation")?;
            let Some(mut updated) = saved else { return Ok(None) };
            if updated["deleted"] == true {
                return Ok(Some(updated));
            }
            let next = integer(generation + 1, "generation", 1)?;
            updated["generation"] = next.into();
            updated["deleted"] = true.into();
            store.conn.prepare_cached(
                "UPDATE channel_bindings SET generation = ?, deleted = 1, record_json = ? WHERE window_key = ?",
            )?.execute(params![next, directory_record(&updated)?, window_key])?;
            Ok(Some(updated))
        })
    }

    pub fn list_channel_bindings(
        &self,
        owner_key: &str,
        page_size: usize,
        after_key: Option<&str>,
    ) -> StoreResult<Vec<Value>> {
        directory_text(owner_key, "owner_key", MAX_DIRECTORY_KEY)?;
        if let Some(marker) = after_key {
            directory_text(marker, "after_key", MAX_DIRECTORY_KEY)?;
        }
        self.directory_page(
            "SELECT record_json FROM channel_bindings WHERE owner_key = ? AND window_key > ? ORDER BY window_key LIMIT ?",
            params![owner_key, after_key.unwrap_or_default(), limit(page_size, 100)?],
        )
    }

    pub fn get_channel_ingress_state(&self, window_key: &str) -> StoreResult<Option<Value>> {
        directory_text(window_key, "window_key", MAX_DIRECTORY_KEY)?;
        read_record(
            &self.conn,
            "SELECT record_json FROM channel_ingress_state WHERE window_key = ?",
            [window_key],
        )
    }

    pub fn put_channel_ingress_state(
        &self,
        window_key: &str,
        record: &Value,
    ) -> StoreResult<Value> {
        directory_text(window_key, "window_key", MAX_DIRECTORY_KEY)?;
        object(record, "ingress_state")?;
        if record
            .get("window_key")
            .is_some_and(|value| value.as_str() != Some(window_key))
        {
            return Err(StoreError::Invalid("window_key"));
        }
        let mut state = record.clone();
        state["window_key"] = json!(window_key);
        self.conn
            .prepare_cached(
                "INSERT INTO channel_ingress_state (window_key, record_json) VALUES (?, ?)
             ON CONFLICT(window_key) DO UPDATE SET record_json = excluded.record_json",
            )?
            .execute(params![window_key, directory_record(&state)?])?;
        Ok(state)
    }

    fn directory_page(&self, sql: &str, arguments: impl Params) -> StoreResult<Vec<Value>> {
        let mut statement = self.conn.prepare_cached(sql)?;
        let encoded = statement.query_map(arguments, |row| row.get::<_, String>(0))?;
        encoded
            .map(|record| Ok(serde_json::from_str(&record?)?))
            .collect()
    }
}

fn directory_text(value: &str, name: &'static str, maximum: usize) -> StoreResult<()> {
    text(value, name, maximum)?;
    if value.contains('\0') {
        return Err(StoreError::Invalid(name));
    }
    Ok(())
}

fn check_generation(expected: i64, saved: Option<&Value>, field: &'static str) -> StoreResult<i64> {
    integer(expected, "expected_generation", 0)?;
    let actual = if let Some(saved) = saved {
        integer_field(saved, field, 1)?
    } else {
        0
    };
    if actual != expected {
        return Err(StoreError::Conflict("binding_changed"));
    }
    Ok(actual)
}

fn directory_record(record: &Value) -> StoreResult<String> {
    object(record, "directory_record")?;
    let mut remaining = MAX_DIRECTORY_RECORD;
    validate_tree(record, 0, &mut remaining)?;
    let encoded = serde_json::to_string(record)?;
    if encoded.len() > MAX_DIRECTORY_RECORD {
        return Err(StoreError::Invalid("directory_record_size"));
    }
    Ok(encoded)
}

fn validate_tree(record: &Value, depth: usize, remaining: &mut usize) -> StoreResult<()> {
    if depth > 64 || *remaining == 0 {
        return Err(StoreError::Invalid("directory_record_shape"));
    }
    *remaining -= 1;
    match record {
        Value::Array(entries) => {
            for entry in entries {
                validate_tree(entry, depth + 1, remaining)?;
            }
        }
        Value::Object(entries) => {
            for (key, value) in entries {
                if matches!(key.as_str(), "__proto__" | "prototype" | "constructor") {
                    return Err(StoreError::Invalid("directory_record_key"));
                }
                validate_tree(value, depth + 1, remaining)?;
            }
        }
        Value::Number(value)
            if value.as_f64().is_some_and(|number| {
                number.fract() == 0.0 && number.abs() > MAX_SAFE_INTEGER as f64
            }) =>
        {
            return Err(StoreError::Invalid("directory_record_number"));
        }
        _ => {}
    }
    Ok(())
}
