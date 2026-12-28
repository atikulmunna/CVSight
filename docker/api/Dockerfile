# One image for migrations, the API, and the job worker; compose picks the command.
FROM ghcr.io/astral-sh/uv:0.14.0@sha256:63f073253f2826c7776cfd6072c08003422c4ada0ed87c7edc734ad2358f2c7f AS uv

# Build the virtual environment here, so uv and its cache never reach the final image.
FROM python:3.13-slim-bookworm@sha256:e7eb637a371cde6969075753238611dfda78dc9eeea4b5790708ebf4f1addee7 AS build
COPY --from=uv /uv /usr/local/bin/uv
ENV UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy \
    UV_PROJECT_ENVIRONMENT=/opt/venv
WORKDIR /build
# Dependencies first, so source edits do not reinstall them.
COPY pyproject.toml uv.lock ./
RUN uv sync --locked --no-dev --no-install-project
COPY LICENSE ./
COPY shelfsight_api shelfsight_api
COPY benchmark_tool benchmark_tool
RUN uv sync --locked --no-dev --no-editable

FROM python:3.13-slim-bookworm@sha256:e7eb637a371cde6969075753238611dfda78dc9eeea4b5790708ebf4f1addee7

# The runtime never installs packages, and pip vendors libraries with known fixes.
RUN apt-get update \
    && apt-get upgrade -y --no-install-recommends \
    && rm -rf /var/lib/apt/lists/* \
    && python -m pip uninstall --yes pip

COPY --from=build /opt/venv /opt/venv
ENV PATH=/opt/venv/bin:$PATH \
    PYTHONUNBUFFERED=1
WORKDIR /app
COPY alembic.ini ./
COPY migrations migrations

# A new named volume copies this ownership, so the API can write media without root.
RUN useradd --system --uid 10001 --home-dir /app cvsight \
    && mkdir /data \
    && chown cvsight /data
USER cvsight

ENV SHELFSIGHT_API_HOST=0.0.0.0 \
    SHELFSIGHT_MEDIA_ROOT=/data/media \
    SHELFSIGHT_IMPORT_ROOT=/data/import
EXPOSE 8000
CMD ["python", "-m", "shelfsight_api"]
