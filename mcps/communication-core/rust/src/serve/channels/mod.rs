//! Phase 2 M3: Native external channels (OneBot v11 direct :3010, CatLink :19800, QQ relay envelope codec).
//! Eliminates external Node `napcat-runtime` subprocess permanently once integrated into `comm-core serve`.

pub mod catlink;
pub mod napcat_mcp;
pub mod onebot;
pub mod relay_envelope;
