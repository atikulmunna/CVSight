from __future__ import annotations

import io
import sys
from collections.abc import Mapping, Sequence
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from runtimes.clip_embedder import __main__ as runtime_main
from runtimes.clip_embedder.service import create_app
from shelfsight_api.model_adapters import (
    AdapterExecutionError,
    ClipImageEmbedderAdapter,
    HttpModelAdapter,
)
from shelfsight_api.model_contract import EmbedRequest, EmbedResponse, parse_model_request
from shelfsight_api.model_service import ModelService, ResolvedModelImage
from shelfsight_api.recognition_profile import T005_RECOGNITION_PROFILE

PROVENANCE = T005_RECOGNITION_PROFILE.model_provenance


class CornerColor:
    """Stands in for CLIP: points along one axis per color channel at the crop's corner."""

    def __init__(self) -> None:
        self.paths: list[Path] = []

    def __call__(self, image_path: Path, request: EmbedRequest) -> Sequence[float]:
        self.paths.append(image_path)
        with Image.open(image_path) as image:
            pixel = image.convert("RGB").getpixel((int(request.crop.x), int(request.crop.y)))
        assert isinstance(pixel, tuple)
        return [channel / 255 for channel in pixel]


class ForwardingOpener:
    """Hands the worker's HTTP request to the service without a network."""

    def __init__(self, client: TestClient) -> None:
        self._client = client

    def __call__(self, request: Any, timeout: float) -> Any:
        response = self._client.post(
            "/v1/execute", content=request.data, headers=dict(request.header_items())
        )
        assert response.status_code == 200, response.text
        return io.BytesIO(response.content)


def embed_request(**change: Any) -> dict[str, Any]:
    return {
        "request_id": "request-embed",
        "operation": "embed",
        "image": {"image_id": str(uuid4()), "sha256": "a" * 64, "width": 40, "height": 30},
        "model_role": "propagation_embedder",
        "crop": {"type": "axis_aligned_box", "x": 20, "y": 0, "width": 20, "height": 30},
        "purpose": "propagation",
        **change,
    }


def photo(path: Path) -> Path:
    """Red on the left half, blue on the right half."""
    image = Image.new("RGB", (40, 30), (255, 0, 0))
    image.paste((0, 0, 255), (20, 0, 40, 30))
    image.save(path, "PNG")
    return path


def test_the_worker_gets_an_embedding_of_the_crop_over_http(tmp_path: Path) -> None:
    predictor = CornerColor()
    client = TestClient(create_app(ClipImageEmbedderAdapter(predictor, PROVENANCE)))
    path = photo(tmp_path / "photo.png")
    service = ModelService(
        {
            "propagation_embedder": HttpModelAdapter(
                "http://embedder:8094", opener=ForwardingOpener(client)
            )
        },
        lambda image: ResolvedModelImage(path, image.sha256, image.width, image.height),
    )

    response = service.execute(embed_request())

    assert isinstance(response, EmbedResponse)
    assert response.model_provenance == PROVENANCE
    assert response.embedding.values == [0, 0, 1]
    # The service keeps no photo.
    assert [received.exists() for received in predictor.paths] == [False]


@pytest.mark.parametrize(
    ("request_json", "image", "code"),
    [
        ("not json", b"", "invalid_request"),
        ('{"operation": "embed"}', b"", "invalid_request"),
        (None, b"not a photo", "invalid_image"),
        ("detect", b"", "unsupported_operation"),
    ],
)
def test_the_service_refuses_what_it_cannot_embed(
    request_json: str | None, image: bytes, code: str
) -> None:
    client = TestClient(create_app(ClipImageEmbedderAdapter(CornerColor(), PROVENANCE)))
    request = parse_model_request(embed_request())
    if request_json == "detect":
        value = embed_request(operation="detect", model_role="known_sku_detector")
        del value["crop"], value["purpose"]
        request, request_json = parse_model_request(value), None

    response = client.post(
        "/v1/execute",
        data={"request": request_json or request.model_dump_json()},
        files={"image": ("image", image)},
    )

    # A 4xx answer tells the worker that trying again does not help.
    assert response.status_code == 422
    assert response.json()["detail"]["code"] == code


def test_the_pinned_model_is_fetched_once_and_only_on_request(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    downloads: list[Mapping[str, Any]] = []

    def snapshot_download(repository: str, **options: Any) -> None:
        downloads.append({"repository": repository, **options})
        for name in options["allow_patterns"]:
            (options["local_dir"] / name).write_bytes(b"not the pinned weights")

    monkeypatch.setitem(
        sys.modules, "huggingface_hub", SimpleNamespace(snapshot_download=snapshot_download)
    )
    root = tmp_path / "model"
    root.mkdir()

    with pytest.raises(AdapterExecutionError, match="unavailable"):
        runtime_main.main(["--model-root", str(root)])
    assert downloads == []

    for _ in range(2):
        # Weights that differ from the pinned checksum never serve.
        with pytest.raises(AdapterExecutionError, match="does not match"):
            runtime_main.main(["--model-root", str(root), "--download"])
    assert len(downloads) == 1
    assert downloads[0]["repository"] == "openai/clip-vit-base-patch32"
    assert downloads[0]["revision"] == PROVENANCE.model_version
