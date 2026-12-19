use std::collections::{HashMap, HashSet};

const PASSAGE: usize = 64;

pub(super) fn low_entropy(chars: &[char], duplicate_fours: f64) -> bool {
    if chars.len() < PASSAGE {
        return duplicate_fours > 0.25 || chars.iter().all(|ch| ch.is_whitespace());
    }
    if chars.iter().filter(|ch| ch.is_alphanumeric()).count() * 2 < chars.len()
        || chars
            .split(|ch| !ch.is_whitespace())
            .any(|run| run.len() >= PASSAGE)
    {
        return true;
    }
    let text: String = chars
        .iter()
        .copied()
        .filter(|ch| {
            !matches!(*ch, '\u{200b}'..='\u{200f}' | '\u{2060}' | '\u{feff}'
            | '\u{fe00}'..='\u{fe0f}' | '\u{e0100}'..='\u{e01ef}')
        })
        .map(|ch| ch.to_ascii_lowercase())
        .collect();
    let folded = fold_fields(&text);
    let length = folded.len();
    length < 16
        || repeated_passages(&folded, (length / 4).min(PASSAGE), length.div_ceil(5))
        || (length >= 256
            && duplicate_fours > 0.55
            && repeated_passages(&folded, 16, (length * 2).div_ceil(3)))
        || sequential_han(&folded)
        || shuffled_word_lists(&text)
}

fn fold_fields(text: &str) -> Vec<char> {
    let mut folded = Vec::new();
    for part in text.split_inclusive(|ch: char| !ch.is_ascii_alphanumeric()) {
        let word = part.trim_end_matches(|ch: char| !ch.is_ascii_alphanumeric());
        let number = word.bytes().all(|byte| byte.is_ascii_digit());
        let identifier = word.len() >= 8 && word.bytes().all(|byte| byte.is_ascii_hexdigit());
        if (1..=64).contains(&word.len()) && (number || identifier) {
            folded.push('#');
        } else {
            folded.extend(word.chars());
        }
        if let Some(separator) = part[word.len()..].chars().next() {
            if !separator.is_whitespace() {
                folded.push(separator);
            } else if folded.last() != Some(&' ') {
                folded.push(' ');
            }
        }
    }
    folded
}

fn repeated_passages(text: &[char], width: usize, threshold: usize) -> bool {
    let mut seen = HashSet::new();
    let mut covered = 0;
    let mut end = 0;
    for (start, window) in text.windows(width).enumerate() {
        if !seen.insert(window) {
            covered += start + width - end.max(start);
            end = start + width;
            if covered >= threshold {
                return true;
            }
        }
    }
    false
}

fn sequential_han(text: &[char]) -> bool {
    let mut run = 0;
    let mut sequential = 0;
    let mut previous = 0;
    for &ch in text {
        let point = ch as u32;
        if ('\u{4e00}'..='\u{9fff}').contains(&ch) {
            run = if point == previous + 1 { run + 1 } else { 1 };
            if run == 32 {
                sequential += run;
            } else if run > 32 {
                sequential += 1;
            }
        } else {
            run = 0;
        }
        previous = point;
    }
    sequential * 5 >= text.len() * 4
}

fn shuffled_word_lists(text: &str) -> bool {
    let mut groups = HashMap::new();
    let mut total = 0;
    for line in text.lines() {
        let size = line.chars().filter(|ch| !ch.is_whitespace()).count();
        total += size;
        if !line.is_ascii() || !(8..=256).contains(&size) {
            continue;
        }
        let mut words: Vec<_> = line.split_ascii_whitespace().collect();
        if !(8..=32).contains(&words.len())
            || !words
                .iter()
                .all(|word| word.bytes().all(|byte| byte.is_ascii_alphabetic()))
        {
            continue;
        }
        words.sort_unstable();
        let group = groups.entry(words).or_insert((0, 0));
        group.0 += 1;
        group.1 += size;
    }
    let covered: usize = groups
        .values()
        .filter(|(count, _)| *count >= 8)
        .map(|(_, size)| size)
        .sum();
    total != 0 && covered * 10 >= total * 7
}
