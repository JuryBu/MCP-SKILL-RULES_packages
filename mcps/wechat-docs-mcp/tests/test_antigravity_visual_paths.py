from __future__ import annotations

import base64
import hashlib
import json
import os
import subprocess
from pathlib import Path
from typing import Any

import pytest
from mcp.types import CallToolResult

from test_attachment_reader import (
    MappingMaterializer,
    add_attachment,
    image_bytes,
    pdf_bytes,
    reader_fixture,
)
from test_message_context import (
    SECOND_SUBSCRIPTION_ID,
    SUBSCRIPTION_ID,
    _full_slice,
    context_fixture,
)
from test_visible_view_capture import FakeViewerBackend, capture_fixture
from wechat_docs_mcp.attachment_reader import VisualAttachmentReader
from wechat_docs_mcp.attachments import AttachmentRegistry
from wechat_docs_mcp.ledger import EventLedger, LedgerError
from wechat_docs_mcp.visible_view_capture import VisibleViewCapture
from wechat_docs_mcp.wxgf_decoder import WxgfDecoder


ReaderFixture = tuple[VisualAttachmentReader, EventLedger, str, MappingMaterializer]
CaptureFixture = tuple[VisibleViewCapture, FakeViewerBackend, str, str]


def _text_manifest(result: CallToolResult) -> dict[str, Any]:
    assert result.is_error is False
    assert [block.type for block in result.content] == ["text"]
    assert json.loads(result.content[0].text) == result.structured_content
    return result.structured_content


def _assert_path_parity(
    inline: CallToolResult, path_only: CallToolResult
) -> tuple[dict[str, Any], list[Path]]:
    manifest = _text_manifest(path_only)
    normalized = dict(manifest)
    normalized["returned"] = [dict(item) for item in manifest["returned"]]
    paths = []
    for item, block in zip(normalized["returned"], inline.content[1:], strict=True):
        path = Path(item.pop("rendered_path"))
        assert path.is_absolute() and path.is_file()
        data = path.read_bytes()
        assert block.type == "image"
        assert block.mime_type == item["returned_mime_type"]
        assert base64.b64decode(block.data) == data
        assert hashlib.sha256(data).hexdigest() == item["returned_sha256"]
        assert len(data) == item["returned_bytes"]
        assert len(block.data) == item["returned_wire_bytes"]
        paths.append(path)
    assert normalized == inline.structured_content
    return manifest, paths


def test_small_image_and_multi_page_pdf_keep_budgets_and_share_cursors(
    reader_fixture: ReaderFixture,
) -> None:
    reader, ledger, subscription, materializer = reader_fixture
    _, image_ref = add_attachment(ledger, materializer, "image", "image", "sample.png", image_bytes())
    _, pdf_ref = add_attachment(
        ledger, materializer, "pdf", "file", "sample.pdf", pdf_bytes(3, (180, 180))
    )
    refs = [image_ref, pdf_ref]
    first_args = {"max_images": 2, "max_pixels": 14_800, "max_bytes": 4096}
    inline = reader.read(subscription, refs, **first_args)
    path_only = reader.read(subscription, refs, include_image_blocks=False, **first_args)
    first, rendered = _assert_path_parity(inline, path_only)
    assert rendered[0] == Path(first["originals"][0]["local_path"])
    assert rendered[0].is_relative_to(reader.registry.intake_root)
    assert rendered[1].is_relative_to(reader.derived_root / "rendered")
    assert first["returned"][1]["scaled"] is True
    assert first["budget"]["used_pixels"] == 14_800
    assert first["remaining"] == [f"{pdf_ref}:page:2", f"{pdf_ref}:page:3"]
    assert len(path_only.content[0].text.encode("utf-8")) < 4096

    following = first
    for page_number in (2, 3):
        page_args = {
            "continuation_cursor": following["continuation_cursor"],
            "max_images": 1,
            "max_pixels": 10_000,
            "max_bytes": 4096,
        }
        following, rendered = _assert_path_parity(
            reader.read(subscription, refs, **page_args),
            reader.read(subscription, refs, include_image_blocks=False, **page_args),
        )
        assert following["returned"][0]["page_number"] == page_number
        assert rendered[0].suffix == ".png"
    assert following["remaining"] == []
    assert following["continuation_cursor"] is None
    assert materializer.calls == refs


@pytest.mark.parametrize(
    ("mode", "code"),
    [
        ("auto", "ATTACHMENT_IMAGE_EXCEEDS_BUDGET"),
        ("original", "ATTACHMENT_ORIGINAL_EXCEEDS_BUDGET"),
    ],
)
def test_path_only_does_not_bypass_wire_budget(
    reader_fixture: ReaderFixture, mode: str, code: str
) -> None:
    reader, ledger, subscription, materializer = reader_fixture
    _, ref = add_attachment(ledger, materializer, "image", "image", "sample.png", image_bytes())
    for include_image_blocks in (True, False):
        with pytest.raises(LedgerError) as failure:
            reader.read(
                subscription, [ref], mode=mode, max_bytes=1,
                include_image_blocks=include_image_blocks,
            )
        assert failure.value.code == code
    assert not (reader.derived_root / "rendered").exists()


def test_path_for_oversized_preview_does_not_claim_original(
    reader_fixture: ReaderFixture, monkeypatch: pytest.MonkeyPatch
) -> None:
    reader, ledger, subscription, materializer = reader_fixture
    client_preview = image_bytes()
    _, ref = add_attachment(ledger, materializer, "preview", "image", "sample.png", b"original")
    materializer.payloads[ref] = client_preview
    materialize = materializer.materialize

    def materialize_preview(attachment: dict[str, object], destination: Path) -> str:
        materialize(attachment, destination)
        return "wechat_v2_image_preview"

    monkeypatch.setattr(materializer, "materialize", materialize_preview)
    sizing = {"max_pixels": 1200}
    manifest, rendered = _assert_path_parity(
        reader.read(subscription, [ref], **sizing),
        reader.read(subscription, [ref], include_image_blocks=False, **sizing),
    )
    original = manifest["originals"][0]
    assert original["quality"] == "preview"
    assert original["matches_event_original"] is False
    assert Path(original["local_path"]).read_bytes() == client_preview
    assert manifest["returned"][0]["scaled"] is True
    assert rendered[0].is_relative_to(reader.derived_root / "rendered")
    assert rendered[0].read_bytes() != client_preview


def test_path_write_failure_keeps_inline_fallback_and_no_partial_output(
    reader_fixture: ReaderFixture, monkeypatch: pytest.MonkeyPatch
) -> None:
    reader, ledger, subscription, materializer = reader_fixture
    source = image_bytes()
    _, ref = add_attachment(ledger, materializer, "image", "image", "sample.png", source)
    rendered_root = reader.derived_root / "rendered"
    replace = Path.replace

    def reject_rendered_write(path: Path, destination: Path) -> Path:
        if destination.is_relative_to(rendered_root):
            raise PermissionError("synthetic rendered cache failure")
        return replace(path, destination)

    monkeypatch.setattr(Path, "replace", reject_rendered_write)
    with pytest.raises(LedgerError) as failure:
        reader.read(subscription, [ref], max_pixels=1200, include_image_blocks=False)
    assert failure.value.code == "ATTACHMENT_RENDERED_PATH_WRITE_FAILED"
    assert not any(path.is_file() for path in rendered_root.rglob("*"))
    inline = reader.read(subscription, [ref], max_pixels=1200)
    assert inline.content[1].type == "image"
    assert Path(inline.structured_content["originals"][0]["local_path"]).read_bytes() == source


class FakePdfConverter:
    def __init__(self, pdf_path: Path) -> None:
        self.pdf_path = pdf_path

    def cleanup_expired(self, max_age_seconds: int) -> int:
        return 0

    def convert(self, attachment_ref: str, source: Path, source_sha256: str) -> dict[str, Any]:
        return {
            "document_kind": source.suffix[1:],
            "source_sha256": source_sha256,
            "derived_pdf_path": str(self.pdf_path),
            "derived_pdf_sha256": hashlib.sha256(self.pdf_path.read_bytes()).hexdigest(),
            "diagnostics_complete": False,
        }


@pytest.mark.parametrize("suffix", [".docx", ".pptx"])
def test_office_page_paths_are_png_and_expire_like_derived_cache(
    reader_fixture: ReaderFixture, monkeypatch: pytest.MonkeyPatch, suffix: str
) -> None:
    reader, ledger, subscription, materializer = reader_fixture
    _, ref = add_attachment(ledger, materializer, "office", "file", f"sample{suffix}", b"office")
    pdf_path = reader.derived_root / "office" / "fixture" / "derived.pdf"
    pdf_path.parent.mkdir(parents=True)
    pdf_path.write_bytes(pdf_bytes(2, (180, 180)))
    monkeypatch.setattr(reader, "office_converter", FakePdfConverter(pdf_path))
    args = {"page_ranges": {ref: ["2"]}, "max_pixels": 10_000}
    manifest, rendered = _assert_path_parity(
        reader.read(subscription, [ref], **args),
        reader.read(subscription, [ref], include_image_blocks=False, **args),
    )
    assert manifest["returned"][0]["source_kind"] == "office_pdf_page"
    assert manifest["returned"][0]["page_number"] == 2
    assert manifest["returned"][0]["conversion"]["document_kind"] == suffix[1:]
    assert rendered[0].is_relative_to(reader.derived_root / "rendered")
    assert rendered[0].suffix == ".png"
    expected_bytes = rendered[0].read_bytes()
    assert expected_bytes.startswith(b"\x89PNG")
    rendered[0].write_bytes(b"invalid cache entry")
    refreshed = _text_manifest(reader.read(subscription, [ref], include_image_blocks=False, **args))
    assert refreshed["returned"][0]["rendered_path"] == str(rendered[0])
    assert rendered[0].read_bytes() == expected_bytes
    os.utime(rendered[0], (1, 1))
    assert reader.cleanup_expired()["rendered_cache_files"] == 1
    assert not rendered[0].exists()
    assert pdf_path.is_file()


def test_outside_office_result_is_not_used_as_visual_source(
    reader_fixture: ReaderFixture, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    reader, ledger, subscription, materializer = reader_fixture
    _, ref = add_attachment(ledger, materializer, "office", "file", "sample.docx", b"office")
    outside = tmp_path / "unrelated.pdf"
    outside.write_bytes(b"not opened by PDF renderer")
    monkeypatch.setattr(reader, "office_converter", FakePdfConverter(outside))
    with pytest.raises(LedgerError) as failure:
        reader.read(subscription, [ref], include_image_blocks=False)
    assert failure.value.code == "ATTACHMENT_VISUAL_PATH_FORBIDDEN"
    assert not (reader.derived_root / "rendered").exists()


def test_wxgf_path_is_decoded_and_not_raw_original(
    reader_fixture: ReaderFixture, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    reader, ledger, subscription, materializer = reader_fixture
    raw = b"wxgf-header\x00\x00\x00\x01synthetic-frame"
    _, ref = add_attachment(ledger, materializer, "wxgf", "image", "sample.dat", raw)
    ffmpeg = tmp_path / "ffmpeg.exe"
    ffmpeg.write_bytes(b"fake")
    decoded = image_bytes()

    def fake_run(command: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
        Path(command[-1]).write_bytes(decoded)
        return subprocess.CompletedProcess(command, 0, stdout="", stderr="")

    monkeypatch.setattr(reader, "wxgf_decoder", WxgfDecoder(reader.derived_root, ffmpeg, runner=fake_run))
    inline = reader.read(subscription, [ref])
    path_only = reader.read(subscription, [ref], include_image_blocks=False)
    assert inline.structured_content["returned"][0]["conversion"]["cache_hit"] is False
    assert path_only.structured_content["returned"][0]["conversion"]["cache_hit"] is True
    manifest, paths = _assert_path_parity(reader.read(subscription, [ref]), path_only)
    assert manifest["originals"][0]["storage_format"] == "wxgf"
    assert Path(manifest["originals"][0]["local_path"]).read_bytes() == raw
    assert paths[0].is_relative_to(reader.derived_root / "wxgf")
    assert manifest["returned"][0]["source_kind"] == "wxgf_hevc_image"
    assert paths[0].read_bytes() == decoded


def test_path_only_still_rechecks_historical_scope_and_md5(context_fixture: dict[str, Any]) -> None:
    image = next(item for item in _full_slice(context_fixture)["messages"] if item["kind"] == "image")
    ref = image["attachment"]["attachment_ref"]
    resolver = context_fixture["resolver"]
    attachment = resolver.resolve(SUBSCRIPTION_ID, ref)
    temp = context_fixture["tmp_path"]
    registry = AttachmentRegistry(context_fixture["ledger"], temp / "intake", temp / "upload", resolver)
    materializer = MappingMaterializer({ref: bytes(attachment["byte_count"])})
    reader = VisualAttachmentReader(registry, materializer, temp / "derived")
    for include_image_blocks in (True, False):
        with pytest.raises(LedgerError) as scope:
            reader.read(SECOND_SUBSCRIPTION_ID, [ref], include_image_blocks=include_image_blocks)
        assert scope.value.code == "ATTCTX_SCOPE_MISMATCH"
        with pytest.raises(LedgerError) as integrity:
            reader.read(SUBSCRIPTION_ID, [ref], include_image_blocks=include_image_blocks)
        assert integrity.value.code == "ATTACHMENT_MD5_MISMATCH"
    assert materializer.calls == [ref, ref]
    assert not (reader.derived_root / "rendered").exists()


def test_visible_preview_without_blocks_matches_default(capture_fixture: CaptureFixture) -> None:
    capture, backend, event_id, attachment_ref = capture_fixture
    args = ("subscription-a", event_id, attachment_ref, "owner-confirmation")
    inline = capture.capture(*args)
    backend.foregrounds = [99, 99]
    preview_path = Path(inline.structured_content["preview_path"])
    preview_path.write_bytes(b"bad cached preview")
    metadata = _text_manifest(capture.capture(*args, include_image_blocks=False))
    assert metadata == inline.structured_content
    assert [block.type for block in inline.content] == ["text", "image"]
    assert metadata["quality"] == "viewport_preview"
    assert metadata["original_available"] is False
    assert metadata["machine_verified_content_identity"] is False
    assert preview_path.is_relative_to(capture.derived_root / "visible-previews" / event_id)
    assert preview_path.read_bytes() == base64.b64decode(inline.content[1].data)
    assert hashlib.sha256(preview_path.read_bytes()).hexdigest() == metadata["returned_sha256"]


def test_path_only_visible_preview_rejects_focus_change_without_writing(
    capture_fixture: CaptureFixture,
) -> None:
    capture, backend, event_id, attachment_ref = capture_fixture
    backend.foregrounds = [99, 100]
    with pytest.raises(LedgerError) as failure:
        capture.capture("subscription-a", event_id, attachment_ref, "confirmed", include_image_blocks=False)
    assert failure.value.code == "VISIBLE_VIEW_FOCUS_CHANGED"
    assert not (capture.derived_root / "visible-previews").exists()


def test_path_only_visible_preview_rejects_path_outside_preview_root(
    capture_fixture: CaptureFixture, monkeypatch: pytest.MonkeyPatch
) -> None:
    capture, _, _, attachment_ref = capture_fixture
    attachment = capture.registry.attachment_for_ref("subscription-a", attachment_ref)
    attachment["event_id"] = "../unrelated"
    monkeypatch.setattr(capture.registry, "attachment_for_ref", lambda *args: attachment)
    with pytest.raises(LedgerError) as failure:
        capture.capture(
            "subscription-a", attachment["event_id"], attachment_ref, "confirmed",
            include_image_blocks=False,
        )
    assert failure.value.code == "VISIBLE_VIEW_PREVIEW_PATH_FORBIDDEN"
    assert not (capture.derived_root / "unrelated").exists()
