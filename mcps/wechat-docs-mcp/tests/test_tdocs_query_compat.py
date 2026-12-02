from __future__ import annotations

import asyncio
import json
from typing import Any

import pytest
from mcp.server.mcpserver.exceptions import ToolError

from wechat_docs_mcp import server


class DocsStub:
    def __init__(self, payload: dict[str, Any]) -> None:
        self.payload = payload
        self.calls: list[tuple[str, dict[str, Any]]] = []

    async def call_tool(self, name: str, arguments: dict[str, Any]) -> dict[str, Any]:
        self.calls.append((name, arguments))
        if name == "query_space_list":
            return self.payload
        results = [] if arguments.get("only_space") else [{"title": "Personal test document"}]
        return {"jsonrpc": "2.0", "result": {"structuredContent": {"next": "73", "total": "1", "list": results}}}


def _space_payload(space_ids: list[str], *, has_next: bool = False) -> dict[str, Any]:
    return {"spaces": [{"space_id": value} for value in space_ids], "has_next": has_next}


def test_tdocs_nodes_explicit_space_skips_inference(monkeypatch: pytest.MonkeyPatch) -> None:
    stub = DocsStub({})
    monkeypatch.setattr(server, "docs_client", lambda: stub)
    asyncio.run(server.tdocs_list_nodes("synthetic-folder", 2, "synthetic-space"))
    assert stub.calls == [
        ("query_space_node", {"space_id": "synthetic-space", "parent_id": "synthetic-folder", "num": 2})
    ]


@pytest.mark.parametrize("legacy_text_result", [False, True])
def test_tdocs_nodes_legacy_args_use_the_single_complete_space(
    monkeypatch: pytest.MonkeyPatch, legacy_text_result: bool,
) -> None:
    space_list = _space_payload(["synthetic-space"])
    result = (
        {"content": [{"type": "text", "text": json.dumps(space_list)}]}
        if legacy_text_result else {"structuredContent": space_list}
    )
    stub = DocsStub({"result": result})
    monkeypatch.setattr(server, "docs_client", lambda: stub)
    asyncio.run(server.tdocs_list_nodes())
    assert stub.calls == [
        ("query_space_list", {}),
        ("query_space_node", {"space_id": "synthetic-space", "num": 0}),
    ]


@pytest.mark.parametrize(
    ("result", "expected_error"),
    [
        ({"structuredContent": _space_payload([])}, "TDOCS_SPACE_ID_REQUIRED"),
        ({"structuredContent": _space_payload(["first", "second"])}, "TDOCS_SPACE_ID_REQUIRED"),
        ({"structuredContent": _space_payload(["first"], has_next=True)}, "TDOCS_SPACE_ID_REQUIRED"),
        ({"isError": True}, "TDOCS_SPACE_LOOKUP_FAILED"),
    ],
)
def test_tdocs_nodes_never_guesses_space(
    monkeypatch: pytest.MonkeyPatch, result: dict[str, Any], expected_error: str,
) -> None:
    stub = DocsStub({"result": result})
    monkeypatch.setattr(server, "docs_client", lambda: stub)
    with pytest.raises(ValueError, match=expected_error):
        asyncio.run(server.tdocs_list_nodes())
    assert stub.calls == [("query_space_list", {})]


def test_tdocs_search_uses_current_pagination_without_changing_legacy_args(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    stub = DocsStub({})
    monkeypatch.setattr(server, "docs_client", lambda: stub)
    initial = asyncio.run(server.tdocs_search("sample", 2))
    next_offset = initial["result"]["structuredContent"]["next"]
    assert initial["result"]["structuredContent"]["list"]
    assert next_offset == "73"
    scoped = asyncio.run(
        server.tdocs_search("sample", size=5, offset=next_offset, search_type="content", only_space=True)
    )
    assert scoped["result"]["structuredContent"]["list"] == []
    assert [name for name, _ in stub.calls] == ["manage.search_file", "manage.search_file"]
    first, second = [arguments for _, arguments in stub.calls]
    assert (first["search_key"], first["from"], first["size"], first["search_type"]) == ("sample", 40, 20, "title")
    assert "only_space" not in first
    assert (second["from"], second["size"], second["search_type"]) == (73, 5, "content")
    assert second["only_space"] is True
    assert all(arguments["disable_ai_search"] is True for _, arguments in stub.calls)


@pytest.mark.parametrize(
    "arguments",
    [
        {"page": -1}, {"size": 0}, {"size": 51}, {"offset": -1}, {"page": 1, "offset": 2},
        {"offset": "-1"}, {"offset": "3.5"}, {"offset": " 4"}, {"offset": ""}, {"offset": "４"},
        {"offset": "9223372036854775808"},
    ],
)
def test_tdocs_search_rejects_invalid_pages_before_upstream(
    monkeypatch: pytest.MonkeyPatch, arguments: dict[str, Any],
) -> None:
    stub = DocsStub({})
    monkeypatch.setattr(server, "docs_client", lambda: stub)
    with pytest.raises(ValueError, match="TDOCS_PAGINATION_INVALID"):
        asyncio.run(server.tdocs_search("sample", **arguments))
    assert not stub.calls


@pytest.mark.parametrize("offset", [73, "73"])
def test_tdocs_search_accepts_offsets_at_mcp_boundary(
    monkeypatch: pytest.MonkeyPatch, offset: int | str,
) -> None:
    stub = DocsStub({})
    monkeypatch.setattr(server, "docs_client", lambda: stub)
    asyncio.run(server.mcp.call_tool("tdocs_search", {"pattern": "sample", "offset": offset}))
    assert len(stub.calls) == 1
    assert stub.calls[0][1]["from"] == 73


@pytest.mark.parametrize("offset", [True, 73.0])
def test_tdocs_search_does_not_coerce_invalid_offset_at_mcp_boundary(
    monkeypatch: pytest.MonkeyPatch, offset: bool | float,
) -> None:
    stub = DocsStub({})
    monkeypatch.setattr(server, "docs_client", lambda: stub)
    with pytest.raises(ToolError, match="offset"):
        asyncio.run(server.mcp.call_tool("tdocs_search", {"pattern": "sample", "offset": offset}))
    assert not stub.calls
