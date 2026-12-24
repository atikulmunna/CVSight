from __future__ import annotations

import hashlib
from collections.abc import Iterator
from tempfile import TemporaryFile
from typing import IO, Annotated, Any
from uuid import UUID

from fastapi import APIRouter, Depends, Response, status
from fastapi.responses import StreamingResponse
from sqlalchemy.exc import SQLAlchemyError

from shelfsight_api.api_errors import api_error
from shelfsight_api.config import ConfigurationError, get_media_root
from shelfsight_api.data_model import register_snapshot_artifact
from shelfsight_api.database import get_engine
from shelfsight_api.export_service import (
    ClassMode,
    ExportMediaError,
    ExportType,
    ExportVersionNotFoundError,
    ExportVersionNotFrozenError,
    build_dataset_export,
    build_detection_export,
    write_recognition_export,
)
from shelfsight_api.export_split import SplitRatioError, parse_split_ratios

router = APIRouter(prefix="/api")
DOWNLOAD_CHUNK_BYTES = 1024 * 1024


def temporary_archive() -> Iterator[IO[bytes]]:
    """A file that is deleted once the request ends, also when the download is cancelled."""
    with TemporaryFile() as archive:
        yield archive


@router.get("/dataset-versions/{dataset_version_id}/exports/{export_type}")
def export_dataset_version(
    dataset_version_id: UUID,
    export_type: ExportType,
    archive: Annotated[IO[bytes], Depends(temporary_archive)],
    classes: ClassMode = "product",
    split: str = "70,20,10",
) -> Response:
    """Download an export. Class mode and split ratios apply to the training formats;
    the detection and recognition exports keep their own fixed layout."""
    try:
        options: dict[str, Any] = {}
        file_name = f"shelfsight-{dataset_version_id}-{export_type}.zip"
        with get_engine().begin() as connection:
            if export_type == "detection":
                archive.write(
                    build_detection_export(connection, get_media_root(), dataset_version_id)
                )
            elif export_type == "recognition":
                write_recognition_export(
                    connection, get_media_root(), dataset_version_id, archive
                )
            else:
                ratios = parse_split_ratios(split)
                archive.write(
                    build_dataset_export(
                        connection,
                        get_media_root(),
                        dataset_version_id,
                        export_type,
                        classes,
                        ratios,
                    )
                )
                options = {"classes": classes, "split": ratios.as_dict()}
                file_name = f"shelfsight-{dataset_version_id}-{export_type}-{classes}.zip"
            archive.seek(0)
            digest = hashlib.sha256()
            for chunk in _read_chunks(archive):
                digest.update(chunk)
            archive_sha256 = digest.hexdigest()
            archive_size = archive.tell()
            archive.seek(0)
            register_snapshot_artifact(
                connection,
                dataset_version_id,
                "export",
                f"{dataset_version_id}:{export_type}:{archive_sha256}",
                content_sha256=archive_sha256,
                metadata={"export_type": export_type, **options},
            )
        return StreamingResponse(
            _read_chunks(archive),
            media_type="application/zip",
            headers={
                "Content-Disposition": f'attachment; filename="{file_name}"',
                "Content-Length": str(archive_size),
            },
        )
    except Exception as error:
        _raise_export_error(error)
        raise


def _read_chunks(archive: IO[bytes]) -> Iterator[bytes]:
    while chunk := archive.read(DOWNLOAD_CHUNK_BYTES):
        yield chunk


def _raise_export_error(error: Exception) -> None:
    if isinstance(error, SplitRatioError):
        raise api_error(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "invalid_split",
            str(error),
        ) from error
    if isinstance(error, ExportVersionNotFoundError):
        raise api_error(
            status.HTTP_404_NOT_FOUND,
            "dataset_version_not_found",
            "dataset version does not exist",
        ) from error
    if isinstance(error, ExportVersionNotFrozenError):
        raise api_error(
            status.HTTP_409_CONFLICT,
            "dataset_version_not_frozen",
            "dataset version must be snapshotted before export",
        ) from error
    if isinstance(error, ExportMediaError):
        raise api_error(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "invalid_export_media",
            str(error),
        ) from error
    if isinstance(error, (ConfigurationError, OSError, SQLAlchemyError)):
        raise api_error(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            "export_unavailable",
            "export service is unavailable",
        ) from error
