//! 本机语言环境、GPU/CUDA 探测与跨语言临时脚本写入（含 Python 3.9 UTF-8 BOM 防乱码及安全编码 env）。

use once_cell::sync::OnceCell;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Command;

use crate::config::SandboxConfig;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvInfo {
    pub python_path: Option<String>,
    pub python_version: Option<String>,
    pub node_path: Option<String>,
    pub node_version: Option<String>,
    pub bash_path: Option<String>,
    pub rg_path: Option<String>,
    pub conda_envs: Vec<(String, String)>,
    pub cpu_brand: String,
    pub cpu_threads: usize,
    pub gpu_summary: Option<String>,
}

static CACHED_ENV: OnceCell<EnvInfo> = OnceCell::new();

pub fn detect_environment() -> &'static EnvInfo {
    CACHED_ENV.get_or_init(detect_environment_fresh)
}

fn run_quick_stdout(exe: &str, args: &[&str]) -> Option<String> {
    let out = Command::new(exe).args(args).output().ok()?;
    let combined = if !out.stdout.is_empty() {
        String::from_utf8_lossy(&out.stdout).to_string()
    } else {
        String::from_utf8_lossy(&out.stderr).to_string()
    };
    let trimmed = combined.trim().to_string();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed)
    }
}

fn find_in_path(name: &str) -> Option<String> {
    let out = Command::new("where").arg(name).output().ok()?;
    if !out.status.success() {
        return None;
    }
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .map(|l| l.trim())
        .find(|l| !l.is_empty() && Path::new(l).is_file())
        .map(|s| s.to_string())
}

fn detect_bash() -> Option<String> {
    for cand in [
        r"C:\Program Files\Git\bin\bash.exe",
        r"C:\Program Files\Git\usr\bin\bash.exe",
        r"C:\Program Files (x86)\Git\bin\bash.exe",
    ] {
        if Path::new(cand).is_file() {
            return Some(cand.to_string());
        }
    }
    find_in_path("bash.exe")
}

fn detect_rg() -> Option<String> {
    if let Some(p) = find_in_path("rg.exe") {
        return Some(p);
    }
    // 检查 Codex / Antigravity / VSCode 常见内置 ripgrep
    if let Some(local) = std::env::var_os("LOCALAPPDATA").map(PathBuf::from) {
        let candidates = [
            local.join(r"Programs\Antigravity\resources\app\node_modules\@vscode\ripgrep\bin\rg.exe"),
            local.join(r"Programs\Microsoft VS Code\resources\app\node_modules\@vscode\ripgrep\bin\rg.exe"),
        ];
        for c in candidates {
            if c.is_file() {
                return Some(c.to_string_lossy().to_string());
            }
        }
    }
    None
}

fn detect_conda_envs() -> Vec<(String, String)> {
    let mut out = Vec::new();
    let home = std::env::var_os("USERPROFILE")
        .map(PathBuf::from)
        .unwrap_or_default();
    let roots = [
        home.join("miniconda3").join("envs"),
        home.join("anaconda3").join("envs"),
        PathBuf::from(r"C:\ProgramData\miniconda3\envs"),
        PathBuf::from(r"C:\ProgramData\anaconda3\envs"),
        PathBuf::from(r"D:\miniconda3\envs"),
        PathBuf::from(r"D:\anaconda3\envs"),
    ];
    for r in roots {
        if let Ok(entries) = std::fs::read_dir(&r) {
            for e in entries.flatten() {
                let p = e.path();
                if p.is_dir() && p.join("python.exe").is_file() {
                    out.push((
                        e.file_name().to_string_lossy().to_string(),
                        p.to_string_lossy().to_string(),
                    ));
                }
            }
        }
    }
    out
}

fn detect_gpu_summary() -> Option<String> {
    let out = run_quick_stdout(
        "nvidia-smi",
        &[
            "--query-gpu=name,memory.used,memory.total",
            "--format=csv,noheader,nounits",
        ],
    )?;
    let line = out.lines().next()?.trim();
    let parts: Vec<&str> = line.split(',').map(|s| s.trim()).collect();
    if parts.len() >= 3 {
        Some(format!("{} | VRAM {}/{} MB", parts[0], parts[1], parts[2]))
    } else {
        Some(line.to_string())
    }
}

pub fn detect_environment_fresh() -> EnvInfo {
    let python_path = find_in_path("python.exe");
    let python_version = python_path
        .as_deref()
        .and_then(|p| run_quick_stdout(p, &["--version"]));
    let node_path = find_in_path("node.exe");
    let node_version = node_path
        .as_deref()
        .and_then(|p| run_quick_stdout(p, &["--version"]));
    let bash_path = detect_bash();
    let rg_path = detect_rg();
    let conda_envs = detect_conda_envs();
    let cpu_threads = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1);
    let cpu_brand = std::env::var("PROCESSOR_IDENTIFIER").unwrap_or_else(|_| "x86_64".to_string());
    let gpu_summary = detect_gpu_summary();

    EnvInfo {
        python_path,
        python_version,
        node_path,
        node_version,
        bash_path,
        rg_path,
        conda_envs,
        cpu_brand,
        cpu_threads,
        gpu_summary,
    }
}

/// 根据 `env` 参数（`conda:<name>` 或 `venv:<path>`）解析 Python 可执行文件与额外 PATH。
pub fn resolve_python_env(env_spec: Option<&str>) -> (String, Option<PathBuf>) {
    let Some(spec) = env_spec.map(|s| s.trim()).filter(|s| !s.is_empty()) else {
        let py = detect_environment()
            .python_path
            .clone()
            .unwrap_or_else(|| "python".to_string());
        return (py, None);
    };
    if let Some(name) = spec.strip_prefix("conda:") {
        let target = name.trim();
        for (n, dir) in &detect_environment().conda_envs {
            if n.eq_ignore_ascii_case(target) {
                let d = PathBuf::from(dir);
                let py = d.join("python.exe");
                if py.is_file() {
                    return (py.to_string_lossy().to_string(), Some(d));
                }
            }
        }
    } else if let Some(vpath) = spec.strip_prefix("venv:") {
        let d = PathBuf::from(vpath.trim());
        for cand in [d.join("Scripts").join("python.exe"), d.join("python.exe")] {
            if cand.is_file() {
                return (
                    cand.to_string_lossy().to_string(),
                    cand.parent().map(|p| p.to_path_buf()),
                );
            }
        }
    }
    let py = detect_environment()
        .python_path
        .clone()
        .unwrap_or_else(|| "python".to_string());
    (py, None)
}

/// 检查 Python 源码前两行是否已有 `# coding:` 声明（遵循 PEP 263 / CPython 82936）。
pub fn has_python_coding_cookie(code: &str) -> bool {
    let re = regex::Regex::new(r"(?i)coding[:=]\s*[-\w.]+").unwrap();
    code.lines().take(2).any(|l| re.is_match(l))
}

/// 写入临时执行脚本（保留 .ps1 / 无编码声明 .py 的 UTF-8 BOM，避免 Python 3.9 中文源码错报编码且不改行号）。
pub fn write_temp_script(
    cfg: &SandboxConfig,
    language: &str,
    code: &str,
) -> anyhow::Result<PathBuf> {
    let _ = std::fs::create_dir_all(&cfg.temp_dir);
    let ext = match language {
        "python" => "py",
        "node" => "mjs",
        "powershell" => "ps1",
        "cmd" => "bat",
        "bash" => "sh",
        _ => "txt",
    };
    let ts = chrono::Local::now().format("%Y%m%d-%H%M%S");
    let suffix = &uuid::Uuid::new_v4().simple().to_string()[..6];
    let path = cfg.temp_dir.join(format!("exec_{ts}_{suffix}.{ext}"));

    let need_bom = match language {
        "powershell" => true,
        "python" => !code.starts_with('\u{feff}') && !has_python_coding_cookie(code),
        _ => false,
    };

    let mut bytes = Vec::with_capacity(code.len() + 4);
    if need_bom {
        bytes.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
    }
    bytes.extend_from_slice(code.as_bytes());
    std::fs::write(&path, bytes)?;
    Ok(path)
}

/// 构造受控子进程环境变量（关键：设 `PYTHONIOENCODING=utf-8`、显式清除 `PYTHONUTF8` 防 Python 3.9 `.pth` 崩溃）。
pub fn build_exec_env(
    extra_bin_dir: Option<&Path>,
    gpu: bool,
) -> HashMap<String, String> {
    let mut env: HashMap<String, String> = std::env::vars().collect();
    env.insert("PYTHONIOENCODING".to_string(), "utf-8".to_string());
    // 绝不强制 PYTHONUTF8=1（本机 Python 3.9 site-packages 含 GBK .pth 会崩溃）
    env.remove("PYTHONUTF8");
    if gpu {
        env.entry("CUDA_VISIBLE_DEVICES".to_string())
            .or_insert_with(|| "0".to_string());
    } else {
        env.insert("CUDA_VISIBLE_DEVICES".to_string(), "-1".to_string());
    }
    if let Some(dir) = extra_bin_dir {
        let cur_path = env.get("PATH").cloned().unwrap_or_default();
        let new_path = format!(
            "{};{};{}",
            dir.display(),
            dir.join("Scripts").display(),
            cur_path
        );
        env.insert("PATH".to_string(), new_path);
    }
    env
}
