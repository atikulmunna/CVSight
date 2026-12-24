from __future__ import annotations

from collections.abc import Iterator
from typing import Any
from uuid import UUID, uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Connection, Engine, delete, insert, update

from shelfsight_api import release_readiness
from shelfsight_api.app import app
from shelfsight_api.data_model import create_annotation, snapshot_dataset_version
from shelfsight_api.models import (
    dataset_review_signoffs,
    dataset_version_images,
    dataset_versions,
    datasets,
    images,
    skus,
)
from shelfsight_api.sku_service import merge_skus

client = TestClient(app)
UNKNOWN_SKU_ID = UUID("00000000-0000-0000-0000-000000000001")
COLA, ZERO, RETIRED = uuid4(), uuid4(), uuid4()


@pytest.fixture
def project(
    database_engine: Engine, monkeypatch: pytest.MonkeyPatch
) -> Iterator[tuple[UUID, UUID]]:
    """A project with an empty open version, and three catalog SKUs."""
    monkeypatch.setattr("shelfsight_api.dataset_api.get_engine", lambda: database_engine)
    dataset_id, version_id = uuid4(), uuid4()
    with database_engine.begin() as connection:
        connection.execute(insert(datasets).values(id=dataset_id, name=f"ready-{dataset_id}"))
        connection.execute(insert(dataset_versions).values(id=version_id, dataset_id=dataset_id))
        connection.execute(
            insert(skus),
            [
                {"id": COLA, "name": "Cola", "status": "active"},
                {"id": ZERO, "name": "Cola Zero", "status": "active"},
                {"id": RETIRED, "name": "Old Cola", "status": "deprecated"},
            ],
        )

    yield dataset_id, version_id

    with database_engine.begin() as connection:
        connection.execute(delete(datasets).where(datasets.c.id == dataset_id))
        connection.execute(
            update(skus).where(skus.c.id == ZERO).values(status="active", merged_into_id=None)
        )
        connection.execute(delete(skus).where(skus.c.id.in_((COLA, ZERO, RETIRED))))


def test_readiness_counts_what_a_release_would_hold(
    database_engine: Engine, project: tuple[UUID, UUID]
) -> None:
    dataset_id, version_id = project
    with database_engine.begin() as connection:
        first = _add_photo(connection, project, "reviewed", split="test")
        second = _add_photo(connection, project, "labeled")
        unfinished = _add_photo(connection, project, "in_progress")
        for sku_id in (COLA, COLA, ZERO, None, UNKNOWN_SKU_ID, RETIRED):
            _add_box(connection, first, sku_id)
        _add_box(connection, first, None, class_type="gap")
        _add_box(connection, first, COLA, lifecycle_state="proposed", review_state="unreviewed")
        _add_box(connection, first, COLA, review_state="flagged")
        _add_box(connection, second, COLA)
        _add_box(connection, unfinished, ZERO)

    report = _readiness(version_id)

    assert report == {
        "dataset_version_id": str(version_id),
        "images": {"total": 3, "finished": 2},
        "boxes": 8,
        "products_without_sku": 3,
        "min_sku_boxes": 20,
        "sku_count": 2,
        "scarce_sku_count": 2,
        "skus": [
            {"sku_id": str(ZERO), "name": "Cola Zero", "boxes": 1, "previous_boxes": 0},
            {"sku_id": str(COLA), "name": "Cola", "boxes": 3, "previous_boxes": 0},
        ],
        "splits": [
            {"name": "train", "images": 1, "boxes": 1},
            {"name": "valid", "images": 0, "boxes": 0},
            {"name": "test", "images": 1, "boxes": 7},
        ],
        "previous": None,
    }


def test_readiness_compares_with_the_release_before(
    database_engine: Engine, project: tuple[UUID, UUID]
) -> None:
    dataset_id, version_id = project
    with database_engine.begin() as connection:
        first = _add_photo(connection, project, "reviewed")
        left_out = _add_photo(connection, project, "in_progress")
        for sku_id in (COLA, COLA, ZERO):
            _add_box(connection, first, sku_id)
        _add_box(connection, left_out, COLA)
        snapshot_dataset_version(connection, version_id)
        connection.execute(
            insert(dataset_review_signoffs).values(
                dataset_version_id=version_id,
                signed_by="reviewer:test",
                reviewed_annotation_count=3,
                risk_item_count=0,
                left_out_image_count=1,
            )
        )
    next_version_id = UUID(client.post(f"/api/datasets/{dataset_id}/versions").json()["id"])
    with database_engine.begin() as connection:
        # The first photo was opened again, the one left out is finished, and one is new.
        _set_status(connection, first, "in_progress")
        _set_status(connection, left_out, "reviewed")
        added = _add_photo(connection, (dataset_id, next_version_id), "reviewed")
        _add_box(connection, added, COLA)
        merge_skus(connection, ZERO, COLA, "owner:test")

    report = _readiness(next_version_id)

    assert report["images"] == {"total": 3, "finished": 2}
    assert report["boxes"] == 2
    assert report["previous"] == {"boxes": 3, "added_images": 2, "removed_images": 1}
    # Boxes of a SKU that was merged since count for the SKU it became.
    assert report["skus"] == [
        {"sku_id": str(COLA), "name": "Cola", "boxes": 2, "previous_boxes": 3}
    ]


def test_readiness_lists_the_scarcest_skus_first_up_to_a_limit(
    database_engine: Engine, project: tuple[UUID, UUID], monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(release_readiness, "MAX_LISTED_SKUS", 1)
    monkeypatch.setattr(release_readiness, "MIN_SKU_BOXES", 2)
    with database_engine.begin() as connection:
        image_id = _add_photo(connection, project, "reviewed")
        for sku_id in (COLA, COLA, ZERO):
            _add_box(connection, image_id, sku_id)

    report = _readiness(project[1])

    assert (report["sku_count"], report["scarce_sku_count"]) == (2, 1)
    assert [sku["name"] for sku in report["skus"]] == ["Cola Zero"]


def test_readiness_tells_skus_with_the_same_name_apart(
    database_engine: Engine, project: tuple[UUID, UUID]
) -> None:
    with database_engine.begin() as connection:
        connection.execute(
            update(skus).where(skus.c.id == ZERO).values(name="Cola", upc="12345678")
        )
        image_id = _add_photo(connection, project, "reviewed")
        for sku_id in (COLA, COLA, ZERO):
            _add_box(connection, image_id, sku_id)

    names = [sku["name"] for sku in _readiness(project[1])["skus"]]

    # The names a training export with SKU classes gives them.
    assert names == ["Cola (12345678)", f"Cola ({str(COLA)[:8]})"]


def test_readiness_of_an_empty_and_a_missing_version(project: tuple[UUID, UUID]) -> None:
    empty = _readiness(project[1])
    missing = client.get(f"/api/dataset-versions/{uuid4()}/readiness")

    assert empty["images"] == {"total": 0, "finished": 0}
    assert empty["skus"] == []
    assert missing.status_code == 404
    assert missing.json()["detail"]["code"] == "dataset_version_not_found"


def _readiness(version_id: UUID) -> dict[str, Any]:
    response = client.get(f"/api/dataset-versions/{version_id}/readiness")
    assert response.status_code == 200, response.text
    report: dict[str, Any] = response.json()
    return report


def _add_photo(
    connection: Connection,
    project: tuple[UUID, UUID],
    status: str,
    split: str | None = None,
) -> UUID:
    dataset_id, version_id = project
    image_id = uuid4()
    connection.execute(
        insert(images).values(
            id=image_id,
            dataset_id=dataset_id,
            original_media_key=f"original/{image_id}.jpg",
            canonical_media_key=f"canonical/{image_id}.jpg",
            thumbnail_media_key=f"thumbnail/{image_id}.jpg",
            media_type="image/jpeg",
            original_filename=f"{image_id}.jpg",
            content_sha256=image_id.hex * 2,
            canonical_width=100,
            canonical_height=80,
            capture_metadata={"provided": {"split": split}} if split else {},
            status=status,
        )
    )
    connection.execute(
        insert(dataset_version_images).values(
            dataset_id=dataset_id, dataset_version_id=version_id, image_id=image_id
        )
    )
    return image_id


def _add_box(
    connection: Connection, image_id: UUID, sku_id: UUID | None, **overrides: Any
) -> None:
    create_annotation(
        connection,
        image_id,
        {
            "x": 10.0,
            "y": 10.0,
            "width": 20.0,
            "height": 30.0,
            "class_type": "product",
            "sku_id": sku_id,
            "lifecycle_state": "verified",
            "review_state": "accepted",
            "source": "human",
            "provenance": {},
            "confidence": None,
            "occluded": False,
            "truncated": False,
            "shelf_row": None,
            **overrides,
        },
    )


def _set_status(connection: Connection, image_id: UUID, status: str) -> None:
    connection.execute(update(images).where(images.c.id == image_id).values(status=status))
