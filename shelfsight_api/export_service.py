from __future__ import annotations

import hashlib
import json
import math
from collections import Counter, defaultdict
from collections.abc import Iterator, Mapping
from contextlib import closing
from dataclasses import dataclass
from datetime import datetime
from io import SEEK_END, BytesIO
from pathlib import Path, PurePosixPath
from tempfile import TemporaryFile
from typing import IO, Any, Literal
from uuid import UUID
from zipfile import ZIP_DEFLATED, BadZipFile, ZipFile, ZipInfo

from PIL import Image
from sqlalchemy import Connection, select

from shelfsight_api.data_model import FINISHED_IMAGE_STATUSES
from shelfsight_api.dataset_formats import ExportBox, ExportImage, write_dataset
from shelfsight_api.export_split import (
    SPLIT_BOUNDARY_KEYS,
    SplitCandidate,
    SplitRatios,
    assign_splits,
    normalize_split,
)
from shelfsight_api.geometry import pixel_crop_bounds
from shelfsight_api.media import (
    MediaValidationError,
    open_canonical_image,
    read_canonical_media,
)
from shelfsight_api.models import (
    dataset_review_signoffs,
    dataset_snapshot_annotations,
    dataset_snapshot_images,
    dataset_snapshot_skus,
    dataset_snapshots,
)

MANIFEST_SCHEMA = "shelfsight-export-manifest/v1"
DETECTION_SCHEMA = "shelfsight-coco-detection/v1"
RECOGNITION_SCHEMA = "shelfsight-recognition-jsonl/v1"
DATASET_SCHEMA = "shelfsight-dataset-export/v1"
COCO_CATEGORIES = (
    {"id": 1, "name": "product", "supercategory": "shelf"},
    {"id": 2, "name": "gap", "supercategory": "shelf"},
    {"id": 3, "name": "shelf_label", "supercategory": "shelf"},
)
CATEGORY_IDS = {category["name"]: category["id"] for category in COCO_CATEGORIES}
UNKNOWN_SKU_CLASS = "unknown"
ExportType = Literal[
    "detection", "recognition", "coco", "yolo", "yolo-seg", "csv", "createml", "tfrecord"
]
DatasetFormat = Literal["coco", "yolo", "yolo-seg", "csv", "createml", "tfrecord"]
ClassMode = Literal["product", "sku"]
ZIP_TIMESTAMP = (1980, 1, 1, 0, 0, 0)


class ExportVersionNotFoundError(ValueError):
    """Raised when an export references a missing dataset version."""


class ExportVersionNotFrozenError(ValueError):
    """Raised when an export references a mutable dataset version."""


class ExportMediaError(ValueError):
    """Raised when canonical media cannot be exported safely."""


class InvalidExportArchiveError(ValueError):
    """Raised when a generated artifact fails its import contract."""


@dataclass(frozen=True)
class SnapshotData:
    dataset_id: UUID
    version_id: UUID
    snapshot_at: datetime
    schema_version: str
    content_sha256: str
    images: list[dict[str, Any]]
    annotations: list[dict[str, Any]]
    skus: dict[UUID, dict[str, Any]]
    left_out_image_count: int = 0


def build_detection_export(
    connection: Connection,
    media_root: Path,
    dataset_version_id: UUID,
) -> bytes:
    snapshot = load_snapshot(connection, dataset_version_id)
    entries: dict[str, bytes] = {}
    coco_images: list[dict[str, Any]] = []
    image_numbers: dict[UUID, int] = {}

    for image_number, image in enumerate(snapshot.images, start=1):
        image_id = UUID(str(image["id"]))
        image_numbers[image_id] = image_number
        file_name = f"images/{image_id}.{_image_extension(image)}"
        entries[file_name] = _read_canonical_media(media_root, image)
        coco_images.append(
            {
                "id": image_number,
                "file_name": file_name,
                "width": image["canonical_width"],
                "height": image["canonical_height"],
                "shelfsight_image_id": str(image_id),
                "content_sha256": image["content_sha256"],
                "evaluation": _evaluation_metadata(image),
            }
        )

    accepted = [row for row in snapshot.annotations if is_training_annotation(row)]
    coco_annotations = [
        _coco_annotation(index, row, image_numbers)
        for index, row in enumerate(accepted, start=1)
    ]
    coco = {
        "info": {
            "description": "ShelfSight class-agnostic detection export",
            "schema_version": DETECTION_SCHEMA,
            "dataset_version_id": str(snapshot.version_id),
        },
        "images": coco_images,
        "annotations": coco_annotations,
        "categories": list(COCO_CATEGORIES),
    }
    entries["annotations.coco.json"] = _json_bytes(coco)
    entries["manifest.json"] = _manifest_bytes(
        snapshot,
        "detection",
        DETECTION_SCHEMA,
        entries,
        {
            "images": len(coco_images),
            "annotations": len(coco_annotations),
            "excluded_annotations": len(snapshot.annotations) - len(accepted),
        },
        {
            "annotation_filter": "lifecycle_state=verified and review_state=accepted",
            "category_ids": CATEGORY_IDS,
            "product_category_is_sku_agnostic": True,
        },
    )
    return _zip_bytes(entries)


def build_dataset_export(
    connection: Connection,
    media_root: Path,
    dataset_version_id: UUID,
    dataset_format: DatasetFormat,
    class_mode: ClassMode,
    ratios: SplitRatios,
) -> bytes:
    """Verified boxes in a common training format, split without leaking related photos.

    Boxes are named by their class type, or in SKU mode by the SKU they show. A split
    already recorded for a photo, including an imported dataset's own split, is kept.
    Product outlines travel with their boxes to the formats that hold them.
    """
    snapshot = load_snapshot(connection, dataset_version_id)
    accepted = [row for row in snapshot.annotations if is_training_annotation(row)]
    for row in accepted:
        _validate_geometry(row)
    names = _box_class_names(accepted, class_mode, snapshot.skus)
    classes = _class_order(set(names.values()), class_mode)
    class_index = {name: index for index, name in enumerate(classes)}
    boxes: dict[str, list[ExportBox]] = defaultdict(list)
    for row in accepted:
        boxes[str(row["image_id"])].append(
            ExportBox(
                class_index[names[str(row["annotation_id"])]],
                float(row["x"]),
                float(row["y"]),
                float(row["width"]),
                float(row["height"]),
                _export_polygon(row),
            )
        )
    splits = assign_splits([_split_candidate(image) for image in snapshot.images], ratios)
    images = [
        ExportImage(
            file_name=f"{image['id']}.{_image_extension(image)}",
            split=splits[str(image["id"])],
            width=int(image["canonical_width"]),
            height=int(image["canonical_height"]),
            image_format="jpeg" if _image_extension(image) == "jpg" else "png",
            data=_read_canonical_media(media_root, image),
            boxes=tuple(boxes[str(image["id"])]),
        )
        for image in snapshot.images
    ]
    entries = write_dataset(dataset_format, classes, images)
    entries["manifest.json"] = _manifest_bytes(
        snapshot,
        dataset_format,
        DATASET_SCHEMA,
        entries,
        {
            "images": len(images),
            "annotations": len(accepted),
            "outlined_annotations": sum(row["polygon"] is not None for row in accepted),
            "excluded_annotations": len(snapshot.annotations) - len(accepted),
            "images_by_split": dict(sorted(Counter(image.split for image in images).items())),
        },
        {
            "annotation_filter": "lifecycle_state=verified and review_state=accepted",
            "classes": class_mode,
            "class_names": classes,
            "split_ratios": ratios.as_dict(),
            "split_policy": (
                "recorded splits are kept; photos sharing content, a near-duplicate group, "
                "capture session, store, or fixture share a split"
            ),
        },
    )
    return _zip_bytes(entries)


def _box_class_names(
    rows: list[dict[str, Any]],
    class_mode: ClassMode,
    catalog: Mapping[UUID, dict[str, Any]],
) -> dict[str, str]:
    training_ids: dict[str, str | None] = {}
    names: dict[str, str] = {}
    for row in rows:
        names[str(row["annotation_id"])] = str(row["class_type"])
        if class_mode == "sku" and row["class_type"] == "product":
            sku_id = UUID(str(row["sku_id"])) if row["sku_id"] is not None else None
            training_ids[str(row["annotation_id"])] = _recognition_label(sku_id, catalog)[
                "training_sku_id"
            ]
    sku_names = _unique_sku_names({sku for sku in training_ids.values() if sku}, catalog)
    for annotation_id, training_id in training_ids.items():
        names[annotation_id] = sku_names[training_id] if training_id else UNKNOWN_SKU_CLASS
    return names


def _unique_sku_names(
    sku_ids: set[str], catalog: Mapping[UUID, dict[str, Any]]
) -> dict[str, str]:
    """Class names for the SKUs in an export. Only SKUs that share a name within the
    export get a UPC suffix; a namesake elsewhere in the catalog does not matter."""
    by_name: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for sku_id in sku_ids:
        sku = catalog[UUID(sku_id)]
        by_name[str(sku["name"]).strip()].append(sku)
    names = {}
    for name, skus in by_name.items():
        for sku in skus:
            suffix = sku["upc"] or str(sku["id"])[:8]
            names[str(sku["id"])] = name if len(skus) == 1 else f"{name} ({suffix})"
    return names


def _class_order(present: set[str], class_mode: ClassMode) -> list[str]:
    # Product mode keeps the fixed COCO category order so class indexes never move.
    if class_mode == "product":
        return [str(category["name"]) for category in COCO_CATEGORIES]
    trailing = [UNKNOWN_SKU_CLASS, "gap", "shelf_label"]
    skus = sorted((name for name in present if name not in trailing), key=str.casefold)
    return skus + [name for name in trailing if name in present]


def _split_candidate(image: Mapping[str, Any]) -> SplitCandidate:
    metadata = _evaluation_metadata(image)
    recorded = normalize_split(metadata.get("split")) or normalize_split(
        _provided_metadata(image).get("source_split")
    )
    boundaries = (
        f"content_sha256:{image['content_sha256']}",
        *(f"{key}:{metadata[key]}" for key in SPLIT_BOUNDARY_KEYS if key in metadata),
    )
    return SplitCandidate(str(image["id"]), recorded, boundaries)


def write_recognition_export(
    connection: Connection,
    media_root: Path,
    dataset_version_id: UUID,
    output: IO[bytes],
) -> None:
    """Write the archive to an open file, because a release's crops can outgrow memory."""
    snapshot = load_snapshot(connection, dataset_version_id)
    product_rows = [
        row
        for row in snapshot.annotations
        if is_training_annotation(row) and row["class_type"] == "product"
    ]
    with TemporaryFile() as storage:
        entries = _StoredEntries(storage)
        samples = _add_crops(entries, media_root, snapshot, product_rows)
        entries["samples.jsonl"] = b"".join(_json_bytes(sample) for sample in samples)
        status_counts: dict[str, int] = {}
        for sample in samples:
            label_status = str(sample["label"]["status"])
            status_counts[label_status] = status_counts.get(label_status, 0) + 1
        entries["manifest.json"] = _manifest_bytes(
            snapshot,
            "recognition",
            RECOGNITION_SCHEMA,
            entries,
            {
                "samples": len(samples),
                "trainable_samples": sum(bool(sample["trainable"]) for sample in samples),
                "label_statuses": status_counts,
                "excluded_non_product_or_unreviewed": (
                    len(snapshot.annotations) - len(product_rows)
                ),
            },
            {
                "annotation_filter": (
                    "class_type=product, lifecycle_state=verified, "
                    "and review_state=accepted"
                ),
                "crop_rounding": "floor left/top and ceil exclusive right/bottom",
                "unknown": "included with trainable=false",
                "deprecated": "included with trainable=false",
                "merged": "included with training_sku_id resolved to final target",
                "unassigned": "included with trainable=false",
            },
        )
        _write_zip(entries, output)


def _add_crops(
    entries: _StoredEntries,
    media_root: Path,
    snapshot: SnapshotData,
    product_rows: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    rows_by_image: dict[UUID, list[dict[str, Any]]] = defaultdict(list)
    for row in product_rows:
        rows_by_image[row["image_id"]].append(row)
    samples: list[dict[str, Any]] = []
    for image in snapshot.images:
        rows = rows_by_image[image["id"]]
        if not rows:
            continue
        # A decoded photo takes tens of megabytes, so only one is open at a time.
        with closing(_open_canonical_image(media_root, image)) as source_image:
            for row in rows:
                crop_bytes, pixel_box = _crop_png(source_image, row)
                crop_path = f"crops/{row['annotation_id']}-r{row['annotation_revision']}.png"
                entries[crop_path] = crop_bytes
                samples.append(
                    _recognition_sample(
                        row, image, snapshot.skus, crop_path, crop_bytes, pixel_box
                    )
                )
    # The snapshot's order, so the archive does not depend on how photos were visited.
    samples.sort(key=lambda sample: sample["annotation_id"])
    return samples


def validate_export_archive(
    archive: bytes,
    expected_type: Literal["detection", "recognition"],
) -> dict[str, Any]:
    try:
        with ZipFile(BytesIO(archive), "r") as bundle:
            names = bundle.namelist()
            if len(names) != len(set(names)) or "manifest.json" not in names:
                raise InvalidExportArchiveError("archive has missing or duplicate files")
            for name in names:
                _validate_archive_path(name)
            manifest = _json_object(bundle.read("manifest.json"))
            if (
                manifest.get("schema_version") != MANIFEST_SCHEMA
                or manifest.get("export_type") != expected_type
            ):
                raise InvalidExportArchiveError("archive manifest is incompatible")
            declared = manifest.get("files")
            if not isinstance(declared, list):
                raise InvalidExportArchiveError("archive file manifest is invalid")
            declared_names: set[str] = set()
            for item in declared:
                record = _require_record(item, "manifest file")
                path = record.get("path")
                checksum = record.get("sha256")
                size = record.get("size")
                if (
                    not isinstance(path, str)
                    or not isinstance(checksum, str)
                    or not isinstance(size, int)
                ):
                    raise InvalidExportArchiveError("archive checksum record is invalid")
                content = bundle.read(path)
                if len(content) != size or _sha256(content) != checksum:
                    raise InvalidExportArchiveError("archive checksum does not match")
                declared_names.add(path)
            if declared_names != set(names) - {"manifest.json"}:
                raise InvalidExportArchiveError("archive files do not match manifest")
            return manifest
    except (BadZipFile, KeyError, json.JSONDecodeError) as error:
        raise InvalidExportArchiveError("archive cannot be imported") from error


def read_detection_export(archive: bytes) -> dict[str, Any]:
    validate_export_archive(archive, "detection")
    with ZipFile(BytesIO(archive), "r") as bundle:
        coco = _json_object(bundle.read("annotations.coco.json"))
    if not all(isinstance(coco.get(key), list) for key in ("images", "annotations", "categories")):
        raise InvalidExportArchiveError("COCO document is incomplete")
    return coco


def read_recognition_export(archive: bytes) -> list[dict[str, Any]]:
    validate_export_archive(archive, "recognition")
    with ZipFile(BytesIO(archive), "r") as bundle:
        content = bundle.read("samples.jsonl")
    samples: list[dict[str, Any]] = []
    for line in content.splitlines():
        if not line:
            continue
        samples.append(_json_object(line))
    return samples


def load_snapshot(
    connection: Connection,
    dataset_version_id: UUID,
) -> SnapshotData:
    """A frozen version's content, without the photos its reviewer left out at sign-off."""
    version = connection.execute(
        select(
            dataset_snapshots.c.dataset_id,
            dataset_snapshots.c.snapshot_at,
            dataset_snapshots.c.schema_version,
            dataset_snapshots.c.content_sha256,
        ).where(dataset_snapshots.c.dataset_version_id == dataset_version_id)
    ).one_or_none()
    if version is None:
        raise ExportVersionNotFrozenError("dataset version must be snapshotted")

    left_out_image_count = connection.execute(
        select(dataset_review_signoffs.c.left_out_image_count).where(
            dataset_review_signoffs.c.dataset_version_id == dataset_version_id
        )
    ).scalar_one_or_none() or 0
    image_query = (
        select(
            dataset_snapshot_images.c.image_id.label("id"),
            dataset_snapshot_images.c.canonical_media_key,
            dataset_snapshot_images.c.media_type,
            dataset_snapshot_images.c.original_filename,
            dataset_snapshot_images.c.content_sha256,
            dataset_snapshot_images.c.canonical_width,
            dataset_snapshot_images.c.canonical_height,
            dataset_snapshot_images.c.capture_metadata,
        )
        .where(dataset_snapshot_images.c.dataset_version_id == dataset_version_id)
        .order_by(dataset_snapshot_images.c.image_id)
    )
    if left_out_image_count:
        image_query = image_query.where(
            dataset_snapshot_images.c.status.in_(FINISHED_IMAGE_STATUSES)
        )
    image_rows = [dict(row) for row in connection.execute(image_query).mappings()]
    image_ids = {row["id"] for row in image_rows}
    annotation_rows = connection.execute(
        select(dataset_snapshot_annotations)
        .where(dataset_snapshot_annotations.c.dataset_version_id == dataset_version_id)
        .order_by(dataset_snapshot_annotations.c.annotation_id)
    ).mappings()
    sku_rows = connection.execute(
        select(dataset_snapshot_skus)
        .where(dataset_snapshot_skus.c.dataset_version_id == dataset_version_id)
        .order_by(dataset_snapshot_skus.c.sku_id)
    ).mappings()
    return SnapshotData(
        dataset_id=UUID(str(version.dataset_id)),
        version_id=dataset_version_id,
        snapshot_at=version.snapshot_at,
        schema_version=str(version.schema_version),
        content_sha256=str(version.content_sha256),
        images=image_rows,
        annotations=[dict(row) for row in annotation_rows if row["image_id"] in image_ids],
        skus={
            UUID(str(row["sku_id"])): {**dict(row), "id": row["sku_id"]}
            for row in sku_rows
        },
        left_out_image_count=left_out_image_count,
    )


def _coco_annotation(
    export_id: int,
    row: Mapping[str, Any],
    image_numbers: Mapping[UUID, int],
) -> dict[str, Any]:
    _validate_geometry(row)
    class_type = str(row["class_type"])
    bbox = [row["x"], row["y"], row["width"], row["height"]]
    return {
        "id": export_id,
        "image_id": image_numbers[UUID(str(row["image_id"]))],
        "category_id": CATEGORY_IDS[class_type],
        "bbox": bbox,
        "area": row["width"] * row["height"],
        "iscrowd": 0,
        "shelfsight_annotation_id": str(row["annotation_id"]),
        "shelfsight_annotation_revision": row["annotation_revision"],
        "attributes": {
            "occluded": row["occluded"],
            "truncated": row["truncated"],
            "shelf_row": row["shelf_row"],
            "source": row["source"],
        },
    }


def _evaluation_metadata(image: Mapping[str, Any]) -> dict[str, str]:
    provided = _provided_metadata(image)
    return {
        key: value.strip()
        for key in ("split", *SPLIT_BOUNDARY_KEYS)
        if isinstance((value := provided.get(key)), str) and value.strip()
    }


def _provided_metadata(image: Mapping[str, Any]) -> dict[str, Any]:
    capture_metadata = image.get("capture_metadata")
    if not isinstance(capture_metadata, dict):
        return {}
    provided = capture_metadata.get("provided", capture_metadata)
    return provided if isinstance(provided, dict) else {}


def _recognition_sample(
    row: Mapping[str, Any],
    image: Mapping[str, Any],
    catalog: Mapping[UUID, dict[str, Any]],
    crop_path: str,
    crop_bytes: bytes,
    pixel_box: tuple[int, int, int, int],
) -> dict[str, Any]:
    source_sku_id = (
        UUID(str(row["sku_id"])) if row["sku_id"] is not None else None
    )
    label = _recognition_label(source_sku_id, catalog)
    return {
        "schema_version": RECOGNITION_SCHEMA,
        "sample_id": f"{row['annotation_id']}:r{row['annotation_revision']}",
        "crop_file": crop_path,
        "crop_sha256": _sha256(crop_bytes),
        "annotation_id": str(row["annotation_id"]),
        "annotation_revision": row["annotation_revision"],
        "image_id": str(row["image_id"]),
        "image_content_sha256": image["content_sha256"],
        "bbox": {
            "x": row["x"],
            "y": row["y"],
            "width": row["width"],
            "height": row["height"],
        },
        "pixel_crop": {
            "left": pixel_box[0],
            "top": pixel_box[1],
            "right_exclusive": pixel_box[2],
            "bottom_exclusive": pixel_box[3],
        },
        "source": row["source"],
        "provenance": row["provenance"],
        "attributes": {
            "confidence": row["confidence"],
            "occluded": row["occluded"],
            "truncated": row["truncated"],
            "shelf_row": row["shelf_row"],
        },
        "label": label,
        "trainable": label["trainable"],
    }


def _recognition_label(
    source_sku_id: UUID | None,
    catalog: Mapping[UUID, dict[str, Any]],
) -> dict[str, Any]:
    if source_sku_id is None:
        return {
            "status": "unassigned",
            "source_sku_id": None,
            "training_sku_id": None,
            "name": None,
            "trainable": False,
        }
    source = catalog[source_sku_id]
    if source["is_unknown"]:
        return {
            "status": "unknown",
            "source_sku_id": str(source_sku_id),
            "training_sku_id": None,
            "name": source["name"],
            "trainable": False,
        }
    if source["status"] == "deprecated":
        return {
            "status": "deprecated",
            "source_sku_id": str(source_sku_id),
            "training_sku_id": None,
            "name": source["name"],
            "trainable": False,
        }
    if source["status"] == "merged":
        target = _final_merge_target(source, catalog)
        is_trainable = target["status"] == "active" and not target["is_unknown"]
        return {
            "status": "merged" if is_trainable else "merged_to_untrainable",
            "source_sku_id": str(source_sku_id),
            "training_sku_id": str(target["id"]) if is_trainable else None,
            "name": source["name"],
            "training_name": target["name"],
            "trainable": is_trainable,
        }
    return {
        "status": "active",
        "source_sku_id": str(source_sku_id),
        "training_sku_id": str(source_sku_id),
        "name": source["name"],
        "trainable": True,
    }


def _final_merge_target(
    source: Mapping[str, Any],
    catalog: Mapping[UUID, dict[str, Any]],
) -> dict[str, Any]:
    current = source
    visited: set[UUID] = set()
    while current["status"] == "merged":
        current_id = UUID(str(current["id"]))
        if current_id in visited or current["merged_into_id"] is None:
            raise InvalidExportArchiveError("SKU merge chain is invalid")
        visited.add(current_id)
        current = catalog[UUID(str(current["merged_into_id"]))]
    return dict(current)


def _crop_png(
    source_image: Image.Image,
    row: Mapping[str, Any],
) -> tuple[bytes, tuple[int, int, int, int]]:
    _validate_geometry(row)
    left, top, right, bottom = pixel_crop_bounds(
        float(row["x"]),
        float(row["y"]),
        float(row["width"]),
        float(row["height"]),
    )
    if left < 0 or top < 0 or right > source_image.width or bottom > source_image.height:
        raise ExportMediaError("annotation crop is outside canonical image bounds")
    crop = source_image.crop((left, top, right, bottom))
    output = BytesIO()
    crop.save(output, format="PNG", compress_level=6, optimize=False)
    crop.close()
    return output.getvalue(), (left, top, right, bottom)


def _open_canonical_image(
    media_root: Path,
    image: Mapping[str, Any],
) -> Image.Image:
    try:
        return open_canonical_image(
            media_root,
            str(image["canonical_media_key"]),
            (int(image["canonical_width"]), int(image["canonical_height"])),
        )
    except MediaValidationError as error:
        raise ExportMediaError(str(error)) from error


def _read_canonical_media(
    media_root: Path,
    image: Mapping[str, Any],
) -> bytes:
    try:
        return read_canonical_media(media_root, str(image["canonical_media_key"]))
    except MediaValidationError as error:
        raise ExportMediaError(str(error)) from error


def _manifest_bytes(
    snapshot: SnapshotData,
    export_type: ExportType,
    artifact_schema: str,
    entries: Mapping[str, bytes],
    counts: Mapping[str, Any],
    policies: Mapping[str, Any],
) -> bytes:
    files = [
        {
            "path": path,
            "sha256": _sha256(content),
            "size": len(content),
        }
        for path, content in _sorted_entries(entries)
    ]
    return _json_bytes(
        {
            "schema_version": MANIFEST_SCHEMA,
            "artifact_schema_version": artifact_schema,
            "export_type": export_type,
            "dataset_id": str(snapshot.dataset_id),
            "dataset_version_id": str(snapshot.version_id),
            "snapshot_at": snapshot.snapshot_at.isoformat(),
            "snapshot_schema_version": snapshot.schema_version,
            "snapshot_content_sha256": snapshot.content_sha256,
            "files": files,
            "counts": {
                **counts,
                **(
                    {"left_out_images": snapshot.left_out_image_count}
                    if snapshot.left_out_image_count
                    else {}
                ),
            },
            "policies": dict(policies),
        }
    )


class _StoredEntries(Mapping[str, bytes]):
    """Archive files by path, with their content kept in a file instead of in memory."""

    def __init__(self, storage: IO[bytes]) -> None:
        self._storage = storage
        self._spans: dict[str, tuple[int, int]] = {}

    def __setitem__(self, path: str, content: bytes) -> None:
        self._spans[path] = (self._storage.seek(0, SEEK_END), len(content))
        self._storage.write(content)

    def __getitem__(self, path: str) -> bytes:
        start, size = self._spans[path]
        self._storage.seek(start)
        return self._storage.read(size)

    def __iter__(self) -> Iterator[str]:
        return iter(self._spans)

    def __len__(self) -> int:
        return len(self._spans)


def _sorted_entries(entries: Mapping[str, bytes]) -> Iterator[tuple[str, bytes]]:
    """One file at a time, so stored entries are never all in memory."""
    for path in sorted(entries):
        yield path, entries[path]


def _zip_bytes(entries: Mapping[str, bytes]) -> bytes:
    output = BytesIO()
    _write_zip(entries, output)
    return output.getvalue()


def _write_zip(entries: Mapping[str, bytes], output: IO[bytes]) -> None:
    with ZipFile(output, "w", compression=ZIP_DEFLATED, compresslevel=9) as bundle:
        for path, content in _sorted_entries(entries):
            info = ZipInfo(path, ZIP_TIMESTAMP)
            info.compress_type = ZIP_DEFLATED
            info.external_attr = 0o100644 << 16
            bundle.writestr(info, content, compresslevel=9)


def _json_bytes(value: Any) -> bytes:
    return (
        json.dumps(
            value,
            ensure_ascii=False,
            sort_keys=True,
            separators=(",", ":"),
            allow_nan=False,
        )
        + "\n"
    ).encode("utf-8")


def _json_object(content: bytes) -> dict[str, Any]:
    value = json.loads(content)
    return _require_record(value, "JSON document")


def _require_record(value: Any, label: str) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise InvalidExportArchiveError(f"{label} must be an object")
    return value


def _validate_archive_path(path: str) -> None:
    parsed = PurePosixPath(path)
    if parsed.is_absolute() or any(part in {"", ".", ".."} for part in parsed.parts):
        raise InvalidExportArchiveError("archive contains an unsafe path")


def _validate_geometry(row: Mapping[str, Any]) -> None:
    values = (row["x"], row["y"], row["width"], row["height"])
    if (
        not all(isinstance(value, (int, float)) and math.isfinite(value) for value in values)
        or float(row["x"]) < 0
        or float(row["y"]) < 0
        or float(row["width"]) <= 0
        or float(row["height"]) <= 0
    ):
        raise InvalidExportArchiveError("annotation geometry is invalid")
    if row["class_type"] not in CATEGORY_IDS:
        raise InvalidExportArchiveError("annotation class is invalid")


def _export_polygon(row: Mapping[str, Any]) -> tuple[tuple[float, float], ...] | None:
    polygon = row["polygon"]
    if polygon is None:
        return None
    if not isinstance(polygon, list) or len(polygon) < 3:
        raise InvalidExportArchiveError("annotation outline is invalid")
    points = []
    for point in polygon:
        if (
            not isinstance(point, list)
            or len(point) != 2
            or not all(
                isinstance(value, (int, float)) and math.isfinite(value) for value in point
            )
        ):
            raise InvalidExportArchiveError("annotation outline is invalid")
        points.append((float(point[0]), float(point[1])))
    return tuple(points)


def is_training_annotation(row: Mapping[str, Any]) -> bool:
    return bool(
        row["lifecycle_state"] == "verified"
        and row["review_state"] == "accepted"
    )


def _image_extension(image: Mapping[str, Any]) -> str:
    media_type = image["media_type"]
    if media_type == "image/jpeg":
        return "jpg"
    if media_type == "image/png":
        return "png"
    raise ExportMediaError("canonical image format is unsupported")


def _sha256(content: bytes) -> str:
    return hashlib.sha256(content).hexdigest()
