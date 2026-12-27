"""What an owner sees of the background jobs, and running failed ones again."""

from __future__ import annotations

from collections.abc import Sequence
from datetime import UTC, datetime
from typing import Any, Literal
from uuid import UUID

from sqlalchemy import (
    ColumnElement,
    Connection,
    RowMapping,
    and_,
    case,
    cast,
    func,
    or_,
    select,
    update,
)

from shelfsight_api.models import images, jobs

ListedState = Literal["failed", "running", "queued"]

MAX_LISTED_JOBS = 100
# A payload can hold anything, so only text that looks like an ID is read as one.
_PHOTO_ID_TEXT = jobs.c.payload[("image", "image_id")].as_string()
_PHOTO_ID = case(
    (
        _PHOTO_ID_TEXT.regexp_match("^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$", flags="i"),
        cast(_PHOTO_ID_TEXT, images.c.id.type),
    )
)
_JOBS_WITH_PHOTOS = jobs.outerjoin(images, images.c.id == _PHOTO_ID)
# Detected boxes would land on top of the ones the photo got in the meantime, and an
# embedding of a box as it was before a change is refused every time.
_RETRYABLE = and_(
    jobs.c.state == "failed",
    jobs.c.error_code.is_distinct_from("stale_embedding_target"),
    or_(
        jobs.c.job_type != "detect",
        images.c.id.is_(None),
        images.c.status == "unlabeled",
    ),
)
# Failures that can be retried come first, so the others never push them off the list.
_ORDER: dict[ListedState, tuple[ColumnElement[Any], ...]] = {
    "failed": (_RETRYABLE.desc(), jobs.c.completed_at.desc()),
    "running": (jobs.c.started_at,),
    "queued": (jobs.c.created_at,),
}


def get_job_overview(connection: Connection) -> dict[ListedState, dict[str, Any]]:
    return {
        "failed": _job_group(connection, "failed"),
        "running": _job_group(connection, "running"),
        "queued": _job_group(connection, "queued"),
    }


def retry_failed_jobs(connection: Connection, job_ids: Sequence[UUID]) -> int:
    """Queue the failed jobs among these again and return how many were queued.

    Each gets at least one more attempt. Earlier attempts stay on record, and so does the
    idempotency key, so the same work is not queued a second time.
    """
    retried_ids = connection.execute(
        select(jobs.c.id)
        .select_from(_JOBS_WITH_PHOTOS)
        .where(jobs.c.id.in_(job_ids), _RETRYABLE)
        .order_by(jobs.c.id)
        .with_for_update(of=jobs)
    ).scalars().all()
    now = datetime.now(UTC)
    connection.execute(
        update(jobs)
        .where(jobs.c.id.in_(retried_ids))
        .values(
            state="queued",
            available_at=now,
            started_at=None,
            completed_at=None,
            updated_at=now,
        )
    )
    return len(retried_ids)


def _job_group(connection: Connection, state: ListedState) -> dict[str, Any]:
    total = connection.execute(
        select(func.count()).select_from(jobs).where(jobs.c.state == state)
    ).scalar_one()
    rows = connection.execute(
        select(
            jobs,
            _RETRYABLE.label("retryable"),
            images.c.id.label("photo_id"),
            images.c.dataset_id,
            images.c.original_filename,
        )
        .select_from(_JOBS_WITH_PHOTOS)
        .where(jobs.c.state == state)
        .order_by(*_ORDER[state], jobs.c.id)
        .limit(MAX_LISTED_JOBS)
    ).mappings()
    return {"total": total, "jobs": [{**row, "photo": _photo(row)} for row in rows]}


def _photo(row: RowMapping) -> dict[str, Any] | None:
    if row["photo_id"] is None:
        return None
    return {
        "id": row["photo_id"],
        "dataset_id": row["dataset_id"],
        "name": row["original_filename"],
    }
