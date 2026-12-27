from __future__ import annotations

import argparse
from pathlib import Path

import uvicorn

from runtimes.clip_embedder.service import create_app
from shelfsight_api.model_adapters import (
    AdapterExecutionError,
    load_clip_image_embedder_adapter,
)
from shelfsight_api.recognition_profile import T005_RECOGNITION_PROFILE

MODEL_REPOSITORY = "openai/clip-vit-base-patch32"
MODEL_FILES = ("config.json", "preprocessor_config.json", "pytorch_model.bin")


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(
        prog="python -m runtimes.clip_embedder",
        description="Serve CLIP image embeddings to the CVSight worker.",
    )
    parser.add_argument(
        "--model-root", type=Path, required=True, help=f"folder with {', '.join(MODEL_FILES)}"
    )
    parser.add_argument(
        "--download",
        action="store_true",
        help="fetch the pinned model from Hugging Face when the folder does not hold it",
    )
    parser.add_argument("--host", default="127.0.0.1", help="address to listen on")
    parser.add_argument("--port", type=int, default=8094)
    args = parser.parse_args(argv)

    # Recognition and propagation use the same pinned model.
    provenance = T005_RECOGNITION_PROFILE.model_provenance
    try:
        embedder = load_clip_image_embedder_adapter(args.model_root, provenance)
    except AdapterExecutionError as error:
        if not args.download or error.code != "model_artifact_missing":
            raise
        _download(args.model_root, provenance.model_version)
        embedder = load_clip_image_embedder_adapter(args.model_root, provenance)
    uvicorn.run(create_app(embedder), host=args.host, port=args.port)


def _download(model_root: Path, revision: str) -> None:
    # Imported here so the service and its tests run without the model's packages.
    from huggingface_hub import snapshot_download

    snapshot_download(
        MODEL_REPOSITORY,
        revision=revision,
        allow_patterns=list(MODEL_FILES),
        local_dir=model_root,
        # Only called when the files are missing or damaged, so none of them is worth keeping.
        force_download=True,
    )


if __name__ == "__main__":
    main()
