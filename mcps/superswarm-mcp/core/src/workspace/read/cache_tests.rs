use super::{BlockMap, VERIFIED_FILES, remember_blocks};
use std::collections::VecDeque;
use std::sync::Arc;

#[test]
fn verified_read_cache_retains_at_most_64_distinct_block_maps() {
    let mut cache: VecDeque<(String, BlockMap)> = VecDeque::new();
    let blocks = Arc::new(vec![[0; 32]]);
    for index in 0..=64 {
        remember_blocks(&mut cache, index.to_string(), blocks.clone());
        assert!(cache.len() <= 64);
    }
    assert_eq!(cache.len(), VERIFIED_FILES);
    assert_eq!(cache.back().unwrap().0, "1");
    remember_blocks(&mut cache, "1".to_owned(), blocks);
    assert_eq!(cache.len(), 64);
    assert_eq!(cache.front().unwrap().0, "1");
    assert_eq!(cache.iter().filter(|(digest, _)| digest == "1").count(), 1);
}
