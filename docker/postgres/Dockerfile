FROM pgvector/pgvector:1.0.0-pg17-bookworm@sha256:0a878d7e36210c23fc5a08d526a399a0c27726ac33e739e3dbfc78f5dea106ba

RUN apt-get update \
    && apt-get upgrade -y --no-install-recommends \
    && rm -f /usr/local/bin/gosu \
    && rm -rf /var/lib/apt/lists/*

USER postgres
