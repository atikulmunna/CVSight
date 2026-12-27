from __future__ import annotations

import errno
import hashlib
import io
import json
import sys
import threading
import time
from collections.abc import Sequence
from concurrent.futures import ThreadPoolExecutor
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


def _truncated_photo() -> bytes:
    buffer = io.BytesIO()
    Image.effect_noise((40, 30), 50).save(buffer, "PNG")
    return buffer.getvalue()[:300]


TRUNCATED_PHOTO = _truncated_photo()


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
        (None, TRUNCATED_PHOTO, "invalid_image"),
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


def test_a_problem_of_the_server_is_not_blamed_on_the_photo() -> None:
    def predictor(image_path: Path, request: EmbedRequest) -> Sequence[float]:
        raise OSError(errno.ENOSPC, "No space left on device")

    client = TestClient(
        create_app(ClipImageEmbedderAdapter(predictor, PROVENANCE)), raise_server_exceptions=False
    )
    full_disk = client.post(
        "/v1/execute",
        data={"request": json.dumps(embed_request())},
        files={"image": ("image", b"photo")},
    )
    unstored_upload = client.post(
        "/v1/execute",
        content=b"cut off",
        headers={"Content-Type": "multipart/form-data; boundary=part"},
    )

    # The worker tries again after a 5xx answer, and never after a 4xx.
    assert (full_disk.status_code, unstored_upload.status_code) == (500, 503)


def test_the_model_takes_one_crop_at_a_time(tmp_path: Path) -> None:
    running = threading.Semaphore(1)

    def predictor(image_path: Path, request: EmbedRequest) -> Sequence[float]:
        assert running.acquire(blocking=False), "two crops at once"
        time.sleep(0.05)
        running.release()
        return [1.0]

    client = TestClient(create_app(ClipImageEmbedderAdapter(predictor, PROVENANCE)))

    def send(_: int) -> Any:
        return client.post(
            "/v1/execute",
            data={"request": json.dumps(embed_request())},
            files={"image": ("image", b"photo")},
        ).status_code

    with ThreadPoolExecutor(4) as pool:
        assert list(pool.map(send, range(4))) == [200] * 4


@pytest.fixture
def model_packages(monkeypatch: pytest.MonkeyPatch) -> SimpleNamespace:
    """PyTorch, Transformers and Hugging Face without a GPU, a model or a network."""
    calls = SimpleNamespace(devices=[], downloads=[], served=[], weights=b"pinned weights")

    class Model:
        def to(self, device: str) -> Model:
            calls.devices.append(device)
            return self

        def eval(self) -> None:
            pass

    def snapshot_download(repository: str, **options: Any) -> None:
        calls.downloads.append({"repository": repository, **options})
        for name in options["allow_patterns"]:
            (options["local_dir"] / name).write_bytes(calls.weights)

    def loads(loaded: Any) -> SimpleNamespace:
        return SimpleNamespace(from_pretrained=lambda root, local_files_only: loaded)

    packages = {
        "torch": SimpleNamespace(cuda=SimpleNamespace(is_available=lambda: False)),
        "transformers": SimpleNamespace(
            CLIPImageProcessor=loads(None), CLIPVisionModelWithProjection=loads(Model())
        ),
        "huggingface_hub": SimpleNamespace(snapshot_download=snapshot_download),
    }
    for name, module in packages.items():
        monkeypatch.setitem(sys.modules, name, module)
    pinned = PROVENANCE.model_copy(
        update={"artifact_sha256": hashlib.sha256(b"pinned weights").hexdigest()}
    )
    monkeypatch.setattr(
        runtime_main, "T005_RECOGNITION_PROFILE", SimpleNamespace(model_provenance=pinned)
    )
    monkeypatch.setattr(
        "uvicorn.run", lambda app, host, port: calls.served.append((host, port))
    )
    return calls


def test_the_service_runs_without_a_gpu_and_downloads_the_model_once(
    model_packages: SimpleNamespace, tmp_path: Path
) -> None:
    with pytest.raises(AdapterExecutionError, match="unavailable"):
        runtime_main.main(["--model-root", str(tmp_path)])
    assert model_packages.downloads == []

    for _ in range(2):
        runtime_main.main(["--model-root", str(tmp_path), "--download"])

    assert model_packages.served == [("127.0.0.1", 8094)] * 2
    assert model_packages.devices == ["cpu", "cpu"]
    [download] = model_packages.downloads
    assert download["repository"] == "openai/clip-vit-base-patch32"
    assert download["revision"] == PROVENANCE.model_version


def test_damaged_weights_are_downloaded_again_and_never_served(
    model_packages: SimpleNamespace, tmp_path: Path
) -> None:
    for name in runtime_main.MODEL_FILES:
        (tmp_path / name).write_bytes(b"damaged")

    runtime_main.main(["--model-root", str(tmp_path), "--download"])
    assert (len(model_packages.downloads), len(model_packages.served)) == (1, 1)
    assert model_packages.downloads[0]["force_download"] is True

    (tmp_path / "pytorch_model.bin").write_bytes(b"damaged")
    model_packages.weights = b"other weights"
    with pytest.raises(AdapterExecutionError, match="does not match"):
        runtime_main.main(["--model-root", str(tmp_path), "--download"])
    assert len(model_packages.served) == 1
