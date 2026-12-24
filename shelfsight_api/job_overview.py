"""What an owner sees of the background jobs, and running failed ones again."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from datetime import UTC, datetime
from typing import Any, Literal
from uuid import UUID

from sqlalchemy import Connection, RowMapping, func, select, update

from shelfsight_api.models import images, jobs

ListedState = Literal["failed", "running", "queued"]

MAX_LISTED_JOBS = 100
# The newest failures first, and the other jobs in the order workers take them.
_ORDER = {
    "failed": jobs.c.completed_at.desc(),
    "running": jobs.c.started_at,
    "queued": jobs.c.created_at,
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
    rows = connection.execute(
        select(jobs)
        .where(jobs.c.id.in_(job_ids), jobs.c.state == "failed")
        .order_by(jobs.c.id)
        .with_for_update()
    ).mappings().all()
    retried_ids = [row["id"] for row in _with_photos(connection, rows) if row["retryable"]]
    now = datetime.now(UTC)
    connection.execute(
        update(jobs)
        .where(jobs.c.id.in_(retried_ids))
        .values(state="queued", available_at=now, completed_at=None, updated_at=now)
    )
    return len(retried_ids)


def _job_group(connection: Connection, state: ListedState) -> dict[str, Any]:
    total = connection.execute(
        select(func.count()).select_from(jobs).where(jobs.c.state == state)
    ).scalar_one()
    rows = connection.execute(
        select(jobs)
        .where(jobs.c.state == state)
        .order_by(_ORDER[state], jobs.c.id)
        .limit(MAX_LISTED_JOBS)
    ).mappings().all()
    return {"total": total, "jobs": _with_photos(connection, rows)}


def _with_photos(connection: Connection, rows: Sequence[RowMapping]) -> list[dict[str, Any]]:
    image_ids = {row["id"]: _payload_image_id(row["payload"]) for row in rows}
    photos = {
        photo["id"]: photo
        for photo in connection.execute(
            select(
                images.c.id,
                images.c.dataset_id,
                images.c.original_filename.label("name"),
                images.c.status,
            ).where(images.c.id.in_({image_id for image_id in image_ids.values() if image_id}))
        ).mappings()
    }
    described = []
    for row in rows:
        photo = photos.get(image_ids[row["id"]])
        described.append({**row, "photo": photo, "retryable": _is_retryable(row, photo)})
    return described


def _is_retryable(job: RowMapping, photo: RowMapping | None) -> bool:
    if job["state"] != "failed":
        return False
    # Detected boxes would land on top of the ones the photo got in the meantime.
    return job["job_type"] != "detect" or photo is None or photo["status"] == "unlabeled"


def _payload_image_id(payload: Mapping[str, Any]) -> UUID | None:
    try:
        return UUID(payload["image"]["image_id"])
    except (AttributeError, KeyError, TypeError, ValueError):
        return None
