from __future__ import annotations

from collections.abc import Iterable, Mapping
from typing import Any, Literal
from uuid import UUID

from sqlalchemy import ARRAY, ColumnElement, Connection, and_, any_, insert, literal, select

from shelfsight_api.annotation_service import get_current_annotation
from shelfsight_api.data_model import (
    FINISHED_IMAGE_STATUSES,
    StaleAnnotationRevisionError,
    append_annotation_revision,
    copy_revision_values,
    revision_value_columns,
    snapshot_dataset_version,
)
from shelfsight_api.models import (
    annotation_records,
    annotation_revisions,
    dataset_review_signoffs,
    dataset_version_images,
    dataset_versions,
    identifier,
    images,
    propagation_suggestions,
    review_decisions,
    skus,
)
from shelfsight_api.sku_service import get_sku

MODEL_AGREEMENT_IOU_THRESHOLD = 0.75
MAX_LINEUP_ITEMS = 200
MAX_LISTED_UNFINISHED_IMAGES = 20
MAX_BULK_APPROVALS = 500

RISK_REASONS: dict[str, tuple[str, int]] = {
    "annotation_flagged": ("Annotation is flagged", 120),
    "hard_pair_confusion": ("Fine-grained hard-pair confusion", 100),
    "consistency_conflict": ("Propagated label conflicts with its seed", 90),
    "low_agreement": ("Human geometry has low model agreement", 70),
    "propagated_origin": ("Label originated from propagation", 60),
    "unknown_status": ("Product identity is Unknown or unassigned", 50),
    "manual_flag": ("Reviewer added a blocking flag", 120),
}
# Someone doubted these boxes, or they look like another SKU, so a group never covers them.
OWN_DECISION_RISKS = frozenset({"annotation_flagged", "hard_pair_confusion", "manual_flag"})


class ReviewVersionNotFoundError(ValueError):
    """Raised when a dataset version does not exist."""


class ReviewVersionFrozenError(ValueError):
    """Raised when an unsigned frozen version cannot enter review."""


class ReviewAnnotationNotFoundError(ValueError):
    """Raised when an annotation is not active in the reviewed version."""


class ReviewNeedsOwnDecisionError(ValueError):
    """Raised when a bulk approval includes a flagged box or a hard pair."""


class ReviewSignoffBlockedError(ValueError):
    """Raised when unresolved blocking review items remain."""

    def __init__(self, unresolved_count: int) -> None:
        super().__init__("unresolved blocking review items remain")
        self.unresolved_count = unresolved_count


class ReviewSignoffUnfinishedError(ValueError):
    """Raised when the number of unfinished photos is not the number the reviewer left out."""


class ReviewSignoffEmptyError(ValueError):
    """Raised when leaving out the unfinished photos would release none."""


def list_review_queue(
    connection: Connection,
    dataset_version_id: UUID,
    *,
    include_resolved: bool = False,
) -> dict[str, Any]:
    version = _version(connection, dataset_version_id)
    signoff = _signoff(connection, dataset_version_id)
    if version["snapshot_at"] is not None:
        if signoff is None:
            raise ReviewVersionFrozenError(
                "dataset version was snapshotted before review sign-off"
            )
        return {
            **_queue_response(dataset_version_id, [], signoff),
            **_photo_progress(_version_images(connection, dataset_version_id), []),
        }

    rows = _current_annotation_rows(connection, dataset_version_id)
    items = _review_items(connection, dataset_version_id, rows)
    visible_items = items if include_resolved else [item for item in items if not item["resolved"]]
    photos = _version_images(connection, dataset_version_id)
    return {
        **_queue_response(dataset_version_id, visible_items, None, all_items=items),
        **_photo_progress(photos, _unfinished(photos)),
    }


def record_review_decision(
    connection: Connection,
    dataset_version_id: UUID,
    annotation_id: UUID,
    expected_revision: int,
    decision: Literal["approve", "flag"],
    reviewer: str,
    note: str | None,
) -> dict[str, Any]:
    expected_revisions = {annotation_id: expected_revision}
    ((row, risk_codes),) = _rows_to_decide(connection, dataset_version_id, expected_revisions)
    if decision == "flag" and "manual_flag" not in risk_codes:
        risk_codes.append("manual_flag")
    decision_row = _record_decision(
        connection,
        dataset_version_id,
        row,
        risk_codes,
        decision,
        reviewer,
        {"note": note} if note is not None else {},
    )
    return {
        "annotation": get_current_annotation(connection, annotation_id),
        "decision": decision_row,
    }


def approve_review_items(
    connection: Connection,
    dataset_version_id: UUID,
    expected_revisions: Mapping[UUID, int],
    reviewer: str,
) -> int:
    """Approve several boxes, each with its own decision record, or none of them."""
    targets = _rows_to_decide(connection, dataset_version_id, expected_revisions)
    if any(OWN_DECISION_RISKS.intersection(risk_codes) for _, risk_codes in targets):
        raise ReviewNeedsOwnDecisionError("flagged boxes and hard pairs need their own decision")
    for row, risk_codes in targets:
        _record_decision(
            connection, dataset_version_id, row, risk_codes, "approve", reviewer, {"bulk": True}
        )
    return len(targets)


def _rows_to_decide(
    connection: Connection,
    dataset_version_id: UUID,
    expected_revisions: Mapping[UUID, int],
) -> list[tuple[dict[str, Any], list[str]]]:
    """The boxes at the revisions the reviewer saw, each with its current risk codes."""
    version = _version(connection, dataset_version_id, lock=True)
    if version["snapshot_at"] is not None:
        raise ReviewVersionFrozenError("signed review data is immutable")

    rows = _current_annotation_rows(
        connection,
        dataset_version_id,
        _is_one_of(annotation_records.c.id, expected_revisions),
    )
    if len(rows) != len(expected_revisions):
        raise ReviewAnnotationNotFoundError(
            "annotation is not active in this dataset version"
        )
    if any(row["revision"] != expected_revisions[row["annotation_id"]] for row in rows):
        raise StaleAnnotationRevisionError("annotation revision is stale")

    risk_codes = {
        item["annotation_id"]: [reason["code"] for reason in item["risk_reasons"]]
        for item in _review_items(connection, dataset_version_id, rows)
    }
    return [(row, risk_codes.get(row["annotation_id"], [])) for row in rows]


def _record_decision(
    connection: Connection,
    dataset_version_id: UUID,
    row: Mapping[str, Any],
    risk_codes: list[str],
    decision: Literal["approve", "flag"],
    reviewer: str,
    details: Mapping[str, Any],
) -> dict[str, Any]:
    revision_values = copy_revision_values(row)
    revision_values["review_state"] = "accepted" if decision == "approve" else "flagged"
    revision_values["source"] = "human"
    revision_values["provenance"] = {
        "actor": reviewer,
        "action": "qa_approve" if decision == "approve" else "qa_flag",
        "via": "api",
        "reviewed_revision": row["revision"],
        **details,
    }
    new_revision = append_annotation_revision(
        connection,
        row["annotation_id"],
        row["revision"],
        revision_values,
    )
    decision_row = connection.execute(
        insert(review_decisions)
        .values(
            dataset_version_id=dataset_version_id,
            annotation_id=row["annotation_id"],
            annotation_revision=new_revision,
            decision="approved" if decision == "approve" else "flagged",
            risk_reasons=risk_codes,
            reviewer=reviewer,
            note=details.get("note"),
        )
        .returning(review_decisions)
    ).mappings().one()
    return dict(decision_row)


def sign_off_dataset_version(
    connection: Connection,
    dataset_version_id: UUID,
    reviewer: str,
    left_out_image_count: int = 0,
) -> dict[str, Any]:
    """Freeze a version whose risk queue is clear and whose photos are all finished.

    A reviewer can leave the unfinished photos out by sending how many they saw. A
    different number now means the photos changed since, so nothing is signed.
    """
    version = _version(connection, dataset_version_id, lock=True)
    existing = _signoff(connection, dataset_version_id)
    if existing is not None:
        return existing
    if version["snapshot_at"] is not None:
        raise ReviewVersionFrozenError(
            "dataset version was snapshotted before review sign-off"
        )

    # Locking the photos waits for edits that are being saved, so read the boxes after it.
    photos = _version_images(connection, dataset_version_id, lock=True)
    rows = _current_annotation_rows(connection, dataset_version_id)
    items = _review_items(connection, dataset_version_id, rows)
    unresolved_count = sum(not item["resolved"] for item in items)
    if unresolved_count:
        raise ReviewSignoffBlockedError(unresolved_count)

    unfinished_ids = {photo["id"] for photo in _unfinished(photos)}
    if len(unfinished_ids) != left_out_image_count:
        raise ReviewSignoffUnfinishedError("unfinished photos must be finished or left out")
    if unfinished_ids and len(unfinished_ids) == len(photos):
        raise ReviewSignoffEmptyError("a release needs at least one finished photo")

    snapshot_dataset_version(connection, dataset_version_id)
    signoff = connection.execute(
        insert(dataset_review_signoffs)
        .values(
            dataset_version_id=dataset_version_id,
            signed_by=reviewer,
            reviewed_annotation_count=sum(
                row["image_id"] not in unfinished_ids for row in rows
            ),
            risk_item_count=len(items),
            left_out_image_count=left_out_image_count,
        )
        .returning(dataset_review_signoffs)
    ).mappings().one()
    return dict(signoff)


def list_sku_lineup(
    connection: Connection,
    dataset_version_id: UUID,
    sku_id: UUID,
) -> dict[str, Any]:
    """Every accepted product box of one SKU across the version's photos, so a reviewer
    can compare them side by side. A frozen version is read through the current
    revisions of its images too."""
    _version(connection, dataset_version_id)
    sku = get_sku(connection, sku_id)
    rows = connection.execute(
        _current_annotation_query()
        .where(
            dataset_version_images.c.dataset_version_id == dataset_version_id,
            annotation_revisions.c.class_type == "product",
            annotation_revisions.c.lifecycle_state == "verified",
            annotation_revisions.c.review_state == "accepted",
            annotation_revisions.c.sku_id == sku_id,
        )
        .order_by(
            images.c.original_filename,
            images.c.id,
            annotation_revisions.c.x,
            annotation_records.c.id,
        )
        .limit(MAX_LINEUP_ITEMS + 1)
    ).mappings().all()
    return {
        "dataset_version_id": dataset_version_id,
        "sku": sku,
        "items": [_lineup_item(dict(row)) for row in rows[:MAX_LINEUP_ITEMS]],
        "truncated": len(rows) > MAX_LINEUP_ITEMS,
    }


def _lineup_item(row: Mapping[str, Any]) -> dict[str, Any]:
    revision = int(row["revision"])
    return {
        "annotation_id": row["annotation_id"],
        "revision": revision,
        "image_id": row["image_id"],
        "image_name": row["original_filename"],
        "crop_url": f"/api/annotations/{row['annotation_id']}/crop?revision={revision}",
    }


def _version(
    connection: Connection,
    dataset_version_id: UUID,
    *,
    lock: bool = False,
) -> dict[str, Any]:
    query = select(dataset_versions).where(dataset_versions.c.id == dataset_version_id)
    if lock:
        query = query.with_for_update()
    row = connection.execute(query).mappings().one_or_none()
    if row is None:
        raise ReviewVersionNotFoundError("dataset version does not exist")
    return dict(row)


def _signoff(
    connection: Connection,
    dataset_version_id: UUID,
) -> dict[str, Any] | None:
    row = connection.execute(
        select(dataset_review_signoffs).where(
            dataset_review_signoffs.c.dataset_version_id == dataset_version_id
        )
    ).mappings().one_or_none()
    return dict(row) if row is not None else None


def _version_images(
    connection: Connection,
    dataset_version_id: UUID,
    *,
    lock: bool = False,
) -> list[dict[str, Any]]:
    query = (
        select(images.c.id, images.c.original_filename, images.c.status)
        .join(dataset_version_images, dataset_version_images.c.image_id == images.c.id)
        .where(dataset_version_images.c.dataset_version_id == dataset_version_id)
        .order_by(images.c.original_filename, images.c.id)
    )
    if lock:
        # An edit reopens its photo, so it waits here until the snapshot is taken.
        query = query.with_for_update(read=True, of=images)
    return [dict(row) for row in connection.execute(query).mappings()]


def _unfinished(photos: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [photo for photo in photos if photo["status"] not in FINISHED_IMAGE_STATUSES]


def _photo_progress(
    photos: list[dict[str, Any]],
    unfinished: list[dict[str, Any]],
) -> dict[str, Any]:
    return {
        "image_count": len(photos),
        "unfinished_image_count": len(unfinished),
        "unfinished_images": [
            {"image_id": photo["id"], "image_name": photo["original_filename"]}
            for photo in unfinished[:MAX_LISTED_UNFINISHED_IMAGES]
        ],
    }


def _current_annotation_rows(
    connection: Connection,
    dataset_version_id: UUID,
    *conditions: ColumnElement[bool],
) -> list[dict[str, Any]]:
    rows = connection.execute(
        _current_annotation_query().where(
            dataset_version_images.c.dataset_version_id == dataset_version_id,
            annotation_revisions.c.lifecycle_state == "verified",
            *conditions,
        )
    ).mappings()
    return [dict(row) for row in rows]


def _current_annotation_query() -> Any:
    return (
        select(
            annotation_records.c.id.label("annotation_id"),
            annotation_records.c.image_id,
            annotation_records.c.current_revision.label("revision"),
            *revision_value_columns(),
            images.c.original_filename,
            images.c.canonical_width,
            images.c.canonical_height,
            skus.c.name.label("sku_name"),
            skus.c.is_unknown.label("sku_is_unknown"),
        )
        .join(
            dataset_version_images,
            dataset_version_images.c.image_id == annotation_records.c.image_id,
        )
        .join(images, images.c.id == annotation_records.c.image_id)
        .join(
            annotation_revisions,
            and_(
                annotation_revisions.c.annotation_id == annotation_records.c.id,
                annotation_revisions.c.revision == annotation_records.c.current_revision,
            ),
        )
        .outerjoin(skus, skus.c.id == annotation_revisions.c.sku_id)
    )


def _review_items(
    connection: Connection,
    dataset_version_id: UUID,
    rows: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    if not rows:
        return []
    annotation_ids = [UUID(str(row["annotation_id"])) for row in rows]
    models = _first_model_revisions(connection, annotation_ids)
    suggestions = _hard_pair_suggestions(connection, rows)
    seed_skus = _seed_skus(connection, rows)
    decisions = _latest_decisions(connection, dataset_version_id, annotation_ids)

    items = []
    for row in rows:
        annotation_id = UUID(str(row["annotation_id"]))
        revision = int(row["revision"])
        decision = _standing_decision(decisions.get(annotation_id), revision)
        current_risks = _risk_codes(row, models.get(annotation_id), suggestions, seed_skus)
        risk_codes = list(dict.fromkeys(current_risks + _decided_risks(decision, revision)))
        if not risk_codes:
            continue
        reasons = [_risk_reason(code) for code in risk_codes]
        resolved = decision is not None and decision["decision"] == "approved"
        items.append(
            {
                "annotation_id": annotation_id,
                "annotation_revision": revision,
                "image_id": row["image_id"],
                "image_name": row["original_filename"],
                "image_url": f"/api/images/{row['image_id']}/media/canonical",
                "class_type": row["class_type"],
                "sku_id": row["sku_id"],
                "sku_name": row["sku_name"],
                "review_state": row["review_state"],
                "source": row["source"],
                "risk_score": sum(reason["weight"] for reason in reasons),
                "risk_reasons": reasons,
                "needs_own_decision": not OWN_DECISION_RISKS.isdisjoint(risk_codes),
                "resolved": resolved,
                "decision": decision,
            }
        )
    return sorted(
        items,
        key=lambda item: (-int(item["risk_score"]), str(item["annotation_id"])),
    )


def _standing_decision(
    latest: dict[str, Any] | None,
    revision: int,
) -> dict[str, Any] | None:
    """A flag stands until a reviewer decides again. An approval covers one revision."""
    if latest is None:
        return None
    if latest["decision"] == "flagged" or latest["annotation_revision"] == revision:
        return latest
    return None


def _decided_risks(decision: Mapping[str, Any] | None, revision: int) -> list[str]:
    if decision is None:
        return []
    if decision["annotation_revision"] == revision:
        return [code for code in decision["risk_reasons"] if code in RISK_REASONS]
    # The box changed after the flag, which may have removed the other risks.
    return ["manual_flag"]


def _risk_codes(
    row: Mapping[str, Any],
    model_revision: Mapping[str, Any] | None,
    suggestions: set[UUID],
    seed_skus: Mapping[UUID, UUID | None],
) -> list[str]:
    codes = []
    if row["review_state"] == "flagged":
        codes.append("annotation_flagged")
    if UUID(str(row["annotation_id"])) in suggestions:
        codes.append("hard_pair_confusion")
    if _has_seed_conflict(row, seed_skus):
        codes.append("consistency_conflict")
    if model_revision is not None and _has_low_agreement(row, model_revision):
        codes.append("low_agreement")
    if row["source"] == "propagated":
        codes.append("propagated_origin")
    if row["class_type"] == "product" and (
        row["sku_id"] is None or row["sku_is_unknown"] is True
    ):
        codes.append("unknown_status")
    return codes


def _is_one_of(column: ColumnElement[UUID], ids: Iterable[UUID]) -> ColumnElement[bool]:
    """Match a column against any number of IDs, sent to PostgreSQL as one array.

    IN sends one parameter per ID, and a query accepts at most 65,535 of them, fewer
    than the boxes a large version holds.
    """
    return column == any_(literal(list(ids), ARRAY(identifier)))


def _first_model_revisions(
    connection: Connection,
    annotation_ids: list[UUID],
) -> dict[UUID, dict[str, Any]]:
    rows = connection.execute(
        select(annotation_revisions)
        .where(
            _is_one_of(annotation_revisions.c.annotation_id, annotation_ids),
            annotation_revisions.c.source == "model",
        )
        .order_by(annotation_revisions.c.annotation_id, annotation_revisions.c.revision)
    ).mappings()
    revisions: dict[UUID, dict[str, Any]] = {}
    for row in rows:
        annotation_id = UUID(str(row["annotation_id"]))
        revisions.setdefault(annotation_id, dict(row))
    return revisions


def _hard_pair_suggestions(
    connection: Connection,
    rows: list[dict[str, Any]],
) -> set[UUID]:
    by_suggestion: dict[UUID, UUID] = {}
    for row in rows:
        suggestion_id = _provenance_uuid(row["provenance"], "suggestion_id")
        if suggestion_id is not None:
            by_suggestion[suggestion_id] = UUID(str(row["annotation_id"]))
    if not by_suggestion:
        return set()
    hard_pair_ids = connection.execute(
        select(propagation_suggestions.c.id).where(
            _is_one_of(propagation_suggestions.c.id, by_suggestion),
            propagation_suggestions.c.risk_reason == "hard_pair",
        )
    ).scalars()
    return {by_suggestion[suggestion_id] for suggestion_id in hard_pair_ids}


def _seed_skus(
    connection: Connection,
    rows: list[dict[str, Any]],
) -> dict[UUID, UUID | None]:
    seed_ids = {
        seed_id
        for row in rows
        if (seed_id := _provenance_uuid(row["provenance"], "seed_annotation_id"))
        is not None
    }
    if not seed_ids:
        return {}
    values = connection.execute(
        select(annotation_records.c.id, annotation_revisions.c.sku_id)
        .join(
            annotation_revisions,
            and_(
                annotation_revisions.c.annotation_id == annotation_records.c.id,
                annotation_revisions.c.revision == annotation_records.c.current_revision,
            ),
        )
        .where(_is_one_of(annotation_records.c.id, seed_ids))
    )
    return {UUID(str(annotation_id)): sku_id for annotation_id, sku_id in values}


def _latest_decisions(
    connection: Connection,
    dataset_version_id: UUID,
    annotation_ids: list[UUID],
) -> dict[UUID, dict[str, Any]]:
    # Every decision writes a new revision, so the highest one is the latest.
    rows = connection.execute(
        select(review_decisions)
        .where(
            review_decisions.c.dataset_version_id == dataset_version_id,
            _is_one_of(review_decisions.c.annotation_id, annotation_ids),
        )
        .order_by(review_decisions.c.annotation_revision)
    ).mappings()
    return {UUID(str(row["annotation_id"])): dict(row) for row in rows}


def _has_seed_conflict(
    row: Mapping[str, Any],
    seed_skus: Mapping[UUID, UUID | None],
) -> bool:
    if row["source"] != "propagated":
        return False
    seed_id = _provenance_uuid(row["provenance"], "seed_annotation_id")
    return seed_id is not None and seed_skus.get(seed_id) != row["sku_id"]


def _has_low_agreement(
    current: Mapping[str, Any],
    model: Mapping[str, Any],
) -> bool:
    if current["class_type"] != model["class_type"]:
        return True
    return _intersection_over_union(current, model) < MODEL_AGREEMENT_IOU_THRESHOLD


def _intersection_over_union(
    first: Mapping[str, Any],
    second: Mapping[str, Any],
) -> float:
    left = max(float(first["x"]), float(second["x"]))
    top = max(float(first["y"]), float(second["y"]))
    right = min(
        float(first["x"]) + float(first["width"]),
        float(second["x"]) + float(second["width"]),
    )
    bottom = min(
        float(first["y"]) + float(first["height"]),
        float(second["y"]) + float(second["height"]),
    )
    intersection = max(0.0, right - left) * max(0.0, bottom - top)
    first_area = float(first["width"]) * float(first["height"])
    second_area = float(second["width"]) * float(second["height"])
    union = first_area + second_area - intersection
    return intersection / union if union > 0 else 0.0


def _provenance_uuid(value: Any, key: str) -> UUID | None:
    if not isinstance(value, dict):
        return None
    candidate = value.get(key)
    try:
        return UUID(str(candidate)) if candidate is not None else None
    except ValueError:
        return None


def _risk_reason(code: str) -> dict[str, Any]:
    label, weight = RISK_REASONS[code]
    return {"code": code, "label": label, "weight": weight, "blocking": True}


def _queue_response(
    dataset_version_id: UUID,
    visible_items: list[dict[str, Any]],
    signoff: dict[str, Any] | None,
    *,
    all_items: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    if signoff is not None:
        total_risk_items = int(signoff["risk_item_count"])
        return {
            "dataset_version_id": dataset_version_id,
            "status": "signed",
            "total_risk_items": total_risk_items,
            "unresolved_count": 0,
            "resolved_count": total_risk_items,
            "items": visible_items,
            "signoff": signoff,
        }
    items = all_items if all_items is not None else visible_items
    unresolved_count = sum(not item["resolved"] for item in items)
    return {
        "dataset_version_id": dataset_version_id,
        "status": "open",
        "total_risk_items": len(items),
        "unresolved_count": unresolved_count,
        "resolved_count": len(items) - unresolved_count,
        "items": visible_items,
        "signoff": signoff,
    }
