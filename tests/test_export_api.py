from __future__ import annotations

import hashlib
import json
from collections.abc import Iterator
from dataclasses import dataclass, replace
from datetime import UTC, datetime
from io import BytesIO
from pathlib import Path
from typing import Any, cast
from uuid import UUID, uuid4
from zipfile import ZIP_DEFLATED, ZipFile

import pytest
import yaml
from fastapi.testclient import TestClient
from PIL import Image
from sqlalchemy import Connection, Engine, delete, func, insert, select, update

from shelfsight_api.app import app
from shelfsight_api.data_model import create_annotation, snapshot_dataset_version
from shelfsight_api.export_service import (
    ExportMediaError,
    ExportVersionNotFrozenError,
    InvalidExportArchiveError,
    SnapshotData,
    _unique_sku_names,
    read_detection_export,
    read_recognition_export,
    validate_export_archive,
    write_dataset_export,
    write_detection_export,
    write_recognition_export,
)
from shelfsight_api.export_split import SplitRatios
from shelfsight_api.media import open_canonical_image, read_canonical_media
from shelfsight_api.models import (
    dataset_review_signoffs,
    dataset_version_images,
    dataset_versions,
    datasets,
    images,
    skus,
    snapshot_artifacts,
)

client = TestClient(app)
UNKNOWN_SKU_ID = UUID("00000000-0000-0000-0000-000000000001")


@dataclass(frozen=True)
class ExportTarget:
    dataset_id: UUID
    version_id: UUID
    image_id: UUID
    media_root: Path
    sku_ids: dict[str, UUID]


@pytest.fixture
def export_target(
    database_engine: Engine,
    tmp_path: Path,
) -> Iterator[ExportTarget]:
    dataset_id = uuid4()
    version_id = uuid4()
    image_id = uuid4()
    active_id = uuid4()
    deprecated_id = uuid4()
    merged_id = uuid4()
    target_id = uuid4()
    media_root = tmp_path / "media"
    canonical_key = f"canonical/{image_id}.png"
    canonical_bytes = _png_bytes(120, 80)
    canonical_path = media_root / canonical_key
    canonical_path.parent.mkdir(parents=True)
    canonical_path.write_bytes(canonical_bytes)

    with database_engine.begin() as connection:
        connection.execute(
            insert(datasets).values(id=dataset_id, name=f"export-{dataset_id}")
        )
        connection.execute(
            insert(dataset_versions).values(
                id=version_id,
                dataset_id=dataset_id,
            )
        )
        connection.execute(
            insert(images).values(
                id=image_id,
                dataset_id=dataset_id,
                original_media_key=f"original/{image_id}.png",
                canonical_media_key=canonical_key,
                thumbnail_media_key=f"thumbnails/{image_id}.jpg",
                media_type="image/png",
                original_filename="shelf.png",
                content_sha256="a" * 64,
                canonical_width=120,
                canonical_height=80,
                capture_metadata={
                    "provided": {
                        "split": "train",
                        "capture_session_id": "export-session",
                    }
                },
            )
        )
        connection.execute(
            insert(dataset_version_images).values(
                dataset_id=dataset_id,
                dataset_version_id=version_id,
                image_id=image_id,
            )
        )
        connection.execute(
            insert(skus),
            [
                {"id": active_id, "name": "Active Cola", "status": "active"},
                {"id": deprecated_id, "name": "Old Cola", "status": "deprecated"},
                {"id": target_id, "name": "Merged Target", "status": "active"},
            ],
        )
        connection.execute(
            insert(skus).values(
                id=merged_id,
                name="Merged Source",
                status="merged",
                merged_into_id=target_id,
            )
        )
        annotation_specs = [
            ("product", active_id, 2, 2, "verified", "accepted"),
            ("product", UNKNOWN_SKU_ID, 22, 2, "verified", "accepted"),
            ("product", deprecated_id, 42, 2, "verified", "accepted"),
            ("product", merged_id, 62, 2, "verified", "accepted"),
            ("product", None, 82, 2, "verified", "accepted"),
            ("gap", None, 2, 42, "verified", "accepted"),
            ("shelf_label", None, 42, 42, "verified", "accepted"),
            ("product", active_id, 82, 42, "proposed", "unreviewed"),
        ]
        for index, (
            class_type,
            sku_id,
            x,
            y,
            lifecycle,
            review,
        ) in enumerate(annotation_specs):
            create_annotation(
                connection,
                image_id,
                {
                    "x": float(x) + 0.25,
                    "y": float(y) + 0.25,
                    "width": 16.5,
                    "height": 24.5 if class_type != "shelf_label" else 8.5,
                    "class_type": class_type,
                    "sku_id": sku_id,
                    "lifecycle_state": lifecycle,
                    "review_state": review,
                    "source": "human",
                    "provenance": {"fixture_index": index},
                    "confidence": 0.9,
                    "occluded": index == 0,
                    "truncated": False,
                    "shelf_row": 0 if y < 40 else 1,
                },
            )
        snapshot_dataset_version(connection, version_id)

    yield ExportTarget(
        dataset_id=dataset_id,
        version_id=version_id,
        image_id=image_id,
        media_root=media_root,
        sku_ids={
            "active": active_id,
            "deprecated": deprecated_id,
            "merged": merged_id,
            "target": target_id,
        },
    )

    with database_engine.begin() as connection:
        connection.execute(delete(datasets).where(datasets.c.id == dataset_id))
        connection.execute(delete(skus).where(skus.c.id == merged_id))
        connection.execute(
            delete(skus).where(
                skus.c.id.in_((active_id, deprecated_id, target_id))
            )
        )


def test_exports_are_deterministic_and_importable(
    database_engine: Engine,
    export_target: ExportTarget,
) -> None:
    with database_engine.connect() as connection:
        first_detection = _detection_archive(
            connection,
            export_target.media_root,
            export_target.version_id,
        )
        first_recognition = _recognition_archive(
            connection,
            export_target.media_root,
            export_target.version_id,
        )

    with database_engine.begin() as connection:
        connection.execute(
            update(skus)
            .where(skus.c.id == export_target.sku_ids["active"])
            .values(name="Live catalog rename")
        )

    with database_engine.connect() as connection:
        second_recognition = _recognition_archive(
            connection,
            export_target.media_root,
            export_target.version_id,
        )
        second_detection = _detection_archive(
            connection,
            export_target.media_root,
            export_target.version_id,
        )

    assert first_detection == second_detection
    assert first_recognition == second_recognition
    detection_manifest = validate_export_archive(first_detection, "detection")
    recognition_manifest = validate_export_archive(first_recognition, "recognition")
    coco = read_detection_export(first_detection)
    samples = read_recognition_export(first_recognition)

    assert detection_manifest["dataset_version_id"] == str(export_target.version_id)
    assert detection_manifest["artifact_schema_version"] == (
        "shelfsight-coco-detection/v1"
    )
    assert detection_manifest["counts"] == {
        "annotations": 7,
        "excluded_annotations": 1,
        "images": 1,
    }
    assert [category["id"] for category in coco["categories"]] == [1, 2, 3]
    assert [category["name"] for category in coco["categories"]] == [
        "product",
        "gap",
        "shelf_label",
    ]
    assert len(coco["images"]) == 1
    assert coco["images"][0]["evaluation"] == {
        "capture_session_id": "export-session",
        "split": "train",
    }
    assert len(coco["annotations"]) == 7
    assert {annotation["category_id"] for annotation in coco["annotations"]} == {
        1,
        2,
        3,
    }
    _reference_coco_import(coco)

    assert recognition_manifest["counts"]["samples"] == 5
    assert recognition_manifest["counts"]["trainable_samples"] == 2
    by_status = {sample["label"]["status"]: sample for sample in samples}
    assert set(by_status) == {
        "active",
        "unknown",
        "deprecated",
        "merged",
        "unassigned",
    }
    assert by_status["active"]["label"]["training_sku_id"] == str(
        export_target.sku_ids["active"]
    )
    assert by_status["merged"]["label"]["source_sku_id"] == str(
        export_target.sku_ids["merged"]
    )
    assert by_status["merged"]["label"]["training_sku_id"] == str(
        export_target.sku_ids["target"]
    )
    assert by_status["unknown"]["trainable"] is False
    assert by_status["deprecated"]["trainable"] is False
    assert by_status["unassigned"]["trainable"] is False
    assert all(sample["crop_sha256"] for sample in samples)
    assert all(sample["annotation_revision"] == 1 for sample in samples)
    assert all(sample["provenance"] for sample in samples)


def test_yolo_export_lays_out_verified_boxes_by_split(
    database_engine: Engine,
    export_target: ExportTarget,
) -> None:
    with database_engine.connect() as connection:
        first = _dataset_export(connection, export_target, "yolo", "product")
        second = _dataset_export(connection, export_target, "yolo", "product")

    assert first == second
    with ZipFile(BytesIO(first)) as bundle:
        names = set(bundle.namelist())
        labels = bundle.read(f"labels/train/{export_target.image_id}.txt").decode().splitlines()
        data = yaml.safe_load(bundle.read("data.yaml"))
        manifest = json.loads(bundle.read("manifest.json"))
    # The recorded split is kept even though the ratios would allow other splits.
    assert f"images/train/{export_target.image_id}.png" in names
    assert len(labels) == 7
    assert "0 0.087500 0.181250 0.137500 0.306250" in labels
    assert sorted({line.split()[0] for line in labels}) == ["0", "1", "2"]
    assert data == {
        "path": ".", "train": "images/train", "nc": 3,
        "names": ["product", "gap", "shelf_label"],
    }
    assert manifest["export_type"] == "yolo"
    assert manifest["counts"]["annotations"] == 7
    assert manifest["counts"]["excluded_annotations"] == 1
    assert manifest["counts"]["images_by_split"] == {"train": 1}
    assert manifest["policies"]["split_ratios"] == {"train": 70, "valid": 20, "test": 10}


def test_segmentation_exports_carry_product_outlines(
    database_engine: Engine,
    tmp_path: Path,
) -> None:
    dataset_id, version_id, image_id = uuid4(), uuid4(), uuid4()
    media_root = tmp_path / "media"
    canonical_key = f"canonical/{image_id}.png"
    (media_root / "canonical").mkdir(parents=True)
    (media_root / canonical_key).write_bytes(_png_bytes(120, 80))
    outline = [[10.0, 10.0], [40.0, 10.0], [25.0, 50.0]]
    with database_engine.begin() as connection:
        connection.execute(
            insert(datasets).values(
                id=dataset_id,
                name=f"segmentation-{dataset_id}",
                project_type="instance_segmentation",
            )
        )
        connection.execute(insert(dataset_versions).values(id=version_id, dataset_id=dataset_id))
        connection.execute(
            insert(images).values(
                id=image_id,
                dataset_id=dataset_id,
                original_media_key=f"original/{image_id}.png",
                canonical_media_key=canonical_key,
                thumbnail_media_key=f"thumbnails/{image_id}.jpg",
                media_type="image/png",
                original_filename="outlines.png",
                content_sha256="b" * 64,
                canonical_width=120,
                canonical_height=80,
                capture_metadata={"provided": {"split": "train"}},
            )
        )
        connection.execute(
            insert(dataset_version_images).values(
                dataset_id=dataset_id, dataset_version_id=version_id, image_id=image_id
            )
        )
        for class_type, polygon, (x, y, width, height) in [
            ("product", outline, (10.0, 10.0, 30.0, 40.0)),
            ("gap", None, (60.0, 20.0, 20.0, 25.0)),
        ]:
            create_annotation(
                connection,
                image_id,
                {
                    "x": x, "y": y, "width": width, "height": height, "polygon": polygon,
                    "class_type": class_type, "sku_id": None,
                    "lifecycle_state": "verified", "review_state": "accepted",
                    "source": "human", "provenance": {}, "confidence": None,
                    "occluded": False, "truncated": False, "shelf_row": 0,
                },
            )
        snapshot_dataset_version(connection, version_id)
    target = ExportTarget(dataset_id, version_id, image_id, media_root, {})
    try:
        with database_engine.connect() as connection:
            coco_archive = _dataset_export(connection, target, "coco", "product")
            yolo_archive = _dataset_export(connection, target, "yolo-seg", "product")
    finally:
        with database_engine.begin() as connection:
            connection.execute(delete(datasets).where(datasets.c.id == dataset_id))

    with ZipFile(BytesIO(coco_archive)) as bundle:
        coco = json.loads(bundle.read("train/_annotations.coco.json"))
        manifest = json.loads(bundle.read("manifest.json"))
    with ZipFile(BytesIO(yolo_archive)) as bundle:
        labels = bundle.read(f"labels/train/{image_id}.txt").decode().splitlines()
    segmentations = sorted(annotation["segmentation"] for annotation in coco["annotations"])
    assert segmentations == [[], [[10, 10, 40, 10, 25, 50]]]
    assert manifest["counts"]["outlined_annotations"] == 1
    outlined = "0 0.083333 0.125000 0.333333 0.125000 0.208333 0.625000"
    assert outlined in labels
    (boxed,) = [line for line in labels if line != outlined]
    assert boxed.split()[1:] == [
        "0.500000", "0.250000", "0.666667", "0.250000",
        "0.666667", "0.562500", "0.500000", "0.562500",
    ]


def test_sku_mode_names_boxes_by_their_trainable_sku(
    database_engine: Engine,
    export_target: ExportTarget,
) -> None:
    with database_engine.connect() as connection:
        archive = _dataset_export(connection, export_target, "coco", "sku")

    with ZipFile(BytesIO(archive)) as bundle:
        coco = json.loads(bundle.read("train/_annotations.coco.json"))
    names = {category["id"]: category["name"] for category in coco["categories"]}
    assert list(names.values()) == [
        "Active Cola", "Merged Target", "unknown", "gap", "shelf_label",
    ]
    # Unknown, deprecated, and unassigned products are all untrainable, so "unknown".
    labeled = sorted(names[a["category_id"]] for a in coco["annotations"])
    assert labeled == [
        "Active Cola", "Merged Target", "gap", "shelf_label", "unknown", "unknown", "unknown",
    ]


def test_sku_names_get_a_suffix_only_when_namesakes_share_an_export(
    database_engine: Engine,
    export_target: ExportTarget,
) -> None:
    namesake_id = uuid4()
    with database_engine.begin() as connection:
        connection.execute(insert(skus).values(id=namesake_id, name="Active Cola", status="active"))
    try:
        with database_engine.connect() as connection:
            archive = _dataset_export(connection, export_target, "coco", "sku")
    finally:
        with database_engine.begin() as connection:
            connection.execute(delete(skus).where(skus.c.id == namesake_id))

    with ZipFile(BytesIO(archive)) as bundle:
        coco = json.loads(bundle.read("train/_annotations.coco.json"))
    assert "Active Cola" in [category["name"] for category in coco["categories"]]

    first, second = uuid4(), uuid4()
    catalog = {
        first: {"id": first, "name": "Cola", "upc": "012345678905"},
        second: {"id": second, "name": "Cola ", "upc": None},
    }
    names = _unique_sku_names({str(first), str(second)}, catalog)
    assert names == {str(first): "Cola (012345678905)", str(second): f"Cola ({str(second)[:8]})"}


def test_dataset_export_api_applies_options_and_refuses_bad_splits(
    database_engine: Engine,
    export_target: ExportTarget,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("shelfsight_api.export_api.get_engine", lambda: database_engine)
    monkeypatch.setattr(
        "shelfsight_api.export_api.get_media_root", lambda: export_target.media_root
    )
    url = f"/api/dataset-versions/{export_target.version_id}/exports"

    response = client.get(f"{url}/csv", params={"classes": "sku", "split": "60,20,20"})
    refused = client.get(f"{url}/tfrecord", params={"split": "50,20,20"})

    assert response.status_code == 200
    assert response.headers["content-disposition"].endswith('-csv-sku.zip"')
    with ZipFile(BytesIO(response.content)) as bundle:
        rows = bundle.read("train/_annotations.csv").decode().splitlines()
    assert rows[0] == "filename,width,height,class,xmin,ymin,xmax,ymax"
    assert any(",Active Cola," in row for row in rows)
    assert refused.status_code == 422
    assert refused.json()["detail"]["code"] == "invalid_split"
    with database_engine.connect() as connection:
        artifact = connection.execute(
            select(snapshot_artifacts.c.metadata).where(
                snapshot_artifacts.c.dataset_version_id == export_target.version_id,
                snapshot_artifacts.c.artifact_type == "export",
            )
        ).scalar_one()
    assert artifact == {
        "export_type": "csv", "classes": "sku",
        "split": {"train": 60, "valid": 20, "test": 20},
    }


def _dataset_export(
    connection: Connection, target: ExportTarget, dataset_format: Any, classes: Any
) -> bytes:
    output = BytesIO()
    write_dataset_export(
        connection, target.media_root, target.version_id, dataset_format, classes,
        SplitRatios(70, 20, 10), output,
    )
    return output.getvalue()


def test_exports_skip_photos_left_out_at_signoff(
    database_engine: Engine,
    export_target: ExportTarget,
) -> None:
    version_id, unfinished_id = _version_with_unfinished_photo(database_engine, export_target)
    target = replace(export_target, version_id=version_id)

    with database_engine.connect() as connection:
        before = _detection_archive(connection, target.media_root, version_id)
    with database_engine.begin() as connection:
        connection.execute(
            insert(dataset_review_signoffs).values(
                dataset_version_id=version_id,
                signed_by="reviewer:test",
                reviewed_annotation_count=7,
                risk_item_count=0,
                left_out_image_count=1,
            )
        )
    with database_engine.connect() as connection:
        detection = _detection_archive(connection, target.media_root, version_id)
        recognition = _recognition_archive(connection, target.media_root, version_id)
        yolo = _dataset_export(connection, target, "yolo", "product")

    # Without a recorded choice nothing is skipped, so earlier releases stay the same.
    assert len(read_detection_export(before)["images"]) == 2
    assert "left_out_images" not in _manifest(before)["counts"]

    exported = read_detection_export(detection)["images"]
    assert [image["shelfsight_image_id"] for image in exported] == [str(target.image_id)]
    for archive in (detection, recognition, yolo):
        assert _manifest(archive)["counts"]["left_out_images"] == 1
        with ZipFile(BytesIO(archive)) as bundle:
            assert not any(str(unfinished_id) in name for name in bundle.namelist())
    assert _manifest(recognition)["counts"]["samples"] == 5


def _version_with_unfinished_photo(
    engine: Engine, target: ExportTarget
) -> tuple[UUID, UUID]:
    """A frozen version of the target's photo, finished, plus one still in progress."""
    version_id, unfinished_id = uuid4(), uuid4()
    media_key = f"canonical/{unfinished_id}.png"
    (target.media_root / media_key).write_bytes(_png_bytes(120, 80))
    with engine.begin() as connection:
        connection.execute(
            update(images).where(images.c.id == target.image_id).values(status="reviewed")
        )
        connection.execute(
            insert(images).values(
                id=unfinished_id,
                dataset_id=target.dataset_id,
                original_media_key=f"original/{unfinished_id}.png",
                canonical_media_key=media_key,
                thumbnail_media_key=f"thumbnails/{unfinished_id}.jpg",
                media_type="image/png",
                original_filename="unfinished.png",
                content_sha256="b" * 64,
                canonical_width=120,
                canonical_height=80,
                status="in_progress",
            )
        )
        create_annotation(
            connection,
            unfinished_id,
            {
                "x": 2.0,
                "y": 2.0,
                "width": 16.0,
                "height": 24.0,
                "class_type": "product",
                "sku_id": target.sku_ids["active"],
                "lifecycle_state": "verified",
                "review_state": "accepted",
                "source": "human",
                "provenance": {},
                "confidence": None,
                "occluded": False,
                "truncated": False,
                "shelf_row": None,
            },
        )
        connection.execute(
            insert(dataset_versions).values(
                id=version_id,
                dataset_id=target.dataset_id,
                parent_version_id=target.version_id,
            )
        )
        connection.execute(
            insert(dataset_version_images),
            [
                {
                    "dataset_id": target.dataset_id,
                    "dataset_version_id": version_id,
                    "image_id": image_id,
                }
                for image_id in (target.image_id, unfinished_id)
            ],
        )
        snapshot_dataset_version(connection, version_id)
    return version_id, unfinished_id


def _manifest(archive: bytes) -> dict[str, Any]:
    with ZipFile(BytesIO(archive)) as bundle:
        return cast(dict[str, Any], json.loads(bundle.read("manifest.json")))


def test_export_api_returns_zip_and_rejects_mutable_versions(
    database_engine: Engine,
    export_target: ExportTarget,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("shelfsight_api.export_api.get_engine", lambda: database_engine)
    monkeypatch.setattr(
        "shelfsight_api.export_api.get_media_root",
        lambda: export_target.media_root,
    )

    response = client.get(
        f"/api/dataset-versions/{export_target.version_id}/exports/detection"
    )

    assert response.status_code == 200
    assert response.headers["content-type"] == "application/zip"
    assert str(export_target.version_id) in response.headers["content-disposition"]
    assert read_detection_export(response.content)["images"][0][
        "shelfsight_image_id"
    ] == str(export_target.image_id)

    open_dataset_id = uuid4()
    open_version_id = uuid4()
    with database_engine.begin() as connection:
        connection.execute(
            insert(datasets).values(
                id=open_dataset_id,
                name=f"open-export-{open_dataset_id}",
            )
        )
        connection.execute(
            insert(dataset_versions).values(
                id=open_version_id,
                dataset_id=open_dataset_id,
            )
        )
    try:
        mutable_response = client.get(
            f"/api/dataset-versions/{open_version_id}/exports/recognition"
        )
        assert mutable_response.status_code == 409
        assert mutable_response.json()["detail"]["code"] == (
            "dataset_version_not_frozen"
        )
    finally:
        with database_engine.begin() as connection:
            connection.execute(
                delete(datasets).where(datasets.c.id == open_dataset_id)
            )


def test_export_rejects_missing_media_and_malformed_archives(
    database_engine: Engine,
    export_target: ExportTarget,
) -> None:
    canonical_path = (
        export_target.media_root / "canonical" / f"{export_target.image_id}.png"
    )
    canonical_path.unlink()
    with database_engine.connect() as connection:
        with pytest.raises(ExportMediaError, match="missing"):
            _detection_archive(
                connection,
                export_target.media_root,
                export_target.version_id,
            )

    with pytest.raises(InvalidExportArchiveError, match="cannot be imported"):
        validate_export_archive(b"not a zip", "detection")

    unsafe = BytesIO()
    with ZipFile(unsafe, "w", compression=ZIP_DEFLATED) as bundle:
        bundle.writestr("../escape.json", b"{}")
        bundle.writestr(
            "manifest.json",
            json.dumps(
                {
                    "schema_version": "shelfsight-export-manifest/v1",
                    "export_type": "detection",
                    "files": [],
                }
            ),
        )
    with pytest.raises(InvalidExportArchiveError, match="unsafe path"):
        validate_export_archive(unsafe.getvalue(), "detection")


def test_interrupted_export_does_not_register_an_artifact(
    database_engine: Engine,
    export_target: ExportTarget,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("shelfsight_api.export_api.get_engine", lambda: database_engine)
    monkeypatch.setattr(
        "shelfsight_api.export_api.get_media_root",
        lambda: export_target.media_root,
    )
    monkeypatch.setattr(
        "shelfsight_api.export_api.write_detection_export",
        lambda *_args: (_ for _ in ()).throw(OSError("interrupted export")),
    )
    with database_engine.connect() as connection:
        before = connection.execute(
            select(func.count())
            .select_from(snapshot_artifacts)
            .where(
                snapshot_artifacts.c.dataset_version_id == export_target.version_id
            )
        ).scalar_one()

    response = client.get(
        f"/api/dataset-versions/{export_target.version_id}/exports/detection"
    )

    assert response.status_code == 503
    assert response.json()["detail"]["code"] == "export_unavailable"
    with database_engine.connect() as connection:
        after = connection.execute(
            select(func.count())
            .select_from(snapshot_artifacts)
            .where(
                snapshot_artifacts.c.dataset_version_id == export_target.version_id
            )
        ).scalar_one()
    assert after == before


def test_recognition_export_opens_one_photo_at_a_time(
    database_connection: Connection,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    colors = [(200, 0, 0), (0, 200, 0), (0, 0, 200)]
    snapshot = _interleaved_snapshot(tmp_path, colors)
    monkeypatch.setattr(
        "shelfsight_api.export_service.load_snapshot", lambda *_args: snapshot
    )
    open_photos: set[str] = set()
    most_open = 0

    def tracked_open(media_root: Path, media_key: str, size: tuple[int, int]) -> Image.Image:
        nonlocal most_open
        photo = open_canonical_image(media_root, media_key, size)
        close = photo.close

        def tracked_close() -> None:
            open_photos.discard(media_key)
            close()

        monkeypatch.setattr(photo, "close", tracked_close)
        open_photos.add(media_key)
        most_open = max(most_open, len(open_photos))
        return photo

    monkeypatch.setattr("shelfsight_api.export_service.open_canonical_image", tracked_open)

    archive = _recognition_archive(database_connection, tmp_path, snapshot.version_id)

    assert most_open == 1
    assert open_photos == set()
    samples = read_recognition_export(archive)
    assert [sample["annotation_id"] for sample in samples] == [
        str(row["annotation_id"]) for row in snapshot.annotations
    ]
    color_by_photo = {
        str(image["id"]): color for image, color in zip(snapshot.images, colors, strict=True)
    }
    with ZipFile(BytesIO(archive)) as bundle:
        assert bundle.namelist() == sorted(bundle.namelist())
        for sample in samples:
            crop = Image.open(BytesIO(bundle.read(sample["crop_file"])))
            assert crop.getpixel((0, 0)) == color_by_photo[sample["image_id"]]


@pytest.mark.parametrize(
    "export_type",
    ["detection", "coco", "yolo", "yolo-seg", "csv", "createml", "tfrecord"],
)
def test_image_exports_read_one_photo_at_a_time(
    export_type: Any,
    database_connection: Connection,
    export_target: ExportTarget,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    snapshot = _interleaved_snapshot(tmp_path, [(200, 0, 0), (0, 200, 0), (0, 0, 200)])
    monkeypatch.setattr(
        "shelfsight_api.export_service.load_snapshot", lambda *_args: snapshot
    )
    in_memory = 0
    most_in_memory = 0

    class TrackedPhoto(bytes):
        def __del__(self) -> None:
            nonlocal in_memory
            in_memory -= 1

    def tracked_read(media_root: Path, media_key: str) -> bytes:
        nonlocal in_memory, most_in_memory
        in_memory += 1
        most_in_memory = max(most_in_memory, in_memory)
        return TrackedPhoto(read_canonical_media(media_root, media_key))

    monkeypatch.setattr("shelfsight_api.export_service.read_canonical_media", tracked_read)

    if export_type == "detection":
        archive = _detection_archive(database_connection, tmp_path, snapshot.version_id)
    else:
        target = replace(export_target, media_root=tmp_path)
        archive = _dataset_export(database_connection, target, export_type, "product")

    assert most_in_memory == 1
    assert in_memory == 0
    assert _manifest(archive)["counts"]["images"] == 3


def test_recognition_download_matches_its_registered_artifact(
    database_engine: Engine,
    export_target: ExportTarget,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("shelfsight_api.export_api.get_engine", lambda: database_engine)
    monkeypatch.setattr(
        "shelfsight_api.export_api.get_media_root",
        lambda: export_target.media_root,
    )

    response = client.get(
        f"/api/dataset-versions/{export_target.version_id}/exports/recognition"
    )

    assert response.status_code == 200
    assert response.headers["content-type"] == "application/zip"
    assert response.headers["content-length"] == str(len(response.content))
    assert len(read_recognition_export(response.content)) == 5
    with database_engine.connect() as connection:
        recorded = connection.execute(
            select(snapshot_artifacts.c.content_sha256).where(
                snapshot_artifacts.c.dataset_version_id == export_target.version_id
            )
        ).scalar_one()
        archive = _recognition_archive(
            connection, export_target.media_root, export_target.version_id
        )
    assert recorded == hashlib.sha256(response.content).hexdigest()
    assert archive == response.content


def test_export_service_rejects_an_open_snapshot(
    database_connection: Connection,
) -> None:
    dataset_id = uuid4()
    version_id = uuid4()
    database_connection.execute(
        insert(datasets).values(id=dataset_id, name=f"mutable-{dataset_id}")
    )
    database_connection.execute(
        insert(dataset_versions).values(id=version_id, dataset_id=dataset_id)
    )

    with pytest.raises(ExportVersionNotFrozenError, match="snapshotted"):
        _detection_archive(database_connection, Path("unused"), version_id)


def _detection_archive(
    connection: Connection, media_root: Path, version_id: UUID
) -> bytes:
    output = BytesIO()
    write_detection_export(connection, media_root, version_id, output)
    return output.getvalue()


def _recognition_archive(
    connection: Connection, media_root: Path, version_id: UUID
) -> bytes:
    output = BytesIO()
    write_recognition_export(connection, media_root, version_id, output)
    return output.getvalue()


def _interleaved_snapshot(
    media_root: Path, colors: list[tuple[int, int, int]]
) -> SnapshotData:
    """One plain photo per color, with boxes that take turns between the photos."""
    photos = []
    for number, color in enumerate(colors):
        Image.new("RGB", (40, 30), color).save(media_root / f"{number}.png")
        photos.append(
            {
                "id": UUID(int=100 + number),
                "canonical_media_key": f"{number}.png",
                "media_type": "image/png",
                "capture_metadata": {},
                "content_sha256": f"{number:064d}",
                "canonical_width": 40,
                "canonical_height": 30,
            }
        )
    boxes = [
        {
            "annotation_id": UUID(int=number),
            "annotation_revision": 1,
            "image_id": photos[number % len(photos)]["id"],
            "sku_id": None,
            "class_type": "product",
            "lifecycle_state": "verified",
            "review_state": "accepted",
            "x": 5.0,
            "y": 5.0,
            "width": 10.0,
            "height": 10.0,
            "polygon": None,
            "source": "human",
            "provenance": {},
            "confidence": None,
            "occluded": False,
            "truncated": False,
            "shelf_row": None,
        }
        for number in range(2 * len(photos))
    ]
    return SnapshotData(
        dataset_id=UUID(int=1),
        version_id=UUID(int=2),
        snapshot_at=datetime(2026, 1, 1, tzinfo=UTC),
        schema_version="test",
        content_sha256="b" * 64,
        images=photos,
        annotations=boxes,
        skus={},
    )


def _png_bytes(width: int, height: int) -> bytes:
    image = Image.new("RGB", (width, height), "#2a9d8f")
    output = BytesIO()
    image.save(output, format="PNG")
    image.close()
    return output.getvalue()


def _reference_coco_import(coco: dict[str, Any]) -> None:
    image_ids = {image["id"] for image in coco["images"]}
    category_ids = {category["id"] for category in coco["categories"]}
    for annotation in coco["annotations"]:
        assert annotation["image_id"] in image_ids
        assert annotation["category_id"] in category_ids
        x, y, width, height = annotation["bbox"]
        assert x >= 0 and y >= 0 and width > 0 and height > 0
        assert annotation["area"] == width * height
