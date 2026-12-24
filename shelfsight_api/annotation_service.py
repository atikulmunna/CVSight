from __future__ import annotations

import math
from collections.abc import Mapping, Sequence
from typing import Any
from uuid import UUID

from sqlalchemy import Connection, and_, select, update
from sqlalchemy.exc import IntegrityError

from shelfsight_api.data_model import (
    AnnotationNotFoundError,
    StaleAnnotationRevisionError,
    append_annotation_revision,
    copy_revision_values,
    create_annotation,
    revision_value_columns,
)
from shelfsight_api.models import (
    annotation_records,
    annotation_revisions,
    datasets,
    images,
    skus,
)

# How far, in pixels, a box may differ from its outline's bounds. Bounds computed from
# the same points agree far more closely; this only absorbs float formatting.
POLYGON_BOUNDS_TOLERANCE = 0.01


class AnnotationImageNotFoundError(ValueError):
    """Raised when an annotation image does not exist."""


class InvalidAnnotationGeometryError(ValueError):
    """Raised when a box is outside canonical image bounds."""


class InvalidAnnotationPolygonError(ValueError):
    """Raised when an outline is not allowed or does not fit its box and image."""


class InvalidAnnotationStateError(ValueError):
    """Raised when an annotation lifecycle transition is invalid."""


class InvalidAnnotationSkuError(ValueError):
    """Raised when an annotation references an unavailable SKU."""


def accept_image_annotation(
    connection: Connection,
    annotation_id: UUID,
    expected_revision: int,
    actor: str,
) -> dict[str, Any]:
    current = get_current_annotation(connection, annotation_id)
    _require_expected_revision(current, expected_revision)
    if current["lifecycle_state"] == "rejected":
        raise InvalidAnnotationStateError("rejected annotation must be restored before accepting")
    if (
        current["lifecycle_state"] == "verified"
        and current["review_state"] == "accepted"
    ):
        raise InvalidAnnotationStateError("annotation is already accepted")

    revision_values = copy_revision_values(current)
    revision_values["lifecycle_state"] = "verified"
    revision_values["review_state"] = "accepted"
    revision_values["source"] = "human"
    revision_values["provenance"] = _provenance(actor, "accept")
    append_annotation_revision(
        connection,
        annotation_id,
        expected_revision,
        revision_values,
    )
    _mark_image_in_progress(connection, current["image_id"])
    return get_current_annotation(connection, annotation_id)


def reopen_image_annotation(
    connection: Connection,
    annotation_id: UUID,
    expected_revision: int,
    actor: str,
) -> dict[str, Any]:
    """Return a verified annotation to an unreviewed proposal, as undoing an accept does.

    Update keeps the lifecycle state and restore only leaves rejection, so without this
    transition an acceptance could not be taken back.
    """
    current = get_current_annotation(connection, annotation_id)
    _require_expected_revision(current, expected_revision)
    if current["lifecycle_state"] != "verified":
        raise InvalidAnnotationStateError("only a verified annotation can be reopened")

    revision_values = copy_revision_values(current)
    revision_values["lifecycle_state"] = "proposed"
    revision_values["review_state"] = "unreviewed"
    revision_values["source"] = "human"
    revision_values["provenance"] = _provenance(actor, "reopen")
    append_annotation_revision(
        connection,
        annotation_id,
        expected_revision,
        revision_values,
    )
    _mark_image_in_progress(connection, current["image_id"])
    return get_current_annotation(connection, annotation_id)


def assign_annotation_sku(
    connection: Connection,
    annotation_id: UUID,
    expected_revision: int,
    sku_id: UUID,
    actor: str,
) -> dict[str, Any]:
    current = get_current_annotation(connection, annotation_id)
    _require_expected_revision(current, expected_revision)
    if (
        current["lifecycle_state"] != "verified"
        or current["review_state"] != "accepted"
    ):
        raise InvalidAnnotationStateError(
            "annotation must be accepted before assigning a SKU"
        )
    if current["class_type"] != "product":
        raise InvalidAnnotationSkuError("only product annotations may reference a SKU")
    _require_active_sku(connection, sku_id)

    revision_values = copy_revision_values(current)
    revision_values["sku_id"] = sku_id
    revision_values["source"] = "human"
    revision_values["provenance"] = _provenance(
        actor,
        "assign_sku",
        assigned_sku_id=str(sku_id),
        previous_revision=expected_revision,
        previous_sku_id=(
            str(current["sku_id"]) if current["sku_id"] is not None else None
        ),
    )
    append_annotation_revision(
        connection,
        annotation_id,
        expected_revision,
        revision_values,
    )
    _mark_image_in_progress(connection, current["image_id"])
    return get_current_annotation(connection, annotation_id)


def list_current_annotations(
    connection: Connection,
    image_id: UUID,
) -> list[dict[str, Any]]:
    if connection.execute(select(images.c.id).where(images.c.id == image_id)).first() is None:
        raise AnnotationImageNotFoundError("image does not exist")
    return [
        dict(row)
        for row in connection.execute(
            _current_annotation_query()
            .where(annotation_records.c.image_id == image_id)
            .order_by(annotation_records.c.created_at, annotation_records.c.id)
        ).mappings()
    ]


def get_current_annotation(
    connection: Connection,
    annotation_id: UUID,
) -> dict[str, Any]:
    row = connection.execute(
        _current_annotation_query().where(annotation_records.c.id == annotation_id)
    ).mappings().one_or_none()
    if row is None:
        raise AnnotationNotFoundError("annotation does not exist")
    return dict(row)


def create_image_annotation(
    connection: Connection,
    image_id: UUID,
    values: Mapping[str, Any],
    actor: str,
    *,
    annotation_id: UUID | None = None,
) -> dict[str, Any]:
    _validate_values(connection, image_id, values)
    revision_values = dict(values)
    revision_values["source"] = "human"
    revision_values["provenance"] = _provenance(actor, "create")
    try:
        with connection.begin_nested():
            created_id = create_annotation(
                connection, image_id, revision_values, annotation_id=annotation_id
            )
    except IntegrityError:
        # Another request may have created the box at the same moment, so the database
        # decides who was first, and only then is it worth looking the box up.
        if annotation_id is None or not _is_same_creation(
            connection, annotation_id, image_id, values
        ):
            raise
        return get_current_annotation(connection, annotation_id)
    _mark_image_in_progress(connection, image_id)
    return get_current_annotation(connection, created_id)


def _is_same_creation(
    connection: Connection,
    annotation_id: UUID,
    image_id: UUID,
    values: Mapping[str, Any],
) -> bool:
    """Whether this box already exists and began with these values. Later revisions do
    not matter: the creation is what is being repeated."""
    first = connection.execute(
        select(annotation_records.c.image_id, *revision_value_columns())
        .join(
            annotation_revisions,
            annotation_revisions.c.annotation_id == annotation_records.c.id,
        )
        .where(annotation_records.c.id == annotation_id, annotation_revisions.c.revision == 1)
    ).mappings().one_or_none()
    if first is None:
        return False
    # JSON has no tuples, so a stored outline comes back as lists.
    polygon = values["polygon"] and [list(point) for point in values["polygon"]]
    expected = {**values, "polygon": polygon, "image_id": image_id}
    if any(first[name] != value for name, value in expected.items()):
        raise StaleAnnotationRevisionError("annotation revision is stale")
    return True


def import_image_annotations(
    connection: Connection,
    image_id: UUID,
    boxes: Sequence[Mapping[str, Any]],
    *,
    verified: bool,
    actor: str,
    details: Mapping[str, Any],
) -> int:
    """Write imported product boxes as source "imported" and set the image's state.

    The image size and each distinct SKU are checked once, not once per box, because a
    labeled dataset can carry tens of thousands of boxes.
    """
    image_size = connection.execute(
        select(images.c.canonical_width, images.c.canonical_height).where(
            images.c.id == image_id
        )
    ).one_or_none()
    if image_size is None:
        raise AnnotationImageNotFoundError("image does not exist")
    for sku_id in {box["sku_id"] for box in boxes if box.get("sku_id") is not None}:
        _require_active_sku(connection, sku_id)
    decision = (
        {"lifecycle_state": "verified", "review_state": "accepted"}
        if verified
        else {"lifecycle_state": "proposed", "review_state": "unreviewed"}
    )
    for box in boxes:
        _require_box_inside(box, image_size.canonical_width, image_size.canonical_height)
        create_annotation(
            connection,
            image_id,
            {
                "x": box["x"],
                "y": box["y"],
                "width": box["width"],
                "height": box["height"],
                "class_type": "product",
                "sku_id": box.get("sku_id"),
                **decision,
                "confidence": None,
                "occluded": False,
                "truncated": False,
                "shelf_row": None,
                "source": "imported",
                "provenance": _provenance(actor, "import", **details),
            },
        )
    if boxes:
        connection.execute(
            update(images)
            .where(images.c.id == image_id)
            .values(status="labeled" if verified else "pre_labeled")
        )
    return len(boxes)


def update_image_annotation(
    connection: Connection,
    annotation_id: UUID,
    expected_revision: int,
    values: Mapping[str, Any],
    actor: str,
) -> dict[str, Any]:
    current = get_current_annotation(connection, annotation_id)
    _require_expected_revision(current, expected_revision)
    if current["lifecycle_state"] == "rejected":
        raise InvalidAnnotationStateError("rejected annotation must be restored before editing")
    _validate_values(connection, current["image_id"], values)

    revision_values = dict(values)
    revision_values["lifecycle_state"] = current["lifecycle_state"]
    revision_values["source"] = "human"
    revision_values["provenance"] = _provenance(actor, "update")
    append_annotation_revision(
        connection,
        annotation_id,
        expected_revision,
        revision_values,
    )
    _mark_image_in_progress(connection, current["image_id"])
    return get_current_annotation(connection, annotation_id)


def reject_image_annotation(
    connection: Connection,
    annotation_id: UUID,
    expected_revision: int,
    actor: str,
    reason: str | None = None,
) -> dict[str, Any]:
    current = get_current_annotation(connection, annotation_id)
    _require_expected_revision(current, expected_revision)
    if current["lifecycle_state"] == "rejected":
        raise InvalidAnnotationStateError("annotation is already rejected")

    revision_values = copy_revision_values(current)
    revision_values["lifecycle_state"] = "rejected"
    revision_values["source"] = "human"
    revision_values["provenance"] = _provenance(actor, "reject", reason=reason)
    append_annotation_revision(
        connection,
        annotation_id,
        expected_revision,
        revision_values,
    )
    _mark_image_in_progress(connection, current["image_id"])
    return get_current_annotation(connection, annotation_id)


def restore_image_annotation(
    connection: Connection,
    annotation_id: UUID,
    expected_revision: int,
    actor: str,
) -> dict[str, Any]:
    current = get_current_annotation(connection, annotation_id)
    _require_expected_revision(current, expected_revision)
    if current["lifecycle_state"] != "rejected":
        raise InvalidAnnotationStateError("only a rejected annotation can be restored")

    previous = connection.execute(
        select(annotation_revisions)
        .where(
            annotation_revisions.c.annotation_id == annotation_id,
            annotation_revisions.c.revision < expected_revision,
            annotation_revisions.c.lifecycle_state != "rejected",
        )
        .order_by(annotation_revisions.c.revision.desc())
        .limit(1)
    ).mappings().one_or_none()
    if previous is None:
        raise InvalidAnnotationStateError("annotation has no restorable revision")

    revision_values = copy_revision_values(dict(previous))
    revision_values["source"] = "human"
    revision_values["provenance"] = _provenance(
        actor,
        "restore",
        restored_from_revision=previous["revision"],
    )
    append_annotation_revision(
        connection,
        annotation_id,
        expected_revision,
        revision_values,
    )
    _mark_image_in_progress(connection, current["image_id"])
    return get_current_annotation(connection, annotation_id)


def _mark_image_in_progress(connection: Connection, image_id: UUID) -> None:
    connection.execute(
        update(images)
        .where(images.c.id == image_id, images.c.status != "in_progress")
        .values(status="in_progress")
    )


def _current_annotation_query() -> Any:
    return select(
        annotation_records.c.id,
        annotation_records.c.image_id,
        annotation_records.c.current_revision.label("revision"),
        annotation_records.c.created_at,
        annotation_records.c.updated_at,
        *revision_value_columns(),
        annotation_revisions.c.created_at.label("revision_created_at"),
    ).select_from(
        annotation_records.join(
            annotation_revisions,
            and_(
                annotation_revisions.c.annotation_id == annotation_records.c.id,
                annotation_revisions.c.revision == annotation_records.c.current_revision,
            ),
        )
    )


def _validate_values(
    connection: Connection,
    image_id: UUID,
    values: Mapping[str, Any],
) -> None:
    image = connection.execute(
        select(images.c.canonical_width, images.c.canonical_height, datasets.c.project_type)
        .join(datasets, datasets.c.id == images.c.dataset_id)
        .where(images.c.id == image_id)
    ).one_or_none()
    if image is None:
        raise AnnotationImageNotFoundError("image does not exist")

    _require_box_inside(values, image.canonical_width, image.canonical_height)
    _require_valid_polygon(
        values,
        image.project_type,
        image.canonical_width,
        image.canonical_height,
    )

    sku_id = values.get("sku_id")
    if values["class_type"] != "product" and sku_id is not None:
        raise InvalidAnnotationSkuError("only product annotations may reference a SKU")
    if sku_id is None:
        return
    _require_active_sku(connection, sku_id)


def _require_box_inside(values: Mapping[str, Any], image_width: int, image_height: int) -> None:
    x = float(values["x"])
    y = float(values["y"])
    width = float(values["width"])
    height = float(values["height"])
    if (
        not all(math.isfinite(value) for value in (x, y, width, height))
        or x < 0
        or y < 0
        or width <= 0
        or height <= 0
        or x + width > image_width
        or y + height > image_height
    ):
        raise InvalidAnnotationGeometryError(
            "box must fit inside canonical image bounds"
        )


def _require_valid_polygon(
    values: Mapping[str, Any],
    project_type: str,
    image_width: int,
    image_height: int,
) -> None:
    polygon = values.get("polygon")
    if polygon is None:
        return
    if project_type != "instance_segmentation":
        raise InvalidAnnotationPolygonError(
            "only instance segmentation projects store outlines"
        )
    if values["class_type"] != "product":
        raise InvalidAnnotationPolygonError("only product annotations may have an outline")
    xs = [float(point[0]) for point in polygon]
    ys = [float(point[1]) for point in polygon]
    if (
        not all(math.isfinite(value) and value >= 0 for value in xs + ys)
        or max(xs) > image_width
        or max(ys) > image_height
    ):
        raise InvalidAnnotationPolygonError("outline must fit inside canonical image bounds")
    bounds = (min(xs), min(ys), max(xs) - min(xs), max(ys) - min(ys))
    box = (values["x"], values["y"], values["width"], values["height"])
    if any(
        abs(edge - float(box_edge)) > POLYGON_BOUNDS_TOLERANCE
        for edge, box_edge in zip(bounds, box, strict=True)
    ):
        raise InvalidAnnotationPolygonError("box must be the bounds of its outline")


def _require_active_sku(connection: Connection, sku_id: UUID) -> None:
    sku_status = connection.execute(
        select(skus.c.status).where(skus.c.id == sku_id)
    ).scalar_one_or_none()
    if sku_status != "active":
        raise InvalidAnnotationSkuError("SKU does not exist or is not active")


def _require_expected_revision(
    current: Mapping[str, Any],
    expected_revision: int,
) -> None:
    if current["revision"] != expected_revision:
        raise StaleAnnotationRevisionError("annotation revision is stale")


def _provenance(actor: str, action: str, **details: Any) -> dict[str, Any]:
    return {
        "actor": actor,
        "action": action,
        "via": "api",
        **{key: value for key, value in details.items() if value is not None},
    }
