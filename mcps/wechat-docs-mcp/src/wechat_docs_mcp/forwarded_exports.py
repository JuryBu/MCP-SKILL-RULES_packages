from __future__ import annotations

import hashlib
import hmac
import os
import re
import stat
from collections.abc import Mapping
from pathlib import Path
from typing import Any

from PIL import Image

from .ledger import LedgerError


FORWARDED_EXPORT_ORIGINAL = "wechat_forwarded_export_original"
FORWARDED_EXPORT_PREVIEW = "wechat_forwarded_export_preview"
MAX_FORWARDED_EXPORT_BYTES = 256 * 1024 * 1024
MAX_FORWARDED_IMAGE_PIXELS = 40_000_000
_IMAGE_FORMATS = {"JPEG", "PNG", "GIF", "WEBP"}


class ForwardedExportMaterializer:
    """Copy a specifically identified plaintext export from a locally managed directory."""

    def __init__(self, root: Path | None) -> None:
        self.root = root

    def _scope(self, attachment: Mapping[str, Any]) -> Path:
        if self.root is None or not self.root.is_absolute():
            raise LedgerError("FORWARDED_EXPORT_NOT_CONFIGURED", "未配置本机转发附件导出目录")
        owner = attachment.get("owner_account_key_sha256")
        route = attachment.get("route_identity_sha256")
        if not all(isinstance(value, str) and re.fullmatch(r"[0-9a-f]{64}", value) for value in (owner, route)):
            raise LedgerError("FORWARDED_EXPORT_SCOPE_INVALID", "转发附件导出身份无效")
        return self.root.resolve() / owner / route

    @staticmethod
    def _copy(
        scope: Path, kind: str, md5: str, size: int, destination: Path
    ) -> bool:
        if not isinstance(md5, str) or not re.fullmatch(r"[0-9a-f]{32}", md5) or type(size) is not int:
            raise LedgerError("FORWARDED_EXPORT_METADATA_INVALID", "导出项的 MD5 或大小不可信")
        if not 0 < size <= MAX_FORWARDED_EXPORT_BYTES:
            raise LedgerError("FORWARDED_EXPORT_SIZE_LIMIT", "转发附件超出本机读取大小限制")
        source = scope / f"{kind}-{md5}-{size}"
        try:
            if source.resolve(strict=True) != source:
                raise LedgerError("FORWARDED_EXPORT_PATH_INVALID", "导出项不能经过重定向路径")
            source_stat = source.lstat()
        except FileNotFoundError:
            return False
        if not stat.S_ISREG(source_stat.st_mode):
            raise LedgerError("FORWARDED_EXPORT_PATH_INVALID", "导出项不是普通文件")
        if source_stat.st_size != size:
            raise LedgerError("FORWARDED_EXPORT_INTEGRITY_MISMATCH", "导出项大小与转发卡不一致")
        digest = hashlib.md5(usedforsecurity=False)
        remaining = size
        with source.open("rb") as stream:
            if not os.path.samestat(source_stat, os.fstat(stream.fileno())):
                raise LedgerError("FORWARDED_EXPORT_INTEGRITY_MISMATCH", "导出项在读取中发生变化")
            with destination.open("xb") as output:
                while remaining:
                    chunk = stream.read(min(1024 * 1024, remaining))
                    if not chunk:
                        break
                    output.write(chunk)
                    digest.update(chunk)
                    remaining -= len(chunk)
                if remaining or stream.read(1) or not hmac.compare_digest(digest.hexdigest(), md5):
                    raise LedgerError("FORWARDED_EXPORT_INTEGRITY_MISMATCH", "导出项与转发卡的 MD5 或大小不一致")
        if kind == "image":
            try:
                with Image.open(destination) as image:
                    if image.format not in _IMAGE_FORMATS or image.width * image.height > MAX_FORWARDED_IMAGE_PIXELS:
                        raise LedgerError("FORWARDED_EXPORT_IMAGE_INVALID", "转发图片格式或尺寸超出本机读取限制")
                    image.verify()
            except (OSError, SyntaxError, Image.DecompressionBombError) as error:
                raise LedgerError("FORWARDED_EXPORT_IMAGE_INVALID", "转发图片不是有效的已导出图片") from error
        return True

    def materialize(self, attachment: Mapping[str, Any], destination: Path) -> str:
        kind = attachment.get("kind")
        if attachment.get("reference_kind") != "context_forwarded" or kind not in {"image", "file"}:
            raise LedgerError("FORWARDED_EXPORT_SCOPE_INVALID", "导出读取仅支持已验证的转发图片或文件")
        scope = self._scope(attachment)
        if self._copy(scope, kind, attachment["content_md5"], attachment["byte_count"], destination):
            return FORWARDED_EXPORT_ORIGINAL
        if kind == "image" and attachment.get("allow_forwarded_preview") and attachment.get("preview_md5"):
            if self._copy(
                scope, kind, attachment["preview_md5"], attachment["preview_byte_count"], destination
            ):
                return FORWARDED_EXPORT_PREVIEW
        raise LedgerError("FORWARDED_EXPORT_NOT_AVAILABLE", "转发卡的对应附件还没有可核验的本机导出文件")
