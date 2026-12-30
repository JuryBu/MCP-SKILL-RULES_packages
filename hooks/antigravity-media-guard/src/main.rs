mod cache;
mod config;
mod media;
mod protocol;

use config::Config;
use protocol::HookInput;
use serde_json::json;
use std::env;
use std::io::{self, Read};
use std::panic;

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    if let Some(flag) = args.first().map(|s| s.as_str()) {
        match flag {
            "--version" | "-V" => {
                println!("agy-media-guard {}", env!("CARGO_PKG_VERSION"));
                return;
            }
            "--status" => {
                print_status();
                return;
            }
            "--cleanup" => {
                let cfg = Config::load();
                let dir = cfg.resolved_cache_dir();
                let (removed, freed) = cache::run_gc_now(&dir, cfg.cache_ttl_days);
                println!(
                    "{}",
                    json!({
                        "cacheDir": dir,
                        "ttlDays": cfg.cache_ttl_days,
                        "removedFiles": removed,
                        "freedBytes": freed
                    })
                );
                return;
            }
            _ => {}
        }
    }

    // Strict fail-open wrapper: any panic or error emits {} and exits 0 so read_file is never broken.
    let res = panic::catch_unwind(run_hook_once);
    match res {
        Ok(Some(json_str)) => println!("{json_str}"),
        _ => println!("{{}}"),
    }
}

fn run_hook_once() -> Option<String> {
    let mut raw = String::new();
    io::stdin().read_to_string(&mut raw).ok()?;
    let trimmed = raw.trim_start_matches('\u{feff}').trim();
    if trimmed.is_empty() {
        return None;
    }

    let input: HookInput = serde_json::from_str(trimmed).ok()?;
    if let Some(ref ev) = input.hook_event_name {
        if ev != "PreToolUse" {
            return None;
        }
    }

    let tc = input.tool_call?;
    let cfg = Config::load();
    let out = media::maybe_optimize_read_file(&tc, &cfg)?;
    serde_json::to_string(&out).ok()
}

fn print_status() {
    let report = Config::load_with_report();
    let cfg = report.config;
    let cache_dir = cfg.resolved_cache_dir();
    let status = json!({
        "version": env!("CARGO_PKG_VERSION"),
        "configPath": Config::default_config_path(),
        "configWarning": report.warning,
        "disabledByEnv": report.disabled_by_env,
        "cacheDir": cache_dir,
        "enabled": cfg.enabled,
        "detectedAntigravityVersion": config::detect_antigravity_version(),
        "audioActive": cfg.audio.enabled && cfg.is_active_for_version(cfg.audio.disable_from_antigravity_version.as_deref()),
        "imageActive": cfg.image.enabled && cfg.is_active_for_version(cfg.image.disable_from_antigravity_version.as_deref()),
        "videoActive": cfg.video.enabled && cfg.is_active_for_version(cfg.video.disable_from_antigravity_version.as_deref()),
        "config": cfg
    });
    if let Ok(pretty) = serde_json::to_string_pretty(&status) {
        println!("{pretty}");
    }
}
