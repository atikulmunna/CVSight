"""Build an export's ZIP on disk, because a release's photos can outgrow memory."""

from __future__ import annotations

import hashlib
from collections.abc import Iterable, Iterator
from dataclasses import dataclass
from io import SEEK_END
from typing import IO, Any
from zipfile import ZIP64_LIMIT, ZIP_DEFLATED, ZipFile

CHUNK_BYTES = 1024 * 1024


@dataclass(frozen=True)
class _StoredEntry:
    start: int
    size: int
    sha256: str


class StoredEntries:
    """The archive's files by path, kept in one open file until the ZIP is written."""

    def __init__(self, storage: IO[bytes]) -> None:
        self._storage = storage
        self._entries: dict[str, _StoredEntry] = {}

    def add(self, path: str, parts: Iterable[bytes]) -> None:
        start = self._storage.seek(0, SEEK_END)
        digest = hashlib.sha256()
        for part in parts:
            digest.update(part)
            self._storage.write(part)
        self._entries[path] = _StoredEntry(
            start, self._storage.tell() - start, digest.hexdigest()
        )

    def checksums(self) -> list[dict[str, Any]]:
        return [
            {"path": path, "sha256": entry.sha256, "size": entry.size}
            for path, entry in sorted(self._entries.items())
        ]

    def write_zip(self, output: IO[bytes]) -> None:
        """The same entries always give the same bytes: files are sorted, and each one
        gets the fixed 1980 date that ZipFile.open uses for a new name."""
        with ZipFile(output, "w", compression=ZIP_DEFLATED, compresslevel=9) as bundle:
            for path, entry in sorted(self._entries.items()):
                # The margin ZipFile.writestr uses, for content that grows when compressed.
                needs_zip64 = entry.size * 1.05 > ZIP64_LIMIT
                with bundle.open(path, "w", force_zip64=needs_zip64) as file:
                    for chunk in read_chunks(self._storage, entry.start, entry.size):
                        file.write(chunk)
                bundle.getinfo(path).external_attr = 0o100644 << 16


def read_chunks(file: IO[bytes], start: int, size: int) -> Iterator[bytes]:
    file.seek(start)
    remaining = size
    while remaining and (chunk := file.read(min(CHUNK_BYTES, remaining))):
        remaining -= len(chunk)
        yield chunk
