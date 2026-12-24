from __future__ import annotations

from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from typing import Any
from uuid import UUID, uuid4

import pytest
from fastapi.testclient import TestClient
from httpx import Response
from sqlalchemy import Engine, delete, insert, select, update

from shelfsight_api.app import app
from shelfsight_api.data_model import create_annotation as create_annotation_record
from shelfsight_api.models import (
    annotation_revisions,
    datasets,
    images,
    skus,
)

client = TestClient(app)
ACTOR_HEADERS = {"X-ShelfSight-Actor": "annotator:test"}
UNKNOWN_SKU_ID = UUID("00000000-0000-0000-0000-000000000001")


@pytest.fixture
def annotation_target(
    database_engine: Engine,
    monkeypatch: pytest.MonkeyPatch,
) -> Iterator[tuple[UUID, UUID, UUID]]:
    dataset_id = uuid4()
    image_id = uuid4()
    sku_id = uuid4()
    with database_engine.begin() as connection:
        connection.execute(
            insert(datasets).values(id=dataset_id, name=f"dataset-{dataset_id}")
        )
        connection.execute(
            insert(images).values(
                id=image_id,
                dataset_id=dataset_id,
                original_media_key=f"original/{image_id}.jpg",
                canonical_media_key=f"images/{image_id}.jpg",
                thumbnail_media_key=f"thumbnails/{image_id}.jpg",
                media_type="image/jpeg",
                original_filename=f"{image_id}.jpg",
                content_sha256=image_id.hex * 2,
                canonical_width=100,
                canonical_height=80,
            )
        )
        connection.execute(insert(skus).values(id=sku_id, name="Test SKU"))
    monkeypatch.setattr("shelfsight_api.annotation_api.get_engine", lambda: database_engine)

    yield dataset_id, image_id, sku_id

    with database_engine.begin() as connection:
        connection.execute(delete(datasets).where(datasets.c.id == dataset_id))
        connection.execute(delete(skus).where(skus.c.id == sku_id))


def annotation_payload(active_sku_id: UUID, **overrides: Any) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "x": 10,
        "y": 10,
        "width": 20,
        "height": 30,
        "class_type": "product",
        "sku_id": str(active_sku_id),
        "review_state": "unreviewed",
        "confidence": 0.9,
        "occluded": False,
        "truncated": False,
        "shelf_row": 1,
    }
    payload.update(overrides)
    return payload


def create_annotation(
    image_id: UUID,
    active_sku_id: UUID,
    **overrides: Any,
) -> dict[str, Any]:
    response = client.post(
        f"/api/images/{image_id}/annotations",
        headers=ACTOR_HEADERS,
        json=annotation_payload(active_sku_id, **overrides),
    )
    assert response.status_code == 201
    body: dict[str, Any] = response.json()
    return body


# Its bounds are annotation_payload's box: x 10, y 10, width 20, height 30.
SQUARE = [[10.0, 10.0], [30.0, 10.0], [30.0, 40.0], [10.0, 40.0]]


def use_instance_segmentation(database_engine: Engine, dataset_id: UUID) -> None:
    with database_engine.begin() as connection:
        connection.execute(
            update(datasets)
            .where(datasets.c.id == dataset_id)
            .values(project_type="instance_segmentation")
        )


def test_outlines_are_kept_only_for_products_in_segmentation_projects(
    database_engine: Engine,
    annotation_target: tuple[UUID, UUID, UUID],
) -> None:
    dataset_id, image_id, sku_id = annotation_target
    url = f"/api/images/{image_id}/annotations"
    in_detection = client.post(
        url, headers=ACTOR_HEADERS, json=annotation_payload(sku_id, polygon=SQUARE)
    )
    use_instance_segmentation(database_engine, dataset_id)

    created = create_annotation(image_id, sku_id, polygon=SQUARE)
    rejected = {
        "gap": annotation_payload(sku_id, polygon=SQUARE, class_type="gap", sku_id=None),
        "box_not_bounds": annotation_payload(sku_id, polygon=SQUARE, width=25),
        # The box is inside the image; the outline overshoots within the bounds tolerance.
        "outside_image": annotation_payload(
            sku_id,
            x=80,
            width=20,
            polygon=[[80, 10], [100.005, 10], [100.005, 40], [80, 40]],
        ),
    }
    responses = {
        name: client.post(url, headers=ACTOR_HEADERS, json=payload)
        for name, payload in rejected.items()
    }
    too_few = client.post(
        url,
        headers=ACTOR_HEADERS,
        json=annotation_payload(sku_id, polygon=[[10, 10], [30, 40]]),
    )

    assert in_detection.status_code == 422
    assert in_detection.json()["detail"] == {
        "code": "invalid_polygon",
        "message": "only instance segmentation projects store outlines",
    }
    assert created["polygon"] == SQUARE
    assert {name: response.json()["detail"]["code"] for name, response in responses.items()} == {
        "gap": "invalid_polygon",
        "box_not_bounds": "invalid_polygon",
        "outside_image": "invalid_polygon",
    }
    assert too_few.status_code == 422


def test_outline_survives_every_revision_transition(
    database_engine: Engine,
    annotation_target: tuple[UUID, UUID, UUID],
) -> None:
    dataset_id, image_id, sku_id = annotation_target
    use_instance_segmentation(database_engine, dataset_id)
    created = create_annotation(image_id, sku_id, polygon=SQUARE)
    url = f"/api/annotations/{created['id']}"

    steps = [
        client.post(f"{url}/accept", headers=ACTOR_HEADERS, json={"expected_revision": 1}),
        client.post(
            f"{url}/assign-sku",
            headers=ACTOR_HEADERS,
            json={"expected_revision": 2, "sku_id": str(sku_id)},
        ),
        client.post(f"{url}/reopen", headers=ACTOR_HEADERS, json={"expected_revision": 3}),
        client.post(f"{url}/reject", headers=ACTOR_HEADERS, json={"expected_revision": 4}),
        client.post(f"{url}/restore", headers=ACTOR_HEADERS, json={"expected_revision": 5}),
    ]
    # PUT replaces the whole annotation, so an outline the request leaves out is removed.
    replaced = client.put(
        url,
        headers=ACTOR_HEADERS,
        json=annotation_payload(sku_id, expected_revision=6),
    )

    assert [step.status_code for step in steps] == [200] * 5
    assert [step.json()["polygon"] for step in steps] == [SQUARE] * 5
    assert replaced.json()["polygon"] is None


def test_create_and_read_annotation_records_actor_and_provenance(
    database_engine: Engine,
    annotation_target: tuple[UUID, UUID, UUID],
) -> None:
    _, image_id, sku_id = annotation_target

    created = create_annotation(
        image_id,
        sku_id,
        lifecycle_state="verified",
        review_state="accepted",
    )

    assert created["revision"] == 1
    assert created["lifecycle_state"] == "verified"
    assert created["source"] == "human"
    assert created["provenance"] == {
        "actor": "annotator:test",
        "action": "create",
        "via": "api",
    }

    image_response = client.get(f"/api/images/{image_id}/annotations")
    annotation_response = client.get(f"/api/annotations/{created['id']}")
    assert image_response.status_code == 200
    assert image_response.json()["annotations"] == [created]
    assert annotation_response.status_code == 200
    assert annotation_response.json() == created

    with database_engine.connect() as connection:
        image_status = connection.execute(
            select(images.c.status).where(images.c.id == image_id)
        ).scalar_one()
    assert image_status == "in_progress"


def _send_box(
    image_id: UUID, sku_id: UUID, box_id: UUID, **overrides: Any
) -> Response:
    response: Response = client.post(
        f"/api/images/{image_id}/annotations",
        headers=ACTOR_HEADERS,
        json=annotation_payload(sku_id, id=str(box_id), **overrides),
    )
    return response


def test_a_box_sent_again_is_created_once(
    database_engine: Engine,
    annotation_target: tuple[UUID, UUID, UUID],
) -> None:
    dataset_id, image_id, sku_id = annotation_target
    use_instance_segmentation(database_engine, dataset_id)
    box_id = uuid4()

    created = _send_box(image_id, sku_id, box_id, polygon=SQUARE)
    assert created.status_code == 201
    assert created.json()["id"] == str(box_id)
    accepted = client.post(
        f"/api/annotations/{box_id}/accept",
        headers=ACTOR_HEADERS,
        json={"expected_revision": 1},
    ).json()
    with database_engine.begin() as connection:
        connection.execute(
            update(images).where(images.c.id == image_id).values(status="reviewed")
        )

    # The first answer may have been lost, so the box as it stands now is the answer.
    repeated = _send_box(image_id, sku_id, box_id, polygon=SQUARE)

    assert repeated.status_code == 201
    assert repeated.json() == accepted
    assert client.get(f"/api/images/{image_id}/annotations").json()["annotations"] == [accepted]
    with database_engine.connect() as connection:
        image_status = connection.execute(
            select(images.c.status).where(images.c.id == image_id)
        ).scalar_one()
    assert image_status == "reviewed"


def test_a_box_sent_from_two_tabs_at_once_is_created_once(
    annotation_target: tuple[UUID, UUID, UUID],
) -> None:
    _, image_id, sku_id = annotation_target
    box_id = uuid4()

    with ThreadPoolExecutor(max_workers=6) as pool:
        responses = list(pool.map(lambda _: _send_box(image_id, sku_id, box_id), range(6)))

    assert [response.status_code for response in responses] == [201] * 6
    boxes = client.get(f"/api/images/{image_id}/annotations").json()["annotations"]
    assert [box["id"] for box in boxes] == [str(box_id)]


def test_a_known_box_id_with_other_content_is_a_conflict(
    annotation_target: tuple[UUID, UUID, UUID],
) -> None:
    _, image_id, sku_id = annotation_target
    box_id = uuid4()
    _send_box(image_id, sku_id, box_id)

    moved = _send_box(image_id, sku_id, box_id, x=12)

    assert moved.status_code == 409
    assert moved.json()["detail"]["code"] == "stale_revision"
    assert client.get(f"/api/annotations/{box_id}").json()["x"] == 10


def test_update_requires_current_revision_and_preserves_newer_work(
    annotation_target: tuple[UUID, UUID, UUID],
) -> None:
    _, image_id, sku_id = annotation_target
    created = create_annotation(image_id, sku_id)
    update_payload = annotation_payload(sku_id, x=12, expected_revision=1)

    updated_response = client.put(
        f"/api/annotations/{created['id']}",
        headers=ACTOR_HEADERS,
        json=update_payload,
    )
    stale_response = client.put(
        f"/api/annotations/{created['id']}",
        headers=ACTOR_HEADERS,
        json=annotation_payload(sku_id, x=14, expected_revision=1),
    )

    assert updated_response.status_code == 200
    updated = updated_response.json()
    assert updated["revision"] == 2
    assert updated["x"] == 12
    assert updated["provenance"]["action"] == "update"
    assert stale_response.status_code == 409
    assert stale_response.json() == {
        "detail": {
            "code": "stale_revision",
            "message": "annotation changed after the expected revision",
        }
    }
    current = client.get(f"/api/annotations/{created['id']}").json()
    assert current["revision"] == 2
    assert current["x"] == 12


def test_annotation_change_reopens_a_reviewed_image(
    database_engine: Engine,
    annotation_target: tuple[UUID, UUID, UUID],
) -> None:
    _, image_id, sku_id = annotation_target
    created = create_annotation(image_id, sku_id)
    with database_engine.begin() as connection:
        connection.execute(
            update(images).where(images.c.id == image_id).values(status="reviewed")
        )

    response = client.put(
        f"/api/annotations/{created['id']}",
        headers=ACTOR_HEADERS,
        json=annotation_payload(sku_id, x=12, expected_revision=1),
    )

    assert response.status_code == 200
    with database_engine.connect() as connection:
        assert connection.execute(
            select(images.c.status).where(images.c.id == image_id)
        ).scalar_one() == "in_progress"


def test_accept_transitions_proposal_and_rejects_repeated_or_stale_actions(
    annotation_target: tuple[UUID, UUID, UUID],
) -> None:
    _, image_id, sku_id = annotation_target
    created = create_annotation(image_id, sku_id)

    accepted_response = client.post(
        f"/api/annotations/{created['id']}/accept",
        headers=ACTOR_HEADERS,
        json={"expected_revision": 1},
    )
    repeated_response = client.post(
        f"/api/annotations/{created['id']}/accept",
        headers=ACTOR_HEADERS,
        json={"expected_revision": 2},
    )
    stale_response = client.post(
        f"/api/annotations/{created['id']}/accept",
        headers=ACTOR_HEADERS,
        json={"expected_revision": 1},
    )

    assert accepted_response.status_code == 200
    accepted = accepted_response.json()
    assert accepted["revision"] == 2
    assert accepted["lifecycle_state"] == "verified"
    assert accepted["review_state"] == "accepted"
    assert accepted["provenance"]["action"] == "accept"
    assert repeated_response.status_code == 409
    assert repeated_response.json()["detail"]["code"] == "invalid_state_transition"
    assert stale_response.status_code == 409
    assert stale_response.json()["detail"]["code"] == "stale_revision"


def test_reopen_returns_an_accepted_box_to_review_and_keeps_its_values(
    annotation_target: tuple[UUID, UUID, UUID],
) -> None:
    _, image_id, sku_id = annotation_target
    created = create_annotation(image_id, sku_id, shelf_row=2)
    client.post(
        f"/api/annotations/{created['id']}/accept",
        headers=ACTOR_HEADERS,
        json={"expected_revision": 1},
    )

    stale_response = client.post(
        f"/api/annotations/{created['id']}/reopen",
        headers=ACTOR_HEADERS,
        json={"expected_revision": 1},
    )
    reopened_response = client.post(
        f"/api/annotations/{created['id']}/reopen",
        headers=ACTOR_HEADERS,
        json={"expected_revision": 2},
    )
    repeated_response = client.post(
        f"/api/annotations/{created['id']}/reopen",
        headers=ACTOR_HEADERS,
        json={"expected_revision": 3},
    )

    assert stale_response.status_code == 409
    assert stale_response.json()["detail"]["code"] == "stale_revision"
    assert reopened_response.status_code == 200
    reopened = reopened_response.json()
    assert reopened["revision"] == 3
    assert reopened["lifecycle_state"] == "proposed"
    assert reopened["review_state"] == "unreviewed"
    assert reopened["sku_id"] == str(sku_id)
    assert reopened["shelf_row"] == 2
    assert reopened["provenance"] == {
        "actor": "annotator:test",
        "action": "reopen",
        "via": "api",
    }
    assert repeated_response.status_code == 409
    assert repeated_response.json()["detail"]["code"] == "invalid_state_transition"


def test_reopen_refuses_a_rejected_box(
    annotation_target: tuple[UUID, UUID, UUID],
) -> None:
    _, image_id, sku_id = annotation_target
    created = create_annotation(image_id, sku_id, lifecycle_state="verified")
    client.post(
        f"/api/annotations/{created['id']}/reject",
        headers=ACTOR_HEADERS,
        json={"expected_revision": 1},
    )

    response = client.post(
        f"/api/annotations/{created['id']}/reopen",
        headers=ACTOR_HEADERS,
        json={"expected_revision": 2},
    )

    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "invalid_state_transition"
    assert client.get(f"/api/annotations/{created['id']}").json()["lifecycle_state"] == (
        "rejected"
    )


def test_assignment_requires_verification_and_preserves_each_audit_revision(
    database_engine: Engine,
    annotation_target: tuple[UUID, UUID, UUID],
) -> None:
    _, image_id, sku_id = annotation_target
    with database_engine.begin() as connection:
        annotation_id = create_annotation_record(
            connection,
            image_id,
            {
                "x": 10,
                "y": 10,
                "width": 20,
                "height": 30,
                "class_type": "product",
                "sku_id": None,
                "lifecycle_state": "proposed",
                "review_state": "unreviewed",
                "source": "model",
                "provenance": {
                    "action": "proposal",
                    "model": "yolo26",
                },
                "confidence": 0.9,
                "occluded": False,
                "truncated": False,
                "shelf_row": 1,
            },
        )
    created = client.get(f"/api/annotations/{annotation_id}").json()

    premature = client.post(
        f"/api/annotations/{created['id']}/assign-sku",
        headers=ACTOR_HEADERS,
        json={"expected_revision": 1, "sku_id": str(sku_id)},
    )
    assert premature.status_code == 409
    assert premature.json()["detail"]["code"] == "invalid_state_transition"

    accepted = client.post(
        f"/api/annotations/{created['id']}/accept",
        headers=ACTOR_HEADERS,
        json={"expected_revision": 1},
    ).json()
    assigned_response = client.post(
        f"/api/annotations/{created['id']}/assign-sku",
        headers=ACTOR_HEADERS,
        json={"expected_revision": 2, "sku_id": str(sku_id)},
    )
    stale_response = client.post(
        f"/api/annotations/{created['id']}/assign-sku",
        headers=ACTOR_HEADERS,
        json={"expected_revision": 2, "sku_id": str(UNKNOWN_SKU_ID)},
    )

    assert accepted["revision"] == 2
    assert assigned_response.status_code == 200
    assigned = assigned_response.json()
    assert assigned["revision"] == 3
    assert assigned["sku_id"] == str(sku_id)
    assert assigned["provenance"] == {
        "actor": "annotator:test",
        "action": "assign_sku",
        "via": "api",
        "assigned_sku_id": str(sku_id),
        "previous_revision": 2,
    }
    assert stale_response.status_code == 409
    assert stale_response.json()["detail"]["code"] == "stale_revision"

    unknown_response = client.post(
        f"/api/annotations/{created['id']}/assign-sku",
        headers=ACTOR_HEADERS,
        json={"expected_revision": 3, "sku_id": str(UNKNOWN_SKU_ID)},
    )
    assert unknown_response.status_code == 200
    assert unknown_response.json()["sku_id"] == str(UNKNOWN_SKU_ID)
    assert client.get(f"/api/annotations/{created['id']}").json()["sku_id"] == str(
        UNKNOWN_SKU_ID
    )

    with database_engine.connect() as connection:
        revisions = connection.execute(
            select(
                annotation_revisions.c.revision,
                annotation_revisions.c.sku_id,
                annotation_revisions.c.provenance,
            )
            .where(annotation_revisions.c.annotation_id == UUID(created["id"]))
            .order_by(annotation_revisions.c.revision)
        ).all()
    assert [revision[0] for revision in revisions] == [1, 2, 3, 4]
    assert [revision[2]["action"] for revision in revisions] == [
        "proposal",
        "accept",
        "assign_sku",
        "assign_sku",
    ]
    assert revisions[0][2] == {"action": "proposal", "model": "yolo26"}
    assert revisions[0][1] is None
    assert revisions[2][1] == sku_id
    assert revisions[3][1] == UNKNOWN_SKU_ID


def test_assignment_rejects_inactive_skus(
    database_engine: Engine,
    annotation_target: tuple[UUID, UUID, UUID],
) -> None:
    _, image_id, sku_id = annotation_target
    created = create_annotation(
        image_id,
        sku_id,
        sku_id=None,
        lifecycle_state="verified",
        review_state="accepted",
    )
    with database_engine.begin() as connection:
        connection.execute(
            skus.update().where(skus.c.id == sku_id).values(status="deprecated")
        )

    response = client.post(
        f"/api/annotations/{created['id']}/assign-sku",
        headers=ACTOR_HEADERS,
        json={"expected_revision": 1, "sku_id": str(sku_id)},
    )

    assert response.status_code == 422
    assert response.json()["detail"]["code"] == "invalid_sku"


@pytest.mark.parametrize(
    ("overrides", "error_code"),
    [
        ({"x": 90, "width": 11}, "invalid_geometry"),
        ({"y": 70, "height": 11}, "invalid_geometry"),
        ({"sku_id": str(uuid4())}, "invalid_sku"),
        ({"class_type": "gap"}, "invalid_sku"),
    ],
)
def test_create_rejects_invalid_geometry_and_sku_rules(
    annotation_target: tuple[UUID, UUID, UUID],
    overrides: dict[str, Any],
    error_code: str,
) -> None:
    _, image_id, sku_id = annotation_target

    response = client.post(
        f"/api/images/{image_id}/annotations",
        headers=ACTOR_HEADERS,
        json=annotation_payload(sku_id, **overrides),
    )

    assert response.status_code == 422
    assert response.json()["detail"]["code"] == error_code


def test_reject_and_restore_create_auditable_revisions(
    database_engine: Engine,
    annotation_target: tuple[UUID, UUID, UUID],
) -> None:
    _, image_id, sku_id = annotation_target
    created = create_annotation(image_id, sku_id, lifecycle_state="verified")

    rejected_response = client.post(
        f"/api/annotations/{created['id']}/reject",
        headers=ACTOR_HEADERS,
        json={"expected_revision": 1, "reason": "duplicate"},
    )
    assert rejected_response.status_code == 200
    rejected = rejected_response.json()
    assert rejected["revision"] == 2
    assert rejected["lifecycle_state"] == "rejected"
    assert rejected["provenance"]["reason"] == "duplicate"

    edit_response = client.put(
        f"/api/annotations/{created['id']}",
        headers=ACTOR_HEADERS,
        json=annotation_payload(sku_id, expected_revision=2),
    )
    repeated_reject = client.post(
        f"/api/annotations/{created['id']}/reject",
        headers=ACTOR_HEADERS,
        json={"expected_revision": 2},
    )
    assert edit_response.status_code == 409
    assert edit_response.json()["detail"]["code"] == "invalid_state_transition"
    assert repeated_reject.status_code == 409

    restored_response = client.post(
        f"/api/annotations/{created['id']}/restore",
        headers=ACTOR_HEADERS,
        json={"expected_revision": 2},
    )
    assert restored_response.status_code == 200
    restored = restored_response.json()
    assert restored["revision"] == 3
    assert restored["lifecycle_state"] == "verified"
    assert restored["provenance"]["action"] == "restore"
    assert restored["provenance"]["restored_from_revision"] == 1

    repeated_restore = client.post(
        f"/api/annotations/{created['id']}/restore",
        headers=ACTOR_HEADERS,
        json={"expected_revision": 3},
    )
    assert repeated_restore.status_code == 409

    with database_engine.connect() as connection:
        states = connection.execute(
            select(
                annotation_revisions.c.revision,
                annotation_revisions.c.lifecycle_state,
            )
            .where(
                annotation_revisions.c.annotation_id == UUID(created["id"])
            )
            .order_by(annotation_revisions.c.revision)
        ).all()
    assert [tuple(row) for row in states] == [(1, "verified"), (2, "rejected"), (3, "verified")]


def test_batch_operations_are_transactional(
    annotation_target: tuple[UUID, UUID, UUID],
) -> None:
    _, image_id, sku_id = annotation_target
    first = create_annotation(image_id, sku_id)
    second = create_annotation(image_id, sku_id, x=40)

    failed_response = client.post(
        "/api/annotations/batch",
        headers=ACTOR_HEADERS,
        json={
            "operations": [
                {
                    "operation": "update",
                    "annotation_id": first["id"],
                    "expected_revision": 1,
                    **annotation_payload(sku_id, x=12),
                },
                {
                    "operation": "reject",
                    "annotation_id": second["id"],
                    "expected_revision": 99,
                },
            ]
        },
    )

    assert failed_response.status_code == 409
    assert client.get(f"/api/annotations/{first['id']}").json()["revision"] == 1
    assert client.get(f"/api/annotations/{first['id']}").json()["x"] == 10
    assert client.get(f"/api/annotations/{second['id']}").json()["revision"] == 1

    successful_response = client.post(
        "/api/annotations/batch",
        headers=ACTOR_HEADERS,
        json={
            "operations": [
                {
                    "operation": "update",
                    "annotation_id": first["id"],
                    "expected_revision": 1,
                    **annotation_payload(sku_id, x=12),
                },
                {
                    "operation": "reject",
                    "annotation_id": second["id"],
                    "expected_revision": 1,
                    "reason": "duplicate",
                },
            ]
        },
    )

    assert successful_response.status_code == 200
    results = successful_response.json()["annotations"]
    assert [(result["revision"], result["lifecycle_state"]) for result in results] == [
        (2, "proposed"),
        (2, "rejected"),
    ]


def test_missing_resources_and_authenticated_write_return_safe_results(
    annotation_target: tuple[UUID, UUID, UUID],
) -> None:
    _, image_id, sku_id = annotation_target
    missing_id = uuid4()

    image_response = client.get(f"/api/images/{missing_id}/annotations")
    annotation_response = client.get(f"/api/annotations/{missing_id}")
    create_response = client.post(
        f"/api/images/{image_id}/annotations",
        json=annotation_payload(sku_id),
    )

    assert image_response.status_code == 404
    assert image_response.json()["detail"]["code"] == "image_not_found"
    assert annotation_response.status_code == 404
    assert annotation_response.json()["detail"]["code"] == "annotation_not_found"
    assert create_response.status_code == 201
