from __future__ import annotations

import time
from collections.abc import Callable, Iterator, Mapping
from concurrent.futures import ThreadPoolExecutor
from typing import Any, cast
from uuid import UUID, uuid4

import pytest
from fastapi.testclient import TestClient
from httpx import Response
from sqlalchemy import Connection, Engine, delete, func, insert, select, text, update
from sqlalchemy.exc import IntegrityError

from shelfsight_api.annotation_service import (
    accept_image_annotation,
    assign_annotation_sku,
    reject_image_annotation,
    update_image_annotation,
)
from shelfsight_api.app import app
from shelfsight_api.data_model import (
    append_annotation_revision,
    create_annotation,
    snapshot_dataset_version,
)
from shelfsight_api.models import (
    annotation_revisions,
    dataset_version_images,
    dataset_versions,
    datasets,
    images,
    propagation_suggestion_sets,
    propagation_suggestions,
    review_decisions,
    skus,
)
from shelfsight_api.review_service import MAX_BULK_APPROVALS, _review_items

client = TestClient(app)
ACTOR_HEADERS = {"X-ShelfSight-Actor": "reviewer:test"}


@pytest.fixture
def review_target(
    database_engine: Engine,
    monkeypatch: pytest.MonkeyPatch,
) -> Iterator[dict[str, UUID]]:
    dataset_id = uuid4()
    version_id = uuid4()
    image_id = uuid4()
    first_sku_id = uuid4()
    second_sku_id = uuid4()
    seed_annotation_id = uuid4()
    propagated_annotation_id = uuid4()
    unknown_annotation_id = uuid4()
    clean_annotation_id = uuid4()
    suggestion_id = uuid4()
    with database_engine.begin() as connection:
        connection.execute(
            insert(datasets).values(id=dataset_id, name=f"review-{dataset_id}")
        )
        connection.execute(
            insert(dataset_versions).values(id=version_id, dataset_id=dataset_id)
        )
        _insert_image(connection, dataset_id, image_id)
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
                {"id": first_sku_id, "name": "Review SKU One"},
                {"id": second_sku_id, "name": "Review SKU Two"},
            ],
        )
        create_annotation(
            connection,
            image_id,
            _annotation_values(x=5, sku_id=first_sku_id),
            annotation_id=seed_annotation_id,
        )
        create_annotation(
            connection,
            image_id,
            _annotation_values(
                x=30,
                sku_id=first_sku_id,
                source="propagated",
                provenance={
                    "action": "confirm_propagation",
                    "seed_annotation_id": str(seed_annotation_id),
                    "suggestion_id": str(suggestion_id),
                },
            ),
            annotation_id=propagated_annotation_id,
        )
        create_annotation(
            connection,
            image_id,
            _annotation_values(
                x=55,
                lifecycle_state="proposed",
                review_state="unreviewed",
                source="model",
            ),
            annotation_id=unknown_annotation_id,
        )
        append_annotation_revision(
            connection,
            unknown_annotation_id,
            1,
            _annotation_values(x=75, source="human"),
        )
        create_annotation(
            connection,
            image_id,
            _annotation_values(x=90, width=8, sku_id=first_sku_id),
            annotation_id=clean_annotation_id,
        )
        suggestion_set_id = connection.execute(
            insert(propagation_suggestion_sets)
            .values(
                seed_annotation_id=seed_annotation_id,
                seed_annotation_revision=1,
                seed_sku_id=first_sku_id,
                index_namespace="review-test",
                index_version="v1",
                model_id="review-model",
                model_version="v1",
                artifact_sha256="a" * 64,
                quality_evidence="review-test",
                created_by="annotator:test",
            )
            .returning(propagation_suggestion_sets.c.id)
        ).scalar_one()
        connection.execute(
            insert(propagation_suggestions).values(
                id=suggestion_id,
                suggestion_set_id=suggestion_set_id,
                candidate_annotation_id=propagated_annotation_id,
                candidate_annotation_revision=1,
                score=0.9,
                requires_individual_review=True,
                risk_reason="hard_pair",
            )
        )
        append_annotation_revision(
            connection,
            seed_annotation_id,
            1,
            _annotation_values(x=5, sku_id=second_sku_id),
        )

    monkeypatch.setattr("shelfsight_api.review_api.get_engine", lambda: database_engine)
    target = {
        "dataset_id": dataset_id,
        "version_id": version_id,
        "image_id": image_id,
        "first_sku_id": first_sku_id,
        "second_sku_id": second_sku_id,
        "seed_annotation_id": seed_annotation_id,
        "propagated_annotation_id": propagated_annotation_id,
        "unknown_annotation_id": unknown_annotation_id,
        "clean_annotation_id": clean_annotation_id,
    }
    yield target

    with database_engine.begin() as connection:
        connection.execute(delete(datasets).where(datasets.c.id == dataset_id))
        connection.execute(
            delete(skus).where(skus.c.id.in_((first_sku_id, second_sku_id)))
        )


def test_risk_queue_decisions_flags_and_signoff(
    database_engine: Engine,
    review_target: dict[str, UUID],
) -> None:
    version_id = review_target["version_id"]
    queue = client.get(f"/api/dataset-versions/{version_id}/review-queue")

    assert queue.status_code == 200
    body = queue.json()
    assert body["unresolved_count"] == 2
    assert [item["annotation_id"] for item in body["items"]] == [
        str(review_target["propagated_annotation_id"]),
        str(review_target["unknown_annotation_id"]),
    ]
    assert [(item["sku_id"], item["sku_name"]) for item in body["items"]] == [
        (str(review_target["first_sku_id"]), "Review SKU One"),
        (None, None),
    ]
    assert [reason["code"] for reason in body["items"][0]["risk_reasons"]] == [
        "hard_pair_confusion",
        "consistency_conflict",
        "propagated_origin",
    ]
    assert [reason["code"] for reason in body["items"][1]["risk_reasons"]] == [
        "low_agreement",
        "unknown_status",
    ]
    assert all(
        reason["blocking"]
        for item in body["items"]
        for reason in item["risk_reasons"]
    )

    approved = _decide(
        version_id,
        review_target["propagated_annotation_id"],
        revision=1,
        decision="approve",
    )
    assert approved.status_code == 200
    assert approved.json()["annotation"]["revision"] == 2
    assert approved.json()["annotation"]["provenance"]["action"] == "qa_approve"
    assert approved.json()["decision"]["risk_reasons"] == [
        "hard_pair_confusion",
        "consistency_conflict",
        "propagated_origin",
    ]
    with pytest.raises(IntegrityError, match="snapshot state is immutable"):
        with database_engine.begin() as connection:
            connection.execute(
                update(review_decisions)
                .where(
                    review_decisions.c.id == UUID(approved.json()["decision"]["id"])
                )
                .values(note="rewritten")
            )

    stale = _decide(
        version_id,
        review_target["propagated_annotation_id"],
        revision=1,
        decision="approve",
    )
    assert stale.status_code == 409
    assert stale.json()["detail"]["code"] == "stale_revision"

    flagged = _decide(
        version_id,
        review_target["clean_annotation_id"],
        revision=1,
        decision="flag",
        note="Check edge alignment",
    )
    assert flagged.status_code == 200
    assert flagged.json()["annotation"]["review_state"] == "flagged"
    after_flag = client.get(f"/api/dataset-versions/{version_id}/review-queue").json()
    flagged_item = next(
        item
        for item in after_flag["items"]
        if item["annotation_id"] == str(review_target["clean_annotation_id"])
    )
    assert {reason["code"] for reason in flagged_item["risk_reasons"]} == {
        "annotation_flagged",
        "manual_flag",
    }

    blocked = client.post(
        f"/api/dataset-versions/{version_id}/review-signoff",
        headers=ACTOR_HEADERS,
    )
    assert blocked.status_code == 409
    assert blocked.json()["detail"]["code"] == "review_signoff_blocked"

    assert _decide(
        version_id,
        review_target["clean_annotation_id"],
        revision=2,
        decision="approve",
    ).status_code == 200
    assert _decide(
        version_id,
        review_target["unknown_annotation_id"],
        revision=2,
        decision="approve",
    ).status_code == 200

    resolved = client.get(
        f"/api/dataset-versions/{version_id}/review-queue?include_resolved=true"
    ).json()
    assert resolved["unresolved_count"] == 0
    assert resolved["resolved_count"] == 3
    assert len(resolved["items"]) == 3

    signed = client.post(
        f"/api/dataset-versions/{version_id}/review-signoff",
        headers=ACTOR_HEADERS,
    )
    repeated = client.post(
        f"/api/dataset-versions/{version_id}/review-signoff",
        headers=ACTOR_HEADERS,
    )
    assert signed.status_code == 200
    assert repeated.json() == signed.json()
    assert signed.json()["reviewed_annotation_count"] == 4
    assert signed.json()["risk_item_count"] == 3

    with database_engine.connect() as connection:
        version = connection.execute(
            select(dataset_versions.c.snapshot_at).where(dataset_versions.c.id == version_id)
        ).scalar_one()
        revisions = connection.execute(
            select(
                annotation_revisions.c.annotation_id,
                annotation_revisions.c.revision,
                annotation_revisions.c.provenance,
            ).where(
                annotation_revisions.c.annotation_id.in_(
                    (
                        review_target["propagated_annotation_id"],
                        review_target["unknown_annotation_id"],
                        review_target["clean_annotation_id"],
                    )
                )
            )
        ).all()
    assert version is not None
    assert len(revisions) == 8
    assert any(value.provenance.get("action") == "confirm_propagation" for value in revisions)
    assert any(value.provenance.get("action") == "qa_approve" for value in revisions)


def test_bulk_approval_records_a_decision_for_every_box(
    database_engine: Engine,
    review_target: dict[str, UUID],
) -> None:
    version_id = review_target["version_id"]
    second_id = _add_unknown_box(database_engine, review_target)
    first_id = review_target["unknown_annotation_id"]
    needs_own = {
        item["annotation_id"]: item["needs_own_decision"] for item in _queue_items(version_id)
    }
    assert needs_own == {
        str(review_target["propagated_annotation_id"]): True,
        str(first_id): False,
        str(second_id): False,
    }

    approved = _bulk_approve(version_id, {first_id: 2, second_id: 1})

    assert approved.status_code == 200
    assert approved.json() == {"approved_count": 2}
    assert [item["annotation_id"] for item in _queue_items(version_id)] == [
        str(review_target["propagated_annotation_id"])
    ]
    with database_engine.connect() as connection:
        decisions = {
            row["annotation_id"]: row
            for row in connection.execute(
                select(review_decisions).where(
                    review_decisions.c.dataset_version_id == version_id
                )
            ).mappings()
        }
        provenance = connection.execute(
            select(annotation_revisions.c.provenance).where(
                annotation_revisions.c.annotation_id == second_id,
                annotation_revisions.c.revision == 2,
            )
        ).scalar_one()
    assert decisions[first_id]["annotation_revision"] == 3
    assert decisions[first_id]["risk_reasons"] == ["low_agreement", "unknown_status"]
    assert decisions[second_id]["annotation_revision"] == 2
    assert decisions[second_id]["risk_reasons"] == ["unknown_status"]
    assert {row["decision"] for row in decisions.values()} == {"approved"}
    assert {row["reviewer"] for row in decisions.values()} == {"reviewer:test"}
    assert provenance["action"] == "qa_approve"
    assert provenance["reviewed_revision"] == 1
    assert provenance["bulk"] is True


@pytest.mark.parametrize(
    ("other", "revision", "status_code", "code"),
    [
        ("propagated_annotation_id", 1, 409, "review_needs_own_decision"),
        ("reviewer_flagged", 2, 409, "review_needs_own_decision"),
        ("annotator_flagged", 2, 409, "review_needs_own_decision"),
        ("clean_annotation_id", 9, 409, "stale_revision"),
        ("missing", 1, 404, "review_item_not_found"),
    ],
)
def test_bulk_approval_approves_nothing_when_one_box_cannot_be(
    database_engine: Engine,
    review_target: dict[str, UUID],
    other: str,
    revision: int,
    status_code: int,
    code: str,
) -> None:
    version_id = review_target["version_id"]
    clean_id = review_target["clean_annotation_id"]
    targets = {
        **review_target,
        "reviewer_flagged": clean_id,
        "annotator_flagged": clean_id,
        "missing": uuid4(),
    }
    if other == "reviewer_flagged":
        _decide(version_id, clean_id, revision=1, decision="flag")
    if other == "annotator_flagged":
        with database_engine.begin() as connection:
            flagged = _annotation_values(
                x=90, width=8, sku_id=review_target["first_sku_id"], review_state="flagged"
            )
            update_image_annotation(connection, clean_id, 1, flagged, "annotator:test")
    unknown_id = review_target["unknown_annotation_id"]

    refused = _bulk_approve(version_id, {unknown_id: 2, targets[other]: revision})

    assert refused.status_code == status_code
    assert refused.json()["detail"]["code"] == code
    item = next(
        item for item in _queue_items(version_id) if item["annotation_id"] == str(unknown_id)
    )
    assert item["annotation_revision"] == 2
    assert item["decision"] is None


def test_bulk_approval_checks_its_size_and_version(
    database_engine: Engine,
    review_target: dict[str, UUID],
) -> None:
    version_id = review_target["version_id"]
    assert _bulk_approve(version_id, {}).status_code == 422
    too_many = {uuid4(): 1 for _ in range(MAX_BULK_APPROVALS + 1)}
    assert _bulk_approve(version_id, too_many).status_code == 422

    unknown = {review_target["unknown_annotation_id"]: 2}
    assert _bulk_approve(uuid4(), unknown).status_code == 404
    with database_engine.begin() as connection:
        snapshot_dataset_version(connection, version_id)
    frozen = _bulk_approve(version_id, unknown)
    assert frozen.status_code == 409
    assert frozen.json()["detail"]["code"] == "review_version_frozen"


@pytest.mark.parametrize("change", ["accept", "edit"])
def test_reviewer_flag_blocks_signoff_until_a_reviewer_approves(
    database_engine: Engine,
    review_target: dict[str, UUID],
    change: str,
) -> None:
    version_id = review_target["version_id"]
    box_id = review_target["clean_annotation_id"]
    for annotation_id, revision in (
        (review_target["propagated_annotation_id"], 1),
        (review_target["unknown_annotation_id"], 2),
    ):
        _decide(version_id, annotation_id, revision=revision, decision="approve")
    _decide(version_id, box_id, revision=1, decision="flag", note="Check edge alignment")

    with database_engine.begin() as connection:
        if change == "accept":
            accept_image_annotation(connection, box_id, 2, "annotator:test")
        else:
            moved = _annotation_values(x=88, width=8, sku_id=review_target["first_sku_id"])
            update_image_annotation(connection, box_id, 2, moved, "annotator:test")

    (item,) = _queue_items(version_id)
    assert item["annotation_id"] == str(box_id)
    assert item["annotation_revision"] == 3
    assert item["resolved"] is False
    assert [reason["code"] for reason in item["risk_reasons"]] == ["manual_flag"]
    assert item["decision"]["note"] == "Check edge alignment"
    blocked = _sign_off(version_id)
    assert blocked.status_code == 409
    assert blocked.json()["detail"]["code"] == "review_signoff_blocked"

    approved = _decide(version_id, box_id, revision=3, decision="approve")
    assert approved.status_code == 200
    assert approved.json()["decision"]["risk_reasons"] == ["manual_flag"]
    assert _queue_items(version_id) == []

    with database_engine.begin() as connection:
        moved = _annotation_values(x=86, width=8, sku_id=review_target["first_sku_id"])
        update_image_annotation(connection, box_id, 4, moved, "annotator:test")
    assert _queue_items(version_id) == []


def test_reviewer_flag_drops_risks_the_correction_removed(
    database_engine: Engine,
    review_target: dict[str, UUID],
) -> None:
    version_id = review_target["version_id"]
    box_id = review_target["unknown_annotation_id"]
    flagged = _decide(version_id, box_id, revision=2, decision="flag")
    assert "unknown_status" in flagged.json()["decision"]["risk_reasons"]

    with database_engine.begin() as connection:
        accept_image_annotation(connection, box_id, 3, "annotator:test")
        assign_annotation_sku(
            connection, box_id, 4, review_target["first_sku_id"], "annotator:test"
        )

    item = next(
        item for item in _queue_items(version_id) if item["annotation_id"] == str(box_id)
    )
    assert [reason["code"] for reason in item["risk_reasons"]] == [
        "low_agreement",
        "manual_flag",
    ]


def test_rejected_boxes_and_annotator_flags_leave_the_queue(
    database_engine: Engine,
    review_target: dict[str, UUID],
) -> None:
    version_id = review_target["version_id"]
    rejected_id = review_target["clean_annotation_id"]
    self_flagged_id = review_target["seed_annotation_id"]
    _decide(version_id, rejected_id, revision=1, decision="flag")
    with database_engine.begin() as connection:
        flagged = _annotation_values(
            x=5, sku_id=review_target["second_sku_id"], review_state="flagged"
        )
        update_image_annotation(connection, self_flagged_id, 2, flagged, "annotator:test")
    queued = {item["annotation_id"] for item in _queue_items(version_id)}
    assert {str(rejected_id), str(self_flagged_id)} <= queued

    with database_engine.begin() as connection:
        reject_image_annotation(connection, rejected_id, 2, "annotator:test", None)
        accept_image_annotation(connection, self_flagged_id, 3, "annotator:test")

    queued = {item["annotation_id"] for item in _queue_items(version_id)}
    assert not {str(rejected_id), str(self_flagged_id)} & queued


@pytest.fixture
def photo_version(
    database_engine: Engine,
    monkeypatch: pytest.MonkeyPatch,
) -> Iterator[Callable[[list[str]], tuple[UUID, list[UUID]]]]:
    """Creates an open version holding one photo per status, each with one clean box."""
    monkeypatch.setattr("shelfsight_api.review_api.get_engine", lambda: database_engine)
    dataset_ids: list[UUID] = []
    sku_id = uuid4()
    with database_engine.begin() as connection:
        connection.execute(insert(skus).values(id=sku_id, name=f"Photo SKU {sku_id}"))

    def create(statuses: list[str]) -> tuple[UUID, list[UUID]]:
        dataset_id, version_id = uuid4(), uuid4()
        dataset_ids.append(dataset_id)
        image_ids = [uuid4() for _ in statuses]
        with database_engine.begin() as connection:
            connection.execute(
                insert(datasets).values(id=dataset_id, name=f"photos-{dataset_id}")
            )
            connection.execute(
                insert(dataset_versions).values(id=version_id, dataset_id=dataset_id)
            )
            for index, (image_id, status) in enumerate(zip(image_ids, statuses, strict=True)):
                _insert_image(connection, dataset_id, image_id)
                connection.execute(
                    update(images)
                    .where(images.c.id == image_id)
                    .values(status=status, original_filename=f"photo-{index:02}.png")
                )
                connection.execute(
                    insert(dataset_version_images).values(
                        dataset_id=dataset_id,
                        dataset_version_id=version_id,
                        image_id=image_id,
                    )
                )
                create_annotation(connection, image_id, _annotation_values(x=5, sku_id=sku_id))
        return version_id, image_ids

    yield create

    with database_engine.begin() as connection:
        connection.execute(delete(datasets).where(datasets.c.id.in_(dataset_ids)))
        connection.execute(delete(skus).where(skus.c.id == sku_id))


def test_signoff_stops_at_unfinished_photos_until_they_are_left_out(
    database_engine: Engine,
    photo_version: Callable[[list[str]], tuple[UUID, list[UUID]]],
) -> None:
    version_id, image_ids = photo_version(
        ["reviewed", "labeled", "in_progress", "pre_labeled", "unlabeled"]
    )

    queue = client.get(f"/api/dataset-versions/{version_id}/review-queue").json()
    assert queue["unresolved_count"] == 0
    assert queue["image_count"] == 5
    assert queue["unfinished_image_count"] == 3
    assert queue["unfinished_images"] == [
        {"image_id": str(image_ids[index]), "image_name": f"photo-{index:02}.png"}
        for index in (2, 3, 4)
    ]

    refused = _sign_off(version_id)
    outdated = _sign_off(version_id, left_out_image_count=2)
    assert refused.status_code == outdated.status_code == 409
    assert refused.json()["detail"]["code"] == "review_signoff_unfinished"
    assert outdated.json()["detail"]["code"] == "review_signoff_unfinished"
    assert _snapshot_at(database_engine, version_id) is None

    signed = _sign_off(version_id, left_out_image_count=3)
    assert signed.status_code == 200
    assert signed.json()["left_out_image_count"] == 3
    assert signed.json()["reviewed_annotation_count"] == 2

    after = client.get(f"/api/dataset-versions/{version_id}/review-queue").json()
    assert after["status"] == "signed"
    assert after["unfinished_image_count"] == 0
    assert after["unfinished_images"] == []


def test_signoff_needs_no_count_once_every_photo_is_finished(
    database_engine: Engine,
    photo_version: Callable[[list[str]], tuple[UUID, list[UUID]]],
) -> None:
    version_id, image_ids = photo_version(["reviewed", "in_progress"])
    with database_engine.begin() as connection:
        connection.execute(
            update(images).where(images.c.id == image_ids[1]).values(status="reviewed")
        )

    # The reviewer saw one unfinished photo, but it has been finished since.
    outdated = _sign_off(version_id, left_out_image_count=1)
    signed = _sign_off(version_id)

    assert outdated.status_code == 409
    assert outdated.json()["detail"]["code"] == "review_signoff_unfinished"
    assert signed.status_code == 200
    assert signed.json()["left_out_image_count"] == 0


def test_signoff_checks_edits_that_were_being_saved_when_it_started(
    database_engine: Engine,
    photo_version: Callable[[list[str]], tuple[UUID, list[UUID]]],
) -> None:
    version_id, (image_id,) = photo_version(["reviewed"])

    with ThreadPoolExecutor(max_workers=1) as pool:
        with database_engine.begin() as connection:
            # A box without a SKU needs a reviewer. Its photo is finished again right away.
            create_annotation(connection, image_id, _annotation_values(x=40))
            connection.execute(
                update(images).where(images.c.id == image_id).values(status="reviewed")
            )
            signing = pool.submit(_sign_off, version_id)
            _wait_until_blocked_by(database_engine, connection)
        response = signing.result(timeout=10)

    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "review_signoff_blocked"
    assert _snapshot_at(database_engine, version_id) is None


def _wait_until_blocked_by(engine: Engine, holder: Connection) -> None:
    holder_pid = holder.execute(select(func.pg_backend_pid())).scalar_one()
    waiting = text(
        "SELECT count(*) FROM pg_stat_activity WHERE :holder = ANY(pg_blocking_pids(pid))"
    )
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        with engine.connect() as connection:
            if connection.execute(waiting, {"holder": holder_pid}).scalar_one():
                return
        time.sleep(0.01)
    raise AssertionError("nothing waited for the open transaction")


def test_signoff_cannot_leave_out_every_photo(
    database_engine: Engine,
    photo_version: Callable[[list[str]], tuple[UUID, list[UUID]]],
) -> None:
    version_id, _ = photo_version(["in_progress", "unlabeled"])

    empty = _sign_off(version_id, left_out_image_count=2)
    negative = _sign_off(version_id, left_out_image_count=-1)

    assert empty.status_code == 409
    assert empty.json()["detail"]["code"] == "review_signoff_empty"
    assert negative.status_code == 422
    assert _snapshot_at(database_engine, version_id) is None


def test_review_queue_lists_a_bounded_number_of_unfinished_photos(
    photo_version: Callable[[list[str]], tuple[UUID, list[UUID]]],
) -> None:
    version_id, _ = photo_version(["unlabeled"] * 22)

    queue = client.get(f"/api/dataset-versions/{version_id}/review-queue").json()

    assert queue["unfinished_image_count"] == 22
    assert len(queue["unfinished_images"]) == 20


def _sign_off(version_id: UUID, *, left_out_image_count: int | None = None) -> Response:
    # Without a count the request has no body, as callers sent it before the option existed.
    body = None
    if left_out_image_count is not None:
        body = {"left_out_image_count": left_out_image_count}
    return cast(
        Response,
        client.post(
            f"/api/dataset-versions/{version_id}/review-signoff",
            headers=ACTOR_HEADERS,
            json=body,
        ),
    )


def _queue_items(version_id: UUID) -> list[dict[str, Any]]:
    response = client.get(f"/api/dataset-versions/{version_id}/review-queue")
    assert response.status_code == 200
    return cast(list[dict[str, Any]], response.json()["items"])


def _snapshot_at(engine: Engine, version_id: UUID) -> Any:
    with engine.connect() as connection:
        return connection.execute(
            select(dataset_versions.c.snapshot_at).where(dataset_versions.c.id == version_id)
        ).scalar_one()


def test_risk_lookups_handle_more_boxes_than_postgresql_has_parameters(
    database_engine: Engine,
) -> None:
    # PostgreSQL accepts 65,535 parameters per query. Each box names its own seed and
    # suggestion, so all four risk lookups run over the full count.
    box_count = 70_000
    rows = [
        {
            **_annotation_values(
                x=5,
                source="propagated",
                provenance={"seed_annotation_id": str(uuid4()), "suggestion_id": str(uuid4())},
            ),
            "annotation_id": uuid4(),
            "revision": 1,
            "image_id": uuid4(),
            "original_filename": "shelf.png",
            "sku_name": None,
            "sku_is_unknown": None,
        }
        for _ in range(box_count)
    ]

    with database_engine.connect() as connection:
        items = _review_items(connection, uuid4(), rows)

    assert len(items) == box_count
    assert not any(item["resolved"] for item in items)


def test_missing_and_pre_frozen_review_versions_are_rejected(
    database_engine: Engine,
    review_target: dict[str, UUID],
) -> None:
    missing = client.get(f"/api/dataset-versions/{uuid4()}/review-queue")
    assert missing.status_code == 404
    assert missing.json()["detail"]["code"] == "dataset_version_not_found"

    with database_engine.begin() as connection:
        snapshot_dataset_version(connection, review_target["version_id"])
    frozen = client.get(
        f"/api/dataset-versions/{review_target['version_id']}/review-queue"
    )
    assert frozen.status_code == 409
    assert frozen.json()["detail"]["code"] == "review_version_frozen"


def _decide(
    version_id: UUID,
    annotation_id: UUID,
    *,
    revision: int,
    decision: str,
    note: str | None = None,
) -> Response:
    return cast(
        Response,
        client.post(
            f"/api/dataset-versions/{version_id}/review-items/{annotation_id}/decision",
            headers=ACTOR_HEADERS,
            json={
                "expected_revision": revision,
                "decision": decision,
                "note": note,
            },
        ),
    )


def _bulk_approve(version_id: UUID, expected_revisions: Mapping[UUID, int]) -> Response:
    return cast(
        Response,
        client.post(
            f"/api/dataset-versions/{version_id}/review-items/bulk-approval",
            headers=ACTOR_HEADERS,
            json={
                "items": [
                    {"annotation_id": str(annotation_id), "expected_revision": revision}
                    for annotation_id, revision in expected_revisions.items()
                ]
            },
        ),
    )


def _add_unknown_box(engine: Engine, target: Mapping[str, UUID]) -> UUID:
    annotation_id = uuid4()
    with engine.begin() as connection:
        create_annotation(
            connection,
            target["image_id"],
            _annotation_values(x=40, width=8),
            annotation_id=annotation_id,
        )
    return annotation_id


def _insert_image(connection: Connection, dataset_id: UUID, image_id: UUID) -> None:
    connection.execute(
        insert(images).values(
            id=image_id,
            dataset_id=dataset_id,
            original_media_key=f"original/{image_id}.png",
            canonical_media_key=f"canonical/{image_id}.png",
            thumbnail_media_key=f"thumbnail/{image_id}.jpg",
            media_type="image/png",
            original_filename="review-shelf.png",
            content_sha256=image_id.hex * 2,
            canonical_width=100,
            canonical_height=80,
            status="labeled",
        )
    )


def _annotation_values(
    *,
    x: float,
    width: float = 15,
    sku_id: UUID | None = None,
    lifecycle_state: str = "verified",
    review_state: str = "accepted",
    source: str = "human",
    provenance: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    return {
        "x": x,
        "y": 20.0,
        "width": width,
        "height": 30.0,
        "class_type": "product",
        "sku_id": sku_id,
        "lifecycle_state": lifecycle_state,
        "review_state": review_state,
        "source": source,
        "provenance": dict(provenance or {"actor": "annotator:test"}),
        "confidence": 0.8,
        "occluded": False,
        "truncated": False,
        "shelf_row": 1,
    }
