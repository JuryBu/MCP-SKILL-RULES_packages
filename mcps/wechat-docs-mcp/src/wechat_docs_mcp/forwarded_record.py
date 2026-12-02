from __future__ import annotations

import re
import xml.etree.ElementTree as ET
from typing import Any


MAX_RECORD_XML_CHARACTERS = 256_000
MAX_RECORD_ITEMS = 24
MAX_RECORD_TEXT_CHARACTERS = 4_000
MAX_RECORD_PAGE_ITEMS = 40
_XML_DECLARATION = re.compile(r"<!\s*(?:DOCTYPE|ENTITY)\b", re.IGNORECASE)
_KIND_BY_CODE = {1: "text", 2: "image", 3: "voice", 4: "video", 8: "file", 17: "record"}
_ATTACHMENT_KINDS = {"image", "file", "voice", "video"}


def _parse_xml(data: str) -> ET.Element:
    if _XML_DECLARATION.search(data):
        raise ET.ParseError("DTD declarations are not permitted in forwarded records")
    return ET.fromstring(data)


def _child_text(node: ET.Element, name: str) -> str:
    return (node.findtext(name) or "").strip()


def summarize_forwarded_record(
    markup: str, *, item_limit: int, character_limit: int
) -> tuple[dict[str, Any], int]:
    if len(markup) > MAX_RECORD_XML_CHARACTERS:
        return {"state": "source_too_large", "items": [], "truncated": True}, 0
    try:
        outer = _parse_xml(markup)
        app_message = outer if outer.tag == "appmsg" else outer.find("./appmsg")
        if app_message is None or _child_text(app_message, "type") != "19":
            raise ET.ParseError("not a merged chat record")
        record_item = app_message.find("./recorditem")
        if record_item is None:
            raise ET.ParseError("recorditem missing")
        record = record_item.find("./recordinfo")
        if record is None:
            record = _parse_xml((record_item.text or "").strip())
        data_list = record.find("./datalist") if record.tag == "recordinfo" else None
        if data_list is None:
            raise ET.ParseError("datalist missing")
    except (ET.ParseError, ValueError):
        return {"state": "not_parseable", "items": [], "truncated": False}, 0

    source_items = data_list.findall("./dataitem")
    limited_count = min(MAX_RECORD_ITEMS, max(0, item_limit))
    text_budget = min(MAX_RECORD_TEXT_CHARACTERS, max(0, character_limit))
    items: list[dict[str, Any]] = []
    used = 0
    truncated = len(source_items) > limited_count
    for position, node in enumerate(source_items[:limited_count], start=1):
        if used >= text_budget:
            truncated = True
            break
        raw_code = node.get("datatype", "")
        type_code = int(raw_code) if raw_code.isascii() and raw_code.isdigit() and len(raw_code) <= 5 else None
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
            item["attachment"] = {"state": "not_located"}
        elif kind == "record":
            item["nested_record_state"] = "not_expanded"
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
        items.append(item)
    return {
        "state": "summarized",
        "item_count": len(source_items),
        "returned_count": len(items),
        "truncated": truncated,
        "items": items,
    }, used
