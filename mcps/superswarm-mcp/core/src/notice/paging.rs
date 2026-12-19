use crate::Tx;
use anyhow::Result;
use serde_json::{Value, json};

pub(crate) struct DuePage {
    pub(crate) rows: Vec<(String, Value)>,
    cursor_key: String,
    cursor: Option<Value>,
    next: Option<Value>,
}

impl DuePage {
    pub(crate) fn read(tx: &Tx<'_>, prefix: &str, stamp: u64, limit: usize) -> Result<Self> {
        let cursor_key = format!("pump-cursor:{prefix}");
        let cursor = tx.get(&cursor_key)?;
        let mut saved = cursor.as_ref().and_then(|cursor| {
            let after = cursor["after"].as_str()?.strip_prefix(prefix)?;
            let through = cursor["through"].as_u64()?;
            (through <= stamp).then_some((after, through))
        });
        let (rows, through) = loop {
            let (after, through) = saved.unwrap_or(("", stamp));
            let fence = format!("{prefix}{through:020};");
            let rows = tx
                .page(prefix, &format!("{prefix}{after}"), limit)?
                .into_iter()
                .take_while(|(key, _)| key < &fence)
                .collect::<Vec<_>>();
            if rows.is_empty() && saved.take().is_some() {
                continue;
            }
            break (rows, through);
        };
        let next = if rows.len() == limit {
            rows.last()
                .map(|(after, _)| json!({"after":after,"through":through}))
        } else {
            None
        };
        Ok(Self {
            rows,
            cursor_key,
            cursor,
            next,
        })
    }

    pub(crate) fn moved(&self) -> bool {
        self.cursor != self.next
    }

    pub(crate) fn advance(&self, tx: &mut Tx<'_>) -> Result<()> {
        if self.moved() && tx.get(&self.cursor_key)? == self.cursor {
            if let Some(next) = &self.next {
                tx.put(&self.cursor_key, next)?;
            } else {
                tx.del(&self.cursor_key)?;
            }
        }
        Ok(())
    }
}
