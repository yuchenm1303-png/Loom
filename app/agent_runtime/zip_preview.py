"""Bounded read-only ZIP listing and text preview. Never materialize an archive path."""
from __future__ import annotations

import json
import stat
import zipfile
import zlib
from pathlib import Path

from .tools import ToolResult


def preview_zip(path: Path, member: str | None = None, offset: int = 0) -> ToolResult:
    if path.stat().st_size > 8 * 1024 * 1024:
        return ToolResult(False, "ZIP exceeds the 8 MiB preview limit")
    try:
        with zipfile.ZipFile(path) as archive:
            entries = archive.infolist()
            if len(entries) > 4096:
                return ToolResult(False, "ZIP exceeds the 4096-entry preview limit")
            if member is None:
                if offset < 0 or offset > len(entries):
                    return ToolResult(False, "ZIP offset is outside the entry list")
                names = []
                for entry in entries[offset:offset + 40]:
                    if len(entry.filename) > 512:
                        return ToolResult(False, "ZIP entry name exceeds 512 characters")
                    names.append([entry.filename, entry.file_size])
                end = offset + len(names)
                return ToolResult(True, json.dumps({
                    "untrusted_zip_entries": names, "count": len(entries),
                    "next_offset": end if end < len(entries) else None,
                }, ensure_ascii=False))
            matches = [entry for entry in entries if entry.filename == member]
            if len(matches) != 1:
                return ToolResult(False, "Expected one exact ZIP member. List the ZIP first and check duplicates.")
            entry = matches[0]
            if (entry.is_dir() or stat.S_ISLNK(entry.external_attr >> 16)
                    or entry.flag_bits & 1 or entry.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)):
                return ToolResult(False, "Choose an unencrypted, regular stored or deflated ZIP file")
            limit = 2 * 1024 * 1024
            if entry.file_size > limit:
                return ToolResult(False, "ZIP member exceeds the 2 MiB preview limit")
            with archive.open(entry) as source:
                raw = source.read(limit + 1)
            if len(raw) != entry.file_size or b"\x00" in raw:
                return ToolResult(False, "ZIP member is binary or has an invalid size")
            text = raw.decode("utf-8-sig")
            if offset < 0 or offset > len(text):
                return ToolResult(False, "ZIP member offset is outside the text")
            end = min(offset + 4096, len(text))
            chunk = text[offset:end]
            if end < len(text):
                chunk = f"[ZIP text {offset}:{end} of {len(text)}; next offset={end}]\n" + chunk
            return ToolResult(True, chunk, {"untrusted_zip_member": member, "chars": len(text),
                                            "next_offset": end if end < len(text) else None})
    except UnicodeError:
        return ToolResult(False, "ZIP entry name or content is not valid UTF-8 text")
    except (OSError, ValueError, zipfile.BadZipFile, RuntimeError, EOFError, zlib.error):
        return ToolResult(False, "Cannot read this ZIP. Check its format and integrity.")
