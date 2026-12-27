from __future__ import annotations

import os
from collections.abc import Mapping
from pathlib import Path
from typing import Any

from sqlalchemy import Connection

from shelfsight_api.config import get_media_root
from shelfsight_api.database import get_engine
from shelfsight_api.job_service import JobClaim
from shelfsight_api.model_adapters import (
    HttpModelAdapter,
    ModelAdapter,
    load_clip_image_embedder_adapter,
    load_rfdetr_adapter,
    load_sam3_box_refiner_adapter,
)
from shelfsight_api.model_evaluation import EVALUATION_JOB_TYPE, evaluation_job_definition
from shelfsight_api.model_registry_service import (
    ModelDeploymentNotFoundError,
    get_model_deployment,
)
from shelfsight_api.model_service import (
    ModelService,
    database_embedding_image_resolver,
    database_image_resolver,
    model_job_definitions,
)
from shelfsight_api.prelabel_service import write_detection_proposals
from shelfsight_api.propagation_service import write_propagation_embedding
from shelfsight_api.recognition_profile import T005_RECOGNITION_PROFILE
from shelfsight_api.recognition_service import write_recognition_embedding
from shelfsight_api.worker import JobDefinition, JobExecutionError, JobResultWriter

RFDETR_CHECKPOINT_ENV = "SHELFSIGHT_RFDETR_CHECKPOINT"
RFDETR_VERSION_ENV = "SHELFSIGHT_RFDETR_VERSION"
SAM3_CHECKPOINT_ENV = "SHELFSIGHT_SAM3_CHECKPOINT"
SAM3_VERSION_ENV = "SHELFSIGHT_SAM3_VERSION"
CLIP_MODEL_ROOT_ENV = "SHELFSIGHT_CLIP_MODEL_ROOT"
DETECTOR_RUNTIME_URL_ENV = "SHELFSIGHT_DETECTOR_RUNTIME_URL"
EMBEDDER_RUNTIME_URL_ENV = "SHELFSIGHT_EMBEDDER_RUNTIME_URL"
DETECTOR_ROLE = "known_sku_detector"


def configured_model_job_definitions() -> dict[str, JobDefinition]:
    adapters: dict[str, ModelAdapter] = {}
    operations: list[str] = []
    detector_checkpoint = os.environ.get(RFDETR_CHECKPOINT_ENV, "").strip()
    refiner_checkpoint = os.environ.get(SAM3_CHECKPOINT_ENV, "").strip()
    clip_model_root = os.environ.get(CLIP_MODEL_ROOT_ENV, "").strip()
    detector_runtime_url = os.environ.get(DETECTOR_RUNTIME_URL_ENV, "").strip()
    embedder_runtime_url = os.environ.get(EMBEDDER_RUNTIME_URL_ENV, "").strip()
    if detector_runtime_url and detector_checkpoint:
        raise ValueError(
            f"set {DETECTOR_RUNTIME_URL_ENV} or {RFDETR_CHECKPOINT_ENV}, not both"
        )
    if embedder_runtime_url and clip_model_root:
        raise ValueError(f"set {EMBEDDER_RUNTIME_URL_ENV} or {CLIP_MODEL_ROOT_ENV}, not both")
    # A runtime reached over HTTP holds no model in this process, so it is not counted
    # against the one-GPU-model-per-worker rule.
    configured_models = [
        value
        for value in (detector_checkpoint, refiner_checkpoint, clip_model_root)
        if value
    ]
    if len(configured_models) > 1:
        raise ValueError("GPU models must run in separate worker processes")
    if detector_checkpoint:
        version = _required_version(RFDETR_VERSION_ENV, RFDETR_CHECKPOINT_ENV)
        adapters["known_sku_detector"] = load_rfdetr_adapter(
            Path(detector_checkpoint),
            model_version=version,
        )
        operations.append("detect")
    elif detector_runtime_url:
        adapters[DETECTOR_ROLE] = HttpModelAdapter(detector_runtime_url)
        operations.append("detect")

    if refiner_checkpoint:
        version = _required_version(SAM3_VERSION_ENV, SAM3_CHECKPOINT_ENV)
        adapters["box_refiner"] = load_sam3_box_refiner_adapter(
            Path(refiner_checkpoint),
            model_version=version,
        )
        operations.append("refine")

    embedder: ModelAdapter | None = None
    if clip_model_root:
        embedder = load_clip_image_embedder_adapter(
            Path(clip_model_root),
            T005_RECOGNITION_PROFILE.model_provenance,
        )
    elif embedder_runtime_url:
        embedder = HttpModelAdapter(embedder_runtime_url)
    if embedder is not None:
        adapters["recognition_embedder"] = embedder
        adapters["propagation_embedder"] = embedder
        operations.append("embed")

    # Evaluation calls the model service an owner names on the Models page, so it needs
    # no model of its own and every worker can run it.
    jobs = {EVALUATION_JOB_TYPE: evaluation_job_definition()}
    if not adapters:
        return jobs
    engine = get_engine()
    image_resolver = (
        database_embedding_image_resolver(engine, get_media_root())
        if "embed" in operations
        else database_image_resolver(engine, get_media_root())
    )
    definitions = model_job_definitions(
        ModelService(
            adapters,
            image_resolver,
        ),
        {
            "detect": promoted_detector_only(write_detection_proposals),
            "embed": _write_embedding,
        },
    )
    return {**jobs, **{operation: definitions[operation] for operation in operations}}


def promoted_detector_only(write: JobResultWriter) -> JobResultWriter:
    """Store detector proposals only when they came from the promoted detector.

    The check runs in the transaction that writes the proposals, so a promotion or
    rollback takes effect for every job that finishes after it.
    """

    def guarded(connection: Connection, claim: JobClaim, result: Mapping[str, Any]) -> None:
        provenance = result.get("model_provenance")
        served = provenance.get("artifact_sha256") if isinstance(provenance, Mapping) else None
        try:
            promoted = get_model_deployment(connection, DETECTOR_ROLE)["active"]
        except ModelDeploymentNotFoundError as error:
            raise JobExecutionError(
                "model_not_promoted",
                "no detector is promoted for pre-labeling",
                retryable=False,
            ) from error
        if served != promoted["model_artifact_sha256"]:
            raise JobExecutionError(
                "model_not_promoted",
                "the worker's detector is not the promoted model",
                retryable=False,
            )
        write(connection, claim, result)

    return guarded


def _write_embedding(
    connection: Connection,
    claim: JobClaim,
    result: Mapping[str, Any],
) -> None:
    purpose = claim.payload.get("purpose")
    if purpose == "recognition":
        write_recognition_embedding(connection, claim, result)
        return
    if purpose == "propagation":
        write_propagation_embedding(connection, claim, result)
        return
    raise ValueError("embedding job purpose is unsupported")


def _required_version(version_environment: str, checkpoint_environment: str) -> str:
    version = os.environ.get(version_environment, "").strip()
    if not version:
        raise ValueError(
            f"{version_environment} is required when {checkpoint_environment} is configured"
        )
    return version
