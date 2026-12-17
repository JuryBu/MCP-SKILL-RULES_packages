use chrono::{DateTime, NaiveDate};
use serde::{Deserialize, Serialize};
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::Read;
use std::path::Path;

const MAX_PROFILE_BYTES: u64 = 64 * 1024;

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Source {
    Codex,
    Agy,
}

#[derive(Deserialize)]
enum Schema {
    #[serde(rename = "cal_v1")]
    CalV1,
}

#[derive(Deserialize)]
enum DefaultStratum {
    #[serde(rename = "all_combined")]
    AllCombined,
}

#[derive(Deserialize)]
pub(super) struct ProviderDefault {
    pub(super) source: Source,
    #[serde(rename = "stratum")]
    _stratum: DefaultStratum,
    pub(super) local_speed_baseline_tps: Option<f64>,
}

#[derive(Deserialize)]
struct Defaults {
    dot: ProviderDefault,
    gemini_web: ProviderDefault,
}

#[derive(Deserialize, Serialize)]
pub(super) struct DateRange {
    from: NaiveDate,
    to: NaiveDate,
}

#[derive(Deserialize)]
struct SourceCounts {
    sessions: u64,
    segments: u64,
}

#[derive(Deserialize)]
struct Sources {
    agy: SourceCounts,
    codex: SourceCounts,
}

#[derive(Deserialize)]
struct Strata {
    codex: SourceStrata,
    agy: SourceStrata,
}

#[derive(Deserialize)]
struct SourceStrata {
    all_combined: Option<Stratum>,
}

#[derive(Deserialize)]
pub(super) struct Stratum {
    pub(super) n_segments: u64,
    pub(super) active_sec_sum: f64,
    pub(super) q_output_per_active_sec: f64,
    pub(super) r_input_per_output: f64,
    pub(super) effective_duty_alpha: Option<f64>,
    pub(super) holdout_n_segments: u64,
    pub(super) holdout_output_ratio: Option<f64>,
    pub(super) holdout_output_wape: Option<f64>,
    pub(super) holdout_input_ratio: Option<f64>,
    pub(super) holdout_input_wape: Option<f64>,
    pub(super) bootstrap_q_p10_p90: Option<[f64; 2]>,
    pub(super) bootstrap_r_p10_p90: Option<[f64; 2]>,
}

impl Stratum {
    fn valid(&self) -> bool {
        self.n_segments != 0
            && self.active_sec_sum > 0.0
            && self.q_output_per_active_sec > 0.0
            && self.r_input_per_output >= 0.0
    }
}

#[derive(Deserialize)]
pub(super) struct Profile {
    #[serde(rename = "schema_version")]
    _schema_version: Schema,
    pub(super) generated_at: i64,
    pub(super) date_range: DateRange,
    pub(super) idle_gap_sec: u64,
    sources: Sources,
    provider_defaults: Defaults,
    strata: Strata,
}

impl Profile {
    pub(super) fn cohort(&self, provider: &str) -> Option<(&ProviderDefault, &Stratum, u64, u64)> {
        let defaults = match provider {
            "dot" => &self.provider_defaults.dot,
            "gemini_web" => &self.provider_defaults.gemini_web,
            _ => return None,
        };
        let (strata, counts) = match defaults.source {
            Source::Codex => (&self.strata.codex, &self.sources.codex),
            Source::Agy => (&self.strata.agy, &self.sources.agy),
        };
        let stratum = strata
            .all_combined
            .as_ref()
            .filter(|stratum| stratum.valid())?;
        Some((defaults, stratum, counts.sessions, counts.segments))
    }
}

fn is_direct(metadata: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0
    }
    #[cfg(not(windows))]
    {
        !metadata.file_type().is_symlink()
    }
}

pub(super) fn load(root: &Path) -> Option<Profile> {
    let directory = root.join("telemetry");
    let directory_meta = fs::symlink_metadata(&directory).ok()?;
    if !directory_meta.is_dir() || !is_direct(&directory_meta) {
        return None;
    }
    let path = directory.join("calibration-profile.json");
    let initial = fs::symlink_metadata(&path).ok()?;
    if !initial.is_file() || !is_direct(&initial) || initial.len() > MAX_PROFILE_BYTES {
        return None;
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file: File = options.open(&path).ok()?;
    let metadata = file.metadata().ok()?;
    if !metadata.is_file() || !is_direct(&metadata) || metadata.len() > MAX_PROFILE_BYTES {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(MAX_PROFILE_BYTES + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() as u64 > MAX_PROFILE_BYTES {
        return None;
    }
    let profile: Profile =
        serde_json::from_slice(bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&bytes)).ok()?;
    if DateTime::from_timestamp_millis(profile.generated_at).is_none()
        || profile.generated_at <= 0
        || profile.date_range.from > profile.date_range.to
        || profile.idle_gap_sec == 0
        || (profile.cohort("dot").is_none() && profile.cohort("gemini_web").is_none())
    {
        return None;
    }
    Some(profile)
}
