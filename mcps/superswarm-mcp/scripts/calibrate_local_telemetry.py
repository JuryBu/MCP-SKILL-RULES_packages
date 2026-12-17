#!/usr/bin/env python3
"""
SuperSwarm MCP 离线遥测标定与留出集盲验工具（cal_v1）。

严格只读读取本机精确账本的数字与元数据字段，绝不读取、打印、写入或外泄
任何对话正文、提示词、回复文本、命令参数、账号邮箱、公网域名或个人路径。

支持两类本机精确数据源：
  1. AGY 本机监控库（conversations/*.db 的 gen_metadata protobuf 数字字段
     与 brain/<id>/.system_generated/logs/transcript.jsonl 行首 384B 元数据头）；
  2. Codex 本机 sessions（sessions/**/*.jsonl 的 token_count 累计增量交叉核验、
     session_id 去重与工具起止时间戳元数据）。

输出：
  - 符合 V2.2 冻结契约 cal_v1 的纯脱敏标定 JSON（--out）；
  - 可读中文离线标定、留出集盲验与三情景对照报告（--report）。
"""

from __future__ import annotations

import argparse
import datetime
import json
import math
import os
import random
import re
import sqlite3
import sys
import tempfile
import time
import urllib.parse
from collections import Counter, defaultdict
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple


SCHEMA_VERSION = "cal_v1"
DEFAULT_IDLE_GAP_SEC = 180
DEFAULT_DAYS = 21
DEFAULT_BOOTSTRAP_ITERS = 200
DEFAULT_HOLDOUT_RATIO = 0.30
DEFAULT_SEED = 42
STRATUM_NAMES = ("all_combined", "heavy_build", "pure_reasoning", "general_engineering")
DISCLAIMER_TEXT = (
    "基于本机同类型精确账本的离线迁移估算，仅用于量级参考，非官方用量或计费凭证。"
)

# AGY 纯流式 TPS 物理防畸变过滤阈值（对齐本机监控器口径）
MIN_TPS_OUTPUT_TOKENS = 30
MIN_TPS_STREAMING_SEC = 0.50
MAX_PLAUSIBLE_TPS_CARBON = 320.0
MAX_PLAUSIBLE_TPS_LIGHT = 650.0
MAX_PLAUSIBLE_TPS_DEFAULT = 420.0

_LIGHT_MODEL_RE = re.compile(
    r"(?:hydrogen|flash|(?<![a-z0-9])m(?:528|525|530|526|527|318|319|320)(?![a-z0-9]))"
)
_CARBON_MODEL_RE = re.compile(
    r"(?:carbon|(?<![a-z0-9])m(?:427|437|438|667)(?![a-z0-9]))"
)

# AGY transcript.jsonl 仅匹配每行前 384 字节元数据头，物理隔绝正文 content/thinking
_RE_TR_HEAD = re.compile(
    rb'"step_index":(\d+).*?"type":"([A-Z_]+)".*?"created_at":"([^"]+)"'
)
_RE_TR_TOK = re.compile(
    rb'"input_tokens":(\d+).*?"cache_read_tokens":(\d+).*?"output_tokens":(\d+)'
)

# Codex sessions/**/*.jsonl 仅匹配每行行首元数据，物理隔绝正文内嵌文本误触发
_RE_CODEX_TS = re.compile(rb'"timestamp"\s*:\s*"([^"]+)"')
_RE_CODEX_PAYLOAD_TYPE = re.compile(
    rb'"payload"\s*:\s*\{\s*"type"\s*:\s*"([a-z_]+)"'
)
_CODEX_HEAD_EVENT_MAP: Dict[bytes, str] = {
    b"task_started": "start",
    b"task_complete": "end",
    b"turn_aborted": "end",
    b"function_call": "tool_start",
    b"custom_tool_call": "tool_start",
    b"web_search_call": "tool_start",
    b"function_call_output": "tool_end",
    b"custom_tool_call_output": "tool_end",
}

# Windows 保留设备名保护
_WIN_RESERVED_NAMES = {
    "con", "prn", "aux", "nul",
    "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
    "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
}


@dataclass(frozen=True)
class ActiveSegment:
    """单个连续活跃工作段的纯数值汇总（不含任何文本或身份信息）。"""

    source: str
    session_key: str
    day: str
    active_sec: float
    input_tokens: int
    cached_input_tokens: int
    output_tokens: int
    reasoning_tokens: int
    llm_steps: int
    tool_steps: int
    model_sec: Optional[float] = None
    streaming_sec: Optional[float] = None
    tool_wait_sec: Optional[float] = None
    stratum: str = "unclassified"


@dataclass
class SourceExtraction:
    source: str
    segments: List[ActiveSegment] = field(default_factory=list)
    sessions_count: int = 0
    steps_or_events_count: int = 0
    rejected_or_deduped_count: int = 0
    extra_stats: Dict[str, Any] = field(default_factory=dict)
    streaming_tps_samples: List[float] = field(default_factory=list)
    ttft_sec_samples: List[float] = field(default_factory=list)


# ==============================================================================
# 通用工具函数（时间戳、中位数、Protobuf Wire 解码）
# ==============================================================================


def parse_iso_utc_ts(raw: str) -> Optional[float]:
    if not raw:
        return None
    s = raw.strip()
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    try:
        return datetime.datetime.fromisoformat(s).timestamp()
    except ValueError:
        return None


def quantile_sorted(sorted_vals: Sequence[float], q: float) -> Optional[float]:
    n = len(sorted_vals)
    if n == 0:
        return None
    if n == 1:
        return float(sorted_vals[0])
    pos = max(0.0, min(1.0, q)) * (n - 1)
    lo = int(math.floor(pos))
    hi = int(math.ceil(pos))
    if lo == hi:
        return float(sorted_vals[lo])
    frac = pos - lo
    return float(sorted_vals[lo]) * (1.0 - frac) + float(sorted_vals[hi]) * frac


def median_or_none(vals: Sequence[float]) -> Optional[float]:
    if not vals:
        return None
    s = sorted(vals)
    return quantile_sorted(s, 0.5)


def round_opt(val: Optional[float], digits: int = 4) -> Optional[float]:
    if val is None or not math.isfinite(val):
        return None
    return round(float(val), digits)


def _read_varint(buf: memoryview, pos: int, end: int) -> Tuple[int, int]:
    val = 0
    shift = 0
    while pos < end:
        b = buf[pos]
        pos += 1
        val |= (b & 0x7F) << shift
        if (b & 0x80) == 0:
            return val, pos
        shift += 7
        if shift > 64:
            break
    return val, pos


def parse_pb_selected(
    buf: memoryview, pos: int, end: int, wanted: Optional[set]
) -> Dict[int, List[Any]]:
    """只解析目标字段号的轻量 Protobuf Wire 解码器，跳过无关大字段以控制内存与耗时。"""
    out: Dict[int, List[Any]] = {}
    while pos < end:
        tag, pos = _read_varint(buf, pos, end)
        fn = tag >> 3
        wt = tag & 7
        if fn == 0:
            break
        if wt == 0:
            val, pos = _read_varint(buf, pos, end)
            if wanted is None or fn in wanted:
                out.setdefault(fn, []).append(val)
        elif wt == 2:
            size, pos = _read_varint(buf, pos, end)
            if size < 0 or pos + size > end:
                break
            if wanted is None or fn in wanted:
                out.setdefault(fn, []).append((pos, pos + size))
            pos += size
        elif wt == 5:
            if pos + 4 > end:
                break
            pos += 4
        elif wt == 1:
            if pos + 8 > end:
                break
            pos += 8
        else:
            break
    return out


def _parse_pb_duration_sec(buf: memoryview, span: Tuple[int, int]) -> Optional[float]:
    fields = parse_pb_selected(buf, span[0], span[1], {1, 2})
    sec = int(fields[1][0]) if 1 in fields and isinstance(fields[1][0], int) else 0
    nanos = int(fields[2][0]) if 2 in fields and isinstance(fields[2][0], int) else 0
    if sec < 0 or sec > 3600 or nanos < 0 or nanos >= 1_000_000_000:
        return None
    val = sec + nanos / 1e9
    return val if 0.0 <= val <= 3600.0 else None


def _parse_pb_timestamp_sec(buf: memoryview, span: Tuple[int, int]) -> Optional[float]:
    fields = parse_pb_selected(buf, span[0], span[1], {1, 2})
    sec = int(fields[1][0]) if 1 in fields and isinstance(fields[1][0], int) else 0
    nanos = int(fields[2][0]) if 2 in fields and isinstance(fields[2][0], int) else 0
    if 1_500_000_000 <= sec <= 2_500_000_000:
        return sec + (nanos / 1e9 if 0 <= nanos < 1_000_000_000 else 0.0)
    return None


def _max_plausible_tps(model_label: str) -> float:
    low = (model_label or "").strip().lower()
    if not low:
        return MAX_PLAUSIBLE_TPS_DEFAULT
    if _LIGHT_MODEL_RE.search(low):
        return MAX_PLAUSIBLE_TPS_LIGHT
    if _CARBON_MODEL_RE.search(low):
        return MAX_PLAUSIBLE_TPS_CARBON
    return MAX_PLAUSIBLE_TPS_DEFAULT


def _model_family(model_label: str) -> str:
    low = (model_label or "").strip().lower()
    if "carbon" in low:
        return "carbon"
    if "neon" in low:
        return "neon"
    if "hydrogen" in low:
        return "hydrogen"
    return "other"


def _sqlite_ro_uri(db_path: Path) -> str:
    resolved = db_path.resolve().as_posix()
    encoded = urllib.parse.quote(resolved, safe="/:")
    return f"file:///{encoded}?mode=ro" if not encoded.startswith("/") else f"file://{encoded}?mode=ro"


def parse_agy_gen_metadata_blob(blob: bytes) -> Optional[Dict[str, Any]]:
    """
    从 AGY gen_metadata 单行 Protobuf Blob 提取纯数字遥测字段。

    实证口径：
      - total_in = uncached_in + cached_in（两者互斥，合并为含缓存输入总量）；
      - output_tokens 已完整包含 thinking_tokens + reply_tokens，绝不重复加总。
    """
    if not blob:
        return None
    buf = memoryview(blob)
    top = parse_pb_selected(buf, 0, len(buf), {1, 19, 21})
    if 1 not in top or not isinstance(top[1][0], tuple):
        return None
    m1 = parse_pb_selected(
        buf, top[1][0][0], top[1][0][1], {4, 11, 12, 17, 19, 20, 21}
    )
    if 4 not in m1 or not isinstance(m1[4][0], tuple):
        return None
    usage = parse_pb_selected(buf, m1[4][0][0], m1[4][0][1], {2, 3, 5, 9, 10})

    uncached_in = int(usage[2][0]) if 2 in usage and isinstance(usage[2][0], int) else 0
    output_tokens = int(usage[3][0]) if 3 in usage and isinstance(usage[3][0], int) else 0
    cached_in = int(usage[5][0]) if 5 in usage and isinstance(usage[5][0], int) else 0
    thinking_tokens = int(usage[9][0]) if 9 in usage and isinstance(usage[9][0], int) else 0
    reply_tokens = int(usage[10][0]) if 10 in usage and isinstance(usage[10][0], int) else 0

    if uncached_in < 0 or cached_in < 0 or output_tokens < 0:
        return None
    total_in = uncached_in + cached_in
    if total_in == 0 and output_tokens == 0:
        return None

    ttft_sec = (
        _parse_pb_duration_sec(buf, m1[11][0])
        if 11 in m1 and isinstance(m1[11][0], tuple)
        else None
    )
    streaming_sec = (
        _parse_pb_duration_sec(buf, m1[12][0])
        if 12 in m1 and isinstance(m1[12][0], tuple)
        else None
    )

    has_retry_error = False
    if 17 in m1:
        for item in m1[17]:
            if isinstance(item, tuple):
                rm = parse_pb_selected(buf, item[0], item[1], {3})
                if 3 in rm and isinstance(rm[3][0], tuple):
                    s, e = rm[3][0]
                    if e > s and bytes(buf[s:e]).decode("utf-8", errors="ignore").strip():
                        has_retry_error = True
                        break

    model_label = ""
    if 21 in m1 and isinstance(m1[21][0], tuple):
        s, e = m1[21][0]
        model_label = bytes(buf[s:e]).decode("utf-8", errors="ignore").strip()
    if not model_label and 20 in m1:
        for entry in m1[20]:
            if isinstance(entry, tuple):
                em = parse_pb_selected(buf, entry[0], entry[1], {1, 2})
                if 1 in em and 2 in em and isinstance(em[1][0], tuple) and isinstance(em[2][0], tuple):
                    ks, ke = em[1][0]
                    if bytes(buf[ks:ke]) == b"model_enum":
                        vs, ve = em[2][0]
                        cand = bytes(buf[vs:ve]).decode("utf-8", errors="ignore").strip()
                        if cand:
                            model_label = cand
                            break
    if not model_label and 19 in m1 and isinstance(m1[19][0], tuple):
        s, e = m1[19][0]
        model_label = bytes(buf[s:e]).decode("utf-8", errors="ignore").strip()
    if not model_label:
        for fn in (21, 19):
            if fn in top and isinstance(top[fn][0], tuple):
                s, e = top[fn][0]
                cand = bytes(buf[s:e]).decode("utf-8", errors="ignore").strip()
                if cand:
                    model_label = cand
                    break

    clean_tps: Optional[float] = None
    if (
        not has_retry_error
        and output_tokens >= MIN_TPS_OUTPUT_TOKENS
        and streaming_sec is not None
        and streaming_sec >= MIN_TPS_STREAMING_SEC
    ):
        raw_tps = float(output_tokens) / float(streaming_sec)
        if math.isfinite(raw_tps) and 0.0 < raw_tps <= _max_plausible_tps(model_label):
            clean_tps = raw_tps

    return {
        "uncached_in": uncached_in,
        "cached_in": cached_in,
        "total_in": total_in,
        "output_tokens": output_tokens,
        "thinking_tokens": min(thinking_tokens, output_tokens) if output_tokens > 0 else 0,
        "reply_tokens": reply_tokens,
        "raw_thinking_tokens": thinking_tokens,
        "ttft_sec": ttft_sec,
        "streaming_sec": streaming_sec,
        "has_retry_error": has_retry_error,
        "model_label": model_label,
        "clean_tps": clean_tps,
    }


# ==============================================================================
# 客观三档分层规则（零正文、纯元数据）
# ==============================================================================


def classify_agy_segment(
    llm_steps: int,
    tool_steps: int,
    active_sec: float,
    model_sec: Optional[float],
) -> str:
    """
    AGY 客观元数据分层规则：
      - pure_reasoning: 零外部工具调用（tool_steps == 0）；
      - heavy_build: 至少 2 个工具步且非模型等待占比 (1 - model_sec/active_sec) >= 0.35；
      - general_engineering: 其余含工具调用的常规工程交替段。
    """
    if llm_steps <= 0 or active_sec <= 0.0:
        return "unclassified"
    if tool_steps == 0:
        return "pure_reasoning"
    if model_sec is not None:
        wait_share = max(0.0, 1.0 - (model_sec / active_sec))
        if tool_steps >= 2 and wait_share >= 0.35:
            return "heavy_build"
    return "general_engineering"


def classify_codex_segment(
    tc_events: int,
    tool_calls: int,
    active_sec: float,
    tool_wait_sec: Optional[float],
) -> str:
    """
    Codex 客观元数据分层规则：
      - pure_reasoning: 零外部工具调用（tool_calls == 0）；
      - heavy_build: 至少 2 次工具调用且实测工具净等待占比 (tool_wait_sec/active_sec) >= 0.10；
      - general_engineering: 其余含工具调用的常规工程交替段。
    """
    if tc_events <= 0 or active_sec <= 0.0:
        return "unclassified"
    if tool_calls == 0:
        return "pure_reasoning"
    if tool_wait_sec is not None:
        wait_share = max(0.0, tool_wait_sec / active_sec)
        if tool_calls >= 2 and wait_share >= 0.10:
            return "heavy_build"
    return "general_engineering"


# ==============================================================================
# 源 A：AGY 本机监控库 + transcript.jsonl 纯元数据头抽取
# ==============================================================================


def _summarize_agy_cohort(
    segs: Sequence[ActiveSegment],
    tps_vals: Sequence[float],
    ttft_vals: Sequence[float],
    holdout_ratio: float,
) -> Optional[Dict[str, Any]]:
    """计算 AGY 特定模型人口的汇总与时间留出集灵敏度指标（仅供报告对照）。"""
    if not segs:
        return None
    act = sum(s.active_sec for s in segs)
    out = sum(s.output_tokens for s in segs)
    inp = sum(s.input_tokens for s in segs)
    cac = sum(s.cached_input_tokens for s in segs)
    rsn = sum(s.reasoning_tokens for s in segs)
    stm = sum(s.streaming_sec for s in segs if s.streaming_sec is not None)
    if act <= 0.0 or out <= 0:
        return None
    tr_s, te_s, _sp, _xe = split_by_date_strict(segs, holdout_ratio=holdout_ratio)
    cal_obj, _ = compute_stratum_metrics(
        segs, tr_s, te_s, has_streaming_duty=True, bootstrap_iters=0
    )
    if cal_obj is None:
        return None
    return {
        "n_segments": len(segs),
        "active_hours": round(act / 3600.0, 2),
        "q_output_per_active_sec": cal_obj["q_output_per_active_sec"],
        "r_input_per_output": cal_obj["r_input_per_output"],
        "cached_share_of_input": round((cac / inp) if inp > 0 else 0.0, 4),
        "reasoning_share_of_output": round(rsn / out, 4),
        "effective_duty_alpha": cal_obj["effective_duty_alpha"],
        "weighted_streaming_tps": round(out / stm, 4) if stm > 0.0 else None,
        "median_streaming_tps": round_opt(median_or_none(tps_vals), 2),
        "median_ttft_sec": round_opt(median_or_none(ttft_vals), 2),
        "holdout_n_segments": cal_obj["holdout_n_segments"],
        "holdout_output_ratio": cal_obj["holdout_output_ratio"],
        "holdout_output_wape": cal_obj["holdout_output_wape"],
        "holdout_input_ratio": cal_obj["holdout_input_ratio"],
        "holdout_input_wape": cal_obj["holdout_input_wape"],
    }


def extract_agy_source(
    conv_dir: Path,
    brain_dir: Optional[Path],
    days: int,
    idle_gap_sec: float,
    reference_date: Optional[datetime.date] = None,
    exclude_families: Optional[Sequence[str]] = None,
    holdout_ratio: float = DEFAULT_HOLDOUT_RATIO,
) -> SourceExtraction:
    result = SourceExtraction(source="agy")
    if not conv_dir.is_dir():
        return result

    excl_set = frozenset(
        x.strip().lower() for x in (exclude_families or ()) if x and x.strip()
    )

    ref_date = reference_date or datetime.date.today()
    cutoff_date = ref_date - datetime.timedelta(days=days)
    cutoff_date_str = cutoff_date.isoformat()
    # 文件 mtime 宽放 3 天预筛，最终所有步级与段级统计均严格按本地日期 >= cutoff_date_str 截断
    cutoff_mtime = time.time() - (days + 3) * 86400.0 if reference_date is None else 0.0

    db_paths: List[Path] = []
    with os.scandir(conv_dir) as it:
        for entry in it:
            if not entry.is_file() or not entry.name.endswith(".db"):
                continue
            if entry.name.split(".")[0].lower() in _WIN_RESERVED_NAMES:
                continue
            try:
                st = entry.stat()
            except OSError:
                continue
            if st.st_size <= 0 or st.st_mtime < cutoff_mtime:
                continue
            db_paths.append(Path(entry.path))
    db_paths.sort(key=lambda p: p.name)

    rel_counter: Counter = Counter()
    fam_tps: Dict[str, List[float]] = defaultdict(list)
    fam_ttft: Dict[str, List[float]] = defaultdict(list)
    fam_steps: Counter = Counter()
    fam_out_sum: Dict[str, int] = defaultdict(int)
    fam_stream_sum: Dict[str, float] = defaultdict(float)
    unclassified_count = 0
    total_gm_nonzero = 0
    gm_matched_total = 0
    gm_unmatched_total = 0
    retry_error_rows = 0
    excluded_segments = 0
    excluded_active_sec = 0.0
    excluded_steps = 0
    mixed_family_segments = 0

    # 窗口内全池与按单模型族划分的灵敏度对照容器（始终按同一窗口采集）
    all_window_segs: List[ActiveSegment] = []
    all_window_tps: List[float] = []
    all_window_ttft: List[float] = []
    pure_fam_segs: Dict[str, List[ActiveSegment]] = defaultdict(list)
    pure_fam_tps: Dict[str, List[float]] = defaultdict(list)
    pure_fam_ttft: Dict[str, List[float]] = defaultdict(list)

    for db_idx, db_path in enumerate(db_paths):
        anon_sid = f"agy_s{db_idx:05d}"
        uri = _sqlite_ro_uri(db_path)
        try:
            conn = sqlite3.connect(uri, uri=True, timeout=0.25)
            gm_rows = conn.execute(
                "SELECT idx, data FROM gen_metadata ORDER BY idx ASC"
            ).fetchall()
            conn.close()
        except sqlite3.Error:
            result.rejected_or_deduped_count += 1
            continue

        gms: List[Dict[str, Any]] = []
        for _gidx, data in gm_rows:
            parsed = parse_agy_gen_metadata_blob(bytes(data) if data else b"")
            if parsed is not None:
                gms.append(parsed)

        if not gms:
            continue

        # 优先使用 transcript.jsonl 前 384B 元数据头重建时间轴（零正文读取且避开大 SQLite steps 表）
        tr_events: List[Tuple[float, str, Optional[Tuple[int, int, int]]]] = []
        tp = (
            brain_dir / db_path.stem / ".system_generated" / "logs" / "transcript.jsonl"
            if brain_dir is not None
            else None
        )
        if tp is not None and tp.is_file():
            try:
                with open(tp, "rb", buffering=256 * 1024) as f:
                    for raw in f:
                        head = raw[:384]
                        m = _RE_TR_HEAD.search(head)
                        if not m:
                            continue
                        tname = m.group(2).decode("ascii", errors="ignore")
                        ts = parse_iso_utc_ts(m.group(3).decode("ascii", errors="ignore"))
                        if ts is None:
                            continue
                        tok: Optional[Tuple[int, int, int]] = None
                        if tname == "PLANNER_RESPONSE":
                            mt = _RE_TR_TOK.search(head)
                            if mt:
                                tok = (
                                    int(mt.group(1)),
                                    int(mt.group(2)),
                                    int(mt.group(3)),
                                )
                        tr_events.append((ts, tname, tok))
            except OSError:
                tr_events = []

        # 若无 transcript.jsonl，回退只读 SQLite steps 表的 step_type 与 metadata 时间戳字段
        if not tr_events:
            try:
                conn = sqlite3.connect(uri, uri=True, timeout=0.25)
                st_rows = conn.execute(
                    "SELECT step_type, metadata FROM steps ORDER BY idx ASC"
                ).fetchall()
                conn.close()
                stype_map = {
                    14: "USER_INPUT",
                    15: "PLANNER_RESPONSE",
                    132: "GENERIC",
                    101: "SYSTEM_MESSAGE",
                    17: "ERROR_MESSAGE",
                    23: "CHECKPOINT",
                }
                for stype, mdata in st_rows:
                    if not mdata:
                        continue
                    mb = memoryview(mdata)
                    sm = parse_pb_selected(mb, 0, len(mb), {1})
                    if 1 not in sm or not isinstance(sm[1][0], tuple):
                        continue
                    ts = _parse_pb_timestamp_sec(mb, sm[1][0])
                    if ts is None:
                        continue
                    tr_events.append((ts, stype_map.get(int(stype), "OTHER"), None))
            except sqlite3.Error:
                continue

        if not tr_events:
            continue

        # 按顺序精确关联 transcript PLANNER_RESPONSE 与 SQLite gen_metadata；
        # 仅在步级本地日期严格落入日期窗口（>= cutoff_date_str）时累计扫描/匹配/重试统计
        gm_ptr = 0
        matched_events: List[Tuple[float, str, Optional[Dict[str, Any]]]] = []
        for ts, tname, tok in tr_events:
            if tname == "PLANNER_RESPONSE":
                found: Optional[Dict[str, Any]] = None
                if tok is not None:
                    for off in range(0, min(12, len(gms) - gm_ptr)):
                        cand = gms[gm_ptr + off]
                        if (
                            cand["uncached_in"] == tok[0]
                            and cand["cached_in"] == tok[1]
                            and cand["output_tokens"] == tok[2]
                        ):
                            found = cand
                            gm_ptr = gm_ptr + off + 1
                            break
                elif gm_ptr < len(gms):
                    found = gms[gm_ptr]
                    gm_ptr += 1
                step_day = datetime.datetime.fromtimestamp(ts).strftime("%Y-%m-%d")
                if step_day >= cutoff_date_str:
                    if found is not None:
                        gm_matched_total += 1
                        total_gm_nonzero += 1
                        if found["has_retry_error"]:
                            retry_error_rows += 1
                        tr_sum = found["raw_thinking_tokens"] + found["reply_tokens"]
                        if found["output_tokens"] == tr_sum:
                            rel_counter["exact_eq"] += 1
                        elif found["output_tokens"] > tr_sum:
                            rel_counter["out_gt_tr" if tr_sum > 0 else "out_gt_0_tr_0"] += 1
                        else:
                            rel_counter["out_lt_tr"] += 1
                    else:
                        gm_unmatched_total += 1
                matched_events.append((ts, tname, found))
            else:
                matched_events.append((ts, tname, None))

        cur_seg: Optional[Dict[str, Any]] = None
        sess_valid = False

        def flush_seg(seg: Optional[Dict[str, Any]]) -> None:
            nonlocal sess_valid, unclassified_count
            nonlocal excluded_segments, excluded_active_sec, excluded_steps, mixed_family_segments
            if seg is None:
                return
            day = datetime.datetime.fromtimestamp(seg["start"]).strftime("%Y-%m-%d")
            if day < cutoff_date_str:
                return
            if seg["llm_steps"] <= 0 or seg["out_tok"] <= 0:
                if seg["llm_steps"] > 0:
                    result.rejected_or_deduped_count += 1
                return
            active_sec = max(seg["end"] - seg["start"], seg["model_sec"])
            if active_sec <= 0.5:
                result.rejected_or_deduped_count += 1
                return
            stratum = classify_agy_segment(
                seg["llm_steps"], seg["tool_steps"], active_sec, seg["model_sec"]
            )
            if stratum == "unclassified":
                unclassified_count += 1
                return

            seg_obj = ActiveSegment(
                source="agy",
                session_key=anon_sid,
                day=day,
                active_sec=active_sec,
                input_tokens=seg["in_tok"],
                cached_input_tokens=seg["cached_tok"],
                output_tokens=seg["out_tok"],
                reasoning_tokens=seg["think_tok"],
                llm_steps=seg["llm_steps"],
                tool_steps=seg["tool_steps"],
                model_sec=seg["model_sec"],
                streaming_sec=seg["stream_sec"],
                tool_wait_sec=max(0.0, active_sec - seg["model_sec"]),
                stratum=stratum,
            )

            # 窗口内全池与按模型族统计（用于报告全貌对照）
            all_window_segs.append(seg_obj)
            all_window_tps.extend(seg["tps_vals"])
            all_window_ttft.extend(seg["ttft_vals"])
            for fn, tv in seg["fam_tps_vals"]:
                fam_tps[fn].append(tv)
            for fn, fv in seg["fam_ttft_vals"]:
                fam_ttft[fn].append(fv)
            for fn, cnt in seg["fam_counts"].items():
                fam_steps[fn] += cnt
            for fn, o_v in seg["fam_out_sums"].items():
                fam_out_sum[fn] += o_v
            for fn, s_v in seg["fam_stream_sums"].items():
                fam_stream_sum[fn] += s_v

            if len(seg["fam_counts"]) == 1:
                pure_fn = next(iter(seg["fam_counts"]))
                pure_fam_segs[pure_fn].append(seg_obj)
                pure_fam_tps[pure_fn].extend(seg["tps_vals"])
                pure_fam_ttft[pure_fn].extend(seg["ttft_vals"])
            elif len(seg["fam_counts"]) > 1:
                mixed_family_segments += 1

            # 若启用了 --agy-exclude-families，含被排除模型族的活跃段不入主标定池
            if excl_set and any(fn in excl_set for fn in seg["fam_counts"]):
                excluded_segments += 1
                excluded_active_sec += active_sec
                excluded_steps += seg["llm_steps"]
                return

            result.streaming_tps_samples.extend(seg["tps_vals"])
            result.ttft_sec_samples.extend(seg["ttft_vals"])
            result.steps_or_events_count += seg["llm_steps"]
            sess_valid = True
            result.segments.append(seg_obj)

        for ts, tname, g in matched_events:
            if tname in ("USER_INPUT", "SYSTEM_MESSAGE"):
                flush_seg(cur_seg)
                cur_seg = None
                continue
            if tname == "PLANNER_RESPONSE" and g is not None:
                step_end = ts + (g["ttft_sec"] or 0.0) + (g["streaming_sec"] or 0.0)
            else:
                step_end = ts

            if cur_seg is not None and (ts - cur_seg["end"]) > idle_gap_sec:
                flush_seg(cur_seg)
                cur_seg = None

            if cur_seg is None:
                cur_seg = {
                    "start": ts,
                    "end": step_end,
                    "model_sec": 0.0,
                    "stream_sec": 0.0,
                    "in_tok": 0,
                    "cached_tok": 0,
                    "out_tok": 0,
                    "think_tok": 0,
                    "llm_steps": 0,
                    "tool_steps": 0,
                    "tps_vals": [],
                    "ttft_vals": [],
                    "fam_tps_vals": [],
                    "fam_ttft_vals": [],
                    "fam_counts": Counter(),
                    "fam_out_sums": Counter(),
                    "fam_stream_sums": defaultdict(float),
                }
            elif step_end > cur_seg["end"]:
                cur_seg["end"] = step_end

            if tname == "PLANNER_RESPONSE":
                if g is not None:
                    cur_seg["in_tok"] += g["total_in"]
                    cur_seg["cached_tok"] += g["cached_in"]
                    cur_seg["out_tok"] += g["output_tokens"]
                    cur_seg["think_tok"] += g["thinking_tokens"]
                    cur_seg["llm_steps"] += 1
                    cur_seg["model_sec"] += (g["ttft_sec"] or 0.0) + (g["streaming_sec"] or 0.0)
                    s_sec = g["streaming_sec"] or 0.0
                    cur_seg["stream_sec"] += s_sec
                    fn = _model_family(g["model_label"])
                    cur_seg["fam_counts"][fn] += 1
                    cur_seg["fam_out_sums"][fn] += g["output_tokens"]
                    cur_seg["fam_stream_sums"][fn] += s_sec
                    if not g["has_retry_error"]:
                        if g["ttft_sec"] is not None and g["ttft_sec"] > 0.0:
                            cur_seg["ttft_vals"].append(g["ttft_sec"])
                            cur_seg["fam_ttft_vals"].append((fn, g["ttft_sec"]))
                        if g["clean_tps"] is not None:
                            cur_seg["tps_vals"].append(g["clean_tps"])
                            cur_seg["fam_tps_vals"].append((fn, g["clean_tps"]))
                else:
                    step_day = datetime.datetime.fromtimestamp(ts).strftime("%Y-%m-%d")
                    if step_day >= cutoff_date_str:
                        result.rejected_or_deduped_count += 1
            elif tname == "GENERIC":
                cur_seg["tool_steps"] += 1

        flush_seg(cur_seg)
        if sess_valid:
            result.sessions_count += 1

    fam_summary: Dict[str, Dict[str, Any]] = {}
    for fn in ("carbon", "neon", "hydrogen", "other"):
        if fam_steps[fn] > 0:
            v_bar_fn = (
                round(fam_out_sum[fn] / fam_stream_sum[fn], 2)
                if fam_stream_sum[fn] > 0.0
                else None
            )
            fam_summary[fn] = {
                "steps": int(fam_steps[fn]),
                "weighted_streaming_tps": v_bar_fn,
                "median_streaming_tps": round_opt(median_or_none(fam_tps[fn]), 2),
                "tps_samples": len(fam_tps[fn]),
                "median_ttft_sec": round_opt(median_or_none(fam_ttft[fn]), 2),
            }

    cohort_sensitivity: Dict[str, Dict[str, Any]] = {}
    all_models_sum = _summarize_agy_cohort(
        all_window_segs, all_window_tps, all_window_ttft, holdout_ratio
    )
    if all_models_sum is not None:
        cohort_sensitivity["all_models"] = all_models_sum
    if excl_set:
        inc_sum = _summarize_agy_cohort(
            result.segments,
            result.streaming_tps_samples,
            result.ttft_sec_samples,
            holdout_ratio,
        )
        if inc_sum is not None:
            cohort_sensitivity["included_active"] = inc_sum
    for fn in ("carbon", "neon", "hydrogen", "other"):
        if pure_fam_segs.get(fn):
            fn_sum = _summarize_agy_cohort(
                pure_fam_segs[fn],
                pure_fam_tps[fn],
                pure_fam_ttft[fn],
                holdout_ratio,
            )
            if fn_sum is not None:
                cohort_sensitivity[f"pure:{fn}"] = fn_sum

    result.extra_stats = {
        "total_gm_nonzero_scanned": total_gm_nonzero,
        "output_vs_think_plus_reply": dict(rel_counter),
        "gm_matched_steps": gm_matched_total,
        "gm_unmatched_steps": gm_unmatched_total,
        "retry_error_rows": retry_error_rows,
        "unclassified_segments": unclassified_count,
        "excluded_families": sorted(excl_set),
        "excluded_segments": excluded_segments,
        "excluded_active_hours": round(excluded_active_sec / 3600.0, 2),
        "excluded_steps": excluded_steps,
        "mixed_family_segments": mixed_family_segments,
        "model_families": fam_summary,
        "cohort_sensitivity": cohort_sensitivity,
    }
    return result


# ==============================================================================
# 源 B：Codex 本机 sessions 流式只读抽取与防重放增量核验
# ==============================================================================


def _extract_codex_ts_prefix(head: bytes) -> Optional[float]:
    m = _RE_CODEX_TS.search(head[:96])
    if not m:
        return None
    return parse_iso_utc_ts(m.group(1).decode("ascii", errors="ignore"))


def _iter_codex_stream_lines(
    file_path: Path,
    head_limit: int = 384,
    full_limit: int = 131072,
    read_chunk: int = 256 * 1024,
):
    """
    低内存顺序流式逐行读取 Codex JSONL 文件：
      - 任何单行（无论 1 KiB、100 KiB 还是 50 MiB）均完整保留行首前 head_limit 字节，绝不丢行头；
      - 仅对行首前 256 字节含 token_count / session_meta 的行按需拼装完整 JSON 行（受 full_limit 封顶）；
      - 对超大 function_call / function_call_output / 图片行，只留行首 384 字节并以 256 KiB 块跳过剩余字节至 '\\n'。
    """
    with open(file_path, "rb", buffering=read_chunk) as f:
        while True:
            first = f.readline(4096)
            if not first:
                break
            if first.endswith(b"\n"):
                yield first[:head_limit], first
                continue
            head = first[:head_limit]
            h256 = head[:256]
            need_full = (b'"token_count"' in h256) or (b'"session_meta"' in h256)
            if need_full:
                parts = [first]
                total = len(first)
                too_large = False
                while True:
                    rest = f.readline(read_chunk)
                    if not rest:
                        break
                    if not too_large:
                        if total + len(rest) <= full_limit:
                            parts.append(rest)
                            total += len(rest)
                        else:
                            too_large = True
                            parts.clear()
                    if rest.endswith(b"\n"):
                        break
                yield head, (b"".join(parts) if not too_large else None)
            else:
                while True:
                    rest = f.readline(read_chunk)
                    if not rest or rest.endswith(b"\n"):
                        break
                yield head, None


def parse_codex_session_stream(
    file_path: Path,
    anon_sid: str,
    cutoff_date_str: str,
    idle_gap_sec: float,
) -> Tuple[List[ActiveSegment], Dict[str, int]]:
    """
    流式逐行只读单个 Codex JSONL 文件，严控内存并物理隔绝正文。

    硬防重与零误触发逻辑：
      - 每行保留行首 384 字节，事件类型严格限定在行首前 256 字节的 payload.type 内匹配，
        彻底杜绝正文内嵌字符串触发假 tool_end/假时间戳，且绝不丢失超 64 KiB / 超 4 MiB 长行行头；
      - 跟踪相邻 `token_count` 事件的 `total_token_usage` 累计差值 `(di, dc, do, dr, da)`；
      - 当 `da == 0 and di == 0 and do == 0` 且 `last_token_usage.total_tokens > 0` 时，
        精准判定为重放重复行并剔除计数（`replay_deduped += 1`），绝不双算；
      - 当累计值出现负跳变（如会话重置/损坏）时隔离丢弃异常跳变并重置基线；
      - `input_tokens` 已含 `cached_input_tokens`，`output_tokens` 已含 `reasoning_output_tokens`，
        `total_tokens == input_tokens + output_tokens`，绝不重复叠加子项。
    """
    stats = {
        "valid_tc_events": 0,
        "replay_deduped": 0,
        "replay_last_zero": 0,
        "neg_delta_skipped": 0,
        "rejected_segments": 0,
        "unclassified_segments": 0,
        "invariant_cached_gt_in": 0,
        "invariant_rsn_gt_out": 0,
        "invariant_all_neq_inout": 0,
        "delta_eq_last": 0,
        "delta_neq_last": 0,
    }

    events: List[Tuple[float, str, Optional[Tuple[int, int, int, int]]]] = []
    prev_tot: Optional[Tuple[int, int, int, int, int]] = None

    try:
        for head, full_line in _iter_codex_stream_lines(file_path):
            h256 = head[:256]
            m_pt = _RE_CODEX_PAYLOAD_TYPE.search(h256)
            if not m_pt:
                continue
            ptype = m_pt.group(1)

            kind = _CODEX_HEAD_EVENT_MAP.get(ptype)
            if kind is not None:
                ts = _extract_codex_ts_prefix(head)
                if ts is not None:
                    events.append((ts, kind, None))
                continue

            if ptype != b"token_count" or full_line is None:
                continue

            try:
                obj = json.loads(full_line)
            except Exception:
                continue
            pl = obj.get("payload")
            if not isinstance(pl, dict) or pl.get("type") != "token_count":
                continue
            info = pl.get("info")
            if not isinstance(info, dict):
                continue
            tot = info.get("total_token_usage")
            lst = info.get("last_token_usage")
            if not isinstance(tot, dict):
                continue

            ti = int(tot.get("input_tokens") or 0)
            tc = int(tot.get("cached_input_tokens") or 0)
            to = int(tot.get("output_tokens") or 0)
            tr = int(tot.get("reasoning_output_tokens") or 0)
            ta = int(tot.get("total_tokens") or 0)

            if tc > ti:
                stats["invariant_cached_gt_in"] += 1
            if tr > to:
                stats["invariant_rsn_gt_out"] += 1
            if ta != ti + to:
                stats["invariant_all_neq_inout"] += 1

            if isinstance(lst, dict):
                li = int(lst.get("input_tokens") or 0)
                lc = int(lst.get("cached_input_tokens") or 0)
                lo = int(lst.get("output_tokens") or 0)
                lr = int(lst.get("reasoning_output_tokens") or 0)
                la = int(lst.get("total_tokens") or 0)
            else:
                li = lc = lo = lr = la = 0

            if prev_tot is not None:
                di = ti - prev_tot[0]
                dc = tc - prev_tot[1]
                do = to - prev_tot[2]
                dr = tr - prev_tot[3]
                da = ta - prev_tot[4]
                if da == 0 and di == 0 and do == 0:
                    if la > 0:
                        stats["replay_deduped"] += 1
                    else:
                        stats["replay_last_zero"] += 1
                    continue
                if da < 0 or di < 0 or do < 0:
                    stats["neg_delta_skipped"] += 1
                    prev_tot = (ti, tc, to, tr, ta)
                    continue
                if la > 0:
                    if da == la and di == li and do == lo:
                        stats["delta_eq_last"] += 1
                    else:
                        stats["delta_neq_last"] += 1
            else:
                if ta == 0 and ti == 0 and to == 0:
                    prev_tot = (ti, tc, to, tr, ta)
                    continue
                if la > 0 and ta > la:
                    # 续接会话首行：采用 last_token_usage 增量避免把前置历史全量计入本步
                    di, dc, do, dr = li, lc, lo, lr
                else:
                    di, dc, do, dr = ti, tc, to, tr

            prev_tot = (ti, tc, to, tr, ta)
            ts = parse_iso_utc_ts(str(obj.get("timestamp", "")))
            if ts is None:
                continue
            # 子项安全钳制，绝不超过父项，绝不重复加总
            dc_clamped = max(0, min(dc, di))
            dr_clamped = max(0, min(dr, do))
            events.append((ts, "tc", (di, dc_clamped, do, dr_clamped)))
    except OSError:
        return [], stats

    if not events:
        return [], stats

    # 同时间戳维持稳定排序：start < tc < tool_start < tool_end < end
    kind_order = {"start": 0, "tc": 1, "tool_start": 2, "tool_end": 3, "end": 4}
    events.sort(key=lambda x: (x[0], kind_order.get(x[1], 5)))

    segments: List[ActiveSegment] = []
    cur: Optional[Dict[str, Any]] = None

    def flush_cur(seg: Optional[Dict[str, Any]]) -> None:
        if seg is None:
            return
        if seg["tc_cnt"] <= 0 or seg["out_tok"] <= 0:
            if seg["tc_cnt"] > 0:
                stats["rejected_segments"] += 1
            return
        day = datetime.datetime.fromtimestamp(seg["start"]).strftime("%Y-%m-%d")
        if day < cutoff_date_str:
            return
        active_sec = seg["end"] - seg["start"]
        if active_sec <= 0.5:
            stats["rejected_segments"] += 1
            return
        tool_wait = min(active_sec, seg["tool_wait"])
        stratum = classify_codex_segment(
            seg["tc_cnt"], seg["tool_cnt"], active_sec, tool_wait
        )
        if stratum == "unclassified":
            stats["unclassified_segments"] += 1
            return
        stats["valid_tc_events"] += seg["tc_cnt"]
        segments.append(
            ActiveSegment(
                source="codex",
                session_key=anon_sid,
                day=day,
                active_sec=active_sec,
                input_tokens=seg["in_tok"],
                cached_input_tokens=seg["cached_tok"],
                output_tokens=seg["out_tok"],
                reasoning_tokens=seg["rsn_tok"],
                llm_steps=seg["tc_cnt"],
                tool_steps=seg["tool_cnt"],
                model_sec=None,
                streaming_sec=None,
                tool_wait_sec=tool_wait,
                stratum=stratum,
            )
        )

    for ts, kind, val in events:
        if kind == "start":
            flush_cur(cur)
            cur = {
                "start": ts,
                "end": ts,
                "in_tok": 0,
                "cached_tok": 0,
                "out_tok": 0,
                "rsn_tok": 0,
                "tc_cnt": 0,
                "tool_cnt": 0,
                "inflight": 0,
                "t_open": None,
                "tool_wait": 0.0,
            }
            continue

        if cur is not None and (ts - cur["end"]) > idle_gap_sec:
            flush_cur(cur)
            cur = None

        if cur is None:
            if kind in ("end", "tool_end"):
                continue
            cur = {
                "start": ts,
                "end": ts,
                "in_tok": 0,
                "cached_tok": 0,
                "out_tok": 0,
                "rsn_tok": 0,
                "tc_cnt": 0,
                "tool_cnt": 0,
                "inflight": 0,
                "t_open": None,
                "tool_wait": 0.0,
            }
        elif ts > cur["end"]:
            cur["end"] = ts

        if kind == "tc" and val is not None:
            cur["in_tok"] += val[0]
            cur["cached_tok"] += val[1]
            cur["out_tok"] += val[2]
            cur["rsn_tok"] += val[3]
            cur["tc_cnt"] += 1
        elif kind == "tool_start":
            cur["tool_cnt"] += 1
            if cur["inflight"] == 0:
                cur["t_open"] = ts
            cur["inflight"] += 1
        elif kind == "tool_end":
            if cur["inflight"] > 0:
                cur["inflight"] -= 1
                if cur["inflight"] == 0 and cur["t_open"] is not None:
                    cur["tool_wait"] += max(0.0, ts - cur["t_open"])
                    cur["t_open"] = None
        elif kind == "end":
            flush_cur(cur)
            cur = None

    flush_cur(cur)
    return segments, stats


def extract_codex_source(
    sessions_dir: Path,
    days: int,
    idle_gap_sec: float,
    reference_date: Optional[datetime.date] = None,
) -> SourceExtraction:
    result = SourceExtraction(source="codex")
    if not sessions_dir.is_dir():
        return result

    ref_date = reference_date or datetime.date.today()
    cutoff_date = ref_date - datetime.timedelta(days=days)
    cutoff_date_str = cutoff_date.isoformat()

    raw_files: List[Tuple[Path, int]] = []
    for root, dirs, files in os.walk(sessions_dir):
        dirs[:] = [d for d in dirs if d.lower() not in _WIN_RESERVED_NAMES]
        rel = Path(root).relative_to(sessions_dir)
        parts = rel.parts
        dir_date: Optional[datetime.date] = None
        if len(parts) == 3 and all(x.isdigit() for x in parts):
            try:
                dir_date = datetime.date(int(parts[0]), int(parts[1]), int(parts[2]))
            except ValueError:
                dir_date = None
        # 若目录明确为 YYYY/MM/DD 且早于窗口 2 天以上则直接跳过，大幅降低 IO
        if dir_date is not None and dir_date < (cutoff_date - datetime.timedelta(days=2)):
            continue
        for fname in files:
            if not fname.endswith(".jsonl"):
                continue
            if fname.split(".")[0].lower() in _WIN_RESERVED_NAMES:
                continue
            fp = Path(root) / fname
            try:
                sz = fp.stat().st_size
            except OSError:
                continue
            if sz > 0:
                raw_files.append((fp, sz))

    # 按 session_meta.payload.id 去重副本文件（同一 session_id 保留文件更完整的单份）
    sid_best: Dict[str, Tuple[Path, int, str]] = {}
    no_sid: List[Tuple[Path, int, str]] = []
    for fp, sz in raw_files:
        sid: Optional[str] = None
        src_kind = "unknown"
        try:
            for idx_line, (head, full_line) in enumerate(_iter_codex_stream_lines(fp)):
                if idx_line >= 15:
                    break
                if b'"session_meta"' in head[:256] and full_line is not None:
                    obj = json.loads(full_line)
                    pl = obj.get("payload") or {}
                    if isinstance(pl, dict):
                        raw_id = pl.get("id")
                        if isinstance(raw_id, str) and raw_id.strip():
                            sid = raw_id.strip()
                        src = pl.get("source")
                        if isinstance(src, dict):
                            src_kind = next(iter(src.keys()), "dict")
                        elif src is not None:
                            src_kind = str(src)
                    break
        except Exception:
            pass
        if sid is not None:
            if sid not in sid_best or sz > sid_best[sid][1]:
                sid_best[sid] = (fp, sz, src_kind)
        else:
            no_sid.append((fp, sz, src_kind))

    dedup_files = sorted(
        list(sid_best.values()) + no_sid, key=lambda item: item[0].as_posix()
    )
    dup_files_dropped = len(raw_files) - len(dedup_files)

    agg_stats: Counter = Counter()
    by_src_kind: Dict[str, List[ActiveSegment]] = defaultdict(list)

    for idx, (fp, _sz, src_kind) in enumerate(dedup_files):
        anon_sid = f"codex_s{idx:05d}"
        segs, st = parse_codex_session_stream(fp, anon_sid, cutoff_date_str, idle_gap_sec)
        for k, v in st.items():
            agg_stats[k] += v
        if segs:
            result.sessions_count += 1
            result.segments.extend(segs)
            by_src_kind[src_kind].extend(segs)

    result.steps_or_events_count = int(agg_stats["valid_tc_events"])
    result.rejected_or_deduped_count = int(agg_stats["replay_deduped"])

    src_breakdown: Dict[str, Dict[str, Any]] = {}
    for sk, s_list in sorted(by_src_kind.items()):
        act = sum(s.active_sec for s in s_list)
        out = sum(s.output_tokens for s in s_list)
        inp = sum(s.input_tokens for s in s_list)
        cac = sum(s.cached_input_tokens for s in s_list)
        rsn = sum(s.reasoning_tokens for s in s_list)
        if act > 0 and out > 0 and inp > 0:
            src_breakdown[sk] = {
                "n_segments": len(s_list),
                "active_hours": round(act / 3600.0, 2),
                "q_output_per_active_sec": round(out / act, 3),
                "r_input_per_output": round(inp / out, 2),
                "cached_share_of_input": round(cac / inp, 4),
                "reasoning_share_of_output": round(rsn / out, 4),
            }

    result.extra_stats = {
        "files_discovered": len(raw_files),
        "duplicate_session_files_dropped": dup_files_dropped,
        "replay_deduped_rows": int(agg_stats["replay_deduped"]),
        "replay_last_zero_rows": int(agg_stats["replay_last_zero"]),
        "neg_delta_skipped": int(agg_stats["neg_delta_skipped"]),
        "rejected_segments": int(agg_stats["rejected_segments"]),
        "unclassified_segments": int(agg_stats["unclassified_segments"]),
        "invariant_cached_gt_in": int(agg_stats["invariant_cached_gt_in"]),
        "invariant_rsn_gt_out": int(agg_stats["invariant_rsn_gt_out"]),
        "invariant_all_neq_inout": int(agg_stats["invariant_all_neq_inout"]),
        "delta_eq_last_count": int(agg_stats["delta_eq_last"]),
        "delta_neq_last_count": int(agg_stats["delta_neq_last"]),
        "source_kind_breakdown": src_breakdown,
    }
    return result


# ==============================================================================
# 统计计算、严格按日期留出盲验与配对簇 Bootstrap
# ==============================================================================


def split_by_date_strict(
    segments: Sequence[ActiveSegment],
    holdout_ratio: float = DEFAULT_HOLDOUT_RATIO,
) -> Tuple[List[ActiveSegment], List[ActiveSegment], Optional[str], int]:
    """
    严格按日期切分标定集（前 ~70% 日期）与留出盲验集（后 ~30% 日期）。
    双重零泄露保障：
      1. max(train_days) < min(holdout_days)（同一天绝不跨集）；
      2. 若跨午夜长会话同时出现在训练日与留出日，其留出侧段被排除出盲验计分
         （train_sessions ∩ holdout_sessions == ∅，同一会话绝不跨集）。
    """
    if not segments:
        return [], [], None, 0
    days_sorted = sorted(set(s.day for s in segments))
    if len(days_sorted) < 2:
        return list(segments), [], None, 0

    train_day_count = max(1, min(len(days_sorted) - 1, int(round(len(days_sorted) * (1.0 - holdout_ratio)))))
    split_date = days_sorted[train_day_count]

    train_segs = [s for s in segments if s.day < split_date]
    train_sids = set(s.session_key for s in train_segs)

    holdout_segs: List[ActiveSegment] = []
    cross_session_excluded = 0
    for s in segments:
        if s.day >= split_date:
            if s.session_key in train_sids:
                cross_session_excluded += 1
            else:
                holdout_segs.append(s)
    return train_segs, holdout_segs, split_date, cross_session_excluded


def paired_cluster_bootstrap(
    segments: Sequence[ActiveSegment],
    iters: int = DEFAULT_BOOTSTRAP_ITERS,
    seed: int = DEFAULT_SEED,
) -> Dict[str, Optional[List[float]]]:
    """
    整会话配对簇 Bootstrap（默认 200 次）：
    将同一会话（session_key）下所有活跃段作为整体簇进行有放回重采样，
    在每次重采样上联合重算总量比 q = ΣO / Σt、r = ΣI / ΣO 及总吞吐速率 (Σ(O+I))/Σt，
    返回 p10 / p90 与总吞吐 p10 / p50 / p90 稳健区间。
    """
    clusters_map: Dict[str, Tuple[float, int, int]] = {}
    for s in segments:
        prev = clusters_map.get(s.session_key)
        if prev is None:
            clusters_map[s.session_key] = (s.active_sec, s.output_tokens, s.input_tokens)
        else:
            clusters_map[s.session_key] = (
                prev[0] + s.active_sec,
                prev[1] + s.output_tokens,
                prev[2] + s.input_tokens,
            )
    clusters = [clusters_map[k] for k in sorted(clusters_map.keys())]
    n_clusters = len(clusters)
    if n_clusters < 2 or iters <= 0:
        return {
            "q_p10_p90": None,
            "r_p10_p90": None,
            "total_rate_p10_p50_p90": None,
        }

    rng = random.Random(seed)
    q_samples: List[float] = []
    r_samples: List[float] = []
    tot_rate_samples: List[float] = []

    for _ in range(iters):
        act_sum = 0.0
        out_sum = 0
        in_sum = 0
        for _j in range(n_clusters):
            c_act, c_out, c_in = clusters[rng.randrange(n_clusters)]
            act_sum += c_act
            out_sum += c_out
            in_sum += c_in
        if act_sum > 0.0 and out_sum > 0:
            q_val = out_sum / act_sum
            r_val = in_sum / out_sum
            tot_rate_val = (out_sum + in_sum) / act_sum
            if math.isfinite(q_val) and math.isfinite(r_val) and math.isfinite(tot_rate_val):
                q_samples.append(q_val)
                r_samples.append(r_val)
                tot_rate_samples.append(tot_rate_val)

    if len(q_samples) < 5:
        return {
            "q_p10_p90": None,
            "r_p10_p90": None,
            "total_rate_p10_p50_p90": None,
        }

    q_samples.sort()
    r_samples.sort()
    tot_rate_samples.sort()
    qp10 = round(quantile_sorted(q_samples, 0.10) or 0.0, 4)
    qp90 = round(quantile_sorted(q_samples, 0.90) or 0.0, 4)
    rp10 = round(quantile_sorted(r_samples, 0.10) or 0.0, 4)
    rp90 = round(quantile_sorted(r_samples, 0.90) or 0.0, 4)
    tp10 = round(quantile_sorted(tot_rate_samples, 0.10) or 0.0, 4)
    tp50 = round(quantile_sorted(tot_rate_samples, 0.50) or 0.0, 4)
    tp90 = round(quantile_sorted(tot_rate_samples, 0.90) or 0.0, 4)
    return {
        "q_p10_p90": [qp10, qp90],
        "r_p10_p90": [rp10, rp90],
        "total_rate_p10_p50_p90": [tp10, tp50, tp90],
    }


def compute_stratum_metrics(
    all_segs: Sequence[ActiveSegment],
    train_segs: Sequence[ActiveSegment],
    holdout_segs: Sequence[ActiveSegment],
    has_streaming_duty: bool,
    bootstrap_iters: int = DEFAULT_BOOTSTRAP_ITERS,
    seed: int = DEFAULT_SEED,
) -> Tuple[Optional[Dict[str, Any]], Dict[str, Any]]:
    """
    按总量比计算单层标定参数（严格拒绝零分母、绝不产出 NaN/Infinity）。
    返回：(严格对齐 cal_v1 契约的 14 键对象或 None, 仅供报告使用的精简诊断字典)。
    """
    if not all_segs:
        return None, {}

    active_sec_sum = sum(s.active_sec for s in all_segs)
    out_sum = sum(s.output_tokens for s in all_segs)
    in_sum = sum(s.input_tokens for s in all_segs)
    cached_sum = sum(s.cached_input_tokens for s in all_segs)
    reasoning_sum = sum(s.reasoning_tokens for s in all_segs)

    # 零分母硬拦截：active_sec_sum <= 0 或 out_sum <= 0 一律拒算
    if active_sec_sum <= 0.0 or out_sum <= 0:
        return None, {}

    q = out_sum / active_sec_sum
    r = in_sum / out_sum
    cached_share = (cached_sum / in_sum) if in_sum > 0 else 0.0
    reasoning_share = reasoning_sum / out_sum
    if not all(math.isfinite(x) for x in (q, r, cached_share, reasoning_share)):
        return None, {}

    # effective_duty_alpha 与流式时间加权均速 v_bar = ΣO / Σt_stream（满足 q = alpha * v_bar）
    effective_duty_alpha: Optional[float] = None
    weighted_streaming_tps: Optional[float] = None
    if has_streaming_duty:
        stream_sum = sum(s.streaming_sec for s in all_segs if s.streaming_sec is not None)
        if stream_sum > 0.0:
            raw_alpha = stream_sum / active_sec_sum
            effective_duty_alpha = round(max(1e-6, min(1.0, raw_alpha)), 4)
            raw_v_bar = out_sum / stream_sum
            if math.isfinite(raw_v_bar) and raw_v_bar > 0.0:
                weighted_streaming_tps = round(raw_v_bar, 4)

    # 留出集盲验（按训练集估计量预测留出集，按日汇总算 WAPE，按总和算 Σ估计/Σ真实）
    holdout_n = len(holdout_segs)
    holdout_out_ratio: Optional[float] = None
    holdout_out_wape: Optional[float] = None
    holdout_in_ratio: Optional[float] = None
    holdout_in_wape: Optional[float] = None
    daily_holdout_within_2x: Optional[float] = None

    if train_segs and holdout_segs:
        tr_act = sum(s.active_sec for s in train_segs)
        tr_out = sum(s.output_tokens for s in train_segs)
        tr_in = sum(s.input_tokens for s in train_segs)
        te_out = sum(s.output_tokens for s in holdout_segs)
        te_in = sum(s.input_tokens for s in holdout_segs)
        if tr_act > 0.0 and tr_out > 0 and te_out > 0:
            q_tr = tr_out / tr_act
            r_tr = tr_in / tr_out
            est_te_out = sum(s.active_sec for s in holdout_segs) * q_tr
            est_te_in = est_te_out * r_tr
            holdout_out_ratio = round(est_te_out / te_out, 4)
            if te_in > 0:
                holdout_in_ratio = round(est_te_in / te_in, 4)

            by_day: Dict[str, List[ActiveSegment]] = defaultdict(list)
            for s in holdout_segs:
                by_day[s.day].append(s)
            day_out_abs = 0.0
            day_in_abs = 0.0
            day_total_ok_2x = 0
            day_total_valid = 0
            for _d, ds in by_day.items():
                d_act = sum(x.active_sec for x in ds)
                d_out_true = sum(x.output_tokens for x in ds)
                d_in_true = sum(x.input_tokens for x in ds)
                d_out_est = d_act * q_tr
                d_in_est = d_out_est * r_tr
                day_out_abs += abs(d_out_est - d_out_true)
                day_in_abs += abs(d_in_est - d_in_true)
                d_tot_true = d_out_true + d_in_true
                d_tot_est = d_out_est + d_in_est
                if d_tot_true > 0:
                    day_total_valid += 1
                    ratio = d_tot_est / d_tot_true
                    if 0.5 <= ratio <= 2.0:
                        day_total_ok_2x += 1
            holdout_out_wape = round(day_out_abs / te_out, 4)
            if te_in > 0:
                holdout_in_wape = round(day_in_abs / te_in, 4)
            if day_total_valid > 0:
                daily_holdout_within_2x = round(day_total_ok_2x / day_total_valid, 4)

    boot = paired_cluster_bootstrap(all_segs, iters=bootstrap_iters, seed=seed)

    # 严格对齐 cal_v1 第四节第 2 项 14 个精确键名
    cal_obj: Dict[str, Any] = {
        "n_segments": len(all_segs),
        "active_sec_sum": round(active_sec_sum, 2),
        "q_output_per_active_sec": round(q, 4),
        "r_input_per_output": round(r, 4),
        "cached_share_of_input": round(cached_share, 4),
        "reasoning_share_of_output": round(reasoning_share, 4),
        "effective_duty_alpha": effective_duty_alpha,
        "holdout_n_segments": holdout_n,
        "holdout_output_ratio": holdout_out_ratio,
        "holdout_output_wape": holdout_out_wape,
        "holdout_input_ratio": holdout_in_ratio,
        "holdout_input_wape": holdout_in_wape,
        "bootstrap_q_p10_p90": boot["q_p10_p90"],
        "bootstrap_r_p10_p90": boot["r_p10_p90"],
    }
    diag: Dict[str, Any] = {
        "weighted_streaming_tps": weighted_streaming_tps,
        "total_rate_p10_p50_p90": boot["total_rate_p10_p50_p90"],
        "daily_holdout_within_2x": daily_holdout_within_2x,
    }
    return cal_obj, diag


_CAL_V1_STRATUM_KEYS = frozenset(
    {
        "n_segments",
        "active_sec_sum",
        "q_output_per_active_sec",
        "r_input_per_output",
        "cached_share_of_input",
        "reasoning_share_of_output",
        "effective_duty_alpha",
        "holdout_n_segments",
        "holdout_output_ratio",
        "holdout_output_wape",
        "holdout_input_ratio",
        "holdout_input_wape",
        "bootstrap_q_p10_p90",
        "bootstrap_r_p10_p90",
    }
)
_MAX_CAL_V1_BYTES = 64 * 1024


def _is_int_not_bool(val: Any) -> bool:
    return isinstance(val, int) and not isinstance(val, bool)


def _is_finite_num(val: Any) -> bool:
    return (
        isinstance(val, (int, float))
        and not isinstance(val, bool)
        and math.isfinite(float(val))
    )


def validate_cal_v1_profile(profile: Dict[str, Any]) -> None:
    """
    严格校验 cal_v1 JSON 与 Rust core/src/sampling/calibration/profile.rs 及
    calibration.rs 的全部字段、类型、单调约束与 64 KiB 上限 100% 兼容。
    不通过时抛出 ValueError。
    """
    if profile.get("schema_version") != SCHEMA_VERSION:
        raise ValueError(f"invalid schema_version: {profile.get('schema_version')!r}")

    gen_at = profile.get("generated_at")
    if not _is_int_not_bool(gen_at) or gen_at <= 0:
        raise ValueError(f"invalid generated_at: {gen_at!r}")
    try:
        datetime.datetime.fromtimestamp(gen_at / 1000.0, tz=datetime.timezone.utc)
    except (OSError, OverflowError, ValueError) as exc:
        raise ValueError(f"generated_at out of range: {gen_at!r}") from exc

    dr = profile.get("date_range")
    if not isinstance(dr, dict):
        raise ValueError("date_range must be an object")
    d_from_raw, d_to_raw = dr.get("from"), dr.get("to")
    if not isinstance(d_from_raw, str) or not isinstance(d_to_raw, str):
        raise ValueError(f"date_range fields must be YYYY-MM-DD strings: {dr!r}")
    try:
        d_from = datetime.date.fromisoformat(d_from_raw)
        d_to = datetime.date.fromisoformat(d_to_raw)
    except ValueError as exc:
        raise ValueError(f"invalid ISO date in date_range: {dr!r}") from exc
    if d_from > d_to:
        raise ValueError(f"date_range.from > date_range.to: {dr!r}")

    idle_gap = profile.get("idle_gap_sec")
    if not _is_int_not_bool(idle_gap) or idle_gap <= 0:
        raise ValueError(f"invalid idle_gap_sec: {idle_gap!r}")

    sources = profile.get("sources")
    if not isinstance(sources, dict):
        raise ValueError("sources must be an object")
    for src_k in ("agy", "codex"):
        sc = sources.get(src_k)
        if not isinstance(sc, dict):
            raise ValueError(f"sources.{src_k} missing")
        for cnt_k in ("sessions", "segments"):
            if not _is_int_not_bool(sc.get(cnt_k)) or sc[cnt_k] < 0:
                raise ValueError(f"sources.{src_k}.{cnt_k} invalid: {sc.get(cnt_k)!r}")

    defaults = profile.get("provider_defaults")
    if not isinstance(defaults, dict):
        raise ValueError("provider_defaults missing")
    strata = profile.get("strata")
    if not isinstance(strata, dict):
        raise ValueError("strata missing")

    for src_k in ("codex", "agy"):
        src_st = strata.get(src_k)
        if not isinstance(src_st, dict):
            raise ValueError(f"strata.{src_k} missing")
        for st_name in STRATUM_NAMES:
            obj = src_st.get(st_name)
            if obj is None:
                continue
            if not isinstance(obj, dict) or set(obj.keys()) != _CAL_V1_STRATUM_KEYS:
                raise ValueError(f"strata.{src_k}.{st_name} keys mismatch")
            if not _is_int_not_bool(obj["n_segments"]) or obj["n_segments"] <= 0:
                raise ValueError(f"strata.{src_k}.{st_name}.n_segments invalid")
            if not _is_finite_num(obj["active_sec_sum"]) or float(obj["active_sec_sum"]) <= 0.0:
                raise ValueError(f"strata.{src_k}.{st_name}.active_sec_sum invalid")
            if not _is_finite_num(obj["q_output_per_active_sec"]) or float(obj["q_output_per_active_sec"]) <= 0.0:
                raise ValueError(f"strata.{src_k}.{st_name}.q_output_per_active_sec invalid")
            if not _is_finite_num(obj["r_input_per_output"]) or float(obj["r_input_per_output"]) < 0.0:
                raise ValueError(f"strata.{src_k}.{st_name}.r_input_per_output invalid")
            for sh_k in ("cached_share_of_input", "reasoning_share_of_output"):
                if not _is_finite_num(obj[sh_k]) or not (0.0 <= float(obj[sh_k]) <= 1.0):
                    raise ValueError(f"strata.{src_k}.{st_name}.{sh_k} out of [0,1]")
            alp = obj["effective_duty_alpha"]
            if alp is not None and (not _is_finite_num(alp) or not (0.0 < float(alp) <= 1.0)):
                raise ValueError(f"strata.{src_k}.{st_name}.effective_duty_alpha invalid: {alp!r}")
            if not _is_int_not_bool(obj["holdout_n_segments"]) or obj["holdout_n_segments"] < 0:
                raise ValueError(f"strata.{src_k}.{st_name}.holdout_n_segments invalid")
            for hk in (
                "holdout_output_ratio",
                "holdout_output_wape",
                "holdout_input_ratio",
                "holdout_input_wape",
            ):
                hv = obj[hk]
                if hv is not None and (not _is_finite_num(hv) or float(hv) < 0.0):
                    raise ValueError(f"strata.{src_k}.{st_name}.{hk} invalid: {hv!r}")
            for bk in ("bootstrap_q_p10_p90", "bootstrap_r_p10_p90"):
                bv = obj[bk]
                if bv is not None:
                    if (
                        not isinstance(bv, list)
                        or len(bv) != 2
                        or not _is_finite_num(bv[0])
                        or not _is_finite_num(bv[1])
                        or float(bv[0]) < 0.0
                        or float(bv[0]) > float(bv[1])
                    ):
                        raise ValueError(f"strata.{src_k}.{st_name}.{bk} invalid: {bv!r}")

    valid_cohorts = 0
    for prov_k in ("dot", "gemini_web"):
        pd = defaults.get(prov_k)
        if not isinstance(pd, dict):
            raise ValueError(f"provider_defaults.{prov_k} missing")
        src_k = pd.get("source")
        if src_k not in ("codex", "agy"):
            raise ValueError(f"provider_defaults.{prov_k}.source invalid: {src_k!r}")
        if pd.get("stratum") != "all_combined":
            raise ValueError(f"provider_defaults.{prov_k}.stratum must be all_combined")
        v_loc = pd.get("local_speed_baseline_tps")
        if v_loc is not None and (not _is_finite_num(v_loc) or float(v_loc) <= 0.0):
            raise ValueError(f"provider_defaults.{prov_k}.local_speed_baseline_tps invalid: {v_loc!r}")
        st_all = strata[src_k].get("all_combined")
        if st_all is not None:
            valid_cohorts += 1
            alp = st_all.get("effective_duty_alpha")
            if v_loc is not None and alp is not None:
                q_val = float(st_all["q_output_per_active_sec"])
                prod = float(alp) * float(v_loc)
                if q_val > 0.0 and abs(prod - q_val) / q_val > 0.01:
                    raise ValueError(
                        f"provider_defaults.{prov_k} speed identity mismatch: "
                        f"alpha({alp}) * v_bar({v_loc}) = {prod:.4f} != q({q_val})"
                    )
    if valid_cohorts == 0:
        raise ValueError("cal_v1 requires at least one valid provider all_combined stratum")

    encoded = json.dumps(profile, ensure_ascii=False, indent=2, allow_nan=False).encode("utf-8")
    if len(encoded) > _MAX_CAL_V1_BYTES:
        raise ValueError(f"serialized cal_v1 profile exceeds {_MAX_CAL_V1_BYTES} bytes: {len(encoded)}")


def build_calibration_profile(
    agy_ext: SourceExtraction,
    codex_ext: SourceExtraction,
    idle_gap_sec: int,
    bootstrap_iters: int = DEFAULT_BOOTSTRAP_ITERS,
    holdout_ratio: float = DEFAULT_HOLDOUT_RATIO,
    seed: int = DEFAULT_SEED,
) -> Tuple[Dict[str, Any], Dict[str, Any]]:
    """构造严格符合 cal_v1 契约的脱敏 JSON 以及供报告使用的完整诊断信息。"""
    all_days = sorted(
        set(s.day for s in agy_ext.segments) | set(s.day for s in codex_ext.segments)
    )
    if not all_days:
        raise ValueError(
            "无法生成合法的 cal_v1 标定文件：AGY 与 Codex 两源均无有效活跃工作段（拒绝写出非法空 date_range）。"
        )
    date_from = all_days[0]
    date_to = all_days[-1]

    agy_med_tps = round_opt(median_or_none(agy_ext.streaming_tps_samples), 2)
    agy_med_ttft = round_opt(median_or_none(agy_ext.ttft_sec_samples), 2)

    # provider_defaults.gemini_web.local_speed_baseline_tps 使用同源流式时间加权均速
    # v_bar = ΣO / Σt_stream，确保恒等式 q = alpha * v_bar 100% 数学自洽
    agy_out_sum = sum(s.output_tokens for s in agy_ext.segments)
    agy_stream_sum = sum(
        s.streaming_sec for s in agy_ext.segments if s.streaming_sec is not None
    )
    agy_weighted_v_stream: Optional[float] = None
    if agy_out_sum > 0 and agy_stream_sum > 0.0:
        raw_v = agy_out_sum / agy_stream_sum
        if math.isfinite(raw_v) and raw_v > 0.0:
            agy_weighted_v_stream = round(raw_v, 4)

    strata_cal: Dict[str, Dict[str, Optional[Dict[str, Any]]]] = {}
    strata_diag: Dict[str, Dict[str, Any]] = {}
    split_meta: Dict[str, Dict[str, Any]] = {}

    for src_name, ext, has_duty, src_seed in (
        ("codex", codex_ext, False, seed + 101),
        ("agy", agy_ext, True, seed + 202),
    ):
        tr_all, te_all, split_date, cross_excl = split_by_date_strict(
            ext.segments, holdout_ratio=holdout_ratio
        )
        post_split_total = len(te_all) + cross_excl
        cross_excl_ratio = (
            round(cross_excl / post_split_total, 4) if post_split_total > 0 else 0.0
        )
        split_meta[src_name] = {
            "total_days": len(set(s.day for s in ext.segments)),
            "train_days": len(set(s.day for s in tr_all)),
            "holdout_days": len(set(s.day for s in te_all)),
            "date_min": min((s.day for s in ext.segments), default=""),
            "date_max": max((s.day for s in ext.segments), default=""),
            "split_date": split_date,
            "train_segments": len(tr_all),
            "holdout_segments": len(te_all),
            "cross_session_excluded": cross_excl,
            "cross_session_excluded_ratio": cross_excl_ratio,
        }
        strata_cal[src_name] = {}
        strata_diag[src_name] = {}
        for idx, st_name in enumerate(STRATUM_NAMES):
            if st_name == "all_combined":
                s_all = ext.segments
                s_tr = tr_all
                s_te = te_all
            else:
                s_all = [s for s in ext.segments if s.stratum == st_name]
                s_tr = [s for s in tr_all if s.stratum == st_name]
                s_te = [s for s in te_all if s.stratum == st_name]
            cal_obj, diag_obj = compute_stratum_metrics(
                s_all,
                s_tr,
                s_te,
                has_streaming_duty=has_duty,
                bootstrap_iters=bootstrap_iters,
                seed=src_seed + idx * 17,
            )
            strata_cal[src_name][st_name] = cal_obj
            strata_diag[src_name][st_name] = diag_obj

    profile: Dict[str, Any] = {
        "schema_version": SCHEMA_VERSION,
        "generated_at": int(time.time() * 1000),
        "date_range": {"from": date_from, "to": date_to},
        "idle_gap_sec": int(idle_gap_sec),
        "sources": {
            "agy": {
                "sessions": int(agy_ext.sessions_count),
                "segments": len(agy_ext.segments),
                "steps": int(agy_ext.steps_or_events_count),
                "rejected_rows": int(agy_ext.rejected_or_deduped_count),
                "median_streaming_tps": agy_med_tps,
                "median_ttft_sec": agy_med_ttft,
            },
            "codex": {
                "sessions": int(codex_ext.sessions_count),
                "segments": len(codex_ext.segments),
                "events": int(codex_ext.steps_or_events_count),
                "deduped_replay_rows": int(codex_ext.rejected_or_deduped_count),
                "median_streaming_tps": None,
                "median_ttft_sec": None,
            },
        },
        "provider_defaults": {
            "dot": {
                "source": "codex",
                "stratum": "all_combined",
                "local_speed_baseline_tps": None,
            },
            "gemini_web": {
                "source": "agy",
                "stratum": "all_combined",
                "local_speed_baseline_tps": agy_weighted_v_stream,
            },
        },
        "strata": strata_cal,
        "disclaimer": DISCLAIMER_TEXT,
    }
    validate_cal_v1_profile(profile)
    diagnostics = {
        "split_meta": split_meta,
        "strata_diag": strata_diag,
        "agy_extra": agy_ext.extra_stats,
        "codex_extra": codex_ext.extra_stats,
    }
    return profile, diagnostics


# ==============================================================================
# SuperSwarm usage-records.jsonl 纯数字三情景对照试算（对齐 Rust calibration.rs）
# ==============================================================================

_USAGE_TERMINAL_STATUSES = frozenset({"completed", "failed", "cancelled", "expired"})
_USAGE_PROVIDERS = frozenset({"dot", "gemini_web"})


def summarize_usage_records(usage_path: Path) -> Optional[Dict[str, Any]]:
    """
    只读读取 usage-records.jsonl 的纯数值汇总，严格对齐 Rust core/src/sampling/calibration.rs：
      - 按 task_id 取最新 revision 去重；
      - 仅保留 purpose in (None, "business") 且终态 (completed|failed|cancelled|expired)；
      - 显式计数缺失或非法 active_agent_seconds，绝不静默当成 0.0。
    """
    if not usage_path.is_file():
        return None
    latest_by_task: Dict[str, Dict[str, Any]] = {}
    raw_lines = 0
    with open(usage_path, "r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            raw_lines += 1
            try:
                obj = json.loads(line)
            except Exception:
                continue
            tid = str(obj.get("task_id") or f"row_{raw_lines}")
            rev = int(obj.get("revision") or 0)
            prev = latest_by_task.get(tid)
            if prev is None or rev >= int(prev.get("revision") or 0):
                latest_by_task[tid] = obj

    by_provider: Dict[str, Dict[str, Any]] = {}
    all_sec = 0.0
    completed_sec = 0.0
    gw_est_v1_all = 0
    gw_est_v1_completed = 0
    business_terminal_tasks = 0
    excluded_non_business = 0
    excluded_non_terminal = 0
    excluded_other_provider = 0
    missing_timing_all = 0
    missing_timing_completed = 0

    for obj in latest_by_task.values():
        prov = str(obj.get("provider") or "")
        if prov not in _USAGE_PROVIDERS:
            excluded_other_provider += 1
            continue
        purpose = obj.get("purpose")
        if purpose is not None and purpose != "business":
            excluded_non_business += 1
            continue
        status = str(obj.get("status") or "")
        if status not in _USAGE_TERMINAL_STATUSES:
            excluded_non_terminal += 1
            continue

        business_terminal_tasks += 1
        raw_act = obj.get("active_agent_seconds")
        act: Optional[float] = (
            float(raw_act)
            if (_is_finite_num(raw_act) and float(raw_act) >= 0.0)
            else None
        )
        est_obj = obj.get("estimated_cloud_tokens")
        est_v1 = int(est_obj.get("value") or 0) if isinstance(est_obj, dict) else 0
        gw_in = int(obj.get("gateway_visible_bytes_in") or 0)
        gw_out = int(obj.get("gateway_visible_bytes_out") or 0)

        p = by_provider.setdefault(
            prov,
            {
                "tasks_all": 0,
                "timed_tasks_all": 0,
                "missing_timing_all": 0,
                "tasks_completed": 0,
                "timed_tasks_completed": 0,
                "missing_timing_completed": 0,
                "active_sec_all": 0.0,
                "active_sec_completed": 0.0,
                "gw_est_v1_all": 0,
                "gw_est_v1_completed": 0,
                "gw_bytes_total": 0,
            },
        )
        p["tasks_all"] += 1
        p["gw_est_v1_all"] += est_v1
        p["gw_bytes_total"] += gw_in + gw_out
        gw_est_v1_all += est_v1
        if act is not None:
            p["timed_tasks_all"] += 1
            p["active_sec_all"] += act
            all_sec += act
        else:
            p["missing_timing_all"] += 1
            missing_timing_all += 1

        if status == "completed":
            p["tasks_completed"] += 1
            p["gw_est_v1_completed"] += est_v1
            gw_est_v1_completed += est_v1
            if act is not None:
                p["timed_tasks_completed"] += 1
                p["active_sec_completed"] += act
                completed_sec += act
            else:
                p["missing_timing_completed"] += 1
                missing_timing_completed += 1

    for p in by_provider.values():
        p["completed_timing_complete"] = p["timed_tasks_completed"] == p["tasks_completed"]

    return {
        "raw_lines": raw_lines,
        "unique_tasks": len(latest_by_task),
        "business_terminal_tasks": business_terminal_tasks,
        "excluded_non_business_tasks": excluded_non_business,
        "excluded_non_terminal_tasks": excluded_non_terminal,
        "excluded_other_provider_tasks": excluded_other_provider,
        "missing_timing_all": missing_timing_all,
        "missing_timing_completed": missing_timing_completed,
        "total_active_sec_all": round(all_sec, 2),
        "total_active_sec_completed": round(completed_sec, 2),
        "gw_est_v1_all": gw_est_v1_all,
        "gw_est_v1_completed": gw_est_v1_completed,
        "by_provider": by_provider,
    }


def compute_three_scenarios_for_provider(
    active_sec: float,
    stratum_obj: Optional[Dict[str, Any]],
    v_local: Optional[float],
    v_cloud_assumed: Optional[float],
    total_rate_p10_p50_p90: Optional[Sequence[float]] = None,
) -> Dict[str, Any]:
    """
    严格按 V22_SAMPLING_CONTRACT.md 第四节三情景公式试算。
    注：total_p10_p90 与运行时 Rust 口径一致，采用边缘分位数乘积 q_p10*(1+r_p10) ～ q_p90*(1+r_p90)
    作为保守外包络；若传入联合重采样 total_rate_p10_p50_p90，同步返回 joint_total_p10_p90 作对照。
    """
    if not stratum_obj or active_sec <= 0.0:
        return {"available": False}
    q = float(stratum_obj["q_output_per_active_sec"])
    r = float(stratum_obj["r_input_per_output"])
    alpha = stratum_obj.get("effective_duty_alpha")
    bq = stratum_obj.get("bootstrap_q_p10_p90")
    br = stratum_obj.get("bootstrap_r_p10_p90")

    o_unscaled = active_sec * q
    i_unscaled = o_unscaled * r
    tot_unscaled = o_unscaled + i_unscaled

    out_p10 = active_sec * bq[0] if bq else None
    out_p90 = active_sec * bq[1] if bq else None
    tot_p10 = (active_sec * bq[0] * (1.0 + br[0])) if (bq and br) else None
    tot_p90 = (active_sec * bq[1] * (1.0 + br[1])) if (bq and br) else None
    joint_tot_p10_p90 = (
        [round(active_sec * float(total_rate_p10_p50_p90[0])), round(active_sec * float(total_rate_p10_p50_p90[2]))]
        if total_rate_p10_p50_p90 and len(total_rate_p10_p50_p90) == 3
        else None
    )

    res: Dict[str, Any] = {
        "available": True,
        "active_hours": round(active_sec / 3600.0, 2),
        "unscaled": {
            "output_tokens": round(o_unscaled),
            "input_tokens": round(i_unscaled),
            "total_tokens": round(tot_unscaled),
            "output_p10_p90": [round(out_p10), round(out_p90)] if (out_p10 is not None and out_p90 is not None) else None,
            "total_p10_p90": [round(tot_p10), round(tot_p90)] if (tot_p10 is not None and tot_p90 is not None) else None,
            "joint_total_p10_p90": joint_tot_p10_p90,
        },
        "fixed_work": None,
        "proportional": None,
    }

    if v_cloud_assumed is not None and v_cloud_assumed > 0 and v_local is not None and v_local > 0:
        sr = v_cloud_assumed / v_local
        o_prop = active_sec * q * sr
        i_prop = o_prop * r
        res["proportional"] = {
            "v_cloud_ref_tps": v_cloud_assumed,
            "speed_ratio": round(sr, 4),
            "output_tokens": round(o_prop),
            "input_tokens": round(i_prop),
            "total_tokens": round(o_prop + i_prop),
        }
        if alpha is not None and 0.0 < float(alpha) <= 1.0:
            a = float(alpha)
            f_fixed = 1.0 / (1.0 - a + a / sr)
            o_fix = active_sec * q * f_fixed
            i_fix = o_fix * r
            res["fixed_work"] = {
                "v_cloud_ref_tps": v_cloud_assumed,
                "speed_ratio": round(sr, 4),
                "f_fixed": round(f_fixed, 4),
                "output_tokens": round(o_fix),
                "input_tokens": round(i_fix),
                "total_tokens": round(o_fix + i_fix),
            }
    return res


# ==============================================================================
# 规范中文标定报告生成（零私密内容、零路径泄露、零硬编码、零内部代号）
# ==============================================================================


def _fmt_num(val: Optional[float], digits: int = 2, suffix: str = "") -> str:
    if val is None or not math.isfinite(val):
        return "null"
    return f"{val:.{digits}f}{suffix}"


def _fmt_tok_m(val: Optional[float]) -> str:
    if val is None or not math.isfinite(val):
        return "null"
    if abs(val) >= 1e9:
        return f"{val / 1e9:.2f}B"
    if abs(val) >= 1e6:
        return f"{val / 1e6:.2f}M"
    if abs(val) >= 1e3:
        return f"{val / 1e3:.1f}K"
    return f"{val:.0f}"


def render_markdown_report(
    profile: Dict[str, Any],
    diagnostics: Dict[str, Any],
    usage_summary: Optional[Dict[str, Any]] = None,
) -> str:
    gen_dt = datetime.datetime.fromtimestamp(profile["generated_at"] / 1000.0).strftime(
        "%Y-%m-%d %H:%M:%S"
    )
    agy_src = profile["sources"]["agy"]
    cdx_src = profile["sources"]["codex"]
    agy_ex = diagnostics.get("agy_extra", {})
    cdx_ex = diagnostics.get("codex_extra", {})
    splits = diagnostics.get("split_meta", {})
    agy_all = profile["strata"]["agy"].get("all_combined")
    cdx_all = profile["strata"]["codex"].get("all_combined")
    v_loc_agy = profile["provider_defaults"]["gemini_web"]["local_speed_baseline_tps"]
    excl_fams = agy_ex.get("excluded_families") or []
    excl_tag = (
        f"剔除模型族：`{','.join(excl_fams)}`"
        if excl_fams
        else "模型族过滤：全池未剔除"
    )

    lines: List[str] = []
    lines.append("# SuperSwarm MCP V2.2 阶段 0：本机精确账本离线标定与留出集盲验报告")
    lines.append("")
    lines.append(
        f"> 生成时间：{gen_dt} ｜ Schema 版本：`{profile['schema_version']}` ｜ "
        f"数据日期窗口：`{profile['date_range']['from']}` 至 `{profile['date_range']['to']}` ｜ "
        f"静置切分阈值：`idle_gap_sec = {profile['idle_gap_sec']}s` ｜ AGY {excl_tag}"
    )
    lines.append(
        "> 隐私与脱敏声明：本报告仅汇总本地账本的纯数值与元数据统计，绝不含任何对话正文、提示词、回复文本、真实标题、账号邮箱、公网域名或个人路径。"
    )
    lines.append("")

    lines.append("## 一、数据源字段关系实证与去重防污染核验")
    lines.append("")
    lines.append("### 1. 源 A（AGY 本机监控库 `conversations/*.db` + `transcript.jsonl` 元数据头）")
    lines.append("")
    rel = agy_ex.get("output_vs_think_plus_reply", {})
    total_gm = int(agy_ex.get("total_gm_nonzero_scanned", 0))
    exact_eq = int(rel.get("exact_eq", 0))
    eq_pct = (exact_eq / total_gm * 100.0) if total_gm > 0 else 0.0
    gm_matched = int(agy_ex.get("gm_matched_steps", 0))
    gm_unmatched = int(agy_ex.get("gm_unmatched_steps", 0))
    gm_total_steps = gm_matched + gm_unmatched
    gm_match_pct = (gm_matched / gm_total_steps * 100.0) if gm_total_steps > 0 else 0.0

    excl_note = ""
    if excl_fams:
        excl_note = (
            f"；按 `--agy-exclude-families {','.join(excl_fams)}` 剔除轻量/指定族活跃段 "
            f"`{agy_ex.get('excluded_segments', 0):,}` 段（`{agy_ex.get('excluded_active_hours', 0.0):.2f}h` / "
            f"`{agy_ex.get('excluded_steps', 0):,}` 步，混合模型族段 `{agy_ex.get('mixed_family_segments', 0)}` 段）"
        )
    lines.append(
        f"- **入组样本覆盖**：有效会话 `{agy_src['sessions']}` 个，连续活跃工作段 `{agy_src['segments']:,}` 段，"
        f"模型生成步 `{agy_src['steps']:,}` 步，异常拒收/未匹配行 `{agy_src['rejected_rows']:,}` 条"
        f"（时间窗口 `{splits.get('agy', {}).get('date_min', '')}` ～ `{splits.get('agy', {}).get('date_max', '')}`，"
        f"共 `{splits.get('agy', {}).get('total_days', 0)}` 个自然日{excl_note}）。"
    )
    lines.append(
        f"- **输出子项包含关系实证（严格窗口内）**：在窗口内匹配扫描的全部 `{total_gm:,}` 条非零 `gen_metadata` 记录中，"
        f"`output_tokens == thinking_tokens + reply_tokens` 精确相等占比为 **`{exact_eq:,} / {total_gm:,}`（`{eq_pct:.4f}%`）**。"
        f"实证确认 `output_tokens` **已完整包含**思考与回复子项，绝不可重复加总。"
    )
    lines.append(
        f"- **输入子项关系与时间轴匹配度（严格窗口内）**：`uncached_in` 与 `cached_in` 互斥，故含缓存输入总量 "
        f"`total_in = uncached_in + cached_in`；窗口内 `PLANNER_RESPONSE` 与 `gen_metadata` 交叉精确匹配率为 "
        f"**`{gm_matched:,} / {gm_total_steps:,}`（`{gm_match_pct:.4f}%`）**（未匹配 `{gm_unmatched:,}` 步）。"
    )

    identity_note = ""
    if agy_all is not None and v_loc_agy is not None and agy_all.get("effective_duty_alpha") is not None:
        alp_v = float(agy_all["effective_duty_alpha"])
        q_v = float(agy_all["q_output_per_active_sec"])
        prod_v = alp_v * float(v_loc_agy)
        identity_note = (
            f"；用于情景 2/3 缩放的 `provider_defaults.gemini_web.local_speed_baseline_tps` 采用同源**流式时间加权均速** "
            f"`v_bar_stream = ΣO / Σt_stream =` **`{v_loc_agy:.2f} tok/s`**，"
            f"严格满足自洽恒等式 `alpha × v_bar_stream = {alp_v:.4f} × {v_loc_agy:.4f} = {prod_v:.4f} ≈ q ({q_v:.4f})`"
        )
    lines.append(
        f"- **纯流式速度与首字时延基线**（窗口内剔除含非空 `retry_error` 的 `{agy_ex.get('retry_error_rows', 0):,}` 条异常步"
        f"及 `<30 tok` / `<0.5s` 短突发步）：入组人口中位纯流式速度 **`{_fmt_num(agy_src['median_streaming_tps'], 2, ' tok/s')}`**，"
        f"中位 TTFT **`{_fmt_num(agy_src['median_ttft_sec'], 2, 's')}`**{identity_note}。"
    )

    fam = agy_ex.get("model_families", {})
    if fam:
        lines.append("- **AGY 窗口内分模型族流式速度明细（同时列流式时间加权均速与等权步中位速度）**：")
        for fn, fd in fam.items():
            tag = "（已按参数剔除）" if fn in excl_fams else "（纳入主标定池）"
            lines.append(
                f"  - `{fn}`{tag}：模型步 `{fd['steps']:,}`，流式加权均速 **`{_fmt_num(fd.get('weighted_streaming_tps'), 2, ' tok/s')}`**，"
                f"有效流式步样本 `{fd['tps_samples']:,}`，等权中位纯流式 TPS `{_fmt_num(fd['median_streaming_tps'], 2)}`，"
                f"中位 TTFT `{_fmt_num(fd['median_ttft_sec'], 2, 's')}`"
            )

    sens = agy_ex.get("cohort_sensitivity", {})
    if sens:
        lines.append("")
        lines.append("#### AGY 模型人口构成与灵敏度对照表（全池 vs 主力入组 vs 单族纯段）")
        lines.append("")
        lines.append(
            "| 人口分组 | 活跃段数 | 累计时长 | `q` (输出/秒) | `r` (输入/输出) | 缓存占输入 | 占空比 `alpha` | 加权均速 `v_bar` | 中位纯流式 TPS | 留出输出比 | 留出输出 WAPE |"
        )
        lines.append("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|")
        cohort_labels = {
            "all_models": "`all_models`（全池未剔除）",
            "included_active": f"`included`（本次主标定池：剔除 `{','.join(excl_fams)}`）",
            "pure:carbon": "`pure:carbon`（纯 Carbon 小样本对照）",
            "pure:neon": "`pure:neon`（纯 Neon 主力）",
            "pure:hydrogen": "`pure:hydrogen`（轻量高速短步）",
            "pure:other": "`pure:other`（其他模型）",
        }
        for ck in ("all_models", "included_active", "pure:carbon", "pure:neon", "pure:hydrogen", "pure:other"):
            cd = sens.get(ck)
            if not cd:
                continue
            ow = cd.get("holdout_output_wape")
            lines.append(
                f"| {cohort_labels.get(ck, ck)} | {cd['n_segments']:,} | {cd['active_hours']:.2f}h | "
                f"{cd['q_output_per_active_sec']:.2f} | {cd['r_input_per_output']:.2f} | "
                f"{cd['cached_share_of_input']*100:.2f}% | "
                f"{_fmt_num(cd['effective_duty_alpha']*100 if cd['effective_duty_alpha'] is not None else None, 2, '%')} | "
                f"{_fmt_num(cd.get('weighted_streaming_tps'), 2)} | {_fmt_num(cd.get('median_streaming_tps'), 2)} | "
                f"{_fmt_num(cd.get('holdout_output_ratio'), 3)} | {_fmt_num(ow*100 if ow is not None else None, 1, '%')} |"
            )
    lines.append("")

    lines.append("### 2. 源 B（Codex 本机 `sessions/**/*.jsonl` 流式只读扫描）")
    lines.append("")
    lines.append(
        f"- **样本覆盖**：发现窗口内文件 `{cdx_ex.get('files_discovered', 0)}` 个，按 `session_meta.payload.id` "
        f"剔除重复会话副本 `{cdx_ex.get('duplicate_session_files_dropped', 0)}` 个，入组有效独立会话 `{cdx_src['sessions']}` 个，"
        f"连续活跃工作段 `{cdx_src['segments']:,}` 段，有效 `token_count` 增量事件 `{cdx_src['events']:,}` 条"
        f"（时间窗口 `{splits.get('codex', {}).get('date_min', '')}` ～ `{splits.get('codex', {}).get('date_max', '')}`，"
        f"共 `{splits.get('codex', {}).get('total_days', 0)}` 个活跃日）。"
    )
    lines.append(
        "- **流式行头保真机制**：逐行顺序读取每行行首前 `384B` 元数据，事件类型严格限定在行首前 `256B` 的 "
        "`payload.type` 字段内匹配；超 `64 KiB` 与超 `4 MiB` 的巨型工具输出行绝不丢弃行头，且正文内嵌文本零误触发。"
    )
    lines.append(
        f"- **重放重复行硬拦截实证**：通过相邻 `total_token_usage` 累计增量交叉核验，共精准捕获并剔除 "
        f"**`{cdx_src['deduped_replay_rows']}` 条**「累计增量 = 0 但 `last_token_usage.total_tokens > 0`」的异常重放行"
        f"（负跳变剔除 `{cdx_ex.get('neg_delta_skipped', 0)}` 条，后续增量与 `last_token_usage` 精确一致 "
        f"`{cdx_ex.get('delta_eq_last_count', 0):,}` 条、差异 `{cdx_ex.get('delta_neq_last_count', 0)}` 条）。"
    )
    lines.append(
        f"- **子项包含关系实证**：全量扫描违例计数：`cached_input_tokens > input_tokens` 为 "
        f"**`{cdx_ex.get('invariant_cached_gt_in', 0)}`**、`reasoning_output_tokens > output_tokens` 为 "
        f"**`{cdx_ex.get('invariant_rsn_gt_out', 0)}`**、`total_tokens != input_tokens + output_tokens` 为 "
        f"**`{cdx_ex.get('invariant_all_neq_inout', 0)}`**。100% 实证确认 `input_tokens` 已含缓存、`output_tokens` 已含推理，绝不重复叠加。"
    )
    lines.append(
        "- **缺失字段诚实口径**：Codex 日志不含单步流式吐字时长与 TTFT，因此 `median_streaming_tps`、`median_ttft_sec`、"
        "`effective_duty_alpha` 与 `provider_defaults.dot.local_speed_baseline_tps` 全部诚实置 `null`，绝不伪造估计值。"
    )
    sb = cdx_ex.get("source_kind_breakdown", {})
    if sb:
        lines.append("- **Codex 会话形态拆分观察（解释全池高缓存输入倍率结构）**：")
        for sk, sd in sb.items():
            lines.append(
                f"  - `{sk}`：`n={sd['n_segments']}` 段，累计 `{sd['active_hours']}h`，`q={sd['q_output_per_active_sec']} tok/s`，"
                f"`r={sd['r_input_per_output']}`，缓存占比 `{sd['cached_share_of_input']*100:.2f}%`，推理占比 `{sd['reasoning_share_of_output']*100:.2f}%`"
            )
    lines.append("")

    lines.append("## 二、客观元数据三档分层规则与标定系数汇总")
    lines.append("")
    lines.append("- **活跃工作段切分（对齐云端自主执行墙钟口径）**：")
    lines.append(
        "  - 剔除跨轮次的人工阅读/打字空闲等待（AGY 按 `USER_INPUT`/`SYSTEM_MESSAGE` 边界切分，Codex 按 `task_started`～`task_complete`/`turn_aborted` 边界切分）；"
    )
    lines.append(
        f"  - 同一自主回合内部相邻事件间隔超过 `idle_gap_sec = {profile['idle_gap_sec']}s` 时自动切分，隔离工具长挂起或离席静置段；零输出或 `<0.5s` 碎片段安全拒收。"
    )
    lines.append("- **三档固定客观规则（估量前确定，零正文读取）**：")
    lines.append("  - `pure_reasoning`（纯推理/低工具型）：该活跃段内零外部工具调用（`tool_steps == 0`）；")
    lines.append(
        "  - `heavy_build`（重工具/构建等待型）：至少 2 次工具调用，且 AGY 非模型总等待占比 `1 - (ttft+stream)/active_sec >= 35%` "
        "或 Codex 实测 `tool_call -> tool_output` 工具净等待占比 `>= 10%`；"
    )
    lines.append("  - `general_engineering`（常规工程交替型）：其余含工具调用的多轮读写、修改与测试交替段。")
    lines.append("")

    for src_key, title in (("agy", "源 A：AGY 分层标定结果"), ("codex", "源 B：Codex 分层标定结果")):
        lines.append(f"### {title}")
        lines.append("")
        lines.append(
            "| 分层 | 活跃段数 | 累计活跃时长 | `q` (输出 tok/活跃秒) | `q` 簇抽样 `[p10, p90]` | "
            "`r` (含缓存输入/输出) | `r` 簇抽样 `[p10, p90]` | 缓存占输入 | 推理占输出 | 流式占空比 `alpha` |"
        )
        lines.append("|---|---:|---:|---:|---|---:|---|---:|---:|---:|")
        for st_name in STRATUM_NAMES:
            obj = profile["strata"][src_key].get(st_name)
            if obj is None:
                lines.append(f"| `{st_name}` | 0 | 0.00h | null | null | null | null | null | null | null |")
                continue
            hrs = obj["active_sec_sum"] / 3600.0
            bq = obj["bootstrap_q_p10_p90"]
            br = obj["bootstrap_r_p10_p90"]
            bq_s = f"[{bq[0]:.2f}, {bq[1]:.2f}]" if bq else "null"
            br_s = f"[{br[0]:.1f}, {br[1]:.1f}]" if br else "null"
            alp_s = f"{obj['effective_duty_alpha']*100:.2f}%" if obj["effective_duty_alpha"] is not None else "null"
            lines.append(
                f"| `{st_name}` | {obj['n_segments']:,} | {hrs:.2f}h | {obj['q_output_per_active_sec']:.2f} | {bq_s} | "
                f"{obj['r_input_per_output']:.2f} | {br_s} | {obj['cached_share_of_input']*100:.2f}% | "
                f"{obj['reasoning_share_of_output']*100:.2f}% | {alp_s} |"
            )
        lines.append("")

    lines.append("## 三、严格按日期切分的时间留出集盲验（零跨天、零跨会话）")
    lines.append("")
    agy_sm = splits.get("agy", {})
    cdx_sm = splits.get("codex", {})
    agy_excl_pct = agy_sm.get("cross_session_excluded_ratio", 0.0) * 100.0
    cdx_excl_pct = cdx_sm.get("cross_session_excluded_ratio", 0.0) * 100.0
    lines.append(
        f"切分铁律：前 ~70% 自然日作为标定集，后 ~30% 自然日作为留出盲验集（`max(train_days) < min(holdout_days)`），"
        f"并将跨切分日长会话在留出侧产生的活跃段全部排除出盲验计分（保证 `train_sessions ∩ holdout_sessions == ∅`；"
        f"本轮实测跨边界排除占留出侧总段数比例：AGY 为 **`{agy_excl_pct:.1f}%`**"
        f"（排除 `{agy_sm.get('cross_session_excluded', 0):,}` / 留出侧总 `{agy_sm.get('holdout_segments', 0) + agy_sm.get('cross_session_excluded', 0):,}` 段），"
        f"Codex 为 **`{cdx_excl_pct:.1f}%`**）。"
        f"对照离线标定首版验收门槛：留出总比在 `0.5～2.0×` 内且整体按日 `WAPE <= 50%`。"
    )
    lines.append("")
    for src_key, label in (("agy", "AGY"), ("codex", "Codex")):
        sm = splits.get(src_key, {})
        excl_p = sm.get("cross_session_excluded_ratio", 0.0) * 100.0
        lines.append(
            f"### {label} 留出集盲验（切分日：`{sm.get('split_date')}`，标定 `{sm.get('train_days', 0)}` 天 / `{sm.get('train_segments', 0):,}` 段，"
            f"留出 `{sm.get('holdout_days', 0)}` 天 / `{sm.get('holdout_segments', 0):,}` 段，"
            f"跨边界同会话排除 `{sm.get('cross_session_excluded', 0):,}` 段、占留出侧 `{excl_p:.1f}%`）"
        )
        lines.append("")
        lines.append("| 分层 | 留出段数 | 输出 `Σ估计/Σ真实` | 输出按日 `WAPE` | 输入 `Σ估计/Σ真实` | 输入按日 `WAPE` | 按日总量在 `0.5~2x` 占比 | 门禁判定 |")
        lines.append("|---|---:|---:|---:|---:|---:|---:|---|")
        for st_name in STRATUM_NAMES:
            obj = profile["strata"][src_key].get(st_name)
            diag = diagnostics.get("strata_diag", {}).get(src_key, {}).get(st_name, {})
            if obj is None or obj["holdout_n_segments"] == 0:
                lines.append(f"| `{st_name}` | 0 | null | null | null | null | null | 样本不足 |")
                continue
            oratio = obj["holdout_output_ratio"]
            owape = obj["holdout_output_wape"]
            iratio = obj["holdout_input_ratio"]
            iwape = obj["holdout_input_wape"]
            w2x = diag.get("daily_holdout_within_2x")
            passed = (
                oratio is not None and 0.5 <= oratio <= 2.0
                and iratio is not None and 0.5 <= iratio <= 2.0
                and owape is not None and owape <= 0.50
                and iwape is not None and iwape <= 0.50
            )
            verdict = "PASS" if passed else "偏高/需关注"
            lines.append(
                f"| `{st_name}` | {obj['holdout_n_segments']:,} | {_fmt_num(oratio, 3)} | "
                f"{_fmt_num(owape*100 if owape is not None else None, 1, '%')} | {_fmt_num(iratio, 3)} | "
                f"{_fmt_num(iwape*100 if iwape is not None else None, 1, '%')} | "
                f"{_fmt_num(w2x*100 if w2x is not None else None, 1, '%')} | {verdict} |"
            )
        lines.append("")

    if usage_summary:
        lines.append("## 四、用新标定系数重算当前 SuperSwarm 累计历时与三情景对照")
        lines.append("")
        tot_h_all = usage_summary["total_active_sec_all"] / 3600.0
        tot_h_done = usage_summary["total_active_sec_completed"] / 3600.0
        lines.append(
            f"- **当前 `usage-records.jsonl` 精确硬数据**（对齐运行时 Rust 口径：按 `task_id` 取最新 revision 共 `{usage_summary['unique_tasks']}` 单，"
            f"过滤 `purpose in (None, 'business')` 且终态后有效业务单 **`{usage_summary['business_terminal_tasks']}`** 单；"
            f"排除非业务单 `{usage_summary['excluded_non_business_tasks']}` 单、非终态 `{usage_summary['excluded_non_terminal_tasks']}` 单、"
            f"其他渠道 `{usage_summary['excluded_other_provider_tasks']}` 单）："
            f"有计时终态单累计历时 **`{tot_h_all:.2f}h`**（其中 `completed` 成功结案 **`{tot_h_done:.2f}h`**）；"
            f"缺失 `active_agent_seconds` 计数为终态 `{usage_summary['missing_timing_all']}` 单（其中 `completed` 缺失 **`{usage_summary['missing_timing_completed']}`** 单，绝不静默按 0 补齐）；"
            f"网关旧 `estimated_v1` 仅过境字节折算 `{_fmt_tok_m(usage_summary['gw_est_v1_all'])}`（成功单 `{_fmt_tok_m(usage_summary['gw_est_v1_completed'])}`）。"
        )
        lines.append(
            "- **严守契约口径与区间性质说明**：主估算仅对 `completed` 成功单累计历时计算（另列终态全量参考）；"
            "表中 `p10~p90` 总量区间按运行时 `cal_v1` 公式 `active_sec * q_p10 * (1 + r_p10)` ～ `active_sec * q_p90 * (1 + r_p90)` 计算，"
            "由于 `q` 与 `r` 呈负相关，该边缘端点乘积区间属于**保守外包络**（宽于同括号附注的联合簇 Bootstrap 总量区间）。"
            "同时在 `gemini_web` 下补充假设云端实测速度为 `70 tok/s` 与 `120 tok/s` 时的情景 2（固定工作量）与情景 3（速度同比）灵敏度演示（上线后由实采 `v_cloud` 代入）。"
        )
        lines.append("")

        bp = usage_summary["by_provider"]
        dot_u = bp.get("dot", {})
        gem_u = bp.get("gemini_web", {})

        dot_done_s = float(dot_u.get("active_sec_completed") or 0.0)
        dot_all_s = float(dot_u.get("active_sec_all") or 0.0)
        gem_done_s = float(gem_u.get("active_sec_completed") or 0.0)
        gem_all_s = float(gem_u.get("active_sec_all") or 0.0)

        cdx_tr_boot = diagnostics.get("strata_diag", {}).get("codex", {}).get("all_combined", {}).get("total_rate_p10_p50_p90")
        agy_tr_boot = diagnostics.get("strata_diag", {}).get("agy", {}).get("all_combined", {}).get("total_rate_p10_p50_p90")

        dot_sc_done = compute_three_scenarios_for_provider(dot_done_s, cdx_all, None, None, cdx_tr_boot)
        dot_sc_all = compute_three_scenarios_for_provider(dot_all_s, cdx_all, None, None, cdx_tr_boot)
        gem_sc_done_70 = compute_three_scenarios_for_provider(gem_done_s, agy_all, v_loc_agy, 70.0, agy_tr_boot)
        gem_sc_done_120 = compute_three_scenarios_for_provider(gem_done_s, agy_all, v_loc_agy, 120.0, agy_tr_boot)
        gem_sc_all_70 = compute_three_scenarios_for_provider(gem_all_s, agy_all, v_loc_agy, 70.0, agy_tr_boot)

        lines.append("### 1. 主口径（仅 `completed` 成功结案任务）")
        lines.append("")
        lines.append("| 渠道 | 有效时长 | 标定源 | 情景 1：不缩放 `unscaled`（输出 / 总量 / 边缘外包络 `p10~p90`） | 情景 2：固定工作量 `fixed_work` | 情景 3：速度同比 `proportional` |")
        lines.append("|---|---:|---|---|---|---|")
        if dot_sc_done.get("available"):
            u = dot_sc_done["unscaled"]
            p_rng = f"{_fmt_tok_m(u['total_p10_p90'][0])}～{_fmt_tok_m(u['total_p10_p90'][1])}" if u["total_p10_p90"] else "null"
            j_rng = (
                f"；联合簇 `{_fmt_tok_m(u['joint_total_p10_p90'][0])}～{_fmt_tok_m(u['joint_total_p10_p90'][1])}`"
                if u["joint_total_p10_p90"]
                else ""
            )
            lines.append(
                f"| `dot` | {dot_sc_done['active_hours']:.2f}h | `codex/all_combined` | 输出 `{_fmt_tok_m(u['output_tokens'])}` / 总量 **`{_fmt_tok_m(u['total_tokens'])}`**（外包络 `{p_rng}`{j_rng}） | 待本机速度基线与云端采样 (`null`) | 待本机速度基线与云端采样 (`null`) |"
            )
        if gem_sc_done_70.get("available"):
            u = gem_sc_done_70["unscaled"]
            p_rng = f"{_fmt_tok_m(u['total_p10_p90'][0])}～{_fmt_tok_m(u['total_p10_p90'][1])}" if u["total_p10_p90"] else "null"
            j_rng = (
                f"；联合簇 `{_fmt_tok_m(u['joint_total_p10_p90'][0])}～{_fmt_tok_m(u['joint_total_p10_p90'][1])}`"
                if u["joint_total_p10_p90"]
                else ""
            )
            fw70 = gem_sc_done_70["fixed_work"]
            pr70 = gem_sc_done_70["proportional"]
            fw120 = gem_sc_done_120["fixed_work"]
            pr120 = gem_sc_done_120["proportional"]
            fw_str = (
                f"若 `v_cloud=70`: 总量 `{_fmt_tok_m(fw70['total_tokens'])}` (`f={fw70['f_fixed']:.2f}`)；若 `v_cloud=120`: 总量 `{_fmt_tok_m(fw120['total_tokens'])}` (`f={fw120['f_fixed']:.2f}`)"
                if (fw70 and fw120) else "待样本 (`null`)"
            )
            pr_str = (
                f"若 `v_cloud=70`: 总量 `{_fmt_tok_m(pr70['total_tokens'])}` (`sr={pr70['speed_ratio']:.2f}`)；若 `v_cloud=120`: 总量 `{_fmt_tok_m(pr120['total_tokens'])}` (`sr={pr120['speed_ratio']:.2f}`)"
                if (pr70 and pr120) else "待样本 (`null`)"
            )
            lines.append(
                f"| `gemini_web` | {gem_sc_done_70['active_hours']:.2f}h | `agy/all_combined` | 输出 `{_fmt_tok_m(u['output_tokens'])}` / 总量 **`{_fmt_tok_m(u['total_tokens'])}`**（外包络 `{p_rng}`{j_rng}） | {fw_str} | {pr_str} |"
            )

        if dot_sc_done.get("available") and gem_sc_done_70.get("available") and agy_all and cdx_all:
            sum_done_out = dot_sc_done["unscaled"]["output_tokens"] + gem_sc_done_70["unscaled"]["output_tokens"]
            sum_done_in = dot_sc_done["unscaled"]["input_tokens"] + gem_sc_done_70["unscaled"]["input_tokens"]
            sum_done_tot = dot_sc_done["unscaled"]["total_tokens"] + gem_sc_done_70["unscaled"]["total_tokens"]
            sum_all_out = dot_sc_all["unscaled"]["output_tokens"] + gem_sc_all_70["unscaled"]["output_tokens"]
            sum_all_tot = dot_sc_all["unscaled"]["total_tokens"] + gem_sc_all_70["unscaled"]["total_tokens"]

            est_cached_in = (
                dot_sc_done["unscaled"]["input_tokens"] * float(cdx_all["cached_share_of_input"])
                + gem_sc_done_70["unscaled"]["input_tokens"] * float(agy_all["cached_share_of_input"])
            )
            cached_of_in_pct = (est_cached_in / sum_done_in * 100.0) if sum_done_in > 0 else 0.0
            uncached_plus_out_pct = (
                ((sum_done_in - est_cached_in) + sum_done_out) / sum_done_tot * 100.0
                if sum_done_tot > 0
                else 0.0
            )
            agy_r = float(agy_all["r_input_per_output"])
            agy_c_pct = float(agy_all["cached_share_of_input"]) * 100.0
            cdx_r = float(cdx_all["r_input_per_output"])
            cdx_c_pct = float(cdx_all["cached_share_of_input"]) * 100.0

            sub_r_txt = ""
            if "subagent" in sb and "vscode" in sb:
                sub_r_txt = (
                    f"；同时若云端 `dot` 更偏单任务隔离上下文（类比 Codex `subagent` 的 `r ≈ {sb['subagent']['r_input_per_output']:.1f}`）"
                    f"而非超长持久化主对话（类比 `vscode` 的 `r ≈ {sb['vscode']['r_input_per_output']:.1f}`），"
                    f"实际输入总量会落在显著更低区间，这正是跨域迁移风险而非统计误差"
                )

            lines.append("")
            lines.append("### 2. 全池汇总对照与旧未标定区间反思")
            lines.append("")
            lines.append(
                f"- **成功单主口径（`{tot_h_done:.2f}h`）不缩放基线合计**：估算总输出 **`{_fmt_tok_m(sum_done_out)}`**，"
                f"含缓存总 Token **`{_fmt_tok_m(sum_done_tot)}`**（按各渠道实测缓存占比加权，总输入中约 **`{cached_of_in_pct:.1f}%`** "
                f"为多轮工具循环前缀缓存命中，**非**等量全新无缓存输入；对应无缓存净输入 + 总输出约占总量的 **`{uncached_plus_out_pct:.2f}%`**）。"
            )
            lines.append(
                f"- **全终态有计时口径（`{tot_h_all:.2f}h`，含取消/过期/失败）不缩放参考合计**：估算总输出 `{_fmt_tok_m(sum_all_out)}`，含缓存总 Token `{_fmt_tok_m(sum_all_tot)}`。"
            )
            lines.append("- **与旧未标定估算的结构性对比**：")
            lines.append("  1. **为什么远高于网关 `estimated_v1`**：网关仅能看到少量过境回传字节，看不见云端数十轮工具循环、上下文重放与深度思考；")
            lines.append(
                f"  2. **为什么与早期粗略区间差异巨大**：早期假设 `R_io ≈ 10～35` 严重低估了长上下文多轮 Agent 真实的前缀缓存重放倍率"
                f"（本轮实测 AGY `r = {agy_r:.2f}` 且缓存命中 `{agy_c_pct:.2f}%`，Codex `r = {cdx_r:.2f}` 且缓存命中 `{cdx_c_pct:.2f}%`）{sub_r_txt}。"
            )
            lines.append("  3. **诚实声明**：上述所有数值均属于离线迁移情景估算，绝不可宣称为平台官方实测 Token 或账单凭证。")
        lines.append("")

    lines.append("## 五、局限与适用边界")
    lines.append("")
    lines.append(
        "1. **跨域迁移偏差**：本机留出集盲验仅验证「本机同端跨日期预测能力」，不能直接证明云端网页端任务拓扑、上下文长度与隐藏并行度与本机完全一致；"
        "特别地，Codex 本机长对话 `vscode` 与独立短任务 `subagent` 的 `r` 差异显著，需结合 Stage 1 实测速度与业务任务形态做情景解读。"
    )

    agy_drift_desc = "当前缺少 AGY 留出集对比数据"
    if agy_all is not None and agy_all.get("holdout_output_ratio") is not None:
        or_agy = float(agy_all["holdout_output_ratio"])
        if or_agy < 0.95:
            direction = f"训练集估算相对留出期略偏保守（`holdout_output_ratio = {or_agy:.3f} < 1`）"
        elif or_agy > 1.05:
            direction = f"训练集估算相对留出期略偏激进（`holdout_output_ratio = {or_agy:.3f} > 1`）"
        else:
            direction = f"训练集与留出期基本居中吻合（`holdout_output_ratio = {or_agy:.3f}`）"
        pure_c = sens.get("pure:carbon")
        pure_c_note = (
            f"；另 `pure:carbon` 仅 `{pure_c['active_hours']:.2f}h`（`{pure_c['n_segments']}` 段）属小样本灵敏度参考，主标定池聚焦主力人口以控方差"
            if pure_c
            else ""
        )
        agy_drift_desc = f"本轮 AGY 主标定池（{excl_tag}）{direction}{pure_c_note}"
    lines.append(f"2. **模型构成与时间漂移**：{agy_drift_desc}；建议每 1～2 周重跑本脚本刷新 `calibration-profile.json`。")

    cdx_hb = profile["strata"]["codex"].get("heavy_build")
    cdx_hb_n = cdx_hb["n_segments"] if cdx_hb else 0
    cdx_hb_te = cdx_hb["holdout_n_segments"] if cdx_hb else 0
    lines.append(
        f"3. **留出窗口与区间外包络局限**："
        f"（a）为严守 `train_sessions ∩ holdout_sessions == ∅`，AGY 留出侧有 `{agy_excl_pct:.1f}%` 的跨切分日长会话段被排除出盲验计分，留出集更偏向切分日后新建会话；"
        f"（b）Codex 留出期仅覆盖 `{cdx_sm.get('holdout_days', 0)}` 个活跃日（总活跃日 `{cdx_sm.get('total_days', 0)}` 天），且 `heavy_build` 仅 `{cdx_hb_n}` 段（留出 `{cdx_hb_te}` 段），单分层波动大；"
        f"（c）运行时采用的边缘区间 `q_p10*(1+r_p10)` ～ `q_p90*(1+r_p90)` 属于保守外包络，宽度大于联合配对簇 Bootstrap 区间。"
    )
    lines.append(f"4. **统一口径声明**：{profile['disclaimer']}")
    lines.append("")
    return "\n".join(lines)


# ==============================================================================
# 内置必红注入与回归自测（--self-test）
# ==============================================================================


def _encode_varint(val: int) -> bytes:
    out = bytearray()
    v = int(val)
    while True:
        b = v & 0x7F
        v >>= 7
        if v:
            out.append(b | 0x80)
        else:
            out.append(b)
            break
    return bytes(out)


def _pb_varint(fn: int, val: int) -> bytes:
    return _encode_varint((fn << 3) | 0) + _encode_varint(val)


def _pb_bytes(fn: int, payload: bytes) -> bytes:
    return _encode_varint((fn << 3) | 2) + _encode_varint(len(payload)) + payload


def _make_synthetic_agy_blob(
    uncached_in: int,
    cached_in: int,
    output_tokens: int,
    thinking_tokens: int,
    reply_tokens: int,
    ttft_sec: float = 2.0,
    streaming_sec: float = 5.0,
    model_label: str = "Gemini 4 Neon (XHigh)",
    retry_error: str = "",
) -> bytes:
    usage = (
        _pb_varint(2, uncached_in)
        + _pb_varint(3, output_tokens)
        + _pb_varint(5, cached_in)
        + _pb_varint(9, thinking_tokens)
        + _pb_varint(10, reply_tokens)
    )
    dur_ttft = _pb_varint(1, int(ttft_sec)) + _pb_varint(2, int((ttft_sec % 1.0) * 1e9))
    dur_strm = _pb_varint(1, int(streaming_sec)) + _pb_varint(2, int((streaming_sec % 1.0) * 1e9))
    m1 = (
        _pb_bytes(4, usage)
        + _pb_bytes(11, dur_ttft)
        + _pb_bytes(12, dur_strm)
        + _pb_bytes(21, model_label.encode("utf-8"))
    )
    if retry_error:
        m1 += _pb_bytes(17, _pb_bytes(3, retry_error.encode("utf-8")))
    return _pb_bytes(1, m1)


def _write_synthetic_agy_db(
    db_path: Path,
    transcript_path: Path,
    steps: Sequence[Tuple[str, str, Optional[bytes]]],
) -> None:
    """构造最小合成 AGY SQLite + transcript.jsonl 用于端到端窗口与人口过滤回归测试。"""
    db_path.parent.mkdir(parents=True, exist_ok=True)
    transcript_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db_path))
    conn.execute("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)")
    gm_idx = 0
    tr_lines: List[str] = []
    for step_idx, (ts_iso, stype, blob) in enumerate(steps):
        if blob is not None:
            conn.execute("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)", (gm_idx, blob))
            gm_idx += 1
            parsed = parse_agy_gen_metadata_blob(blob)
            assert parsed is not None
            tr_obj = {
                "step_index": step_idx,
                "type": stype,
                "created_at": ts_iso,
                "input_tokens": parsed["uncached_in"],
                "cache_read_tokens": parsed["cached_in"],
                "output_tokens": parsed["output_tokens"],
            }
        else:
            tr_obj = {"step_index": step_idx, "type": stype, "created_at": ts_iso}
        tr_lines.append(json.dumps(tr_obj, separators=(",", ":")))
    conn.commit()
    conn.close()
    transcript_path.write_text("\n".join(tr_lines) + "\n", encoding="utf-8")


def run_self_tests() -> bool:
    """
    内置必红注入与回归自测：
      1. Codex 重放重复行注入（累计增量=0 但 last.total_tokens=100745）精准剔除零双算；
      2. 缓存/思考子项注入（Codex + AGY）绝不被重复加到 I / O；
      3. 零分母（O=0 / active_sec=0）安全拒算不产生 NaN/Infinity/假倍率；
      4. 超 64 KiB + 超 4 MiB 的 function_call_output 跨块边界行，验证 tool_end 零丢失；
      5. 行内偏移 > 300B 处正文夹带 "type":"function_call_output" 文本，验证 0 误触发假 tool_end；
      6. 小样本 paired_cluster_bootstrap(iters=20) + split_by_date_strict + holdout 计算零泄露且数值精确；
      7. 端到端 build_calibration_profile + cal_v1 校验（含 q ≈ alpha * v_bar、空源拒落盘、usage purpose/缺计时、AGY 排除与窗口截断）。
    """
    passed = 0
    failed = 0

    def check(name: str, cond: bool, detail: str = "") -> None:
        nonlocal passed, failed
        if cond:
            passed += 1
            print(f"[PASS] {name}" + (f" ({detail})" if detail else ""))
        else:
            failed += 1
            print(f"[FAIL] {name}" + (f" ({detail})" if detail else ""), file=sys.stderr)

    with tempfile.TemporaryDirectory(prefix="superswarm_cal_selftest_") as tmp:
        tmp_dir = Path(tmp)

        # --- Test 1: Codex replay duplicate row (delta==0, last.total_tokens=100745) ---
        codex_file = tmp_dir / "replay_test.jsonl"
        rows = [
            {"timestamp": "2026-12-10T10:00:00.000Z", "type": "event_msg", "payload": {"type": "task_started"}},
            {
                "timestamp": "2026-12-10T10:00:10.000Z",
                "type": "event_msg",
                "payload": {
                    "type": "token_count",
                    "info": {
                        "total_token_usage": {
                            "input_tokens": 100000,
                            "cached_input_tokens": 80000,
                            "output_tokens": 745,
                            "reasoning_output_tokens": 300,
                            "total_tokens": 100745,
                        },
                        "last_token_usage": {
                            "input_tokens": 100000,
                            "cached_input_tokens": 80000,
                            "output_tokens": 745,
                            "reasoning_output_tokens": 300,
                            "total_tokens": 100745,
                        },
                    },
                },
            },
            {
                "timestamp": "2026-12-10T10:00:12.000Z",
                "type": "event_msg",
                "payload": {
                    "type": "token_count",
                    "info": {
                        "total_token_usage": {
                            "input_tokens": 100000,
                            "cached_input_tokens": 80000,
                            "output_tokens": 745,
                            "reasoning_output_tokens": 300,
                            "total_tokens": 100745,
                        },
                        "last_token_usage": {
                            "input_tokens": 100000,
                            "cached_input_tokens": 80000,
                            "output_tokens": 745,
                            "reasoning_output_tokens": 300,
                            "total_tokens": 100745,
                        },
                    },
                },
            },
            {
                "timestamp": "2026-12-10T10:00:15.000Z",
                "type": "event_msg",
                "payload": {
                    "type": "token_count",
                    "info": {
                        "total_token_usage": {
                            "input_tokens": 100000,
                            "cached_input_tokens": 80000,
                            "output_tokens": 745,
                            "reasoning_output_tokens": 300,
                            "total_tokens": 100745,
                        },
                        "last_token_usage": {
                            "input_tokens": 100000,
                            "cached_input_tokens": 80000,
                            "output_tokens": 745,
                            "reasoning_output_tokens": 300,
                            "total_tokens": 100745,
                        },
                    },
                },
            },
            {
                "timestamp": "2026-12-10T10:00:20.000Z",
                "type": "event_msg",
                "payload": {
                    "type": "token_count",
                    "info": {
                        "total_token_usage": {
                            "input_tokens": 150000,
                            "cached_input_tokens": 120000,
                            "output_tokens": 1000,
                            "reasoning_output_tokens": 400,
                            "total_tokens": 151000,
                        },
                        "last_token_usage": {
                            "input_tokens": 50000,
                            "cached_input_tokens": 40000,
                            "output_tokens": 255,
                            "reasoning_output_tokens": 100,
                            "total_tokens": 50255,
                        },
                    },
                },
            },
            {"timestamp": "2026-12-10T10:00:25.000Z", "type": "event_msg", "payload": {"type": "task_complete"}},
        ]
        codex_file.write_text(
            "\n".join(json.dumps(r, separators=(",", ":")) for r in rows) + "\n",
            encoding="utf-8",
        )
        segs1, st1 = parse_codex_session_stream(codex_file, "s_test1", "2026-12-01", 180.0)
        check(
            "Test 1a: Codex 重放重复行精准捕获计数",
            st1["replay_deduped"] == 2 and st1["valid_tc_events"] == 2,
            f"replay_deduped={st1['replay_deduped']}, valid_tc={st1['valid_tc_events']}",
        )
        check(
            "Test 1b: Codex 重放零双算总量精确",
            len(segs1) == 1 and segs1[0].input_tokens == 150000 and segs1[0].output_tokens == 1000,
            f"in={segs1[0].input_tokens if segs1 else None}, out={segs1[0].output_tokens if segs1 else None}",
        )

        # --- Test 2: Sub-fields (cached & reasoning/thinking) NEVER double-counted ---
        cal_cdx, _ = compute_stratum_metrics(segs1, [], [], has_streaming_duty=False, bootstrap_iters=0)
        check(
            "Test 2a: Codex 缓存/思考子项绝不重复加总",
            cal_cdx is not None
            and abs(cal_cdx["r_input_per_output"] - 150.0) < 1e-6
            and abs(cal_cdx["cached_share_of_input"] - 0.80) < 1e-6
            and abs(cal_cdx["reasoning_share_of_output"] - 0.40) < 1e-6
            and cal_cdx["effective_duty_alpha"] is None,
            f"r={cal_cdx['r_input_per_output'] if cal_cdx else None}, cached={cal_cdx['cached_share_of_input'] if cal_cdx else None}",
        )

        agy_blob = _make_synthetic_agy_blob(
            uncached_in=20000,
            cached_in=80000,
            output_tokens=2000,
            thinking_tokens=1200,
            reply_tokens=800,
            ttft_sec=2.0,
            streaming_sec=8.0,
        )
        parsed_agy = parse_agy_gen_metadata_blob(agy_blob)
        check(
            "Test 2b: AGY 缓存与思考子项不重加 (total_in=100000, output=2000)",
            parsed_agy is not None
            and parsed_agy["total_in"] == 100000
            and parsed_agy["output_tokens"] == 2000
            and parsed_agy["thinking_tokens"] == 1200
            and parsed_agy["clean_tps"] is not None
            and abs(parsed_agy["clean_tps"] - 250.0) < 1e-6,
            f"total_in={parsed_agy['total_in'] if parsed_agy else None}, out={parsed_agy['output_tokens'] if parsed_agy else None}",
        )

        # --- Test 3: Zero denominators (O=0 / active_sec=0) rejected safely without NaN ---
        zero_out_seg = ActiveSegment(
            source="agy", session_key="z1", day="2026-12-10",
            active_sec=30.0, input_tokens=50000, cached_input_tokens=40000,
            output_tokens=0, reasoning_tokens=0, llm_steps=1, tool_steps=0,
            model_sec=10.0, streaming_sec=5.0, stratum="pure_reasoning",
        )
        zero_sec_seg = ActiveSegment(
            source="agy", session_key="z2", day="2026-12-10",
            active_sec=0.0, input_tokens=50000, cached_input_tokens=40000,
            output_tokens=500, reasoning_tokens=200, llm_steps=1, tool_steps=0,
            model_sec=0.0, streaming_sec=0.0, stratum="pure_reasoning",
        )
        res_z_out, _ = compute_stratum_metrics([zero_out_seg], [], [], has_streaming_duty=True, bootstrap_iters=0)
        res_z_sec, _ = compute_stratum_metrics([zero_sec_seg], [], [], has_streaming_duty=True, bootstrap_iters=0)
        check(
            "Test 3a: O=0 与 active_sec=0 零分母安全拒算返回 None（无 NaN/假倍率）",
            res_z_out is None and res_z_sec is None,
            f"res_z_out={res_z_out}, res_z_sec={res_z_sec}",
        )
        zero_file = tmp_dir / "zero_out.jsonl"
        z_rows = [
            {"timestamp": "2026-12-10T11:00:00.000Z", "type": "event_msg", "payload": {"type": "task_started"}},
            {
                "timestamp": "2026-12-10T11:00:10.000Z",
                "type": "event_msg",
                "payload": {
                    "type": "token_count",
                    "info": {
                        "total_token_usage": {
                            "input_tokens": 10000, "cached_input_tokens": 5000,
                            "output_tokens": 0, "reasoning_output_tokens": 0, "total_tokens": 10000,
                        },
                        "last_token_usage": {
                            "input_tokens": 10000, "cached_input_tokens": 5000,
                            "output_tokens": 0, "reasoning_output_tokens": 0, "total_tokens": 10000,
                        },
                    },
                },
            },
            {"timestamp": "2026-12-10T11:00:12.000Z", "type": "event_msg", "payload": {"type": "task_complete"}},
        ]
        zero_file.write_text("\n".join(json.dumps(r) for r in z_rows) + "\n", encoding="utf-8")
        z_segs, z_st = parse_codex_session_stream(zero_file, "s_zero", "2026-12-01", 180.0)
        check(
            "Test 3b: 流式解析阶段 O=0 活跃段被拦截计入 rejected_segments",
            len(z_segs) == 0 and z_st["rejected_segments"] == 1,
            f"segs={len(z_segs)}, rejected={z_st['rejected_segments']}",
        )

        # --- Test 4 (新增回归 1): >64 KiB + >4 MiB function_call_output 跨块边界行，tool_end 零丢失 ---
        big_file = tmp_dir / "huge_tool_output.jsonl"
        with open(big_file, "wb") as f:
            def w_json(obj: Dict[str, Any]) -> None:
                f.write(json.dumps(obj, separators=(",", ":")).encode("utf-8") + b"\n")

            w_json({"timestamp": "2026-12-11T10:00:00.000Z", "type": "event_msg", "payload": {"type": "task_started"}})
            # 先写一行 ~3.95 MiB 垫片使后续 >64 KiB 行跨 4 MiB 块边界，再写一行 >4.2 MiB 的 function_call_output
            pad_prefix = b'{"timestamp":"2026-12-11T10:00:01.000Z","type":"response_item","payload":{"type":"message","text":"'
            f.write(pad_prefix + b"A" * (4 * 1024 * 1024 - 100 * 1024) + b'"}}\n')

            # Tool call #1 (t=10s -> t=30s, wait=20s), output > 120 KiB 跨过 4 MiB 块边界
            w_json({"timestamp": "2026-12-11T10:00:10.000Z", "type": "response_item", "payload": {"type": "function_call", "name": "cmd"}})
            f.write(
                b'{"timestamp":"2026-12-11T10:00:30.000Z","type":"response_item","payload":{"type":"function_call_output","output":"'
                + b"X" * (120 * 1024)
                + b'"}}\n'
            )

            # Tool call #2 (t=40s -> t=70s, wait=30s), output > 4.2 MiB 单行超 4 MiB！
            w_json({"timestamp": "2026-12-11T10:00:40.000Z", "type": "response_item", "payload": {"type": "custom_tool_call", "name": "build"}})
            f.write(
                b'{"timestamp":"2026-12-11T10:01:10.000Z","type":"response_item","payload":{"type":"custom_tool_call_output","output":"'
                + b"Y" * (4 * 1024 * 1024 + 256 * 1024)
                + b'"}}\n'
            )

            w_json(
                {
                    "timestamp": "2026-12-11T10:01:30.000Z",
                    "type": "event_msg",
                    "payload": {
                        "type": "token_count",
                        "info": {
                            "total_token_usage": {
                                "input_tokens": 60000, "cached_input_tokens": 50000,
                                "output_tokens": 1200, "reasoning_output_tokens": 400, "total_tokens": 61200,
                            },
                            "last_token_usage": {
                                "input_tokens": 60000, "cached_input_tokens": 50000,
                                "output_tokens": 1200, "reasoning_output_tokens": 400, "total_tokens": 61200,
                            },
                        },
                    },
                }
            )
            w_json({"timestamp": "2026-12-11T10:01:40.000Z", "type": "event_msg", "payload": {"type": "task_complete"}})

        big_segs, _ = parse_codex_session_stream(big_file, "s_big", "2026-12-01", 180.0)
        check(
            "Test 4: 超 64 KiB 跨块与超 4 MiB 单行 function_call_output 零丢 tool_end (wait=50s, heavy_build)",
            len(big_segs) == 1
            and big_segs[0].tool_steps == 2
            and big_segs[0].tool_wait_sec is not None
            and abs(big_segs[0].tool_wait_sec - 50.0) < 1e-6
            and abs(big_segs[0].active_sec - 100.0) < 1e-6
            and big_segs[0].stratum == "heavy_build",
            f"n={len(big_segs)}, tools={big_segs[0].tool_steps if big_segs else None}, "
            f"wait={big_segs[0].tool_wait_sec if big_segs else None}, stratum={big_segs[0].stratum if big_segs else None}",
        )

        # --- Test 5 (新增回归 2): 行内偏移 >300B 处正文夹带 "type":"function_call_output" 0 误触发 ---
        spoof_file = tmp_dir / "body_spoof.jsonl"
        with open(spoof_file, "wb") as f:
            # 首行设在极早时间戳，旧解析器一旦 rfind 失配就会借用首行时间戳并误触发 tool_end！
            f.write(b'{"timestamp":"2026-12-11T09:00:00.000Z","type":"session_meta","payload":{"id":"meta_spoof"}}\n')
            f.write(b'{"timestamp":"2026-12-11T12:00:00.000Z","type":"event_msg","payload":{"type":"task_started"}}\n')
            # 在偏移 > 350B 处塞入未转义/伪造的 "type":"function_call_output"、"type":"function_call"、"type":"task_complete"
            f.write(
                b'{"timestamp":"2026-12-11T12:00:10.000Z","type":"response_item","payload":{"type":"message","text":"'
                + b"Z" * 350
                + b'"type":"function_call","type":"function_call_output","type":"task_complete","payload":{"type":"function_call_output"}'
                + b'"}}\n'
            )
            # 额外构造一次真实 tool_start (t=20s) + 中间正文偏移 >350B 夹带假 tool_end (t=25s) + 真实 tool_end (t=50s)
            f.write(b'{"timestamp":"2026-12-11T12:00:20.000Z","type":"response_item","payload":{"type":"function_call"}}\n')
            f.write(
                b'{"timestamp":"2026-12-11T12:00:25.000Z","type":"response_item","payload":{"type":"message","text":"'
                + b"W" * 350
                + b'"type":"function_call_output","payload":{"type":"function_call_output"}'
                + b'"}}\n'
            )
            f.write(b'{"timestamp":"2026-12-11T12:00:50.000Z","type":"response_item","payload":{"type":"function_call_output"}}\n')
            f.write(
                json.dumps(
                    {
                        "timestamp": "2026-12-11T12:01:00.000Z",
                        "type": "event_msg",
                        "payload": {
                            "type": "token_count",
                            "info": {
                                "total_token_usage": {
                                    "input_tokens": 20000, "cached_input_tokens": 15000,
                                    "output_tokens": 600, "reasoning_output_tokens": 200, "total_tokens": 20600,
                                },
                                "last_token_usage": {
                                    "input_tokens": 20000, "cached_input_tokens": 15000,
                                    "output_tokens": 600, "reasoning_output_tokens": 200, "total_tokens": 20600,
                                },
                            },
                        },
                    },
                    separators=(",", ":"),
                ).encode("utf-8")
                + b"\n"
            )
            f.write(b'{"timestamp":"2026-12-11T12:01:00.000Z","type":"event_msg","payload":{"type":"task_complete"}}\n')

        sp_segs, _ = parse_codex_session_stream(spoof_file, "s_spoof", "2026-12-01", 180.0)
        check(
            "Test 5: 正文偏移 >300B 夹带 function_call_output 文本 0 误触发（tool_cnt=1, wait=30s, active=60s）",
            len(sp_segs) == 1
            and sp_segs[0].tool_steps == 1
            and sp_segs[0].tool_wait_sec is not None
            and abs(sp_segs[0].tool_wait_sec - 30.0) < 1e-6
            and abs(sp_segs[0].active_sec - 60.0) < 1e-6,
            f"n={len(sp_segs)}, tools={sp_segs[0].tool_steps if sp_segs else None}, "
            f"wait={sp_segs[0].tool_wait_sec if sp_segs else None}, active={sp_segs[0].active_sec if sp_segs else None}",
        )

        # --- Test 6 (新增回归 3): paired_cluster_bootstrap(iters=20) + split_by_date_strict + holdout 精确验算 ---
        # Day1(s1): act=100, out=1000 (q=10), in=20000 (r=20)
        # Day2(s2): act=100, out=3000 (q=30), in=60000 (r=20)
        # Day2(s_cross): act=100, out=2000 (q=20), in=40000 (r=20) -> 跨日会话，留出侧须排除
        # Train total: act=300, out=6000 -> q_tr=20, in=120000 -> r_tr=20
        # Day3(s_cross): excluded!
        # Day3(s3): act=100, out=2500, in=40000 -> est_out=2000 (ratio=0.8, wape=0.2), est_in=40000 (ratio=1.0, wape=0.0)
        boot_segs = [
            ActiveSegment("codex", "s1", "2026-12-10", 100.0, 20000, 18000, 1000, 400, 2, 1, stratum="general_engineering"),
            ActiveSegment("codex", "s2", "2026-12-11", 100.0, 60000, 54000, 3000, 1200, 2, 1, stratum="general_engineering"),
            ActiveSegment("codex", "s_cross", "2026-12-11", 100.0, 40000, 36000, 2000, 800, 2, 1, stratum="general_engineering"),
            ActiveSegment("codex", "s_cross", "2026-12-12", 100.0, 40000, 36000, 2000, 800, 2, 1, stratum="general_engineering"),
            ActiveSegment("codex", "s3", "2026-12-12", 100.0, 40000, 36000, 2500, 1000, 2, 1, stratum="general_engineering"),
        ]
        tr_s, te_s, sp_d, x_excl = split_by_date_strict(boot_segs, holdout_ratio=0.33)
        tr_sids = set(x.session_key for x in tr_s)
        te_sids = set(x.session_key for x in te_s)
        cal_b, diag_b = compute_stratum_metrics(
            boot_segs, tr_s, te_s, has_streaming_duty=False, bootstrap_iters=20, seed=42
        )
        check(
            "Test 6a: split_by_date_strict 零跨天零跨会话泄露",
            sp_d == "2026-12-12"
            and x_excl == 1
            and len(tr_sids & te_sids) == 0
            and max(x.day for x in tr_s) < min(x.day for x in te_s),
            f"split={sp_d}, cross_excl={x_excl}, overlap={len(tr_sids & te_sids)}",
        )
        check(
            "Test 6b: paired_cluster_bootstrap(iters=20) 与 holdout 指标精确命中理论值",
            cal_b is not None
            and cal_b["holdout_n_segments"] == 1
            and cal_b["holdout_output_ratio"] is not None
            and abs(cal_b["holdout_output_ratio"] - 0.8) < 1e-4
            and cal_b["holdout_output_wape"] is not None
            and abs(cal_b["holdout_output_wape"] - 0.2) < 1e-4
            and cal_b["holdout_input_ratio"] is not None
            and abs(cal_b["holdout_input_ratio"] - 1.0) < 1e-4
            and cal_b["holdout_input_wape"] is not None
            and abs(cal_b["holdout_input_wape"] - 0.0) < 1e-4
            and cal_b["bootstrap_q_p10_p90"] is not None
            and 0.0 < cal_b["bootstrap_q_p10_p90"][0] <= cal_b["bootstrap_q_p10_p90"][1]
            and cal_b["bootstrap_r_p10_p90"] is not None
            and 0.0 <= cal_b["bootstrap_r_p10_p90"][0] <= cal_b["bootstrap_r_p10_p90"][1]
            and diag_b["daily_holdout_within_2x"] == 1.0,
            f"oratio={cal_b['holdout_output_ratio'] if cal_b else None}, owape={cal_b['holdout_output_wape'] if cal_b else None}, "
            f"bq={cal_b['bootstrap_q_p10_p90'] if cal_b else None}",
        )

        # --- Test 7 (新增回归 4): 端到端 build_calibration_profile + cal_v1 契约、q=alpha*v_bar、空源拒落盘、usage 与 AGY 过滤 ---
        # 7a: 端到端构造 AGY（含窗口外老步 + retry_error、窗口内 neon/carbon/hydrogen）验证窗口截断与 --agy-exclude-families
        syn_conv = tmp_dir / "agy_conv"
        syn_brain = tmp_dir / "agy_brain"
        # 会话 1：包含 1 条窗口外（2026-11-01）含 retry_error 的老步 + 2 条窗口内（2026-12-10, 2026-12-12）Neon 步
        blob_old_err = _make_synthetic_agy_blob(
            1000, 9000, 500, 200, 300, ttft_sec=1.0, streaming_sec=2.0,
            model_label="Gemini 4 Neon (XHigh)", retry_error="transient_err"
        )
        blob_neon_1 = _make_synthetic_agy_blob(
            5000, 95000, 1000, 400, 600, ttft_sec=2.0, streaming_sec=8.0,
            model_label="Gemini 4 Neon (XHigh)"
        )
        blob_neon_2 = _make_synthetic_agy_blob(
            5000, 95000, 1500, 600, 900, ttft_sec=2.0, streaming_sec=10.0,
            model_label="Gemini 4 Neon (XHigh)"
        )
        _write_synthetic_agy_db(
            syn_conv / "conv_neon.db",
            syn_brain / "conv_neon" / ".system_generated" / "logs" / "transcript.jsonl",
            [
                ("2026-11-01T10:00:00Z", "USER_INPUT", None),
                ("2026-11-01T10:00:01Z", "PLANNER_RESPONSE", blob_old_err),
                ("2026-12-10T10:00:00Z", "USER_INPUT", None),
                ("2026-12-10T10:00:01Z", "PLANNER_RESPONSE", blob_neon_1),
                ("2026-12-10T10:00:15Z", "GENERIC", None),
                ("2026-12-12T10:00:00Z", "USER_INPUT", None),
                ("2026-12-12T10:00:01Z", "PLANNER_RESPONSE", blob_neon_2),
            ],
        )
        # 会话 2：纯 Hydrogen 高速短步（应被 exclude_families=["hydrogen"] 剔除，但保留在 cohort_sensitivity）
        blob_hydro = _make_synthetic_agy_blob(
            2000, 18000, 900, 300, 600, ttft_sec=1.0, streaming_sec=3.0,
            model_label="Gemini 4 Hydrogen (XHigh)"
        )
        _write_synthetic_agy_db(
            syn_conv / "conv_hydro.db",
            syn_brain / "conv_hydro" / ".system_generated" / "logs" / "transcript.jsonl",
            [
                ("2026-12-11T10:00:00Z", "USER_INPUT", None),
                ("2026-12-11T10:00:01Z", "PLANNER_RESPONSE", blob_hydro),
            ],
        )
        # 会话 3：纯 Carbon（纳入主力池，同时出现在 cohort_sensitivity["pure:carbon"]）
        blob_carbon = _make_synthetic_agy_blob(
            4000, 96000, 800, 500, 300, ttft_sec=4.0, streaming_sec=8.0,
            model_label="Gemini 4 Carbon (High)"
        )
        _write_synthetic_agy_db(
            syn_conv / "conv_carbon.db",
            syn_brain / "conv_carbon" / ".system_generated" / "logs" / "transcript.jsonl",
            [
                ("2026-12-11T11:00:00Z", "USER_INPUT", None),
                ("2026-12-11T11:00:01Z", "PLANNER_RESPONSE", blob_carbon),
            ],
        )

        syn_agy_ext = extract_agy_source(
            syn_conv,
            syn_brain,
            days=21,
            idle_gap_sec=180.0,
            reference_date=datetime.date(2026, 12, 17),
            exclude_families=["hydrogen"],
        )
        check(
            "Test 7a: AGY 窗口截断不混计窗口外老步/retry_error 且精确剔除 hydrogen",
            syn_agy_ext.extra_stats["total_gm_nonzero_scanned"] == 4
            and syn_agy_ext.extra_stats["retry_error_rows"] == 0
            and syn_agy_ext.extra_stats["excluded_segments"] == 1
            and len(syn_agy_ext.segments) == 3
            and "all_models" in syn_agy_ext.extra_stats["cohort_sensitivity"]
            and "pure:carbon" in syn_agy_ext.extra_stats["cohort_sensitivity"],
            f"scanned={syn_agy_ext.extra_stats['total_gm_nonzero_scanned']}, retry={syn_agy_ext.extra_stats['retry_error_rows']}, "
            f"excl={syn_agy_ext.extra_stats['excluded_segments']}, kept={len(syn_agy_ext.segments)}",
        )

        syn_cdx_ext = SourceExtraction(
            source="codex",
            segments=boot_segs,
            sessions_count=4,
            steps_or_events_count=10,
            rejected_or_deduped_count=2,
        )
        prof, diag_e2e = build_calibration_profile(
            agy_ext=syn_agy_ext,
            codex_ext=syn_cdx_ext,
            idle_gap_sec=180,
            bootstrap_iters=20,
            holdout_ratio=0.33,
            seed=42,
        )
        val_ok = True
        val_err = ""
        try:
            validate_cal_v1_profile(prof)
        except Exception as exc:
            val_ok = False
            val_err = str(exc)

        agy_all_st = prof["strata"]["agy"]["all_combined"]
        v_bar = prof["provider_defaults"]["gemini_web"]["local_speed_baseline_tps"]
        q_agy = agy_all_st["q_output_per_active_sec"]
        alp_agy = agy_all_st["effective_duty_alpha"]
        # 端到端检查：流式时间加权均速 = (1000+1500+800)/(8+10+8) = 3300/26 = 126.9231，而非等权中位数 125.0
        check(
            "Test 7b: 端到端 build_calibration_profile 严格满足 cal_v1 与 q ≈ alpha * v_bar 数学自洽",
            val_ok
            and v_bar is not None
            and abs(v_bar - (3300.0 / 26.0)) < 1e-3
            and abs(alp_agy * v_bar - q_agy) / q_agy < 1e-3
            and prof["sources"]["agy"]["median_streaming_tps"] == 125.0
            and prof["date_range"]["from"] == "2026-12-10"
            and prof["date_range"]["to"] == "2026-12-12",
            f"val_ok={val_ok}({val_err}), v_bar={v_bar}, med={prof['sources']['agy']['median_streaming_tps']}, "
            f"alpha*v_bar={alp_agy * v_bar:.4f}, q={q_agy:.4f}",
        )

        # 7c: 两源均空时拒绝构造非法空 date_range
        empty_rejected = False
        try:
            build_calibration_profile(
                SourceExtraction(source="agy"),
                SourceExtraction(source="codex"),
                idle_gap_sec=180,
                bootstrap_iters=0,
            )
        except ValueError:
            empty_rejected = True
        check(
            "Test 7c: 两源均空时拒绝写出非法空字符串 date_range（抛出 ValueError）",
            empty_rejected,
            f"empty_rejected={empty_rejected}",
        )

        # 7d: summarize_usage_records 对齐 Rust calibration.rs（purpose 过滤 + 缺失 active_agent_seconds 计数）
        u_path = tmp_dir / "usage.jsonl"
        u_rows = [
            {"task_id": "t1", "revision": 1, "provider": "dot", "status": "completed", "active_agent_seconds": 100.0},
            {"task_id": "t2", "revision": 1, "provider": "dot", "purpose": "business", "status": "completed", "active_agent_seconds": None},
            {"task_id": "t3", "revision": 1, "provider": "dot", "purpose": "speed_sample", "status": "completed", "active_agent_seconds": 9999.0},
            {"task_id": "t4", "revision": 1, "provider": "gemini_web", "status": "running", "active_agent_seconds": 50.0},
            {"task_id": "t5", "revision": 1, "provider": "gemini_web", "status": "failed", "active_agent_seconds": None},
        ]
        u_path.write_text("\n".join(json.dumps(r) for r in u_rows) + "\n", encoding="utf-8")
        u_sum = summarize_usage_records(u_path)
        check(
            "Test 7d: summarize_usage_records 过滤非 business/非终态并精确计数缺失 active_agent_seconds",
            u_sum is not None
            and u_sum["business_terminal_tasks"] == 3
            and u_sum["excluded_non_business_tasks"] == 1
            and u_sum["excluded_non_terminal_tasks"] == 1
            and u_sum["missing_timing_all"] == 2
            and u_sum["missing_timing_completed"] == 1
            and abs(u_sum["total_active_sec_completed"] - 100.0) < 1e-6
            and u_sum["by_provider"]["dot"]["completed_timing_complete"] is False,
            f"biz={u_sum['business_terminal_tasks'] if u_sum else None}, excl_nb={u_sum['excluded_non_business_tasks'] if u_sum else None}, "
            f"miss_done={u_sum['missing_timing_completed'] if u_sum else None}",
        )

        # 7e: 报告渲染零硬编码且包含动态灵敏度对照与恒等式校验
        rep_md = render_markdown_report(prof, diag_e2e, usage_summary=u_sum)
        check(
            "Test 7e: 报告渲染成功且动态包含加权均速、灵敏度对照表且无硬编码失实表述",
            bool(rep_md)
            and ("> 99.8%" not in rep_md)
            and ("极少数" not in rep_md)
            and ("pure:carbon" in rep_md)
            and (f"{v_bar:.2f} tok/s" in rep_md),
            f"len={len(rep_md)}",
        )

    print(f"\nSELF-TEST SUMMARY: {passed} passed, {failed} failed")
    return failed == 0


def atomic_write_text(target: Path, content: str) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = target.with_name(f".{target.name}.{os.getpid()}.tmp")
    with open(tmp_path, "w", encoding="utf-8", newline="\n") as f:
        f.write(content)
    os.replace(tmp_path, target)


def parse_args(argv: Optional[Sequence[str]] = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(
        description="SuperSwarm MCP V2.2 本机精确账本离线标定与留出集盲验工具（cal_v1）"
    )
    p.add_argument("--agy-conv-dir", type=str, default="", help="AGY conversations/*.db 只读目录")
    p.add_argument("--agy-brain-dir", type=str, default="", help="AGY brain 目录（仅读 transcript.jsonl 元数据头）")
    p.add_argument(
        "--agy-exclude-families",
        type=str,
        default="",
        help="可选：从 AGY 主标定池剔除的模型族（逗号分隔，如 hydrogen）",
    )
    p.add_argument("--codex-sessions-dir", type=str, default="", help="Codex sessions/**/*.jsonl 只读目录")
    p.add_argument("--usage-jsonl", type=str, default="", help="可选：SuperSwarm usage-records.jsonl 仅用于报告三情景试算")
    p.add_argument("--days", type=int, default=DEFAULT_DAYS, help="回溯自然日天数（默认 21）")
    p.add_argument("--idle-gap-sec", type=int, default=DEFAULT_IDLE_GAP_SEC, help="静置切分阈值秒数（默认 180）")
    p.add_argument("--bootstrap-iters", type=int, default=DEFAULT_BOOTSTRAP_ITERS, help="配对簇 Bootstrap 次数（默认 200）")
    p.add_argument("--holdout-ratio", type=float, default=DEFAULT_HOLDOUT_RATIO, help="留出日期占比（默认 0.30）")
    p.add_argument("--seed", type=int, default=DEFAULT_SEED, help="确定性随机种子（默认 42）")
    p.add_argument("--out", type=str, default="", help="输出 cal_v1 脱敏 JSON 路径")
    p.add_argument("--report", type=str, default="", help="输出规范中文标定与盲验 Markdown 报告路径")
    p.add_argument("--self-test", action="store_true", help="运行内置必红注入与回归自测")
    return p.parse_args(argv)


def main(argv: Optional[Sequence[str]] = None) -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    if hasattr(sys.stderr, "reconfigure"):
        sys.stderr.reconfigure(encoding="utf-8")

    args = parse_args(argv)

    if args.self_test:
        ok = run_self_tests()
        if not ok:
            return 1
        # 若仅传 --self-test 且未给数据源参数，自测通过后直接退出
        if not (args.agy_conv_dir or args.codex_sessions_dir):
            return 0

    exclude_families = [
        item.strip().lower()
        for item in (args.agy_exclude_families or "").split(",")
        if item.strip()
    ]
    holdout_ratio = max(0.05, min(0.50, args.holdout_ratio))

    t0 = time.perf_counter()
    agy_ext = (
        extract_agy_source(
            Path(args.agy_conv_dir),
            Path(args.agy_brain_dir) if args.agy_brain_dir else None,
            days=max(1, args.days),
            idle_gap_sec=float(max(10, args.idle_gap_sec)),
            exclude_families=exclude_families,
            holdout_ratio=holdout_ratio,
        )
        if args.agy_conv_dir
        else SourceExtraction(source="agy")
    )
    codex_ext = (
        extract_codex_source(
            Path(args.codex_sessions_dir),
            days=max(1, args.days),
            idle_gap_sec=float(max(10, args.idle_gap_sec)),
        )
        if args.codex_sessions_dir
        else SourceExtraction(source="codex")
    )

    try:
        profile, diagnostics = build_calibration_profile(
            agy_ext=agy_ext,
            codex_ext=codex_ext,
            idle_gap_sec=max(10, args.idle_gap_sec),
            bootstrap_iters=max(0, args.bootstrap_iters),
            holdout_ratio=holdout_ratio,
            seed=args.seed,
        )
    except ValueError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1

    usage_summary = (
        summarize_usage_records(Path(args.usage_jsonl)) if args.usage_jsonl else None
    )

    if args.out:
        out_path = Path(args.out)
        atomic_write_text(
            out_path,
            json.dumps(profile, ensure_ascii=False, indent=2, allow_nan=False) + "\n",
        )
        print(f"Wrote calibration profile ({profile['schema_version']}) -> {out_path}")

    if args.report:
        rep_path = Path(args.report)
        md = render_markdown_report(profile, diagnostics, usage_summary=usage_summary)
        atomic_write_text(rep_path, md)
        print(f"Wrote calibration report -> {rep_path}")

    elapsed = time.perf_counter() - t0
    print(
        f"Calibration completed in {elapsed:.2f}s | "
        f"AGY(sessions={profile['sources']['agy']['sessions']}, segs={profile['sources']['agy']['segments']}, "
        f"v_bar={profile['provider_defaults']['gemini_web']['local_speed_baseline_tps']}, "
        f"med_tps={profile['sources']['agy']['median_streaming_tps']}) | "
        f"Codex(sessions={profile['sources']['codex']['sessions']}, segs={profile['sources']['codex']['segments']}, "
        f"replay_deduped={profile['sources']['codex']['deduped_replay_rows']})"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
