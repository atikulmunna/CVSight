# Optional: the CLIP image model behind Propagate, on the CPU. The image holds no model;
# the service fetches the pinned one into its volume on the first start.
FROM ghcr.io/astral-sh/uv:0.11.14@sha256:1025398289b62de8269e70c45b91ffa37c373f38118d7da036fb8bb8efc85d97 AS uv

# Build the virtual environment here, so uv and its cache never reach the final image.
FROM python:3.13-slim-bookworm@sha256:2325bb286ec344af3e5898cc224b5844e2707ac6e26b1632516fd3edc84a5e26 AS build
COPY --from=uv /uv /usr/local/bin/uv
ENV UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy
COPY runtimes/clip_embedder/requirements.txt ./
RUN uv venv /opt/venv \
    && uv pip install --python /opt/venv/bin/python --torch-backend cpu -r requirements.txt

FROM python:3.13-slim-bookworm@sha256:2325bb286ec344af3e5898cc224b5844e2707ac6e26b1632516fd3edc84a5e26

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
