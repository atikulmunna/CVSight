# Optional: the CLIP image model behind Propagate, on the CPU. The image holds no model;
# the service fetches the pinned one into its volume on the first start.
FROM ghcr.io/astral-sh/uv:0.14.0@sha256:63f073253f2826c7776cfd6072c08003422c4ada0ed87c7edc734ad2358f2c7f AS uv

# Build the virtual environment here, so uv and its cache never reach the final image.
FROM python:3.13-slim-bookworm@sha256:e7eb637a371cde6969075753238611dfda78dc9eeea4b5790708ebf4f1addee7 AS build
COPY --from=uv /uv /usr/local/bin/uv
ENV UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy
COPY runtimes/clip_embedder/requirements.txt ./
RUN uv venv /opt/venv \
    && uv pip install --python /opt/venv/bin/python --torch-backend cpu -r requirements.txt

FROM python:3.13-slim-bookworm@sha256:e7eb637a371cde6969075753238611dfda78dc9eeea4b5790708ebf4f1addee7

# The runtime never installs packages, and pip vendors libraries with known fixes.
RUN apt-get update \
    && apt-get upgrade -y --no-install-recommends \
    && rm -rf /var/lib/apt/lists/* \
    && python -m pip uninstall --yes pip

COPY --from=build /opt/venv /opt/venv
# Hugging Face's Xet downloader needs a cache in the home folder, which is not writable here.
ENV PATH=/opt/venv/bin:$PATH \
    PYTHONUNBUFFERED=1 \
    HF_HUB_DISABLE_TELEMETRY=1 \
    HF_HUB_DISABLE_XET=1
WORKDIR /app
COPY LICENSE ./
COPY shelfsight_api shelfsight_api
COPY runtimes runtimes

# A new named volume copies this ownership, so the service can store the model without root.
RUN useradd --system --uid 10001 --home-dir /app cvsight \
    && mkdir /model \
    && chown cvsight /model
USER cvsight

EXPOSE 8094
CMD ["python", "-m", "runtimes.clip_embedder", "--model-root", "/model", "--download", "--host", "0.0.0.0"]
