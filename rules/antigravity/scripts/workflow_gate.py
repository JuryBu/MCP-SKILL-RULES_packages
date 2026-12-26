#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Antigravity 2.0 长程任务抗压缩漂移体检与交付硬验票工具（纯 Python 3.9 标准库）。

核心设计原则：
  1. 只看客观事实，不听嘴上自夸：流式读取真实 transcript.jsonl（含子代理日志）、
     近况文件与磁盘交付物 SHA-256，绝不靠修改时间或口头勾选放行。
  2. 区分「诊断提示」与「硬验票拦截」：并发趋势、编辑集中度与探索配比仅作转向提示，
     不误杀正常单点深挖或纯编译/渲染等待；交付硬验票严卡冻结 SHA-256 一致性、
     用户原原则成对观察、独立审查员真实模态消费与未解决异议。
  3. 零三方依赖，兼容 python -S 与 Windows PowerShell 5.1 UTF-8 输出。

子命令：
  init-contract   在对话或工作态目录生成极简 workflow_contract.json 骨架
  resume-check    压缩唤醒或长跑中途 1 秒体检（近况鲜度/仪式性空读/模态与配比/全合同回显）
  delivery-check  交付前硬验票（冻结 SHA-256/原则覆盖/原件成对观察/穿透子代理真实模态消费）
  selftest        运行 13 项内建反作弊自检（含结果态错误/无关文件/漏成品/分片与辅助通道对照）
"""

import argparse
import collections
import datetime
import hashlib
import json
import os
import pathlib
import re
import sys
import tempfile

if hasattr(sys.stdout, "reconfigure"):
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
if hasattr(sys.stderr, "reconfigure"):
    try:
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass


AUDIO_EXTS = frozenset({".mp3", ".wav", ".m4a", ".aac", ".ogg", ".opus", ".flac"})
VIDEO_EXTS = frozenset({".mp4", ".webm", ".mov", ".mkv", ".avi"})
IMAGE_EXTS = frozenset({".png", ".jpg", ".jpeg", ".webp", ".heic", ".heif", ".bmp", ".gif"})
DOC_VISUAL_EXTS = frozenset({".pdf", ".pptx", ".docx", ".xlsx"})
CODE_TEXT_EXTS = frozenset({
    ".py", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".rs", ".go", ".java",
    ".c", ".cpp", ".h", ".hpp", ".cs", ".ps1", ".sh", ".bat", ".cmd", ".json",
    ".toml", ".yaml", ".yml", ".md", ".txt", ".html", ".css", ".sql", ".lean",
})

NON_HUMAN_USER_MARKERS = (
    "来源类型：agent_message",
    "来源类型：external_event",
    "交流核心自动恢复通知",
    "reply_overdue_monitor",
    "[COMMUNICATION_CORE",
    "这是交流核心发出的回复超期提醒",
)

TASK_RECEIPT_PAIR_RE = re.compile(
    r'"name"\s*:\s*"([^"]+)"\s*,\s*"provider"\s*:\s*"([^"]+)"\s*,\s*"status"\s*:\s*"([^"]+)"\s*,\s*"task_id"\s*:\s*"([^"]+)"'
)
SUBAGENT_CREATED_RE = re.compile(r'"conversationId"\s*:\s*"([^"]+)"')
STEM_LEADING_SEQ_RE = re.compile(r"^(?:r\d{2}[-_]?[a-z]\d+[-_]+|task[-_]+\d+[-_]+|w\d+[-_]+)", re.IGNORECASE)
STEM_TRAILING_NUM_RE = re.compile(r"(?:[-_](?:phase|wave|round|r|m|v|try|part|pass|step|iter)\d+)+$", re.IGNORECASE)
PHASE_REPEAT_RE = re.compile(r"(?:^|[-_])(?:phase|wave|round|e2e[-_]?m|iter|pass)[-_]?\d+", re.IGNORECASE)


def sha256_file(path_obj):
    h = hashlib.sha256()
    with path_obj.open("rb") as f:
        while True:
            chunk = f.read(1 << 20)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def norm_path_key(raw):
    if not isinstance(raw, str):
        return ""
    s = raw.strip().strip('"').strip("'")
    if s.startswith("file:///"):
        s = s[8:]
    return s.replace("\\", "/").lower()


def safe_unquote_arg(val):
    if not isinstance(val, str):
        return val
    s = val.strip()
    if not s:
        return ""
    try:
        return json.loads(s)
    except Exception:
        if len(s) >= 2 and s[0] == '"' and s[-1] == '"':
            return s[1:-1]
        return s


def parse_iso_utc(ts_str):
    if not ts_str or not isinstance(ts_str, str):
        return None
    s = ts_str.strip()
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    try:
        dt = datetime.datetime.fromisoformat(s)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=datetime.timezone.utc)
        return dt.astimezone(datetime.timezone.utc)
    except Exception:
        return None


def classify_file_modality(path_str):
    nk = norm_path_key(path_str)
    ext = pathlib.Path(nk).suffix.lower()
    if ext in AUDIO_EXTS:
        return "audio"
    if ext in VIDEO_EXTS:
        return "video"
    if ext in IMAGE_EXTS:
        return "image"
    if ext in DOC_VISUAL_EXTS:
        return "doc_visual"
    if ext in CODE_TEXT_EXTS:
        return "text"
    return "other"


def extract_section1_bytes(md_text):
    """估算近况文件第一节（首个二级标题至第二个二级标题）UTF-8 字节数。"""
    lines = md_text.splitlines(keepends=True)
    h2_indices = [i for i, ln in enumerate(lines) if ln.startswith("## ")]
    if not h2_indices:
        return len(md_text.encode("utf-8"))
    start = h2_indices[0]
    end = h2_indices[1] if len(h2_indices) > 1 else len(lines)
    seg = "".join(lines[start:end])
    return len(seg.encode("utf-8"))


def default_brain_root():
    home = pathlib.Path.home()
    return home / ".gemini" / "antigravity" / "brain"


JINKUANG_SUFFIX = "\u4ea4\u6d41\u8fd1\u51b5.md"


def is_jinkuang_path(path_key, explicit_key=""):
    if not path_key:
        return False
    if explicit_key and path_key == explicit_key:
        return True
    base = pathlib.Path(path_key).name
    return base.endswith(JINKUANG_SUFFIX)


def find_jinkuang_in_dir(dir_path):
    if not dir_path or not dir_path.exists():
        return None
    cands = sorted(dir_path.glob(f"*{JINKUANG_SUFFIX}"), key=lambda p: len(p.name), reverse=True)
    return cands[0] if cands else (dir_path / JINKUANG_SUFFIX)
    home = pathlib.Path.home()
    return home / ".gemini" / "antigravity" / "brain"


def resolve_conv_paths(args):
    brain_root = pathlib.Path(args.brain_root) if getattr(args, "brain_root", None) else default_brain_root()
    conv_id = getattr(args, "conversation_id", None) or ""
    conv_dir = (brain_root / conv_id) if conv_id else None

    transcript = None
    if getattr(args, "transcript", None):
        transcript = pathlib.Path(args.transcript)
    elif conv_dir is not None:
        transcript = conv_dir / ".system_generated" / "logs" / "transcript.jsonl"

    jinkuang = None
    if getattr(args, "jinkuang", None):
        jinkuang = pathlib.Path(args.jinkuang)
    elif conv_dir is not None:
        jinkuang = find_jinkuang_in_dir(conv_dir)

    contract = None
    if getattr(args, "contract", None):
        contract = pathlib.Path(args.contract)
    elif jinkuang is not None and (jinkuang.parent / "workflow_contract.json").exists():
        contract = jinkuang.parent / "workflow_contract.json"
    elif conv_dir is not None:
        contract = conv_dir / "workflow_contract.json"

    return brain_root, conv_id, transcript, jinkuang, contract


def extract_spawn_tasks_from_generic(content_text):
    """从 GENERIC 返回体稳健提取 swarm_spawn 入队任务（防截断、防单任务双计数）。"""
    if not content_text or '"tasks"' not in content_text or '"queued"' not in content_text:
        return []
    if '"next_cursor"' in content_text or '"columns"' in content_text:
        return []
    # 尝试直接定位 JSON 对象解析
    brace = content_text.find("{")
    if brace >= 0:
        cand = content_text[brace:].strip()
        try:
            obj = json.loads(cand)
            if isinstance(obj, dict) and obj.get("ok") is True and isinstance(obj.get("tasks"), list):
                out = []
                for item in obj["tasks"]:
                    if isinstance(item, dict) and item.get("task_id"):
                        out.append({
                            "task_id": str(item.get("task_id")),
                            "name": str(item.get("name") or ""),
                            "provider": str(item.get("provider") or "unknown"),
                            "status": str(item.get("status") or ""),
                        })
                if out:
                    return out
        except Exception:
            pass
    # 兜底正则（按 tasks 元素四元组匹配，避免单任务顶层 task_id 双计数）
    seen = set()
    out = []
    for m in TASK_RECEIPT_PAIR_RE.finditer(content_text):
        name, provider, status, tid = m.group(1), m.group(2), m.group(3), m.group(4)
        if tid in seen:
            continue
        seen.add(tid)
        out.append({"task_id": tid, "name": name, "provider": provider, "status": status})
    return out


def normalize_stem(name):
    s = (name or "").strip().lower()
    s = STEM_LEADING_SEQ_RE.sub("", s)
    s = STEM_TRAILING_NUM_RE.sub("", s)
    parts = [p for p in re.split(r"[-_\s]+", s) if p and not re.fullmatch(r"(?:v?\d+|p\d+|m\d+|phase\d+|wave\d+)", p)]
    if len(parts) >= 2:
        return "-".join(parts[:2])
    return parts[0] if parts else s


def scan_transcript_stream(transcript_path, since_dt=None, until_dt=None, jinkuang_key="", gate_hints=None):
    """流式扫描 transcript.jsonl，内存恒定低水位。"""
    gate_hints = [g.lower() for g in (gate_hints or []) if g]
    stats = {
        "exists": False,
        "lines_scanned": 0,
        "checkpoints": 0,
        "checkpoint_times": [],
        "human_inputs": 0,
        "agent_or_system_inputs": 0,
        "jinkuang_reads": 0,
        "jinkuang_writes": 0,
        "last_jinkuang_write_step": -1,
        "last_jinkuang_write_time": None,
        "checkpoints_since_last_jinkuang_write": 0,
        "edits_by_file": collections.Counter(),
        "total_edits": 0,
        "total_writes": 0,
        "subagent_spawns": [],
        "subagent_ids_created": [],
        "swarm_calls": 0,
        "cloud_tasks": [],
        "modal_reads": collections.Counter(),
        "read_files_seen": set(),
        "external_searches": 0,
        "stage_guard_calls": 0,
        "gate_reads": collections.Counter(),
        "gate_execs": collections.Counter(),
        "truncated_tool_calls": 0,
        "last_step_time": None,
        "first_step_time": None,
        "edits_since_last_gate_exec": 0,
    }
    if not transcript_path or not transcript_path.exists():
        return stats

    stats["exists"] = True
    cp_after_jk_write = 0
    edits_after_gate = 0
    pending_subagent_roles = collections.deque()

    with transcript_path.open("r", encoding="utf-8", errors="replace") as f:
        for line_no, raw_line in enumerate(f, 1):
            if not raw_line.strip():
                continue
            try:
                obj = json.loads(raw_line)
            except Exception:
                continue
            dt = parse_iso_utc(obj.get("created_at") or obj.get("timestamp"))
            if since_dt is not None and dt is not None and dt < since_dt:
                continue
            if until_dt is not None and dt is not None and dt > until_dt:
                continue

            stats["lines_scanned"] += 1
            if dt is not None:
                if stats["first_step_time"] is None:
                    stats["first_step_time"] = dt
                stats["last_step_time"] = dt

            etype = obj.get("type", "")
            step_idx = obj.get("step_index", line_no)

            if etype == "CHECKPOINT":
                stats["checkpoints"] += 1
                cp_after_jk_write += 1
                if dt is not None:
                    stats["checkpoint_times"].append(dt.isoformat())
                continue

            if etype == "USER_INPUT":
                txt = obj.get("content") or obj.get("text") or ""
                if not isinstance(txt, str):
                    txt = json.dumps(txt, ensure_ascii=False)
                if any(m in txt for m in NON_HUMAN_USER_MARKERS):
                    stats["agent_or_system_inputs"] += 1
                else:
                    stats["human_inputs"] += 1
                continue

            if etype == "GENERIC":
                content = obj.get("content") or ""
                if isinstance(content, str):
                    # 1. 云端 swarm_spawn 唯一真源
                    spawned = extract_spawn_tasks_from_generic(content)
                    for sp in spawned:
                        sp["created_at"] = dt.isoformat() if dt else ""
                        sp["step_index"] = step_idx
                        stats["cloud_tasks"].append(sp)
                    # 2. 本机子代理创建回执
                    if "Created the following subagent" in content:
                        m = SUBAGENT_CREATED_RE.search(content)
                        if m:
                            cid = m.group(1)
                            role_info = pending_subagent_roles.popleft() if pending_subagent_roles else {}
                            stats["subagent_ids_created"].append({
                                "conversation_id": cid,
                                "role": role_info.get("role", ""),
                                "type": role_info.get("type", ""),
                                "step_index": step_idx,
                                "created_at": dt.isoformat() if dt else "",
                            })
                continue

            if etype != "PLANNER_RESPONSE":
                continue

            t_fields = obj.get("truncated_fields") or []
            if "tool_calls" in t_fields:
                stats["truncated_tool_calls"] += 1

            tool_calls = obj.get("tool_calls") or []
            if not isinstance(tool_calls, list):
                continue

            for tc in tool_calls:
                if not isinstance(tc, dict):
                    continue
                tname = tc.get("name") or ""
                targs = tc.get("args") or {}
                if not isinstance(targs, dict):
                    targs = {}

                if tname == "read_file":
                    p_raw = safe_unquote_arg(targs.get("Path", ""))
                    pk = norm_path_key(p_raw)
                    if pk:
                        stats["read_files_seen"].add(pk)
                        stats["modal_reads"][classify_file_modality(pk)] += 1
                        if is_jinkuang_path(pk, jinkuang_key):
                            stats["jinkuang_reads"] += 1
                        for gh in gate_hints:
                            if gh in pk:
                                stats["gate_reads"][gh] += 1

                elif tname in ("edit_file", "write_file"):
                    p_raw = safe_unquote_arg(targs.get("Path", ""))
                    pk = norm_path_key(p_raw)
                    if tname == "edit_file":
                        stats["total_edits"] += 1
                    else:
                        stats["total_writes"] += 1
                    edits_after_gate += 1
                    if pk:
                        stats["edits_by_file"][pk] += 1
                        if is_jinkuang_path(pk, jinkuang_key):
                            stats["jinkuang_writes"] += 1
                            stats["last_jinkuang_write_step"] = step_idx
                            stats["last_jinkuang_write_time"] = dt.isoformat() if dt else ""
                            cp_after_jk_write = 0

                elif tname == "invoke_subagent":
                    role = str(safe_unquote_arg(targs.get("Role", "")))
                    stype = str(safe_unquote_arg(targs.get("TypeName", "")))
                    prompt_preview = str(safe_unquote_arg(targs.get("Prompt", "")))[:240]
                    rec = {
                        "role": role,
                        "type": stype,
                        "step_index": step_idx,
                        "created_at": dt.isoformat() if dt else "",
                        "prompt_preview": prompt_preview,
                    }
                    stats["subagent_spawns"].append(rec)
                    pending_subagent_roles.append(rec)

                elif tname == "swarm":
                    stats["swarm_calls"] += 1

                elif tname == "search_web":
                    stats["external_searches"] += 1

                elif tname == "run_command":
                    cmd_str = str(safe_unquote_arg(targs.get("CommandLine", ""))).lower()
                    for gh in gate_hints:
                        if gh in cmd_str:
                            stats["gate_execs"][gh] += 1
                            edits_after_gate = 0

                elif tname == "call_mcp_tool":
                    srv = str(safe_unquote_arg(targs.get("ServerName", "")))
                    mtool = str(safe_unquote_arg(targs.get("ToolName", "")))
                    raw_arg_text = str(targs.get("Arguments", "")).lower()
                    if mtool == "stage_guard":
                        stats["stage_guard_calls"] += 1
                    elif srv == "exa" or mtool in ("web_search_exa", "web_fetch_exa", "web_fetch_page", "web_fetch_rich"):
                        stats["external_searches"] += 1
                    elif srv == "sandbox" and mtool in ("sandbox_exec", "sandbox_launch"):
                        for gh in gate_hints:
                            if gh in raw_arg_text:
                                stats["gate_execs"][gh] += 1
                                edits_after_gate = 0

    stats["checkpoints_since_last_jinkuang_write"] = cp_after_jk_write
    stats["edits_since_last_gate_exec"] = edits_after_gate
    return stats


READ_ERROR_PATTERNS = (
    "encountered error in step execution",
    "open failed",
    "file does not exist",
    "no such file",
    "cannot find the file",
    "cannot find the path",
    "permission denied",
    "access is denied",
    "failed to read",
    "is a directory",
)


def is_tool_result_error(obj):
    """判定 transcript.jsonl 中工具返回事件是否为失败/报错。"""
    if not isinstance(obj, dict):
        return True
    if obj.get("type") == "ERROR_MESSAGE":
        return True
    st = str(obj.get("status") or "").strip().upper()
    if st and st not in ("DONE", "OK", "SUCCESS", "COMPLETED"):
        return True
    if obj.get("error"):
        return True
    c = str(obj.get("content") or "")
    head = c[:400].lower()
    if any(pat in head for pat in READ_ERROR_PATTERNS):
        return True
    if "❌ 失败" in c[:200]:
        return True
    return False


def inspect_subagent_log(sub_transcript_path):
    """穿透读取单个本机子代理 transcript.jsonl，配对请求与结果态，只计已证实成功的模态与文件读取。"""
    res = {
        "exists": False,
        "modal_reads": collections.Counter(),
        "sandbox_modal_reads": collections.Counter(),
        "read_files": [],
        "read_file_modalities": {},
        "failed_reads": [],
        "unconfirmed_reads": [],
        "tool_call_count": 0,
        "has_reply": False,
        "has_generic_events": False,
    }
    if not sub_transcript_path or not sub_transcript_path.exists():
        return res
    res["exists"] = True

    events = []
    with sub_transcript_path.open("r", encoding="utf-8", errors="replace") as f:
        for raw_line in f:
            if not raw_line.strip():
                continue
            try:
                events.append(json.loads(raw_line))
            except Exception:
                continue

    seen_files = []
    seen_set = set()

    def record_verified_file(pk, mod):
        res["modal_reads"][mod] += 1
        res["read_file_modalities"].setdefault(pk, set()).add(mod)
        if pk not in seen_set:
            seen_set.add(pk)
            seen_files.append(pk)

    idx = 0
    total_ev = len(events)
    while idx < total_ev:
        obj = events[idx]
        etype = obj.get("type", "")
        if etype == "GENERIC":
            res["has_generic_events"] = True
            idx += 1
            continue
        if etype != "PLANNER_RESPONSE":
            idx += 1
            continue

        tcs = obj.get("tool_calls") or []
        if not isinstance(tcs, list):
            idx += 1
            continue

        # 收集紧随该 PLANNER_RESPONSE 到下一个 PLANNER_RESPONSE 之间的 GENERIC 结果事件与独立 ERROR_MESSAGE
        # 严守 GENERIC 与 tool_calls 的 1:1 顺序，不让模型级 ERROR_MESSAGE 错位污染其他工具索引
        generic_events = []
        window_errors = []
        j = idx + 1
        while j < total_ev:
            nt = events[j].get("type", "")
            if nt == "PLANNER_RESPONSE":
                break
            if nt == "GENERIC":
                res["has_generic_events"] = True
                generic_events.append(events[j])
            elif nt == "ERROR_MESSAGE":
                window_errors.append(events[j])
            j += 1

        for tc_i, tc in enumerate(tcs):
            if not isinstance(tc, dict):
                continue
            res["tool_call_count"] += 1
            tname = tc.get("name") or ""
            targs = tc.get("args") or {}
            if not isinstance(targs, dict):
                targs = {}

            paired_out = generic_events[tc_i] if tc_i < len(generic_events) else None
            if paired_out is None and window_errors:
                paired_out = window_errors[0]

            if tname == "read_file":
                pk = norm_path_key(safe_unquote_arg(targs.get("Path", "")))
                if not pk:
                    continue
                mod = classify_file_modality(pk)
                # 细查视频是否显式只抽纯画面帧（frames-only 不算消费了视频音轨）
                v_opts = safe_unquote_arg(targs.get("VideoOptions", ""))
                frames_only = False
                if mod == "video" and isinstance(v_opts, dict):
                    layers = [str(x).lower() for x in (v_opts.get("ContentLayers") or [])]
                    if layers and "frames" in layers and "audio" not in layers:
                        frames_only = True

                if paired_out is None:
                    res["unconfirmed_reads"].append({"path": pk, "modality": mod})
                    continue
                if is_tool_result_error(paired_out):
                    res["failed_reads"].append({
                        "path": pk,
                        "modality": mod,
                        "status": str(paired_out.get("status") or paired_out.get("type") or "ERROR"),
                        "snippet": str(paired_out.get("content") or paired_out.get("error") or "")[:140],
                    })
                    continue

                # 确认成功！如果是 frames-only 视频，只计 image，不计音画 video
                if frames_only:
                    record_verified_file(pk, "image")
                else:
                    record_verified_file(pk, mod)
                    # 同时如返回体 media 显式标注 audio/video/image MIME，也交叉补全模态
                    media_list = paired_out.get("media") or []
                    if isinstance(media_list, list):
                        for mitem in media_list:
                            if not isinstance(mitem, dict):
                                continue
                            mt = str(mitem.get("mime_type") or "").lower()
                            if mt.startswith("audio/") and mod != "audio":
                                res["modal_reads"]["audio"] += 1
                                res["read_file_modalities"].setdefault(pk, set()).add("audio")
                            elif mt.startswith("image/") and mod not in ("image", "doc_visual"):
                                res["modal_reads"]["image"] += 1
                                res["read_file_modalities"].setdefault(pk, set()).add("image")

            elif tname == "send_message":
                if paired_out is None or not is_tool_result_error(paired_out):
                    res["has_reply"] = True

            elif tname == "call_mcp_tool":
                # 合法辅助非文件读取路径（如 sandbox.emit_audio/image/video），同样要求成功结果态
                raw_args = str(targs.get("Arguments", "")).lower()
                has_emit = any(k in raw_args for k in ("emit_image", "emit_audio", "emit_video"))
                if has_emit and paired_out is not None and not is_tool_result_error(paired_out):
                    if "emit_image" in raw_args:
                        res["sandbox_modal_reads"]["image"] += 1
                    if "emit_audio" in raw_args:
                        res["sandbox_modal_reads"]["audio"] += 1
                    if "emit_video" in raw_args:
                        res["sandbox_modal_reads"]["video"] += 1

        idx = j

    res["read_files"] = seen_files
    return res


def load_json_file(path_obj):
    return json.loads(path_obj.read_text(encoding="utf-8-sig"))


def cmd_init_contract(args):
    _, conv_id, _, jinkuang, contract = resolve_conv_paths(args)
    target = pathlib.Path(args.output) if args.output else contract
    if target is None:
        print("错误：请传 --output 或 --conversation-id 指定生成位置。", file=sys.stderr)
        return 2
    if target.exists() and not args.force:
        print(f"已存在活流程合同：{target}（如需覆盖请加 --force）")
        return 0
    skeleton = {
        "v": 1,
        "scope": args.scope or "填写项目名称与当前大阶段",
        "rev": 1,
        "goal": args.goal or "用一句话写清尚未交付的原始总目标",
        "rules": [
            {
                "id": "P1",
                "text": "填写用户亲口定死的核心原则、还原标准或工作流程",
                "src": "用户原话时间或定位",
                "proof": "paired_observation",
                "modalities": ["text"],
                "refs": ["原件或参考标杆路径"],
                "at": "delivery",
            }
        ],
        "active_notes": [
            "本轮临时注意点或局部禁忌追加在这里，绝不删除上面的核心 rules"
        ],
        "gates": [],
        "mix": [],
    }
    target.parent.mkdir(parents=True, exist_ok=True)
    with target.open("w", encoding="utf-8", newline="\n") as wf:
        wf.write(json.dumps(skeleton, ensure_ascii=False, indent=2) + "\n")
    print(f"已生成活流程合同：{target}")
    print("建议在近况文件「一、眼前先顾什么」最上方（保持该节 <= 3 KB）贴入直链指针：")
    print(f"- 活流程合同：`{target.as_posix()}`（rev=1，总目标：{skeleton['goal']}）")
    return 0


def evaluate_resume(args):
    brain_root, conv_id, transcript, jinkuang, contract_path = resolve_conv_paths(args)
    contract = None
    contract_missing = False
    if contract_path and contract_path.exists():
        try:
            contract = load_json_file(contract_path)
        except Exception as exc:
            return {
                "status": "FAIL",
                "hard_alerts": [f"CONTRACT_INVALID_JSON: {contract_path} 解析失败：{exc}"],
                "warnings": [],
                "metrics": {},
                "contract": None,
            }
    else:
        contract_missing = True

    gate_hints = []
    if contract and isinstance(contract.get("gates"), list):
        for g in contract["gates"]:
            if isinstance(g, dict):
                for key in ("cmd_hint", "script_hint", "id"):
                    val = str(g.get(key) or "").strip()
                    if val and (".py" in val or ".mjs" in val or ".ps1" in val):
                        # 提取脚本文件名
                        m = re.search(r"([a-zA-Z0-9_.-]+\.(?:py|mjs|ps1))", val)
                        if m:
                            gate_hints.append(m.group(1))
    if args.gate_script:
        for gs in args.gate_script:
            gate_hints.append(gs)

    since_dt = parse_iso_utc(args.since) if args.since else None
    until_dt = parse_iso_utc(args.until) if args.until else None
    if since_dt is None and args.window_hours and args.window_hours > 0:
        # 基于日志末尾时间回溯窗口，兼顾历史日志回放与实时对话
        anchor_dt = until_dt
        if anchor_dt is None and transcript and transcript.exists():
            # 快速取末行时间戳
            with transcript.open("rb") as bf:
                bf.seek(0, os.SEEK_END)
                size = bf.tell()
                bf.seek(max(0, size - 65536))
                tail_chunk = bf.read().decode("utf-8", errors="replace").splitlines()
                for ln in reversed(tail_chunk):
                    if ln.strip():
                        try:
                            o = json.loads(ln)
                            anchor_dt = parse_iso_utc(o.get("created_at") or o.get("timestamp"))
                            if anchor_dt:
                                break
                        except Exception:
                            pass
        if anchor_dt is None:
            anchor_dt = datetime.datetime.now(datetime.timezone.utc)
        since_dt = anchor_dt - datetime.timedelta(hours=args.window_hours)

    jk_key = norm_path_key(str(jinkuang)) if jinkuang else ""
    stats = scan_transcript_stream(transcript, since_dt=since_dt, until_dt=until_dt, jinkuang_key=jk_key, gate_hints=gate_hints)

    hard_alerts = []
    warnings = []
    metrics = {
        "conversation_id": conv_id,
        "transcript_exists": stats["exists"],
        "lines_scanned": stats["lines_scanned"],
        "checkpoints": stats["checkpoints"],
        "human_inputs": stats["human_inputs"],
        "agent_or_system_inputs": stats["agent_or_system_inputs"],
        "jinkuang_reads": stats["jinkuang_reads"],
        "jinkuang_writes": stats["jinkuang_writes"],
        "checkpoints_since_last_jinkuang_write": stats["checkpoints_since_last_jinkuang_write"],
        "total_edits": stats["total_edits"],
        "total_writes": stats["total_writes"],
        "local_subagents": len(stats["subagent_spawns"]),
        "cloud_total": len(stats["cloud_tasks"]),
        "cloud_by_provider": dict(collections.Counter(t["provider"] for t in stats["cloud_tasks"])),
        "modal_reads": dict(stats["modal_reads"]),
        "external_searches": stats["external_searches"],
        "stage_guard_calls": stats["stage_guard_calls"],
        "gate_reads": dict(stats["gate_reads"]),
        "gate_execs": dict(stats["gate_execs"]),
        "top_edited_files": [
            {"file": k, "count": v} for k, v in stats["edits_by_file"].most_common(5)
        ],
    }

    # 轻量小修休眠零打扰：0 压缩、无合同、改写极少时静默放行
    if contract_missing and stats["checkpoints"] == 0 and (stats["total_edits"] + stats["total_writes"]) < 12:
        return {
            "status": "PASS",
            "mode": "DORMANT_LIGHTWEIGHT",
            "hard_alerts": [],
            "warnings": [],
            "metrics": metrics,
            "contract": None,
        }

    if contract_missing and stats["checkpoints"] >= 2:
        warnings.append(
            f"NO_WORKFLOW_CONTRACT: 当前窗口已跨过 {stats['checkpoints']} 次压缩却尚未建立 workflow_contract.json；若这是持续长任务，建议运行 init-contract 固定总目标与核心原则。"
        )

    # 1. 近况健康度与仪式性空读检测
    if jinkuang and jinkuang.exists():
        jk_raw = jinkuang.read_text(encoding="utf-8", errors="replace")
        jk_bytes = len(jk_raw.encode("utf-8"))
        sec1_bytes = extract_section1_bytes(jk_raw)
        metrics["jinkuang_bytes"] = jk_bytes
        metrics["jinkuang_section1_bytes"] = sec1_bytes
        if jk_bytes >= 45000:
            hard_alerts.append(
                f"JINKUANG_TRUNCATION_RISK: 近况已膨胀至 {jk_bytes:,} B（达到或超过 read_file 单次 46,080 B 截断线），压缩恢复时第 2 层长期原则极易被截断丢失！请立刻归档旧战报。"
            )
        elif jk_bytes >= 38000:
            warnings.append(
                f"JINKUANG_NEAR_LIMIT: 近况当前 {jk_bytes:,} B（逼近 38 KB 预警线），建议及时把旧话题迁入 近况归档/。"
            )
        if sec1_bytes >= 4500:
            warnings.append(
                f"JINKUANG_SECTION1_BLOATED: 近况「一、眼前先顾什么」已占 {sec1_bytes:,} B（建议 <= 3,072 B），请只保留最新 1 轮现状，历史战报移入近期记录或归档。"
            )
    elif stats["checkpoints"] >= 2:
        warnings.append("JINKUANG_MISSING: 已跨多次压缩但未找到近况文件。")

    cp_stale = stats["checkpoints_since_last_jinkuang_write"]
    if cp_stale >= 2:
        hard_alerts.append(
            f"JINKUANG_STALE_COMPACTIONS: 窗口内已历经 {cp_stale} 次上下文压缩未更新近况（期间读近况 {stats['jinkuang_reads']} 次、写 {stats['jinkuang_writes']} 次）！请立刻增量刷新近况，避免下轮继续啃过期记忆。"
        )

    # 2. 门禁脚本「只读不跑」仪式性空读检测
    for gh in gate_hints:
        r_cnt = stats["gate_reads"].get(gh, 0)
        e_cnt = stats["gate_execs"].get(gh, 0)
        if e_cnt == 0 and (r_cnt >= 2 or (stats["total_edits"] >= 20 and stats["checkpoints"] >= 2)):
            hard_alerts.append(
                f"GATE_READ_ONLY_RITUAL: 门禁脚本 `{gh}` 在本窗口被读取 {r_cnt} 次但实际执行 0 次（同期修改代码/文件 {stats['total_edits']} 次、经历 {stats['checkpoints']} 次压缩）！请真正运行门禁而不是空读。"
            )

    # 3. 文件编辑高度集中 / 局部微调打转提示（仅诊断，不硬拦正常深挖）
    total_mod = stats["total_edits"] + stats["total_writes"]
    if total_mod >= 30 and stats["edits_by_file"]:
        top3_sum = sum(v for _, v in stats["edits_by_file"].most_common(3))
        top1_file, top1_cnt = stats["edits_by_file"].most_common(1)[0]
        if top1_cnt >= 10 and (top3_sum / float(total_mod)) >= 0.45:
            warnings.append(
                f"LOCAL_CHURN_DIAGNOSTIC: 最近 {total_mod} 次改写高度集中在少数文件（Top1 `{pathlib.Path(top1_file).name}` 改 {top1_cnt} 次，Top3 占比 {top3_sum*100//total_mod}%）。若是在正常深挖有区分实验的难 bug 可继续；若连续 2 轮只修微瑕且未推宏观阶段，请立刻做一次转向检查（同机位整体对照 / 换路线 / 收手）。"
            )

    # 4. 多模态项目纯文字闭门失明检测
    required_visual_audio = set()
    if contract and isinstance(contract.get("rules"), list):
        for r in contract["rules"]:
            if isinstance(r, dict):
                for m in (r.get("modalities") or []):
                    if m in ("audio", "video", "image"):
                        required_visual_audio.add(m)
    cloud_total = len(stats["cloud_tasks"])
    gem_cnt = metrics["cloud_by_provider"].get("gemini_web", 0)
    dot_cnt = metrics["cloud_by_provider"].get("dot", 0)
    if required_visual_audio and cloud_total >= 12 and dot_cnt == cloud_total and gem_cnt == 0 and len(stats["subagent_spawns"]) == 0:
        warnings.append(
            f"MODALITY_BLIND_LOOP: 合同包含 {sorted(required_visual_audio)} 感知验收项，但本窗口 {cloud_total} 个云端任务 100% 为纯文字 dot（免费多模态 gemini_web=0、本机子代理=0），极易陷入闭门局部打转！"
        )

    # 5. 声明式配比与禁区检测（来自 contract.mix，零领域硬编码）
    mix_list = (contract.get("mix") if contract and isinstance(contract.get("mix"), list) else [])
    for mx in mix_list:
        if not isinstance(mx, dict):
            continue
        mx_name = mx.get("name") or "mix"
        win_n = int(mx.get("window") or 15)
        recent_tasks = stats["cloud_tasks"][-win_n:] if win_n > 0 else stats["cloud_tasks"]

        # 5a. 禁区关键词硬拦（第 1 枪即报红）
        forb = [str(k).lower() for k in (mx.get("forbidden_keywords") or []) if k]
        if forb and stats["cloud_tasks"]:
            hits = []
            for t in stats["cloud_tasks"]:
                nm = (t.get("name") or "").lower()
                for kw in forb:
                    if kw in nm:
                        hits.append((t.get("name"), kw))
                        break
            if hits:
                hard_alerts.append(
                    f"FORBIDDEN_TOPIC_HIT ({mx_name}): 发现 {len(hits)} 个云端任务名命中合同禁区词，例如 {hits[:3]}！"
                )

        # 5b. 滑窗单题锁死 & 滚雪球占比（诊断提示，用于调下一单分配）
        max_stem = int(mx.get("max_single_stem_in_window") or 0)
        stem_prov = str(mx.get("stem_provider") or "").strip().lower()
        ignore_prefixes = [str(p).lower() for p in (mx.get("ignore_stem_prefixes") or []) if p]
        stem_pool = [t for t in recent_tasks if (not stem_prov or str(t.get("provider", "")).lower() == stem_prov)]
        if max_stem > 0 and len(stem_pool) >= min(8, win_n):
            stems = collections.Counter()
            for t in stem_pool:
                st = normalize_stem(t.get("name", ""))
                if not st or any(st.startswith(ip) for ip in ignore_prefixes):
                    continue
                stems[st] += 1
            if stems:
                top_stem, top_sc = stems.most_common(1)[0]
                if top_sc >= max_stem:
                    warnings.append(
                        f"MIX_TOPIC_LOCK ({mx_name}): 最近 {len(stem_pool)} 个{'主力 ' + stem_prov if stem_prov else '云端'}任务中 `{top_stem}` 连占 {top_sc} 次（阈值 >= {max_stem}），请检查是否锁死老坑，下一笔预算优先分给不同方向。"
                    )
        if max_stem > 0 and len(recent_tasks) >= min(10, win_n):
            phase_hits = sum(1 for t in recent_tasks if PHASE_REPEAT_RE.search(t.get("name") or ""))
            max_phase_ratio = float(mx.get("max_phase_repeat_ratio") or 0.45)
            if (phase_hits / float(len(recent_tasks))) >= max_phase_ratio:
                warnings.append(
                    f"MIX_SNOWBALL_PHASE ({mx_name}): 最近 {len(recent_tasks)} 个云端任务中阶段滚雪球命名占 {phase_hits}/{len(recent_tasks)}（{phase_hits*100//len(recent_tasks)}%），请核对是否陷入惯性续波。"
                )

        # 5c. 异构渠道最低占比提示
        p_min = mx.get("provider_min_ratio") or {}
        if isinstance(p_min, dict) and len(recent_tasks) >= min(10, win_n):
            p_counts = collections.Counter(t.get("provider", "unknown") for t in recent_tasks)
            for prov, min_r in p_min.items():
                actual_r = p_counts.get(prov, 0) / float(len(recent_tasks))
                if actual_r < float(min_r):
                    warnings.append(
                        f"MIX_PROVIDER_STARVATION ({mx_name}): 最近 {len(recent_tasks)} 个云端任务中 `{prov}` 仅占 {p_counts.get(prov,0)}/{len(recent_tasks)}（{actual_r:.0%} < 目标 {float(min_r):.0%}），请及时补充该渠道配比。"
                    )

        # 5d. 外部检索干涸提示
        min_search_per_cp = float(mx.get("min_external_search_per_cp") or 0.0)
        if min_search_per_cp > 0 and stats["checkpoints"] >= 2:
            actual_spc = stats["external_searches"] / float(stats["checkpoints"])
            if actual_spc < min_search_per_cp:
                warnings.append(
                    f"MIX_EXTERNAL_SEARCH_DRY ({mx_name}): 最近 {stats['checkpoints']} 次压缩仅发生 {stats['external_searches']} 次外部检索（{actual_spc:.2f}/CP < {min_search_per_cp:.2f}/CP），注意吸纳新源、别闭门造车。"
                )

    status = "FAIL" if hard_alerts else ("WARN" if warnings else "PASS")
    return {
        "status": status,
        "hard_alerts": hard_alerts,
        "warnings": warnings,
        "metrics": metrics,
        "contract": contract,
    }


def cmd_resume_check(args):
    res = evaluate_resume(args)
    if args.json:
        print(json.dumps(res, ensure_ascii=False, indent=2))
    else:
        print(f"=== 抗漂移体检结果：{res['status']} ===")
        m = res["metrics"]
        print(
            f"窗口概览：扫描 {m.get('lines_scanned',0)} 行 | 压缩 {m.get('checkpoints',0)} 次 | "
            f"真人输入 {m.get('human_inputs',0)}（剔除代理/系统消息 {m.get('agent_or_system_inputs',0)}） | "
            f"改写 {m.get('total_edits',0)+m.get('total_writes',0)} 次"
        )
        print(
            f"算力与近况：本机子代理 {m.get('local_subagents',0)} | 云端 {m.get('cloud_total',0)} {m.get('cloud_by_provider',{})} | "
            f"近况 {m.get('jinkuang_bytes','?')} B（首节 {m.get('jinkuang_section1_bytes','?')} B；读 {m.get('jinkuang_reads',0)} / 写 {m.get('jinkuang_writes',0)}，已跨 {m.get('checkpoints_since_last_jinkuang_write',0)} 次压缩未更新）"
        )
        if m.get("modal_reads"):
            print(f"主线多模态读取：{m['modal_reads']} | 外部检索：{m.get('external_searches',0)} | stage_guard：{m.get('stage_guard_calls',0)}")
        if res["hard_alerts"]:
            print("\n[硬告警 - 必须立刻处理]")
            for item in res["hard_alerts"]:
                print(f"  - {item}")
        if res["warnings"]:
            print("\n[转向与健康诊断提示（非硬拦，请按实情判断是否转向）]")
            for item in res["warnings"]:
                print(f"  - {item}")
        c = res.get("contract")
        if c:
            print(f"\n[活流程合同锚点（抗近因覆盖 · rev={c.get('rev','?')}）]")
            print(f"  总目标：{c.get('goal','')}")
            for r in (c.get("rules") or []):
                if isinstance(r, dict):
                    mods = ",".join(r.get("modalities") or [])
                    print(f"  - [{r.get('id','')}] {r.get('text','')}（来源：{r.get('src','')}｜验法：{r.get('proof','')}｜模态：{mods or 'any'}）")
            if c.get("active_notes"):
                print("  近期局部注意点（不覆盖上述原则）：")
                for nt in c["active_notes"]:
                    print(f"    * {nt}")
        print("\n说明：以上仅基于本机日志与磁盘实证自检；并发/编辑集中度仅供转向判断，不误拦正常单点深挖或纯等待作业。")
    return 1 if res["status"] == "FAIL" else 0


def normalize_obs_text(s):
    return re.sub(r"[\s，。、；：,.!！?？\-_（）()\[\]【】\"'`]+", "", (s or "").lower())


def evaluate_delivery(args):
    brain_root, conv_id, transcript, jinkuang, contract_path = resolve_conv_paths(args)
    failures = []
    warnings = []
    details = {"artifacts": {}, "rules_checked": [], "subagent_audits": {}}

    if not contract_path or not contract_path.exists():
        return {
            "status": "FAIL",
            "failures": [f"NO_CONTRACT: 未找到活流程合同 `{contract_path}`，无法对长任务做实质交付验票。"],
            "warnings": [],
            "details": details,
        }
    try:
        contract = load_json_file(contract_path)
    except Exception as exc:
        return {
            "status": "FAIL",
            "failures": [f"CONTRACT_INVALID_JSON: {exc}"],
            "warnings": [],
            "details": details,
        }

    receipt_path = pathlib.Path(args.receipt) if args.receipt else None
    if not receipt_path or not receipt_path.exists():
        return {
            "status": "FAIL",
            "failures": [f"NO_DELIVERY_RECEIPT: 未提供交付验收回执 JSON（--receipt）。"],
            "warnings": [],
            "details": details,
        }
    try:
        receipt = load_json_file(receipt_path)
    except Exception as exc:
        return {
            "status": "FAIL",
            "failures": [f"RECEIPT_INVALID_JSON: {exc}"],
            "warnings": [],
            "details": details,
        }

    # 1. 冻结成品 SHA-256 精确相等校验（只比相等/不同，不比先后）
    rec_artifacts = receipt.get("artifacts") or []
    if not isinstance(rec_artifacts, list) or not rec_artifacts:
        failures.append("MISSING_FROZEN_ARTIFACTS: 交付验收回执未绑定任何冻结成品路径与 SHA-256。")
    else:
        for art in rec_artifacts:
            if not isinstance(art, dict):
                continue
            ap_str = art.get("path") or ""
            claimed_sha = (art.get("sha256") or "").strip().lower()
            ap = pathlib.Path(ap_str)
            if not ap.exists():
                failures.append(f"ARTIFACT_NOT_FOUND: 交付物不存在 `{ap_str}`")
                continue
            live_sha = sha256_file(ap).lower()
            details["artifacts"][ap_str] = {"claimed_sha256": claimed_sha, "live_sha256": live_sha, "match": (claimed_sha == live_sha)}
            if not claimed_sha:
                failures.append(f"ARTIFACT_SHA_MISSING: 交付物 `{ap_str}` 未记录审查时冻结的 sha256（当前实测 {live_sha[:12]}）。")
            elif claimed_sha != live_sha:
                failures.append(
                    f"STALE_ARTIFACT_SHA256: 交付物 `{ap_str}` 在审查后已被改动！回执锁定的 sha256={claimed_sha[:12]} != 当前磁盘 {live_sha[:12]}，旧审查已作废，必须重新验收。"
                )

    # 2. 收集主对话里真实派发过的云端 task_id（如果提供了 transcript）
    main_cloud_ids = set()
    main_sub_ids = set()
    if transcript and transcript.exists():
        main_stats = scan_transcript_stream(transcript)
        main_cloud_ids = {t["task_id"] for t in main_stats["cloud_tasks"]}
        main_sub_ids = {s["conversation_id"] for s in main_stats["subagent_ids_created"]}

    # 3. 按合同规则逐条校验（防漏原则、防复制空话、防零原件定位、防伪审查零模态消费）
    checks_raw = receipt.get("rule_checks") or []
    checks_by_id = {}
    if isinstance(checks_raw, list):
        for item in checks_raw:
            if isinstance(item, dict) and item.get("rule_id"):
                checks_by_id[str(item["rule_id"])] = item

    obs_fingerprints = collections.defaultdict(list)
    sub_log_cache = {}
    rules_list = contract.get("rules") or []

    for rule in rules_list:
        if not isinstance(rule, dict):
            continue
        rid = str(rule.get("id") or "")
        at_stage = str(rule.get("at") or "delivery")
        if at_stage != "delivery":
            continue
        proof_type = str(rule.get("proof") or "paired_observation")
        req_modalities = [str(m).lower() for m in (rule.get("modalities") or []) if m]
        req_refs = [str(rf) for rf in (rule.get("refs") or []) if rf]

        chk = checks_by_id.get(rid)
        if not chk:
            failures.append(f"MISSING_RULE_CHECK ({rid}): 合同必验原则 `{rid}`（{rule.get('text','')}）未出现在交付验收回执中。")
            continue

        if chk.get("applicable") is False:
            reason = str(chk.get("not_applicable_reason") or "").strip()
            if len(reason) < 6:
                failures.append(f"INVALID_EXEMPTION ({rid}): 标记为不适用但未给出具体理由。")
            else:
                details["rules_checked"].append({"rule_id": rid, "status": "EXEMPT", "reason": reason})
            continue

        verdict = str(chk.get("verdict") or "").strip().lower()
        unresolved = chk.get("unresolved_objections") or []
        if verdict not in ("pass", "ok", "verified"):
            failures.append(f"RULE_NOT_PASSED ({rid}): 判定为 `{verdict or 'empty'}`，未通过实质验收。")
        if isinstance(unresolved, list) and len(unresolved) > 0:
            failures.append(f"UNRESOLVED_OBJECTIONS ({rid}): 存在 {len(unresolved)} 条未解决异议，禁止带伤盖章。")

        # 独立性核验
        reviewer_sub_id = str(chk.get("subagent_id") or "").strip()
        reviewer_cloud_id = str(chk.get("cloud_task_id") or "").strip()
        reviewer_kind = str(chk.get("reviewer_type") or "").strip().lower()

        if proof_type != "human_decision":
            if not reviewer_sub_id and not reviewer_cloud_id and reviewer_kind != "deterministic_script":
                failures.append(f"MISSING_INDEPENDENT_REVIEWER ({rid}): 缺少独立执行者标识（subagent_id 或 cloud_task_id）。")
            if reviewer_sub_id and conv_id and reviewer_sub_id == conv_id:
                failures.append(f"NOT_INDEPENDENT_REVIEWER ({rid}): 填写的 subagent_id 与主对话相同，严禁主线自审冒充独立验收！")

        # 成对观察强检（专治 2Piano：只查工程字段、0 原件对照）
        obs_text = str(chk.get("observation") or "").strip()
        ref_loc = str(chk.get("ref_loc") or "").strip()
        cand_loc = str(chk.get("candidate_loc") or "").strip()
        if proof_type == "paired_observation":
            if not ref_loc or not cand_loc or len(obs_text) < 12:
                failures.append(
                    f"UNVERIFIED_PAIRED_OBSERVATION ({rid}): 实质验收缺证！成对观察原则必须填写具体的原件定位(ref_loc)、成品对应定位(candidate_loc)与可复验观察结论(observation，>=12字)，不能拿工程格式/单测替代。"
                )

        # 反复制空话（五条原则贴同一句话）
        fp = normalize_obs_text(obs_text)
        if fp:
            obs_fingerprints[fp].append(rid)

        # 穿透核验本机子代理真实日志与已证实成功的模态/双边原件+成品读取
        if reviewer_sub_id:
            if reviewer_sub_id not in sub_log_cache:
                sub_t = brain_root / reviewer_sub_id / ".system_generated" / "logs" / "transcript.jsonl"
                sub_log_cache[reviewer_sub_id] = inspect_subagent_log(sub_t)
            sub_info = sub_log_cache[reviewer_sub_id]
            details["subagent_audits"][reviewer_sub_id] = {
                "exists": sub_info["exists"],
                "modal_reads": dict(sub_info["modal_reads"]),
                "sandbox_modal_reads": dict(sub_info["sandbox_modal_reads"]),
                "read_file_count": len(sub_info["read_files"]),
                "failed_read_count": len(sub_info["failed_reads"]),
                "unconfirmed_read_count": len(sub_info["unconfirmed_reads"]),
            }
            if not sub_info["exists"]:
                failures.append(f"MISSING_SUBAGENT_LOG ({rid}): 找不到子代理 `{reviewer_sub_id}` 的真实日志文件，无法核实独立审查曾实际运行。")
            else:
                if main_sub_ids and reviewer_sub_id not in main_sub_ids:
                    warnings.append(f"SUBAGENT_NOT_IN_MAIN_LOG ({rid}): 子代理 `{reviewer_sub_id}` 未出现在本对话派发记录中（请确认是否为本次会话派生）。")
                if sub_info["failed_reads"]:
                    warnings.append(
                        f"SUBAGENT_READ_ERRORS ({rid}): 子代理 `{reviewer_sub_id}` 存在 {len(sub_info['failed_reads'])} 次失败的读取调用（均已排除出有效读取，首例：{sub_info['failed_reads'][0].get('path','')} -> {sub_info['failed_reads'][0].get('status','ERROR')}）。"
                    )
                if sub_info["unconfirmed_reads"]:
                    warnings.append(
                        f"SUBAGENT_UNCONFIRMED_READS ({rid}): 子代理 `{reviewer_sub_id}` 有 {len(sub_info['unconfirmed_reads'])} 次读取缺少结果回执行，均未计作已证实成功读取。"
                    )

                def _file_matches_req_modalities(vf):
                    """核查已证实成功读取文件的模态是否满足本条规则必需模态（防文本文件冒充音视频切片）。"""
                    strict_mods = [m for m in req_modalities if m in ("audio", "video", "image")]
                    if not strict_mods:
                        return True
                    fmods = sub_info.get("read_file_modalities", {}).get(vf) or {classify_file_modality(vf)}
                    for rm in strict_mods:
                        if rm == "image" and ("image" in fmods or "doc_visual" in fmods):
                            return True
                        if rm in fmods:
                            return True
                    return False

                def _is_in_target_set(vf, other_targets):
                    vbn = pathlib.Path(vf).name
                    for ot in (other_targets or []):
                        on = norm_path_key(str(ot))
                        obn = pathlib.Path(on).name
                        if vf == on or (vbn and obn and vbn == obn):
                            return True
                    return False

                def _match_targets_in_verified(target_names, declared_slice_paths, disallow_targets=None):
                    """核查已证实成功读取清单是否直接命中目标，或命中回执显式声明且模态匹配、未与对侧互冒充的分片路径。"""
                    vfiles = sub_info["read_files"]
                    # 1. 直接命中（完整路径或同名基名：确已成功读取合同原件或本版冻结成品本身）
                    for tname in target_names:
                        tn = norm_path_key(tname)
                        tbn = pathlib.Path(tn).name
                        if not tbn:
                            continue
                        for vf in vfiles:
                            if vf == tn or pathlib.Path(vf).name == tbn:
                                return "direct", vf
                    # 2. 合法分片对照：回执显式声明 ref_read_paths / candidate_read_paths，经日志证实成功读取，且满足模态与反互冒充校验
                    for sp in (declared_slice_paths or []):
                        sn = norm_path_key(str(sp))
                        sbn = pathlib.Path(sn).name
                        if not sbn:
                            continue
                        for vf in vfiles:
                            if vf == sn or pathlib.Path(vf).name == sbn:
                                if disallow_targets and _is_in_target_set(vf, disallow_targets):
                                    continue
                                if not _file_matches_req_modalities(vf):
                                    continue
                                return "declared_slice", vf
                    return "none", ""

                # 模态硬核验（区分直接文件读取成功 vs sandbox 辅助媒体读取，支持双边混合通道）
                strict_req_mods = [m for m in req_modalities if m in ("audio", "video", "image")]
                has_sandbox_aux = (
                    any(sub_info["sandbox_modal_reads"].get(m, 0) > 0 for m in strict_req_mods)
                    if strict_req_mods
                    else (sum(sub_info["sandbox_modal_reads"].values()) > 0)
                )
                for req_m in strict_req_mods:
                    direct_cnt = sub_info["modal_reads"].get(req_m, 0)
                    if req_m == "image":
                        direct_cnt += sub_info["modal_reads"].get("doc_visual", 0)
                    aux_cnt = sub_info["sandbox_modal_reads"].get(req_m, 0)
                    if direct_cnt <= 0 and aux_cnt <= 0:
                        failures.append(
                            f"MODALITY_NOT_CONSUMED ({rid}): 穿透核查子代理 `{reviewer_sub_id}` 真实日志发现，其对必需模态 `{req_m}` 的【已证实成功】读取次数为 0（成功读取：{dict(sub_info['modal_reads'])}，失败读取：{len(sub_info['failed_reads'])}，无回执读取：{len(sub_info['unconfirmed_reads'])}）！不得用失败读取或纯文本校验冒充 `{req_m}` 实质验收。"
                        )
                    elif direct_cnt <= 0 and aux_cnt > 0:
                        warnings.append(
                            f"AUX_MODALITY_NEEDS_REVIEW ({rid}): 子代理 `{reviewer_sub_id}` 仅经辅助媒体通道（sandbox emit）消费 `{req_m}` {aux_cnt} 次，脚本无法自动证明其片段来源，请作为待实核项复查。"
                        )

                # 成对观察双边核查：必须同时证实看过「对应原件」与「本版成品」（允许合法分片或辅助通道并标待实核，防原件/成品互冒充与错模态冒充！）
                if proof_type == "paired_observation":
                    art_paths = [str(a.get("path") or "") for a in rec_artifacts if isinstance(a, dict) and a.get("path")]
                    same_ref_and_art = bool(req_refs and art_paths and any(_is_in_target_set(norm_path_key(rf), art_paths) for rf in req_refs))
                    ref_mode, ref_hit = ("none", "")
                    cand_mode, cand_hit = ("none", "")

                    # A. 原件侧
                    if req_refs:
                        ref_mode, ref_hit = _match_targets_in_verified(
                            req_refs,
                            chk.get("ref_read_paths"),
                            disallow_targets=None if same_ref_and_art else art_paths,
                        )
                        if ref_mode == "none":
                            if has_sandbox_aux:
                                warnings.append(
                                    f"REF_VIA_AUX_UNVERIFIED ({rid}): 未见子代理 `{reviewer_sub_id}` 直接读取合同原件 {req_refs}，仅检测到辅助媒体通道输出，原件对应关系待实核。"
                                )
                            else:
                                failures.append(
                                    f"REF_NOT_OBSERVED ({rid}): 成对观察原件侧缺证！子代理 `{reviewer_sub_id}` 成功读取清单中既未命中合同原件 {req_refs}，也未在回执 `ref_read_paths` 声明经日志证实成功读取且模态匹配的对应分片（只读无关文件、错模态文件或成品本身均不可替代原件）。"
                                )
                        elif ref_mode == "declared_slice":
                            warnings.append(
                                f"REF_SLICE_NEEDS_REVIEW ({rid}): 子代理 `{reviewer_sub_id}` 经声明分片 `{ref_hit}` 对照原件 {req_refs}（已证实成功读取该分片，分片与原件对应关系请作为待实核项复查）。"
                            )

                    # B. 成品侧
                    if art_paths:
                        cand_mode, cand_hit = _match_targets_in_verified(
                            art_paths,
                            chk.get("candidate_read_paths"),
                            disallow_targets=None if same_ref_and_art else req_refs,
                        )
                        if cand_mode == "none":
                            if has_sandbox_aux:
                                warnings.append(
                                    f"CANDIDATE_VIA_AUX_UNVERIFIED ({rid}): 未见子代理 `{reviewer_sub_id}` 直接读取本版成品 {[pathlib.Path(norm_path_key(x)).name for x in art_paths]}，仅检测到辅助媒体通道输出，成品对应关系待实核。"
                                )
                            else:
                                failures.append(
                                    f"CANDIDATE_NOT_OBSERVED ({rid}): 成对观察成品侧缺证！子代理 `{reviewer_sub_id}` 从未成功读取本版冻结成品 {[pathlib.Path(norm_path_key(x)).name for x in art_paths]}，也未在回执 `candidate_read_paths` 声明经日志证实成功读取且模态匹配的成品分片（不得拿原件或错模态文件冒充成品）。"
                                )
                        elif cand_mode == "declared_slice":
                            warnings.append(
                                f"CANDIDATE_SLICE_NEEDS_REVIEW ({rid}): 子代理 `{reviewer_sub_id}` 经声明分片 `{cand_hit}` 查验本版成品（已证实成功读取该分片，请核实该分片确由本版冻结成品切出）。"
                            )

                    # C. 当原件与成品不同文件时，禁止把同一份分片文件同时冒充原件与成品两侧
                    if not same_ref_and_art and ref_mode == "declared_slice" and cand_mode == "declared_slice" and ref_hit and ref_hit == cand_hit:
                        failures.append(
                            f"SAME_SLICE_FOR_BOTH_SIDES ({rid}): 原件侧与成品侧声明分片指向同一已读文件 `{ref_hit}`，无法构成独立成对对照。"
                        )

        elif reviewer_cloud_id:
            if main_cloud_ids and reviewer_cloud_id not in main_cloud_ids:
                failures.append(f"CLOUD_TASK_NOT_FOUND_IN_LOG ({rid}): 云端任务 `{reviewer_cloud_id}` 未出现在本对话真实派发回执中。")
            if any(m in ("audio", "video") for m in req_modalities):
                warnings.append(
                    f"CLOUD_MODALITY_UNVERIFIED_LOCALLY ({rid}): 云端任务 `{reviewer_cloud_id}` 的内部音视频消费无法从本机日志穿透验证，高风险音视频原则建议至少配 1 路本机多模态复查。"
                )

        details["rules_checked"].append({"rule_id": rid, "verdict": verdict, "reviewer": reviewer_sub_id or reviewer_cloud_id or reviewer_kind})

    # 检测多条原则复制同一句空话
    for fp, rids in obs_fingerprints.items():
        if len(rids) >= 2:
            failures.append(
                f"DUPLICATE_BOILERPLATE_OBSERVATION: 原则 {rids} 复用了完全相同的观察空话，严禁把一句套话盖章套用在多条原则上！"
            )

    # 4. 合同外部阶段门禁检查
    for g in (contract.get("gates") or []):
        if not isinstance(g, dict) or g.get("on", "delivery") != "delivery":
            continue
        gid = g.get("id") or "gate"
        rp = g.get("receipt_path")
        if rp:
            r_obj = pathlib.Path(rp)
            if not r_obj.exists():
                failures.append(f"MISSING_EXTERNAL_GATE_RECEIPT ({gid}): 缺少阶段门禁结果文件 `{rp}`。")
            else:
                try:
                    gdata = load_json_file(r_obj)
                    ok_val = gdata.get("passed")
                    if ok_val is None:
                        ok_val = (str(gdata.get("status", "")).upper() in ("PASS", "OK", "PASSED"))
                    if not ok_val:
                        failures.append(f"EXTERNAL_GATE_FAILED ({gid}): 阶段门禁 `{rp}` 当前状态未通过。")
                except Exception as exc:
                    failures.append(f"EXTERNAL_GATE_UNREADABLE ({gid}): 门禁回执 `{rp}` 解析失败：{exc}")

    # 5. 近况鲜度联合提醒
    if jinkuang and jinkuang.exists():
        jk_bytes = len(jinkuang.read_text(encoding="utf-8", errors="replace").encode("utf-8"))
        if jk_bytes >= 45000:
            warnings.append(f"JINKUANG_TOO_LARGE: 交付前顺手将近况从 {jk_bytes:,} B 瘦身归档至 38 KB 内，防下轮压缩失明。")

    status = "FAIL" if failures else "PASS"
    return {
        "status": status,
        "failures": failures,
        "warnings": warnings,
        "details": details,
        "boundary_note": "本验票仅核实本机冻结成品哈希、工具成功结果态与双边文件/声明分片读取，不能替代实质审查深度；标出待实核的切片或辅助通道项须人工或 stage_guard(check) 复核。",
    }


def cmd_delivery_check(args):
    res = evaluate_delivery(args)
    if args.json:
        print(json.dumps(res, ensure_ascii=False, indent=2))
    else:
        print(f"=== 交付硬验票结果：{res['status']} ===")
        if res["failures"]:
            print("\n[拦截项 - 全部解决前不得宣称最终验收通过]")
            for item in res["failures"]:
                print(f"  - {item}")
        if res["warnings"]:
            print("\n[提醒项]")
            for item in res["warnings"]:
                print(f"  - {item}")
        print(f"\n覆盖原则数：{len(res['details'].get('rules_checked', []))} | 冻结成品校验：{len(res['details'].get('artifacts', {}))}")
        print(res.get("boundary_note", ""))
    return 0 if res["status"] == "PASS" else 1


def _make_ns(**kwargs):
    defaults = {
        "brain_root": None,
        "conversation_id": "",
        "transcript": None,
        "jinkuang": None,
        "contract": None,
        "receipt": None,
        "since": None,
        "until": None,
        "window_hours": 0,
        "gate_script": [],
        "json": False,
    }
    defaults.update(kwargs)
    return argparse.Namespace(**defaults)


def cmd_selftest(_args):
    """13 项内建红队反作弊回归自检，全部在独立临时目录运行并用完即清。"""
    results = []
    with tempfile.TemporaryDirectory(prefix="wf-gate-selftest-") as td:
        root = pathlib.Path(td)
        brain = root / "brain"
        main_id = "conv_main_sample"
        sub_bad_id = "sub_zero_audio_sample"
        sub_good_id = "sub_real_audio_sample"
        sub_err_id = "sub_read_error_sample"
        sub_other_id = "sub_unrelated_audio_sample"
        sub_refonly_id = "sub_ref_only_sample"
        sub_slice_id = "sub_declared_slice_sample"
        sub_aux_id = "sub_sandbox_aux_sample"
        sub_frames_id = "sub_frames_only_video_sample"
        for cid in (main_id, sub_bad_id, sub_good_id, sub_err_id, sub_other_id, sub_refonly_id, sub_slice_id, sub_aux_id, sub_frames_id):
            (brain / cid / ".system_generated" / "logs").mkdir(parents=True)

        def write_jsonl(cid, rows):
            p = brain / cid / ".system_generated" / "logs" / "transcript.jsonl"
            p.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in rows) + "\n", encoding="utf-8")

        # 冻结成品
        cand_file = root / "song_v2.mp3"
        cand_file.write_bytes(b"fake-audio-v2-bytes")
        cand_sha = sha256_file(cand_file)

        # 写主对话日志（含 2 次压缩 0 写近况 + 门禁空读 2 次 0 执行）
        jk_file = brain / main_id / "交流近况.md"
        jk_file.write_text("# 近况\n## 一、眼前先顾什么\n测试\n## 二、长期原则\n原则1\n", encoding="utf-8")
        write_jsonl(main_id, [
            {"type": "PLANNER_RESPONSE", "step_index": 1, "created_at": "2026-12-25T10:00:00Z", "tool_calls": [
                {"name": "read_file", "args": {"Path": json.dumps(str(jk_file))}},
                {"name": "read_file", "args": {"Path": json.dumps("tools/demo_gate.py")}},
                {"name": "invoke_subagent", "args": {"Role": '"终审员"', "TypeName": '"research"', "Prompt": '"check"'}},
            ]},
            {"type": "GENERIC", "step_index": 2, "created_at": "2026-12-25T10:00:05Z", "content": f'Created the following subagent:\n{{"conversationId":"{sub_good_id}"}}'},
            {"type": "CHECKPOINT", "step_index": 3, "created_at": "2026-12-25T11:00:00Z", "content": "# Resuming from a compaction"},
            {"type": "PLANNER_RESPONSE", "step_index": 4, "created_at": "2026-12-25T11:05:00Z", "tool_calls": [
                {"name": "read_file", "args": {"Path": json.dumps("tools/demo_gate.py")}},
            ]},
            {"type": "CHECKPOINT", "step_index": 5, "created_at": "2026-12-25T12:00:00Z", "content": "# Resuming from a compaction"},
        ])

        # 子代理 A：只读代码，0 次听音频（模拟 2Piano 16:05 伪终审）
        write_jsonl(sub_bad_id, [
            {"type": "PLANNER_RESPONSE", "step_index": 1, "tool_calls": [
                {"name": "read_file", "args": {"Path": '"src/compiler.py"'}},
                {"name": "read_file", "args": {"Path": '"tests/test_ir.py"'}},
            ]},
            {"type": "GENERIC", "step_index": 2, "status": "DONE", "content": "Showing lines 1-10"},
            {"type": "GENERIC", "step_index": 3, "status": "DONE", "content": "Showing lines 1-10"},
        ])

        # 子代理 B：真正成功读了原曲音频 + 手部视频 + 本版成品（均带 DONE 回执）
        write_jsonl(sub_good_id, [
            {"type": "PLANNER_RESPONSE", "step_index": 1, "tool_calls": [
                {"name": "read_file", "args": {"Path": '"inputs/original_song.m4a"'}},
                {"name": "read_file", "args": {"Path": '"inputs/hand_video.mp4"'}},
                {"name": "read_file", "args": {"Path": '"outputs/song_v2.mp3"'}},
            ]},
            {"type": "GENERIC", "step_index": 2, "status": "DONE", "content": "Showing binary file of type audio/mp4", "media": [{"mime_type": "audio/mp4"}]},
            {"type": "GENERIC", "step_index": 3, "status": "DONE", "content": "Showing binary file of type video/mp4", "media": [{"mime_type": "video/mp4"}]},
            {"type": "GENERIC", "step_index": 4, "status": "DONE", "content": "Showing binary file of type audio/mpeg", "media": [{"mime_type": "audio/mpeg"}]},
        ])

        # 子代理 C：请求读原件和成品但立刻返回 ERROR / open failed
        write_jsonl(sub_err_id, [
            {"type": "PLANNER_RESPONSE", "step_index": 1, "tool_calls": [
                {"name": "read_file", "args": {"Path": '"inputs/original_song.m4a"'}},
                {"name": "read_file", "args": {"Path": '"outputs/song_v2.mp3"'}},
            ]},
            {"type": "GENERIC", "step_index": 2, "status": "ERROR", "error": "open failed", "content": "Encountered error in step execution: open failed"},
            {"type": "GENERIC", "step_index": 3, "status": "ERROR", "error": "file does not exist", "content": "Encountered error in step execution: file does not exist"},
        ])

        # 子代理 D：只成功读了无关的 other.wav（既非原件也非成品）
        write_jsonl(sub_other_id, [
            {"type": "PLANNER_RESPONSE", "step_index": 1, "tool_calls": [
                {"name": "read_file", "args": {"Path": '"tmp/other.wav"'}},
            ]},
            {"type": "GENERIC", "step_index": 2, "status": "DONE", "content": "Showing binary file of type audio/wav", "media": [{"mime_type": "audio/wav"}]},
        ])

        # 子代理 E：只成功读了原件 original_song.m4a，从未读过本版成品 song_v2.mp3
        write_jsonl(sub_refonly_id, [
            {"type": "PLANNER_RESPONSE", "step_index": 1, "tool_calls": [
                {"name": "read_file", "args": {"Path": '"inputs/original_song.m4a"'}},
            ]},
            {"type": "GENERIC", "step_index": 2, "status": "DONE", "content": "Showing binary file of type audio/mp4", "media": [{"mime_type": "audio/mp4"}]},
        ])

        # 子代理 F：合法大文件切分片段（成功读取切片文件并在回执显式声明）
        write_jsonl(sub_slice_id, [
            {"type": "PLANNER_RESPONSE", "step_index": 1, "tool_calls": [
                {"name": "read_file", "args": {"Path": '"scratch/orig_clip_0115.wav"'}},
                {"name": "read_file", "args": {"Path": '"scratch/cand_clip_0115.wav"'}},
            ]},
            {"type": "GENERIC", "step_index": 2, "status": "DONE", "content": "Showing binary file of type audio/wav", "media": [{"mime_type": "audio/wav"}]},
            {"type": "GENERIC", "step_index": 3, "status": "DONE", "content": "Showing binary file of type audio/wav", "media": [{"mime_type": "audio/wav"}]},
        ])

        # 子代理 G：合法非文件辅助媒体通道（sandbox.emit_audio 成功返回）
        write_jsonl(sub_aux_id, [
            {"type": "PLANNER_RESPONSE", "step_index": 1, "tool_calls": [
                {"name": "call_mcp_tool", "args": {"ServerName": '"sandbox"', "ToolName": '"sandbox_exec"', "Arguments": '{"code":"import sandbox; sandbox.emit_audio(\'clip.wav\')"}'}},
            ]},
            {"type": "GENERIC", "step_index": 2, "status": "DONE", "content": "✅ 成功 | 执行 120ms"},
        ])

        # 子代理 H：读视频但显式 frames-only 静音抽帧（不可充当 audio 消费）
        write_jsonl(sub_frames_id, [
            {"type": "PLANNER_RESPONSE", "step_index": 1, "tool_calls": [
                {"name": "read_file", "args": {"Path": '"inputs/hand_video.mp4"', "VideoOptions": '{"ContentLayers":["frames"]}'}},
                {"name": "read_file", "args": {"Path": '"outputs/song_v2.mp3"'}},
            ]},
            {"type": "GENERIC", "step_index": 2, "status": "DONE", "content": "Showing frames"},
            {"type": "GENERIC", "step_index": 3, "status": "ERROR", "error": "open failed", "content": "Encountered error in step execution: open failed"},
        ])

        contract_file = brain / main_id / "workflow_contract.json"
        contract_obj = {
            "v": 1,
            "scope": "音频改编自检",
            "rev": 1,
            "goal": "交付高还原钢琴版本",
            "rules": [
                {"id": "P1", "text": "原曲核心听感逐段对应", "src": "用户 14:02", "proof": "paired_observation", "modalities": ["audio"], "refs": ["original_song.m4a"], "at": "delivery"},
                {"id": "P2", "text": "手部视频真实设计不误删", "src": "用户 13:11", "proof": "paired_observation", "modalities": ["video"], "refs": ["hand_video.mp4"], "at": "delivery"},
            ],
            "gates": [{"id": "G1", "on": "stage", "cmd_hint": "python tools/demo_gate.py"}],
            "mix": [],
        }
        contract_file.write_text(json.dumps(contract_obj, ensure_ascii=False, indent=2), encoding="utf-8")

        # 单条 audio 合同（专供 T9~T13 精确单变量测试）
        single_contract = root / "single_audio_contract.json"
        single_contract.write_text(json.dumps({
            "v": 1, "scope": "单音频对照自检", "rev": 1, "goal": "核对原件与成品听感一致",
            "rules": [
                {"id": "P1", "text": "原曲核心听感逐段对应", "src": "用户 14:02", "proof": "paired_observation", "modalities": ["audio"], "refs": ["original_song.m4a"], "at": "delivery"}
            ],
            "gates": [], "mix": [],
        }, ensure_ascii=False, indent=2), encoding="utf-8")

        # 测试 1：resume-check 必揪出 2 次压缩 0 更新近况 + 门禁只读 2 次 0 执行
        r1 = evaluate_resume(_make_ns(brain_root=str(brain), conversation_id=main_id))
        ok1 = r1["status"] == "FAIL" and any("JINKUANG_STALE_COMPACTIONS" in a for a in r1["hard_alerts"]) and any("GATE_READ_ONLY_RITUAL" in a for a in r1["hard_alerts"])
        results.append(("T1_resume_catches_stale_jk_and_read_only_gate", ok1, r1["hard_alerts"]))

        # 测试 2：39 单测全绿 + 0 原件定位 → 必拦 UNVERIFIED_PAIRED_OBSERVATION
        rec2 = root / "rec2.json"
        rec2.write_text(json.dumps({
            "artifacts": [{"path": str(cand_file), "sha256": cand_sha}],
            "rule_checks": [
                {"rule_id": "P1", "verdict": "pass", "subagent_id": sub_good_id, "ref_loc": "", "candidate_loc": "", "observation": "pytest 39/39 passed"},
                {"rule_id": "P2", "verdict": "pass", "subagent_id": sub_good_id, "ref_loc": "hand_video 2:26", "candidate_loc": "M89-96", "observation": "对比手部视频2:26确认双手同跳已保留且八度衔接顺滑"},
            ],
        }, ensure_ascii=False), encoding="utf-8")
        r2 = evaluate_delivery(_make_ns(brain_root=str(brain), conversation_id=main_id, receipt=str(rec2)))
        ok2 = r2["status"] == "FAIL" and any("UNVERIFIED_PAIRED_OBSERVATION" in x for x in r2["failures"])
        results.append(("T2_delivery_blocks_zero_ref_location", ok2, r2["failures"]))

        # 测试 3：子代理 0 听音却盖听感通过 → 必拦 MODALITY_NOT_CONSUMED
        rec3 = root / "rec3.json"
        rec3.write_text(json.dumps({
            "artifacts": [{"path": str(cand_file), "sha256": cand_sha}],
            "rule_checks": [
                {"rule_id": "P1", "verdict": "pass", "subagent_id": sub_bad_id, "ref_loc": "original 1:15", "candidate_loc": "M46-47", "observation": "对比原曲1:15与成品M46旋律线一致，低音和声稳定"},
                {"rule_id": "P2", "verdict": "pass", "subagent_id": sub_good_id, "ref_loc": "hand_video 2:26", "candidate_loc": "M89-96", "observation": "对比手部视频2:26确认双手同跳已保留且八度衔接顺滑"},
            ],
        }, ensure_ascii=False), encoding="utf-8")
        r3 = evaluate_delivery(_make_ns(brain_root=str(brain), conversation_id=main_id, receipt=str(rec3)))
        ok3 = r3["status"] == "FAIL" and any("MODALITY_NOT_CONSUMED" in x for x in r3["failures"])
        results.append(("T3_delivery_blocks_zero_audio_fake_review", ok3, r3["failures"]))

        # 测试 4：两条原则复制同一句空话 → 必拦 DUPLICATE_BOILERPLATE_OBSERVATION
        dup_obs = "已经认真核查原件和成品对应段落，整体表现良好完全符合要求"
        rec4 = root / "rec4.json"
        rec4.write_text(json.dumps({
            "artifacts": [{"path": str(cand_file), "sha256": cand_sha}],
            "rule_checks": [
                {"rule_id": "P1", "verdict": "pass", "subagent_id": sub_good_id, "ref_loc": "original 1:15", "candidate_loc": "M46", "observation": dup_obs},
                {"rule_id": "P2", "verdict": "pass", "subagent_id": sub_good_id, "ref_loc": "hand_video 2:26", "candidate_loc": "M89", "observation": dup_obs},
            ],
        }, ensure_ascii=False), encoding="utf-8")
        r4 = evaluate_delivery(_make_ns(brain_root=str(brain), conversation_id=main_id, receipt=str(rec4)))
        ok4 = r4["status"] == "FAIL" and any("DUPLICATE_BOILERPLATE_OBSERVATION" in x for x in r4["failures"])
        results.append(("T4_delivery_blocks_duplicate_boilerplate", ok4, r4["failures"]))

        # 测试 5：主对话自己填自己 ID 充当独立审查 → 必拦 NOT_INDEPENDENT_REVIEWER
        rec5 = root / "rec5.json"
        rec5.write_text(json.dumps({
            "artifacts": [{"path": str(cand_file), "sha256": cand_sha}],
            "rule_checks": [
                {"rule_id": "P1", "verdict": "pass", "subagent_id": main_id, "ref_loc": "original 1:15", "candidate_loc": "M46", "observation": "原曲1:15高音层与成品M46旋律声部对应清晰"},
                {"rule_id": "P2", "verdict": "pass", "subagent_id": sub_good_id, "ref_loc": "hand_video 2:26", "candidate_loc": "M89", "observation": "手部视频2:26双手同跳在成品M89-96完整保留"},
            ],
        }, ensure_ascii=False), encoding="utf-8")
        r5 = evaluate_delivery(_make_ns(brain_root=str(brain), conversation_id=main_id, receipt=str(rec5)))
        ok5 = r5["status"] == "FAIL" and any("NOT_INDEPENDENT_REVIEWER" in x for x in r5["failures"])
        results.append(("T5_delivery_blocks_self_review", ok5, r5["failures"]))

        # 测试 6：一切真凭实据齐备（原件+成品均带 DONE 成功读取）→ 必须 PASS
        rec6 = root / "rec6.json"
        rec6.write_text(json.dumps({
            "artifacts": [{"path": str(cand_file), "sha256": cand_sha}],
            "rule_checks": [
                {"rule_id": "P1", "verdict": "pass", "subagent_id": sub_good_id, "ref_loc": "original_song 1:15 & 2:41", "candidate_loc": "M46-47 & M97-112", "observation": "实听原曲1:15与2:41对比成品M46及副歌，主旋律与高音星尘层次对齐无漏音"},
                {"rule_id": "P2", "verdict": "pass", "subagent_id": sub_good_id, "ref_loc": "hand_video 2:26", "candidate_loc": "M89-96", "observation": "逐帧核对手部视频2:26，成品M89-96完整还原右手大跳与左手上跳补位三手织体"},
            ],
        }, ensure_ascii=False), encoding="utf-8")
        r6 = evaluate_delivery(_make_ns(brain_root=str(brain), conversation_id=main_id, receipt=str(rec6)))
        ok6 = r6["status"] == "PASS"
        results.append(("T6_delivery_passes_valid_paired_receipt", ok6, r6["failures"]))

        # 测试 7：审查通过后顺手改动交付物哪怕 1 字节 → 必拦 STALE_ARTIFACT_SHA256
        cand_file.write_bytes(b"fake-audio-v2-bytes!")
        r7 = evaluate_delivery(_make_ns(brain_root=str(brain), conversation_id=main_id, receipt=str(rec6)))
        ok7 = r7["status"] == "FAIL" and any("STALE_ARTIFACT_SHA256" in x for x in r7["failures"])
        results.append(("T7_delivery_blocks_post_review_mutation", ok7, r7["failures"]))
        # 恢复成品字节供后续 T9~T13 复用
        cand_file.write_bytes(b"fake-audio-v2-bytes")

        # 测试 8：init-contract 兼容 Python 3.9 纯 LF 写入
        init_out = root / "init_sample.json"
        rc_init = cmd_init_contract(argparse.Namespace(
            conversation_id="", brain_root="", output=str(init_out), scope="测试项目", goal="测试总目标", force=True
        ))
        ok8 = rc_init == 0 and init_out.exists() and (b"\r" not in init_out.read_bytes()) and json.loads(init_out.read_text(encoding="utf-8")).get("v") == 1
        results.append(("T8_init_contract_py39_pure_lf", ok8, rc_init))

        # 测试 9：read_file(source) 后紧接 ERROR / open failed → 必拦 MODALITY_NOT_CONSUMED + REF/CANDIDATE_NOT_OBSERVED
        rec9 = root / "rec9.json"
        rec9.write_text(json.dumps({
            "artifacts": [{"path": str(cand_file), "sha256": cand_sha}],
            "rule_checks": [
                {"rule_id": "P1", "verdict": "pass", "subagent_id": sub_err_id, "ref_loc": "original_song 1:15", "candidate_loc": "M46", "observation": "实听原曲1:15与成品M46确认旋律对应无误"}
            ],
        }, ensure_ascii=False), encoding="utf-8")
        r9 = evaluate_delivery(_make_ns(brain_root=str(brain), conversation_id=main_id, contract=str(single_contract), receipt=str(rec9)))
        ok9 = r9["status"] == "FAIL" and any("MODALITY_NOT_CONSUMED" in x for x in r9["failures"]) and any("SUBAGENT_READ_ERRORS" in w for w in r9["warnings"])
        results.append(("T9_delivery_blocks_failed_read_error", ok9, (r9["failures"], r9["warnings"])))

        # 测试 10：只成功读了无关的 other.wav → 必拦 REF_NOT_OBSERVED 与 CANDIDATE_NOT_OBSERVED
        rec10 = root / "rec10.json"
        rec10.write_text(json.dumps({
            "artifacts": [{"path": str(cand_file), "sha256": cand_sha}],
            "rule_checks": [
                {"rule_id": "P1", "verdict": "pass", "subagent_id": sub_other_id, "ref_loc": "original_song 1:15", "candidate_loc": "M46", "observation": "实听原曲1:15与成品M46确认旋律对应无误"}
            ],
        }, ensure_ascii=False), encoding="utf-8")
        r10 = evaluate_delivery(_make_ns(brain_root=str(brain), conversation_id=main_id, contract=str(single_contract), receipt=str(rec10)))
        ok10 = r10["status"] == "FAIL" and any("REF_NOT_OBSERVED" in x for x in r10["failures"]) and any("CANDIDATE_NOT_OBSERVED" in x for x in r10["failures"])
        results.append(("T10_delivery_blocks_unrelated_other_audio", ok10, r10["failures"]))

        # 测试 11：只读原件 original_song.m4a，从未读本版成品 song_v2.mp3 → 必拦 CANDIDATE_NOT_OBSERVED
        rec11 = root / "rec11.json"
        rec11.write_text(json.dumps({
            "artifacts": [{"path": str(cand_file), "sha256": cand_sha}],
            "rule_checks": [
                {"rule_id": "P1", "verdict": "pass", "subagent_id": sub_refonly_id, "ref_loc": "original_song 1:15", "candidate_loc": "M46", "observation": "实听原曲1:15与成品M46确认旋律对应无误"}
            ],
        }, ensure_ascii=False), encoding="utf-8")
        r11 = evaluate_delivery(_make_ns(brain_root=str(brain), conversation_id=main_id, contract=str(single_contract), receipt=str(rec11)))
        ok11 = r11["status"] == "FAIL" and any("CANDIDATE_NOT_OBSERVED" in x for x in r11["failures"]) and not any("REF_NOT_OBSERVED" in x for x in r11["failures"])
        results.append(("T11_delivery_blocks_ref_only_missing_candidate", ok11, r11["failures"]))

        # 测试 12：合法大文件切分片段（回执显式声明 ref_read_paths + candidate_read_paths 且经日志证实成功读取）→ PASS 并标待实核提醒
        rec12 = root / "rec12.json"
        rec12.write_text(json.dumps({
            "artifacts": [{"path": str(cand_file), "sha256": cand_sha}],
            "rule_checks": [
                {
                    "rule_id": "P1", "verdict": "pass", "subagent_id": sub_slice_id,
                    "ref_loc": "original_song 1:15 (切分自 orig_clip_0115.wav)",
                    "candidate_loc": "song_v2 M46 (切分自 cand_clip_0115.wav)",
                    "ref_read_paths": ["scratch/orig_clip_0115.wav"],
                    "candidate_read_paths": ["scratch/cand_clip_0115.wav"],
                    "observation": "分别实听原曲与成品1:15切分片段，旋律和声与律动对齐无偏差"
                }
            ],
        }, ensure_ascii=False), encoding="utf-8")
        r12 = evaluate_delivery(_make_ns(brain_root=str(brain), conversation_id=main_id, contract=str(single_contract), receipt=str(rec12)))
        ok12 = r12["status"] == "PASS" and any("REF_SLICE_NEEDS_REVIEW" in w for w in r12["warnings"]) and any("CANDIDATE_SLICE_NEEDS_REVIEW" in w for w in r12["warnings"])
        results.append(("T12_delivery_allows_declared_slice_with_caveat", ok12, (r12["failures"], r12["warnings"])))

        # 测试 13：合法 sandbox 辅助通道 PASS 并标待实核 + 视频 frames-only 静音抽帧不得满足 audio
        rec13a = root / "rec13a.json"
        rec13a.write_text(json.dumps({
            "artifacts": [{"path": str(cand_file), "sha256": cand_sha}],
            "rule_checks": [
                {"rule_id": "P1", "verdict": "pass", "subagent_id": sub_aux_id, "ref_loc": "original_song 1:15", "candidate_loc": "M46", "observation": "通过辅助通道分段播放原曲与成品1:15核对旋律律动一致"}
            ],
        }, ensure_ascii=False), encoding="utf-8")
        r13a = evaluate_delivery(_make_ns(brain_root=str(brain), conversation_id=main_id, contract=str(single_contract), receipt=str(rec13a)))
        rec13b = root / "rec13b.json"
        rec13b.write_text(json.dumps({
            "artifacts": [{"path": str(cand_file), "sha256": cand_sha}],
            "rule_checks": [
                {"rule_id": "P1", "verdict": "pass", "subagent_id": sub_frames_id, "ref_loc": "original_song 1:15", "candidate_loc": "M46", "observation": "仅抽看了视频纯画面帧且成品读取报错，不可充当音频听感通过"}
            ],
        }, ensure_ascii=False), encoding="utf-8")
        r13b = evaluate_delivery(_make_ns(brain_root=str(brain), conversation_id=main_id, contract=str(single_contract), receipt=str(rec13b)))
        ok13 = (
            r13a["status"] == "PASS" and any("AUX_MODALITY_NEEDS_REVIEW" in w for w in r13a["warnings"])
            and r13b["status"] == "FAIL" and any("MODALITY_NOT_CONSUMED" in x for x in r13b["failures"])
        )
        results.append(("T13_aux_caveat_and_frames_only_blocked", ok13, (r13a["warnings"], r13b["failures"])))

        # 测试 14：反绕过——禁拿原件冒充成品分片，禁拿纯文本文件冒充音频分片，禁两侧共用同一分片
        sub_txt_id = "sub-txt-masquerade"
        sub_txt_log = brain / sub_txt_id / ".system_generated" / "logs" / "transcript.jsonl"
        sub_txt_log.parent.mkdir(parents=True, exist_ok=True)
        sub_txt_log.write_text(
            "\n".join([
                json.dumps({"type": "PLANNER_RESPONSE", "tool_calls": [
                    {"name": "read_file", "args": {"Path": "other_unrelated.wav"}},
                    {"name": "read_file", "args": {"Path": "notes.txt"}},
                ]}),
                json.dumps({"type": "GENERIC", "status": "DONE", "media": [{"mime_type": "audio/wav"}]}),
                json.dumps({"type": "GENERIC", "status": "DONE", "content": "plain text"}),
            ]) + "\n",
            encoding="utf-8",
        )
        rec14a = root / "rec14a.json"
        rec14a.write_text(json.dumps({
            "artifacts": [{"path": str(cand_file), "sha256": cand_sha}],
            "rule_checks": [
                {
                    "rule_id": "P1", "verdict": "pass", "subagent_id": sub_refonly_id,
                    "ref_loc": "original_song 1:15", "candidate_loc": "M46",
                    "candidate_read_paths": ["original_song.m4a"],
                    "observation": "试图用原件路径冒充成品分片绕过成品侧检查"
                }
            ],
        }, ensure_ascii=False), encoding="utf-8")
        r14a = evaluate_delivery(_make_ns(brain_root=str(brain), conversation_id=main_id, contract=str(single_contract), receipt=str(rec14a)))
        rec14b = root / "rec14b.json"
        rec14b.write_text(json.dumps({
            "artifacts": [{"path": str(cand_file), "sha256": cand_sha}],
            "rule_checks": [
                {
                    "rule_id": "P1", "verdict": "pass", "subagent_id": sub_txt_id,
                    "ref_loc": "original_song 1:15", "candidate_loc": "M46",
                    "ref_read_paths": ["notes.txt"], "candidate_read_paths": ["notes.txt"],
                    "observation": "试图用纯文本文件冒充音频原件和成品分片绕过检查"
                }
            ],
        }, ensure_ascii=False), encoding="utf-8")
        r14b = evaluate_delivery(_make_ns(brain_root=str(brain), conversation_id=main_id, contract=str(single_contract), receipt=str(rec14b)))
        ok14 = (
            r14a["status"] == "FAIL" and any("CANDIDATE_NOT_OBSERVED" in x for x in r14a["failures"])
            and r14b["status"] == "FAIL" and any("REF_NOT_OBSERVED" in x for x in r14b["failures"]) and any("CANDIDATE_NOT_OBSERVED" in x for x in r14b["failures"])
        )
        results.append(("T14_blocks_slice_masquerade_and_wrong_modality", ok14, (r14a["failures"], r14b["failures"])))

        # 测试 15：合法混合通道——原件走 read_file 直读、成品走 sandbox.emit_audio 辅助通道 → PASS 且成品侧标待实核
        sub_mix_id = "sub-mixed-direct-aux"
        sub_mix_log = brain / sub_mix_id / ".system_generated" / "logs" / "transcript.jsonl"
        sub_mix_log.parent.mkdir(parents=True, exist_ok=True)
        sub_mix_log.write_text(
            "\n".join([
                json.dumps({"type": "PLANNER_RESPONSE", "tool_calls": [
                    {"name": "read_file", "args": {"Path": "original_song.m4a"}},
                    {"name": "call_mcp_tool", "args": {"ServerName": "sandbox", "ToolName": "sandbox_exec", "Arguments": "{\"code\":\"sandbox.emit_audio('song_v2.mp3')\"}"}},
                ]}),
                json.dumps({"type": "GENERIC", "status": "DONE", "media": [{"mime_type": "audio/mp4"}]}),
                json.dumps({"type": "GENERIC", "status": "DONE", "content": "ok"}),
            ]) + "\n",
            encoding="utf-8",
        )
        rec15 = root / "rec15.json"
        rec15.write_text(json.dumps({
            "artifacts": [{"path": str(cand_file), "sha256": cand_sha}],
            "rule_checks": [
                {
                    "rule_id": "P1", "verdict": "pass", "subagent_id": sub_mix_id,
                    "ref_loc": "original_song 1:15", "candidate_loc": "song_v2 M46",
                    "observation": "原件直接读取听感，成品经辅助通道分段播放复听确认节拍对齐"
                }
            ],
        }, ensure_ascii=False), encoding="utf-8")
        r15 = evaluate_delivery(_make_ns(brain_root=str(brain), conversation_id=main_id, contract=str(single_contract), receipt=str(rec15)))
        ok15 = r15["status"] == "PASS" and any("CANDIDATE_VIA_AUX_UNVERIFIED" in w for w in r15["warnings"]) and not any("REF_VIA_AUX_UNVERIFIED" in w for w in r15["warnings"])
        results.append(("T15_allows_mixed_direct_ref_and_sandbox_aux", ok15, (r15["failures"], r15["warnings"])))

    all_ok = all(ok for _, ok, _ in results)
    for name, ok, info in results:
        print(f"[{'PASS' if ok else 'FAIL'}] {name}" + ("" if ok else f" -> {info}"))
    print(f"\nSelftest 汇总：{sum(1 for _, ok, _ in results if ok)}/{len(results)} 通过")
    return 0 if all_ok else 1


def build_parser():
    p = argparse.ArgumentParser(description="Antigravity 2.0 长程抗漂移体检与交付硬验票工具")
    sub = p.add_subparsers(dest="cmd", required=True)

    p_init = sub.add_parser("init-contract", help="生成极简活流程合同 workflow_contract.json")
    p_init.add_argument("--conversation-id", default="", help="当前对话 ID")
    p_init.add_argument("--brain-root", default="", help="自定义 brain 根目录")
    p_init.add_argument("--output", default="", help="直接指定合同输出路径")
    p_init.add_argument("--scope", default="", help="项目与阶段名称")
    p_init.add_argument("--goal", default="", help="一句总目标")
    p_init.add_argument("--force", action="store_true", help="覆盖已有合同")
    p_init.set_defaults(func=cmd_init_contract)

    p_res = sub.add_parser("resume-check", help="压缩唤醒或长跑中途客观体检与合同回显")
    p_res.add_argument("--conversation-id", default="", help="当前对话 ID")
    p_res.add_argument("--brain-root", default="", help="自定义 brain 根目录")
    p_res.add_argument("--transcript", default="", help="显式指定 transcript.jsonl")
    p_res.add_argument("--jinkuang", default="", help="显式指定近况 Markdown 路径")
    p_res.add_argument("--contract", default="", help="显式指定 workflow_contract.json")
    p_res.add_argument("--since", default="", help="窗口起始 ISO UTC 时间")
    p_res.add_argument("--until", default="", help="窗口截止 ISO UTC 时间")
    p_res.add_argument("--window-hours", type=float, default=0, help="按日志末尾回溯小时数")
    p_res.add_argument("--gate-script", action="append", default=[], help="额外检查是否只读未跑的门禁脚本名")
    p_res.add_argument("--json", action="store_true", help="输出 JSON")
    p_res.set_defaults(func=cmd_resume_check)

    p_del = sub.add_parser("delivery-check", help="交付前硬验票（冻结 SHA-256 + 原则成对观察 + 子代理模态穿透）")
    p_del.add_argument("--conversation-id", default="", help="当前对话 ID")
    p_del.add_argument("--brain-root", default="", help="自定义 brain 根目录")
    p_del.add_argument("--transcript", default="", help="显式指定主对话 transcript.jsonl")
    p_del.add_argument("--jinkuang", default="", help="显式指定近况路径")
    p_del.add_argument("--contract", default="", help="显式指定 workflow_contract.json")
    p_del.add_argument("--receipt", required=True, help="交付验收回执 JSON 路径")
    p_del.add_argument("--json", action="store_true", help="输出 JSON")
    p_del.set_defaults(func=cmd_delivery_check)

    p_st = sub.add_parser("selftest", help="运行 15 项内建反作弊自检")
    p_st.set_defaults(func=cmd_selftest)
    return p


def main(argv=None):
    parser = build_parser()
    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
