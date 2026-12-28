from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Any
from uuid import UUID, uuid4

from sqlalchemy import Engine

from shelfsight_api.config import ConfigurationError
from shelfsight_api.image_ingest import get_image_record
from shelfsight_api.model_adapters import HttpModelAdapter
from shelfsight_api.model_contract import EmbedResponse
from shelfsight_api.model_service import (
    ModelService,
    ModelServiceError,
    database_image_resolver,
)
from shelfsight_api.recognition_profile import T005_RECOGNITION_PROFILE
from shelfsight_api.recognition_service import queue_missing_gallery_embeddings, rank_gallery

SUGGESTION_COUNT = 5
# Someone is waiting with the picker open, so a slow model counts as unavailable.
MODEL_TIMEOUT_SECONDS = 5.0


class BoxOutsideImageError(ValueError):
    """Raised when a box to suggest SKUs for is not inside its photo."""


@dataclass(frozen=True)
class SuggestionBox:
    x: float
    y: float
    width: float
    height: float


@dataclass(frozen=True)
class SkuSuggestions:
    candidates: list[dict[str, Any]]
    # Reference photos that could not be compared, because they have no embedding yet.
    references_waiting: int


def suggest_skus(
    engine: Engine,
    media_root: Path,
    runtime_url: str,
    image_id: UUID,
    box: SuggestionBox,
) -> SkuSuggestions:
    """The SKUs whose reference photos look most like a box, which need not be saved yet.

    The box is embedded while its picker waits, because an embedding job only takes
    accepted boxes, and naming a box is what accepts it.
    """
    vector = _embed_box(engine, media_root, runtime_url, image_id, box)
    with engine.begin() as connection:
        references_waiting = queue_missing_gallery_embeddings(connection)
        candidates = rank_gallery(
            connection, vector, SUGGESTION_COUNT, T005_RECOGNITION_PROFILE
        )
    return SkuSuggestions(candidates, references_waiting)


def _embed_box(
    engine: Engine,
    media_root: Path,
    runtime_url: str,
    image_id: UUID,
    box: SuggestionBox,
) -> list[float]:
    image = get_image_record(engine, image_id)
    width, height = int(image["canonical_width"]), int(image["canonical_height"])
    if box.x + box.width > width or box.y + box.height > height:
        raise BoxOutsideImageError("the box is outside its photo")
    try:
        adapter = HttpModelAdapter(runtime_url, timeout_seconds=MODEL_TIMEOUT_SECONDS)
    except ValueError as error:
        raise ConfigurationError(str(error)) from error
    service = ModelService(
        {"recognition_embedder": adapter}, database_image_resolver(engine, media_root)
    )
    response = service.execute(
        {
            "request_id": f"suggest:{uuid4()}",
            "operation": "embed",
            "image": {
                "image_id": str(image_id),
                "sha256": image["content_sha256"],
                "width": width,
                "height": height,
            },
            "model_role": "recognition_embedder",
            "crop": {
                "type": "axis_aligned_box",
                "x": box.x,
                "y": box.y,
                "width": box.width,
                "height": box.height,
            },
            "purpose": "recognition",
            "configuration": {"normalize": True},
        }
    )
    # Vectors of two models cannot be compared, so another model gives no suggestions.
    if (
        not isinstance(response, EmbedResponse)
        or response.model_provenance != T005_RECOGNITION_PROFILE.model_provenance
    ):
        raise ModelServiceError(
            "embedding_profile_mismatch",
            "the image model is not the one the references were embedded with",
            retryable=False,
        )
    return [float(value) for value in response.embedding.values]
