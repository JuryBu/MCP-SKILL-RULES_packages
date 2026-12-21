use super::{Quality, Role, Tokenizer};
use anyhow::Result;
use flate2::{Compression, write::GzEncoder};
use serde::{Deserialize, Serialize};
use std::{collections::HashSet, io::Write};

mod repetition;

#[derive(Deserialize, Serialize)]
pub(super) struct Leg {
    pub(super) elapsed_ms: Option<u64>,
    pub(super) est_tokens: u64,
    utf8_bytes: u64,
    chars_cjk: u64,
    chars_ascii: u64,
    chars_other: u64,
    #[serde(default)]
    pub(super) tokenizer_version: Tokenizer,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    chars_per_sec: Option<f64>,
    dup_ngram_ratio: f64,
    unique_word_ratio: f64,
    gzip_ratio: Option<f64>,
    tail_marker_ok: bool,
    target_tokens: Option<u64>,
    target_utf8_bytes: Option<u64>,
    pub(super) quality_flag: Quality,
}

pub(super) fn tail(payload: &str) -> Option<(&str, Role)> {
    let payload = payload.trim_end_matches(['\r', '\n']);
    let (body, marker) = payload.rsplit_once('\n').unwrap_or(("", payload));
    let role = if Some(marker) == Role::Short.tail() {
        Role::Short
    } else if Some(marker) == Role::Long.tail() {
        Role::Long
    } else {
        return None;
    };
    Some((body.strip_suffix('\r').unwrap_or(body), role))
}

impl Leg {
    pub(super) fn chars(&self) -> u64 {
        self.chars_cjk
            .saturating_add(self.chars_ascii)
            .saturating_add(self.chars_other)
    }

    pub(super) fn measure(
        role: Role,
        payload: &str,
        elapsed_ms: Option<u64>,
        target_tokens: Option<u64>,
        target_utf8_bytes: Option<u64>,
        tokenizer_version: Tokenizer,
    ) -> Result<Self> {
        let marker = tail(payload);
        let tail_marker_ok = marker.is_some_and(|(_, actual)| actual == role);
        let body = marker.map_or(payload, |(body, _)| body);
        let utf8_bytes = body.len() as u64;
        let chars = body.chars().collect::<Vec<_>>();
        let mut chars_cjk = 0;
        let mut chars_ascii = 0;
        let mut chars_other = 0;
        for &character in &chars {
            match character {
                '\u{3000}'..='\u{303f}'
                | '\u{3400}'..='\u{4dbf}'
                | '\u{4e00}'..='\u{9fff}'
                | '\u{f900}'..='\u{faff}'
                | '\u{ff00}'..='\u{ffef}' => chars_cjk += 1,
                '\u{0}'..='\u{7f}' => chars_ascii += 1,
                _ => chars_other += 1,
            }
        }
        let est_tokens = match tokenizer_version {
            Tokenizer::TokEstV1 => crate::sampling::estimate(chars_cjk, chars_ascii, chars_other),
            Tokenizer::TokEstV2 => {
                crate::sampling::estimate_v2("dot", chars_cjk, chars_ascii, chars_other)
            }
        };
        let windows = chars.len().saturating_sub(3);
        let distinct_windows = chars.windows(4).collect::<HashSet<_>>().len();
        let duplicate_windows = windows - distinct_windows;
        let dup_ngram_ratio = ratio(duplicate_windows, windows);
        let mut word_count = 0;
        let distinct_words = body
            .split(|character: char| !character.is_alphanumeric())
            .filter(|word| !word.is_empty())
            .inspect(|_| word_count += 1)
            .collect::<HashSet<_>>()
            .len();
        let unique_word_ratio = ratio(distinct_words, word_count);
        let gzip_ratio = if body.is_empty() {
            None
        } else {
            let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
            encoder.write_all(body.as_bytes())?;
            Some(ratio(encoder.finish()?.len(), body.len()))
        };
        let too_short = target_tokens.is_some_and(|target| below_40_percent(est_tokens, target))
            || target_utf8_bytes.is_some_and(|target| below_40_percent(utf8_bytes, target))
            || body.is_empty();
        let positive_elapsed = elapsed_ms.filter(|elapsed| *elapsed > 0);
        let quality_flag = if !tail_marker_ok {
            Quality::MissingTailMarker
        } else if too_short {
            Quality::ShortOutput
        } else if repetition::low_entropy(&chars, dup_ngram_ratio) {
            Quality::LowEntropy
        } else if positive_elapsed.is_none() {
            Quality::MissingClock
        } else {
            Quality::Ok
        };
        let chars_per_sec = positive_elapsed
            .filter(|_| quality_flag == Quality::Ok)
            .map(|elapsed| 1000.0 * chars.len() as f64 / elapsed as f64);
        Ok(Self {
            elapsed_ms,
            est_tokens,
            utf8_bytes,
            chars_cjk,
            chars_ascii,
            chars_other,
            tokenizer_version,
            chars_per_sec,
            dup_ngram_ratio,
            unique_word_ratio,
            gzip_ratio,
            tail_marker_ok,
            target_tokens,
            target_utf8_bytes,
            quality_flag,
        })
    }
}

fn ratio(numerator: usize, denominator: usize) -> f64 {
    if denominator == 0 {
        0.0
    } else {
        numerator as f64 / denominator as f64
    }
}

fn below_40_percent(value: u64, target: u64) -> bool {
    u128::from(value) * 5 < u128::from(target) * 2
}
