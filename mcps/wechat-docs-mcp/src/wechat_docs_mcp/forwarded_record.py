from __future__ import annotations

import re
import xml.etree.ElementTree as ET
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from pathlib import PureWindowsPath
from typing import Any


MAX_RECORD_XML_CHARACTERS = 256_000
MAX_RECORD_ITEMS = 24
MAX_RECORD_TEXT_CHARACTERS = 4_000
MAX_RECORD_PAGE_ITEMS = 40
MAX_RECORD_DEPTH = 3
_XML_DECLARATION = re.compile(r"<!\s*(?:DOCTYPE|ENTITY)\b", re.IGNORECASE)
_MD5_PATTERN = re.compile(r"[0-9a-f]{32}")
_KIND_BY_CODE = {1: "text", 2: "image", 3: "voice", 4: "video", 8: "file", 17: "record"}
_ATTACHMENT_KINDS = {"image", "file", "voice", "video"}


@dataclass(frozen=True)
class ForwardedMedia:
    kind: str
    content_md5: str
    byte_count: int
    file_name: str
    preview_md5: str = ""
    preview_byte_count: int = 0


def _parse_xml(data: str) -> ET.Element:
    if _XML_DECLARATION.search(data):
        raise ET.ParseError("DTD declarations are not permitted in forwarded records")
    return ET.fromstring(data)


def _child_text(node: ET.Element, name: str) -> str:
    return (node.findtext(name) or "").strip()


def _data_list(record_item: ET.Element) -> ET.Element:
    record = record_item if record_item.tag == "recordinfo" else record_item.find("./recordinfo")
    if record is None:
        record = _parse_xml((record_item.text or "").strip())
    data_list = record.find("./datalist") if record.tag == "recordinfo" else None
    if data_list is None:
        raise ET.ParseError("datalist missing")
    return data_list


def _root_data_list(markup: str) -> ET.Element:
    if len(markup) > MAX_RECORD_XML_CHARACTERS:
        raise ET.ParseError("record too large")
    outer = _parse_xml(markup)
    app_message = outer if outer.tag == "appmsg" else outer.find("./appmsg")
    if app_message is None or _child_text(app_message, "type") != "19":
        raise ET.ParseError("not a merged chat record")
    record_item = app_message.find("./recorditem")
    if record_item is None:
        raise ET.ParseError("recorditem missing")
    return _data_list(record_item)


def _nested_data_list(node: ET.Element) -> ET.Element | None:
    if _type_code(node) != 17:
        return None
    record_item = node.find("./recorditem")
    if record_item is None:
        record_item = node.find("./recordinfo")
    if record_item is None:
        return None
    try:
        return _data_list(record_item)
    except (ET.ParseError, ValueError):
        return None


def _identity(node: ET.Element, md5_tag: str, size_tag: str) -> tuple[str, int]:
    if len(node.findall(md5_tag)) != 1 or len(node.findall(size_tag)) != 1:
        return "", 0
    digest = _child_text(node, md5_tag).lower()
    size = _child_text(node, size_tag)
    if not _MD5_PATTERN.fullmatch(digest) or not re.fullmatch(r"[0-9]{1,19}", size):
        return "", 0
    byte_count = int(size)
    return (digest, byte_count) if 0 < byte_count <= 2**63 - 1 else ("", 0)


def _type_code(node: ET.Element) -> int | None:
    value = node.get("datatype", "")
    return int(value) if re.fullmatch(r"[0-9]{1,5}", value) else None


def _media(node: ET.Element, kind: str) -> ForwardedMedia | None:
    if kind not in {"image", "file"}:
        return None
    digest, byte_count = _identity(node, "fullmd5", "datasize")
    if not digest:
        return None
    preview_digest, preview_size = "", 0
    if kind == "image":
        preview_digest, preview_size = _identity(node, "thumbfullmd5", "thumbsize")
    file_name = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", _child_text(node, "datatitle")[:160]).strip(". ")
    if PureWindowsPath(file_name).is_reserved():
        file_name = ""
    return ForwardedMedia(kind, digest, byte_count, file_name, preview_digest, preview_size)


def valid_forwarded_item_path(path: Sequence[int]) -> bool:
    return 1 <= len(path) <= MAX_RECORD_DEPTH and all(
        type(position) is int and 1 <= position <= MAX_RECORD_ITEMS for position in path
    )


def forwarded_media_at(markup: str, path: Sequence[int]) -> ForwardedMedia | None:
    if not valid_forwarded_item_path(path):
        return None
    try:
        data_list = _root_data_list(markup)
    except (ET.ParseError, ValueError):
        return None
    for depth, position in enumerate(path, start=1):
        entries = data_list.findall("./dataitem")
        if position > len(entries):
            return None
        node = entries[position - 1]
        if depth == len(path):
            kind = _KIND_BY_CODE.get(_type_code(node), "unknown")
            return _media(node, kind)
        data_list = _nested_data_list(node)
        if data_list is None:
            return None
    return None


def summarize_forwarded_record(
    markup: str,
    *,
    item_limit: int,
    character_limit: int,
    summarize_attachment: Callable[[tuple[int, ...], ForwardedMedia], dict[str, Any]] | None = None,
) -> tuple[dict[str, Any], int]:
    if len(markup) > MAX_RECORD_XML_CHARACTERS:
        return {"state": "source_too_large", "items": [], "truncated": True}, 0
    try:
        source_items = _root_data_list(markup).findall("./dataitem")
    except (ET.ParseError, ValueError):
        return {"state": "not_parseable", "items": [], "truncated": False}, 0

    limited_count = min(MAX_RECORD_ITEMS, max(0, item_limit))
    text_budget = min(MAX_RECORD_TEXT_CHARACTERS, max(0, character_limit))
    used = 0
    used_items = 0
    truncated = False

    def summarize_items(
        nodes: list[ET.Element], parent: tuple[int, ...]
    ) -> list[dict[str, Any]]:
        nonlocal used, used_items, truncated
        items: list[dict[str, Any]] = []
        for position, node in enumerate(nodes, start=1):
            if used_items >= limited_count or used >= text_budget:
                truncated = True
                break
            used_items += 1
            path = (*parent, position)
            type_code = _type_code(node)
            kind = _KIND_BY_CODE.get(type_code, "unknown")
            item: dict[str, Any] = {"ordinal": position, "kind": kind}
            if type_code is not None:
                item["type_code"] = type_code
            fields = [
                ("sender_display", _child_text(node, "sourcename"), 96),
                ("source_time", _child_text(node, "sourcetime"), 64),
            ]
            if kind == "text":
                fields.append(("text", _child_text(node, "datadesc") or _child_text(node, "datatitle"), 900))
            elif kind in _ATTACHMENT_KINDS:
                fields.append(("filename", _child_text(node, "datatitle"), 160))
                fields.append(("extension", _child_text(node, "datafmt"), 24))
                media = _media(node, kind)
                item["attachment"] = (
                    summarize_attachment(path, media)
                    if media is not None and summarize_attachment is not None
                    else {"state": "not_located"}
                )
            for name, original, maximum in fields:
                if not original:
                    continue
                fragment = original[: min(maximum, text_budget - used)]
                if fragment:
                    item[name] = fragment
                used += len(fragment)
                if len(fragment) < len(original):
                    item["truncated"] = True
                    truncated = True
            if kind == "record":
                nested = _nested_data_list(node) if len(path) < MAX_RECORD_DEPTH else None
                if nested is None:
                    item["nested_record_state"] = "not_expanded"
                    if len(path) == MAX_RECORD_DEPTH:
                        truncated = True
                else:
                    item["nested_record_state"] = "summarized"
                    item["items"] = summarize_items(nested.findall("./dataitem"), path)
            items.append(item)
        return items

    items = summarize_items(source_items, ())
    return {
        "state": "summarized",
        "item_count": len(source_items),
        "returned_count": len(items),
        "returned_item_count": used_items,
        "truncated": truncated,
        "items": items,
    }, used
