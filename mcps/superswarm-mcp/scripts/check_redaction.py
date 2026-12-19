#!/usr/bin/env python3
"""
SuperSwarm MCP 公开仓库脱敏门禁脚本。
扫描 mcps/superswarm-mcp 下全部公开文本文件，拦截个人路径（含单/双斜杠与 JSON 转义）、
邮箱、UUID、非保留公网 IPv4/IPv6、私钥、令牌/Bearer/JWT/敏感赋值、隧道域名、32位十六进制 ID
以及通过环境变量 SUPERSWARM_REDACT_LOCAL_LIST 加载的仓外私有敏感词。
"""

from __future__ import annotations

import ipaddress
import os
import re
import sys
from pathlib import Path

REPO_SUBDIR = Path(__file__).resolve().parent.parent

SKIP_DIRS = {".git", "target", "node_modules", "__pycache__", ".venv"}
SKIP_EXTS = {
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico",
    ".exe", ".dll", ".zip", ".pdf", ".db", ".redb",
}

GENERIC_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("windows_user_path", re.compile(r"[A-Za-z]:(?:[/\\]{1,2})Users(?:[/\\]{1,2})[A-Za-z0-9._-]+", re.IGNORECASE)),
    ("unix_home_path", re.compile(r"/(?:home|Users)/[A-Za-z0-9._-]+/")),
    ("email_address", re.compile(r"\b[A-Za-z0-9._%+-]+@(?!example\.com\b|google\.com\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")),
    ("uuid_literal", re.compile(r"\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b")),
    ("private_key_block", re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----")),
    ("real_whsec_secret", re.compile(r"\bwhsec_[A-Za-z0-9+/=]{24,}\b")),
    ("token_or_api_key", re.compile(r"\b(?:sk-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{30,}|cfat_[A-Za-z0-9_-]{20,}|d2a_[A-Za-z0-9_-]{12,})\b")),
    ("bearer_token_literal", re.compile(r"\bAuthorization\s*:\s*Bearer\s+(?!<)[A-Za-z0-9._~+/-]{20,}\b", re.IGNORECASE)),
    ("secret_literal_assignment", re.compile(r"""\b(?:runner_token|static_token|client_secret)\b\s*[:=]\s*["'](?!<|\$\{|\{\{)[A-Za-z0-9._~+/-]{20,}["']""", re.IGNORECASE)),
    ("jwt_literal", re.compile(r"\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b")),
    ("cloudflare_ns_or_tunnel", re.compile(r"\b[a-z0-9-]+\.(?:ns\.cloudflare\.com|cfargotunnel\.com|trycloudflare\.com)\b", re.IGNORECASE)),
    ("hex_32_account_or_zone_id", re.compile(r"\b[0-9a-f]{32}\b")),
]

IPV4_PATTERN = re.compile(r"\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b")
IPV6_CANDIDATE_PATTERN = re.compile(r"(?<![0-9A-Fa-f:])(?:[0-9A-Fa-f]{0,4}:){2,7}[0-9A-Fa-f]{0,4}(?![0-9A-Fa-f:])")

ALLOWLIST_SUBSTRINGS = {
    "example.com",
    "00000000-0000-0000-0000-000000000000",
    "<uuid>",
    "<32hex>",
    "<40hex>",
}

# Documentation/RFC example IPs explicitly safe in technical specs
SAFE_EXAMPLE_IPS = {
    "1.1.1.1",
    "1.0.0.1",
    "8.8.8.8",
    "0.0.0.0",
    "127.0.0.1",
}

SAFE_EXAMPLE_IPV6 = {
    "2606:4700:4700::1001",
    "2606:4700:4700::1111",
    "2001:4860:4860::8888",
    "2001:4860:4860::8844",
}


def is_leaked_public_ipv4(ip_str: str) -> bool:
    if ip_str in SAFE_EXAMPLE_IPS:
        return False
    try:
        addr = ipaddress.IPv4Address(ip_str)
    except ValueError:
        return False
    # Ignore private, loopback, link-local, RFC5737 TEST-NET, CGNAT, 198.18/15 benchmark/FakeIP, multicast, reserved
    if (
        addr.is_private
        or addr.is_loopback
        or addr.is_link_local
        or addr.is_multicast
        or addr.is_reserved
        or addr.is_unspecified
        or addr in ipaddress.IPv4Network("100.64.0.0/10")
        or addr in ipaddress.IPv4Network("198.18.0.0/15")
        or addr in ipaddress.IPv4Network("192.0.2.0/24")
        or addr in ipaddress.IPv4Network("198.51.100.0/24")
        or addr in ipaddress.IPv4Network("203.0.113.0/24")
    ):
        return False
    return True


def is_leaked_public_ipv6(ip_str: str) -> bool:
    if ip_str.count(":") < 2 or ip_str in {"::", "::1"}:
        return False
    # Exclude timestamps like 12:34:56 or purely decimal colon triples without ::
    if "::" not in ip_str and ip_str.count(":") < 4:
        return False
    try:
        addr = ipaddress.IPv6Address(ip_str)
    except ValueError:
        return False
    if str(addr) in SAFE_EXAMPLE_IPV6:
        return False
    if (
        addr.is_private
        or addr.is_loopback
        or addr.is_link_local
        or addr.is_multicast
        or addr.is_reserved
        or addr.is_unspecified
        or addr in ipaddress.IPv6Network("2001:db8::/32")
        or addr in ipaddress.IPv6Network("3fff::/20")
    ):
        return False
    if addr.ipv4_mapped is not None:
        return is_leaked_public_ipv4(str(addr.ipv4_mapped))
    return True


def load_local_terms() -> list[str]:
    terms_path = os.environ.get("SUPERSWARM_REDACT_LOCAL_LIST", "").strip()
    if not terms_path:
        return []
    p = Path(terms_path)
    if not p.is_file():
        print(f"[WARN] SUPERSWARM_REDACT_LOCAL_LIST not found: {p}", file=sys.stderr)
        return []
    return [line.strip() for line in p.read_text(encoding="utf-8").splitlines() if line.strip() and not line.strip().startswith("#")]


def iter_files(root: Path) -> list[Path]:
    out: list[Path] = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
        for fname in filenames:
            fp = Path(dirpath) / fname
            if fp.suffix.lower() in SKIP_EXTS:
                continue
            out.append(fp)
    return sorted(out)


def scan(root: Path, local_terms: list[str]) -> list[str]:
    findings: list[str] = []
    for fp in iter_files(root):
        rel = fp.relative_to(root).as_posix()
        try:
            raw = fp.read_bytes()
        except OSError:
            continue
        if b"\x00" in raw[:8192]:
            continue
        text = raw.decode("utf-8", errors="replace")

        for lineno, line in enumerate(text.splitlines(), start=1):
            for label, pat in GENERIC_PATTERNS:
                for m in pat.finditer(line):
                    hit = m.group(0)
                    if hit in ALLOWLIST_SUBSTRINGS:
                        continue
                    findings.append(f"{rel}:{lineno} [{label}] matched `{hit}`")

            for m in IPV4_PATTERN.finditer(line):
                ip_str = m.group(0)
                if is_leaked_public_ipv4(ip_str):
                    findings.append(f"{rel}:{lineno} [public_ipv4] matched `{ip_str}`")

            for m in IPV6_CANDIDATE_PATTERN.finditer(line):
                ip6_str = m.group(0)
                if is_leaked_public_ipv6(ip6_str):
                    findings.append(f"{rel}:{lineno} [public_ipv6] matched `{ip6_str}`")

            lower_line = line.lower()
            for term in local_terms:
                if term.lower() in lower_line:
                    findings.append(f"{rel}:{lineno} [local_private_term] matched private term (redacted)")
    return findings


def main() -> int:
    target = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else REPO_SUBDIR
    local_terms = load_local_terms()
    files = iter_files(target)
    findings = scan(target, local_terms)
    if findings:
        print(f"REDACTION FAILED: {len(findings)} issue(s) found under {target}")
        for item in findings:
            print(f"  - {item}")
        return 1
    print(f"REDACTION PASSED: 0 findings across {len(files)} file(s) under {target} (local_terms={len(local_terms)})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
