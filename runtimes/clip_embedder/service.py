from __future__ import annotations

import shutil
import threading
from collections.abc import Mapping
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Annotated, Any

from fastapi import FastAPI, Form, HTTPException, Request, Response, UploadFile, status
from pydantic import ValidationError

from shelfsight_api.model_adapters import ModelAdapter
from shelfsight_api.model_contract import EmbedRequest, request_adapter


def create_app(embedder: ModelAdapter) -> FastAPI:
    """Answer the embed requests that the worker's HttpModelAdapter sends."""
    app = FastAPI(title="CVSight image embedder", docs_url=None, redoc_url=None, openapi_url=None)
    # The model uses every processor core for one crop, so crops go one at a time.
    model_lock = threading.Lock()

    # FastAPI answers 400 when it cannot store an upload. The worker always sends a complete
    # one, so the cause is here, and the worker should try again.
    @app.exception_handler(status.HTTP_400_BAD_REQUEST)
    def upload_not_stored(_request: Request, _error: Exception) -> Response:
        return Response(status_code=status.HTTP_503_SERVICE_UNAVAILABLE)

    @app.get("/v1/health")
    def health() -> dict[str, str]:
        return {"status": "ready"}

    @app.post("/v1/execute")
    def execute(request: Annotated[str, Form()], image: UploadFile) -> Mapping[str, Any]:
        try:
            embed_request = request_adapter.validate_json(request)
        except ValidationError as error:
            raise _refusal("invalid_request") from error
        if not isinstance(embed_request, EmbedRequest):
            raise _refusal("unsupported_operation")
        with TemporaryDirectory() as folder:
            photo = Path(folder) / "photo"
            with photo.open("wb") as file:
                shutil.copyfileobj(image.file, file)
            try:
                with model_lock:
                    return embedder.execute(embed_request, photo)
            except OSError as error:
                # Pillow gives no error number for a damaged photo. One with a number is the
                # server's own problem, such as a full disk, and worth another try.
                if error.errno is not None:
                    raise
                raise _refusal("invalid_image") from error

    return app


def _refusal(code: str) -> HTTPException:
    return HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, detail={"code": code})
