from __future__ import annotations

from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from typing import Any
from uuid import UUID, uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine, delete, insert, update

from shelfsight_api import job_overview
from shelfsight_api.app import app
from shelfsight_api.job_service import (
    claim_next_job,
    complete_job,
    enqueue_job,
    fail_job,
    get_job,
    list_job_attempts,
)
from shelfsight_api.models import datasets, images, jobs

client = TestClient(app)


@pytest.fixture(autouse=True)
def clean_jobs(database_engine: Engine, monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    monkeypatch.setattr("shelfsight_api.job_api.get_engine", lambda: database_engine)
    with database_engine.begin() as connection:
        connection.execute(delete(jobs))
    yield
    with database_engine.begin() as connection:
        connection.execute(delete(jobs))


@pytest.fixture
def photo(database_engine: Engine) -> Iterator[tuple[UUID, UUID]]:
    dataset_id, image_id = uuid4(), uuid4()
    with database_engine.begin() as connection:
        connection.execute(insert(datasets).values(id=dataset_id, name=f"jobs-{dataset_id}"))
        connection.execute(
            insert(images).values(
                id=image_id,
                dataset_id=dataset_id,
                original_media_key=f"original/{image_id}.jpg",
                canonical_media_key=f"canonical/{image_id}.jpg",
                thumbnail_media_key=f"thumbnail/{image_id}.jpg",
                media_type="image/jpeg",
                original_filename="aisle-4.jpg",
                content_sha256=image_id.hex * 2,
                canonical_width=100,
                canonical_height=80,
                status="unlabeled",
            )
        )
    yield dataset_id, image_id
    with database_engine.begin() as connection:
        connection.execute(delete(datasets).where(datasets.c.id == dataset_id))


def test_overview_groups_failed_running_and_waiting_jobs(
    database_engine: Engine, photo: tuple[UUID, UUID]
) -> None:
    dataset_id, image_id = photo
    failed_id = _failed_job(database_engine, "detect", image_id)
    _finished_job(database_engine)
    running_id = _job(database_engine, "embed")
    with database_engine.begin() as connection:
        assert claim_next_job(connection, "worker", lease_seconds=30) is not None
    waiting_id = _job(database_engine, "embed")

    overview = client.get("/api/jobs").json()

    assert {state: group["total"] for state, group in overview.items()} == {
        "failed": 1,
        "running": 1,
        "queued": 1,
    }
    [failed] = overview["failed"]["jobs"]
    assert failed["id"] == str(failed_id)
    assert failed["photo"] == {
        "id": str(image_id),
        "dataset_id": str(dataset_id),
        "name": "aisle-4.jpg",
    }
    assert (failed["error_code"], failed["attempt_count"]) == ("model_busy", 1)
    assert failed["retryable"] is True
    assert "payload" not in failed
    assert overview["running"]["jobs"][0]["id"] == str(running_id)
    assert overview["running"]["jobs"][0]["photo"] is None
    assert overview["queued"]["jobs"][0]["id"] == str(waiting_id)


def test_overview_lists_the_newest_failures_up_to_a_limit(
    database_engine: Engine, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(job_overview, "MAX_LISTED_JOBS", 2)
    job_ids = [_failed_job(database_engine, "embed") for _ in range(3)]
    with database_engine.begin() as connection:
        for age, job_id in enumerate(job_ids):
            connection.execute(
                update(jobs)
                .where(jobs.c.id == job_id)
                .values(completed_at=datetime.now(UTC) - timedelta(hours=age))
            )

    failed = client.get("/api/jobs").json()["failed"]

    assert failed["total"] == 3
    assert [job["id"] for job in failed["jobs"]] == [str(job_id) for job_id in job_ids[:2]]


def test_overview_lists_a_job_whose_payload_names_no_real_photo(database_engine: Engine) -> None:
    with database_engine.begin() as connection:
        for image in ({"image_id": "shelf-1"}, {"image_id": str(uuid4())}, "shelf-1"):
            enqueue_job(connection, "embed", str(uuid4()), {"image": image})

    queued = client.get("/api/jobs").json()["queued"]

    assert [job["photo"] for job in queued["jobs"]] == [None, None, None]


def test_overview_lists_failures_that_can_be_retried_first(
    database_engine: Engine, photo: tuple[UUID, UUID], monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(job_overview, "MAX_LISTED_JOBS", 1)
    retryable_id = _failed_job(database_engine, "embed")
    _failed_job(database_engine, "detect", photo[1])
    with database_engine.begin() as connection:
        connection.execute(update(images).where(images.c.id == photo[1]).values(status="reviewed"))

    failed = client.get("/api/jobs").json()["failed"]

    assert [job["id"] for job in failed["jobs"]] == [str(retryable_id)]


def test_a_job_for_a_box_that_changed_since_is_not_retried(database_engine: Engine) -> None:
    job_id = _failed_job(database_engine, "embed")
    with database_engine.begin() as connection:
        connection.execute(
            update(jobs).where(jobs.c.id == job_id).values(error_code="stale_embedding_target")
        )

    [failed] = client.get("/api/jobs").json()["failed"]["jobs"]
    response = client.post("/api/jobs/retry", json={"job_ids": [str(job_id)]})

    assert failed["retryable"] is False
    assert response.json() == {"retried_count": 0}


def test_a_retried_job_shows_when_it_waits_and_starts_again(database_engine: Engine) -> None:
    job_id = _failed_job(database_engine, "embed")
    long_ago = datetime.now(UTC) - timedelta(days=7)
    with database_engine.begin() as connection:
        connection.execute(
            update(jobs)
            .where(jobs.c.id == job_id)
            .values(created_at=long_ago, updated_at=long_ago, started_at=long_ago)
        )

    client.post("/api/jobs/retry", json={"job_ids": [str(job_id)]})
    [waiting] = client.get("/api/jobs").json()["queued"]["jobs"]
    with database_engine.begin() as connection:
        claim_next_job(connection, "worker", lease_seconds=30)
    [running] = client.get("/api/jobs").json()["running"]["jobs"]

    assert datetime.fromisoformat(waiting["updated_at"]) > long_ago + timedelta(days=6)
    assert datetime.fromisoformat(running["started_at"]) > long_ago + timedelta(days=6)


def test_a_retried_job_runs_again_and_keeps_its_attempts(database_engine: Engine) -> None:
    job_id = _failed_job(database_engine, "embed", max_attempts=1)

    retried = client.post("/api/jobs/retry", json={"job_ids": [str(job_id)]})
    again = client.post("/api/jobs/retry", json={"job_ids": [str(job_id)]})

    assert retried.json() == {"retried_count": 1}
    # It is waiting by now, so a second click changes nothing.
    assert again.json() == {"retried_count": 0}
    with database_engine.begin() as connection:
        claim = claim_next_job(connection, "worker", lease_seconds=30)
        assert claim is not None
        assert (claim.id, claim.attempt) == (job_id, 2)
        # The same work still finds this job instead of queueing a second one.
        _, created = enqueue_job(connection, "embed", claim.idempotency_key, {}, max_attempts=1)
        assert created is False
        complete_job(connection, claim, {})
        job = get_job(connection, job_id)
        states = [attempt["state"] for attempt in list_job_attempts(connection, job_id)]
    assert (job["state"], job["error_code"]) == ("succeeded", None)
    assert states == ["failed", "succeeded"]


def test_retry_leaves_a_photo_alone_that_was_labeled_since(
    database_engine: Engine, photo: tuple[UUID, UUID]
) -> None:
    _, image_id = photo
    detect_id = _failed_job(database_engine, "detect", image_id)
    embed_id = _failed_job(database_engine, "embed", image_id)
    with database_engine.begin() as connection:
        connection.execute(update(images).where(images.c.id == image_id).values(status="reviewed"))

    listed = client.get("/api/jobs").json()["failed"]["jobs"]
    retried = client.post(
        "/api/jobs/retry", json={"job_ids": [str(detect_id), str(embed_id), str(uuid4())]}
    )

    assert {job["id"]: job["retryable"] for job in listed} == {
        str(detect_id): False,
        str(embed_id): True,
    }
    assert retried.json() == {"retried_count": 1}
    with database_engine.connect() as connection:
        assert get_job(connection, detect_id)["state"] == "failed"
        assert get_job(connection, embed_id)["state"] == "queued"


@pytest.mark.parametrize("count", [0, 101])
def test_retry_needs_between_one_and_a_hundred_jobs(count: int) -> None:
    response = client.post("/api/jobs/retry", json={"job_ids": [str(uuid4())] * count})

    assert response.status_code == 422


def _job(engine: Engine, job_type: str, image_id: UUID | None = None, **options: Any) -> UUID:
    payload = {"image": {"image_id": str(image_id)}} if image_id else {}
    with engine.begin() as connection:
        row, _ = enqueue_job(connection, job_type, str(uuid4()), payload, **options)
    job_id: UUID = row["id"]
    return job_id


def _failed_job(
    engine: Engine, job_type: str, image_id: UUID | None = None, **options: Any
) -> UUID:
    job_id = _job(engine, job_type, image_id, **options)
    with engine.begin() as connection:
        claim = claim_next_job(connection, "worker", lease_seconds=30)
        assert claim is not None and claim.id == job_id
        fail_job(connection, claim, "model_busy", "model is busy", retryable=False)
    return job_id


def _finished_job(engine: Engine) -> None:
    _job(engine, "embed")
    with engine.begin() as connection:
        claim = claim_next_job(connection, "worker", lease_seconds=30)
        assert claim is not None
        complete_job(connection, claim, {})
