"""What a release of a version would hold, and how it compares with the release before it."""

from __future__ import annotations

from collections import Counter
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any
from uuid import UUID

from sqlalchemy import Connection, and_, func, select, true

from shelfsight_api.data_model import FINISHED_IMAGE_STATUSES
from shelfsight_api.dataset_service import (
    DatasetVersionProgressNotFoundError,
    version_annotation_rows,
    version_image_rows,
)
from shelfsight_api.export_service import split_candidate, training_sku_id, unique_sku_names
from shelfsight_api.export_split import DEFAULT_SPLIT, SPLITS, assign_splits, parse_split_ratios
from shelfsight_api.models import dataset_versions, skus

# Below this many boxes a SKU counts as scarce. A starting point, not a measured limit.
MIN_SKU_BOXES = 20
MAX_LISTED_SKUS = 500


@dataclass(frozen=True)
class _Contents:
    """The finished photos and accepted boxes of a version."""

    image_count: int
    images: dict[UUID, dict[str, Any]]
    boxes: Counter[UUID]
    # Product boxes by the SKU a model would learn, None for those without one.
    skus: Counter[UUID | None]


def get_release_readiness(connection: Connection, dataset_version_id: UUID) -> dict[str, Any]:
    version = connection.execute(
        select(dataset_versions.c.snapshot_at, dataset_versions.c.parent_version_id).where(
            dataset_versions.c.id == dataset_version_id
        )
    ).one_or_none()
    if version is None:
        raise DatasetVersionProgressNotFoundError("dataset version does not exist")

    # The current catalog names both versions, so SKUs merged in between stay comparable.
    catalog = {row["id"]: dict(row) for row in connection.execute(select(skus)).mappings()}
    contents = _contents(
        connection, dataset_version_id, catalog, frozen=version.snapshot_at is not None
    )
    previous = (
        _contents(connection, version.parent_version_id, catalog, frozen=True)
        if version.parent_version_id
        else None
    )
    sku_rows = _sku_rows(contents, previous, catalog)
    return {
        "dataset_version_id": dataset_version_id,
        "images": {"total": contents.image_count, "finished": len(contents.images)},
        "boxes": contents.boxes.total(),
        "products_without_sku": contents.skus[None],
        "min_sku_boxes": MIN_SKU_BOXES,
        "sku_count": len(sku_rows),
        "scarce_sku_count": sum(row["boxes"] < MIN_SKU_BOXES for row in sku_rows),
        "skus": sku_rows[:MAX_LISTED_SKUS],
        "splits": _split_rows(contents),
        "previous": previous
        and {
            "boxes": previous.boxes.total(),
            "added_images": len(contents.images.keys() - previous.images.keys()),
            "removed_images": len(previous.images.keys() - contents.images.keys()),
        },
    }


def _contents(
    connection: Connection,
    dataset_version_id: UUID,
    catalog: Mapping[UUID, dict[str, Any]],
    *,
    frozen: bool,
) -> _Contents:
    image_rows = version_image_rows(dataset_version_id, frozen)
    photos = connection.execute(select(image_rows).order_by(image_rows.c.image_id)).mappings().all()
    # A frozen version already lists only the photos of its release.
    images = {
        row["image_id"]: dict(row)
        for row in photos
        if frozen or row["status"] in FINISHED_IMAGE_STATUSES
    }

    annotation_rows = version_annotation_rows(dataset_version_id, frozen)
    in_finished_photo = annotation_rows.c.image_id.in_(
        select(image_rows.c.image_id).where(image_rows.c.status.in_(FINISHED_IMAGE_STATUSES))
    )
    accepted = and_(
        annotation_rows.c.lifecycle_state == "verified",
        annotation_rows.c.review_state == "accepted",
        true() if frozen else in_finished_photo,
    )
    # Counted by the database: a version can hold a million boxes.
    photo_boxes = connection.execute(
        select(annotation_rows.c.image_id, func.count())
        .where(accepted)
        .group_by(annotation_rows.c.image_id)
    )
    boxes = Counter({image_id: count for image_id, count in photo_boxes})
    product_boxes = connection.execute(
        select(annotation_rows.c.sku_id, func.count())
        .where(accepted, annotation_rows.c.class_type == "product")
        .group_by(annotation_rows.c.sku_id)
    )
    sku_boxes: Counter[UUID | None] = Counter()
    for sku_id, count in product_boxes:
        sku_boxes[training_sku_id(sku_id, catalog)] += count
    return _Contents(len(photos), images, boxes, sku_boxes)


def _sku_rows(
    contents: _Contents,
    previous: _Contents | None,
    catalog: Mapping[UUID, dict[str, Any]],
) -> list[dict[str, Any]]:
    """Every named SKU of either version, the scarcest first."""
    before: Counter[UUID | None] = previous.skus if previous else Counter()
    sku_ids = [sku_id for sku_id in contents.skus.keys() | before.keys() if sku_id is not None]
    names = unique_sku_names({str(sku_id) for sku_id in sku_ids}, catalog)
    rows = [
        {
            "sku_id": sku_id,
            "name": names[str(sku_id)],
            "boxes": contents.skus[sku_id],
            "previous_boxes": before[sku_id],
        }
        for sku_id in sku_ids
    ]
    return sorted(rows, key=lambda row: (row["boxes"], row["name"].casefold(), row["sku_id"]))


def _split_rows(contents: _Contents) -> list[dict[str, Any]]:
    """The split a training export gives these photos when nobody changes its percentages."""
    splits = assign_splits(
        [split_candidate({**image, "id": image_id}) for image_id, image in contents.images.items()],
        parse_split_ratios(DEFAULT_SPLIT),
    )
    images = Counter(splits.values())
    boxes: Counter[str] = Counter()
    for image_id, count in contents.boxes.items():
        boxes[splits[str(image_id)]] += count
    return [{"name": name, "images": images[name], "boxes": boxes[name]} for name in SPLITS]
