from __future__ import annotations

import hashlib
from io import BytesIO
from zipfile import ZipFile

from shelfsight_api.export_archive import CHUNK_BYTES, StoredEntries


def test_zip_holds_every_entry_with_fixed_dates_and_permissions() -> None:
    large = bytes(range(256)) * (CHUNK_BYTES // 256) + b"past one chunk"
    entries = StoredEntries(BytesIO())
    entries.add("b/large.bin", [large])
    entries.add("a/parts.txt", iter([b"one ", b"two"]))
    entries.add("c/empty.txt", [])
    output = BytesIO()
    entries.write_zip(output)

    with ZipFile(output) as bundle:
        assert {name: bundle.read(name) for name in bundle.namelist()} == {
            "a/parts.txt": b"one two",
            "b/large.bin": large,
            "c/empty.txt": b"",
        }
        assert bundle.namelist() == ["a/parts.txt", "b/large.bin", "c/empty.txt"]
        for info in bundle.infolist():
            # Anything that varies here would give the same release a new checksum.
            assert info.date_time == (1980, 1, 1, 0, 0, 0)
            assert info.external_attr == 0o100644 << 16


def test_checksums_describe_each_entry_in_path_order() -> None:
    entries = StoredEntries(BytesIO())
    entries.add("b.txt", [b"two ", b"parts"])
    entries.add("a.txt", [b"one"])

    assert entries.checksums() == [
        {"path": "a.txt", "sha256": hashlib.sha256(b"one").hexdigest(), "size": 3},
        {"path": "b.txt", "sha256": hashlib.sha256(b"two parts").hexdigest(), "size": 9},
    ]
