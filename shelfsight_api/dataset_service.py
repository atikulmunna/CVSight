from __future__ import annotations

from collections.abc import Mapping
from typing import Any, get_args
from uuid import UUID, uuid4

from sqlalchemy import Connection, Select, and_, func, insert, literal, select
from sqlalchemy.sql.selectable import Subquery

from shelfsight_api.data_model import FINISHED_IMAGE_STATUSES, is_in_release
from shelfsight_api.export_service import ExportType
from shelfsight_api.models import (
    annotation_records,
    annotation_revisions,
    dataset_review_signoffs,
    dataset_snapshot_annotations,
    dataset_snapshot_images,
    dataset_snapshot_skus,
    dataset_version_images,
    dataset_versions,
    datasets,
    images,
    skus,
    snapshot_artifacts,
)


class DatasetVersionProgressNotFoundError(ValueError):
    """Raised when progress references a missing dataset version."""


class DatasetNotFoundError(ValueError):
    """Raised when version management references a missing dataset."""


class DatasetOpenVersionExistsError(ValueError):
    """Raised when a dataset already has a working version."""


class DatasetCatalogUpcConflictError(ValueError):
    """Raised when a catalog import repeats a UPC that the shared catalog already holds."""

    def __init__(self, upcs: list[str]) -> None:
        super().__init__("catalog import repeats existing UPC values")
        self.upcs = upcs


def list_datasets(connection: Connection) -> list[dict[str, Any]]:
    rows = connection.execute(_dataset_summary_query()).mappings()
    return [dict(row) for row in rows]


def get_dataset(connection: Connection, dataset_id: UUID) -> dict[str, Any]:
    row = (
        connection.execute(_dataset_summary_query().where(datasets.c.id == dataset_id))
        .mappings()
        .one_or_none()
    )
    if row is None:
        raise DatasetNotFoundError("dataset does not exist")
    return dict(row)


def _dataset_summary_query() -> Select[Any]:
    open_versions = dataset_versions.alias("open_versions")
    latest_version_id = (
        select(dataset_versions.c.id)
        .where(dataset_versions.c.dataset_id == datasets.c.id)
        .order_by(dataset_versions.c.created_at.desc(), dataset_versions.c.id.desc())
        .limit(1)
        .scalar_subquery()
    )
    image_counts = (
        select(
            images.c.dataset_id,
            func.count(images.c.id).label("image_count"),
        )
        .group_by(images.c.dataset_id)
        .subquery()
    )
    return (
        select(
            datasets.c.id,
            datasets.c.name,
            datasets.c.description,
            datasets.c.project_type,
            datasets.c.created_at,
            open_versions.c.id.label("open_version_id"),
            latest_version_id.label("latest_version_id"),
            func.coalesce(image_counts.c.image_count, 0).label("image_count"),
        )
        .outerjoin(
            open_versions,
            and_(
                open_versions.c.dataset_id == datasets.c.id,
                open_versions.c.snapshot_at.is_(None),
            ),
        )
        .outerjoin(image_counts, image_counts.c.dataset_id == datasets.c.id)
        .order_by(datasets.c.created_at.desc(), datasets.c.name)
    )


def create_dataset_with_open_version(
    connection: Connection,
    name: str,
    description: str | None,
    catalog: list[Mapping[str, Any]] | None = None,
    *,
    project_type: str = "object_detection",
) -> dict[str, Any]:
    # The catalog is shared by every dataset, so a repeated UPC is reported with its
    # value instead of surfacing as a bare constraint violation.
    requested_upcs = [sku["upc"] for sku in catalog or [] if sku.get("upc") is not None]
    if requested_upcs:
        existing = connection.execute(
            select(skus.c.upc).where(skus.c.upc.in_(requested_upcs)).order_by(skus.c.upc)
        ).scalars().all()
        if existing:
            raise DatasetCatalogUpcConflictError([str(upc) for upc in existing])

    dataset_id = uuid4()
    version_id = uuid4()
    connection.execute(
        insert(datasets).values(
            id=dataset_id,
            name=name,
            description=description,
            project_type=project_type,
        )
    )
    connection.execute(
        insert(dataset_versions).values(
            id=version_id,
            dataset_id=dataset_id,
        )
    )
    if catalog:
        connection.execute(insert(skus), catalog)
    return {
        "id": dataset_id,
        "name": name,
        "description": description,
        "project_type": project_type,
        "open_version_id": version_id,
        "imported_skus": len(catalog or []),
    }


def list_dataset_versions(
    connection: Connection,
    dataset_id: UUID,
) -> list[dict[str, Any]]:
    if connection.execute(
        select(datasets.c.id).where(datasets.c.id == dataset_id)
    ).scalar_one_or_none() is None:
        raise DatasetNotFoundError("dataset does not exist")

    image_counts = (
        select(
            dataset_version_images.c.dataset_version_id,
            func.count(dataset_version_images.c.image_id).label("image_count"),
        )
        .group_by(dataset_version_images.c.dataset_version_id)
        .subquery()
    )
    rows = connection.execute(
        select(
            dataset_versions.c.id,
            dataset_versions.c.dataset_id,
            dataset_versions.c.parent_version_id,
            dataset_versions.c.created_at,
            dataset_versions.c.snapshot_at,
            func.coalesce(image_counts.c.image_count, 0).label("image_count"),
            dataset_review_signoffs.c.signed_by,
            dataset_review_signoffs.c.signed_at,
            dataset_review_signoffs.c.reviewed_annotation_count,
            dataset_review_signoffs.c.risk_item_count,
            dataset_review_signoffs.c.left_out_image_count,
        )
        .outerjoin(
            image_counts,
            image_counts.c.dataset_version_id == dataset_versions.c.id,
        )
        .outerjoin(
            dataset_review_signoffs,
            dataset_review_signoffs.c.dataset_version_id == dataset_versions.c.id,
        )
        .where(dataset_versions.c.dataset_id == dataset_id)
        .order_by(dataset_versions.c.created_at.desc(), dataset_versions.c.id.desc())
    ).mappings()
    versions = [dict(row) for row in rows]

    export_rows = connection.execute(
        select(snapshot_artifacts.c.dataset_version_id, snapshot_artifacts.c.metadata).where(
            snapshot_artifacts.c.dataset_version_id.in_([version["id"] for version in versions]),
            snapshot_artifacts.c.artifact_type == "export",
        )
    ).mappings()
    exports_by_version: dict[UUID, set[str]] = {}
    for row in export_rows:
        export_type = row["metadata"].get("export_type")
        if export_type in get_args(ExportType):
            exports_by_version.setdefault(row["dataset_version_id"], set()).add(export_type)

    for version in versions:
        if version["snapshot_at"] is None:
            version["status"] = "working"
        elif version["signed_at"] is not None:
            version["status"] = "released"
        else:
            version["status"] = "frozen"
        version["review_signoff"] = (
            {
                "signed_by": version["signed_by"],
                "signed_at": version["signed_at"],
                "reviewed_annotation_count": version["reviewed_annotation_count"],
                "risk_item_count": version["risk_item_count"],
                "left_out_image_count": version["left_out_image_count"],
            }
            if version["signed_at"] is not None
            else None
        )
        version["export_types"] = sorted(exports_by_version.get(version["id"], set()))
    return versions


def create_next_dataset_version(
    connection: Connection,
    dataset_id: UUID,
) -> dict[str, Any]:
    if connection.execute(
        select(datasets.c.id).where(datasets.c.id == dataset_id)
    ).scalar_one_or_none() is None:
        raise DatasetNotFoundError("dataset does not exist")

    open_version = connection.execute(
        select(dataset_versions.c.id).where(
            dataset_versions.c.dataset_id == dataset_id,
            dataset_versions.c.snapshot_at.is_(None),
        )
    ).scalar_one_or_none()
    if open_version is not None:
        raise DatasetOpenVersionExistsError("dataset already has a working version")

    parent_version_id = connection.execute(
        select(dataset_versions.c.id)
        .where(dataset_versions.c.dataset_id == dataset_id)
        .order_by(dataset_versions.c.created_at.desc(), dataset_versions.c.id.desc())
        .limit(1)
    ).scalar_one()
    version_id = uuid4()
    created = connection.execute(
        insert(dataset_versions)
        .values(
            id=version_id,
            dataset_id=dataset_id,
            parent_version_id=parent_version_id,
        )
        .returning(
            dataset_versions.c.id,
            dataset_versions.c.dataset_id,
            dataset_versions.c.parent_version_id,
            dataset_versions.c.created_at,
        )
    ).mappings().one()
    connection.execute(
        insert(dataset_version_images).from_select(
            ["dataset_id", "dataset_version_id", "image_id"],
            select(
                dataset_version_images.c.dataset_id,
                literal(version_id),
                dataset_version_images.c.image_id,
            ).where(dataset_version_images.c.dataset_version_id == parent_version_id),
        )
    )
    return {**dict(created), "image_count": connection.execute(
        select(func.count(dataset_version_images.c.image_id)).where(
            dataset_version_images.c.dataset_version_id == version_id
        )
    ).scalar_one()}


def get_dataset_version_progress(
    connection: Connection,
    dataset_version_id: UUID,
) -> dict[str, Any]:
    version = connection.execute(
        select(dataset_versions.c.snapshot_at).where(
            dataset_versions.c.id == dataset_version_id
        )
    ).mappings().one_or_none()
    if version is None:
        raise DatasetVersionProgressNotFoundError("dataset version does not exist")

    frozen = version["snapshot_at"] is not None
    image_rows = version_image_rows(dataset_version_id, frozen)
    annotation_rows = version_annotation_rows(dataset_version_id, frozen)

    image_counts = connection.execute(
        select(
            func.count(image_rows.c.image_id).label("total"),
            func.count(image_rows.c.image_id)
            .filter(image_rows.c.status == "reviewed")
            .label("reviewed"),
            func.count(image_rows.c.image_id)
            .filter(image_rows.c.status.in_(FINISHED_IMAGE_STATUSES))
            .label("finished"),
        )
    ).mappings().one()

    accepted_product = and_(
        annotation_rows.c.class_type == "product",
        annotation_rows.c.lifecycle_state == "verified",
        annotation_rows.c.review_state == "accepted",
    )
    annotation_counts = connection.execute(
        select(
            func.count(annotation_rows.c.annotation_id).label("total"),
            func.count(annotation_rows.c.annotation_id)
            .filter(annotation_rows.c.lifecycle_state != "proposed")
            .label("decided"),
            func.count(annotation_rows.c.annotation_id)
            .filter(accepted_product)
            .label("accepted_products"),
            func.count(annotation_rows.c.annotation_id)
            .filter(
                accepted_product,
                annotation_rows.c.sku_id.is_not(None),
                annotation_rows.c.sku_is_unknown.is_(False),
            )
            .label("known_products"),
            func.count(annotation_rows.c.annotation_id)
            .filter(accepted_product, annotation_rows.c.sku_is_unknown.is_(True))
            .label("unknown_products"),
            func.count(annotation_rows.c.annotation_id)
            .filter(accepted_product, annotation_rows.c.sku_id.is_(None))
            .label("unassigned_products"),
            func.count(annotation_rows.c.annotation_id)
            .filter(
                annotation_rows.c.lifecycle_state != "rejected",
                annotation_rows.c.review_state == "flagged",
            )
            .label("flagged"),
        )
    ).mappings().one()

    return {
        "dataset_version_id": dataset_version_id,
        "images": {
            "total": int(image_counts["total"]),
            "finished": int(image_counts["finished"]),
        },
        "annotations": {
            "total": int(annotation_counts["total"]),
            "decided": int(annotation_counts["decided"]),
        },
        "identity": {
            "accepted_products": int(annotation_counts["accepted_products"]),
            "known_products": int(annotation_counts["known_products"]),
            "unknown_products": int(annotation_counts["unknown_products"]),
            "unassigned_products": int(annotation_counts["unassigned_products"]),
        },
        "qa": {
            "reviewed_images": int(image_counts["reviewed"]),
            "flagged_annotations": int(annotation_counts["flagged"]),
        },
    }


def version_image_rows(dataset_version_id: UUID, frozen: bool) -> Subquery:
    if frozen:
        return (
            select(
                dataset_snapshot_images.c.image_id,
                dataset_snapshot_images.c.status,
                dataset_snapshot_images.c.content_sha256,
                dataset_snapshot_images.c.capture_metadata,
            )
            .where(
                dataset_snapshot_images.c.dataset_version_id == dataset_version_id,
                is_in_release(),
            )
            .subquery()
        )
    return (
        select(
            dataset_version_images.c.image_id,
            images.c.status,
            images.c.content_sha256,
            images.c.capture_metadata,
        )
        .join(images, images.c.id == dataset_version_images.c.image_id)
        .where(dataset_version_images.c.dataset_version_id == dataset_version_id)
        .subquery()
    )


def version_annotation_rows(dataset_version_id: UUID, frozen: bool) -> Subquery:
    if frozen:
        return (
            select(
                dataset_snapshot_annotations.c.annotation_id,
                dataset_snapshot_annotations.c.image_id,
                dataset_snapshot_annotations.c.class_type,
                dataset_snapshot_annotations.c.sku_id,
                dataset_snapshot_annotations.c.lifecycle_state,
                dataset_snapshot_annotations.c.review_state,
                dataset_snapshot_skus.c.is_unknown.label("sku_is_unknown"),
            )
            .select_from(
                dataset_snapshot_annotations.join(
                    dataset_snapshot_images,
                    and_(
                        dataset_snapshot_images.c.dataset_version_id
                        == dataset_snapshot_annotations.c.dataset_version_id,
                        dataset_snapshot_images.c.image_id
                        == dataset_snapshot_annotations.c.image_id,
                    ),
                ).outerjoin(
                    dataset_snapshot_skus,
                    and_(
                        dataset_snapshot_skus.c.dataset_version_id
                        == dataset_snapshot_annotations.c.dataset_version_id,
                        dataset_snapshot_skus.c.sku_id
                        == dataset_snapshot_annotations.c.sku_id,
                    ),
                )
            )
            .where(
                dataset_snapshot_annotations.c.dataset_version_id == dataset_version_id,
                is_in_release(),
            )
            .subquery()
        )
    return (
        select(
            annotation_records.c.id.label("annotation_id"),
            annotation_records.c.image_id,
            annotation_revisions.c.class_type,
            annotation_revisions.c.sku_id,
            annotation_revisions.c.lifecycle_state,
            annotation_revisions.c.review_state,
            skus.c.is_unknown.label("sku_is_unknown"),
        )
        .select_from(
            dataset_version_images.join(
                annotation_records,
                annotation_records.c.image_id == dataset_version_images.c.image_id,
            )
            .join(
                annotation_revisions,
                and_(
                    annotation_revisions.c.annotation_id == annotation_records.c.id,
                    annotation_revisions.c.revision
                    == annotation_records.c.current_revision,
                ),
            )
            .outerjoin(skus, skus.c.id == annotation_revisions.c.sku_id)
        )
        .where(dataset_version_images.c.dataset_version_id == dataset_version_id)
        .subquery()
    )
