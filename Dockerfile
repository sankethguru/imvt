# syntax=docker/dockerfile:1
#
# IMVT container image.
#
#   docker build -t imvt .                                    # default: includes the SUMO microsimulator
#   docker build --build-arg WITH_SUMO=false -t imvt:slim .   # slim: analytic engine only (much smaller)

ARG WITH_SUMO=true
ARG PYTHON_IMAGE=python:3.12-slim

# ---- build: produce a wheel from the source tree --------------------------------
FROM ${PYTHON_IMAGE} AS build
WORKDIR /src
COPY pyproject.toml README.md LICENSE THIRD_PARTY_NOTICES.md ./
COPY imvt ./imvt
RUN pip wheel --no-cache-dir --no-deps --wheel-dir /wheels .

# ---- base: slim Python shared by both variants -----------------------------------
FROM ${PYTHON_IMAGE} AS base
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

# ---- variant selected by WITH_SUMO -----------------------------------------------
FROM base AS sumo-false

FROM base AS sumo-true
RUN apt-get update \
 && apt-get install -y --no-install-recommends sumo sumo-tools \
 && rm -rf /var/lib/apt/lists/*
ENV SUMO_HOME=/usr/share/sumo

# ---- runtime ---------------------------------------------------------------------
FROM sumo-${WITH_SUMO} AS runtime
ARG WITH_SUMO
ARG IMVT_VERSION=dev

LABEL org.opencontainers.image.title="IMVT" \
      org.opencontainers.image.description="Infrastructure Modeller for Vehicular Traffic" \
      org.opencontainers.image.version="${IMVT_VERSION}" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.authors="Sanketh Reddy and IMVT contributors" \
      org.opencontainers.image.copyright="Copyright (c) 2026 Sanketh Reddy and IMVT contributors" \
      org.opencontainers.image.source="https://github.com/sankethguru/imvt" \
      org.opencontainers.image.url="https://github.com/sankethguru/imvt" \
      org.opencontainers.image.documentation="https://github.com/sankethguru/imvt#readme" \
      io.imvt.sumo="${WITH_SUMO}"

RUN groupadd --system imvt \
 && useradd --system --gid imvt --home-dir /home/imvt --create-home --shell /usr/sbin/nologin imvt

COPY --from=build /src/LICENSE /src/THIRD_PARTY_NOTICES.md /usr/share/doc/imvt/
COPY --from=build /wheels /tmp/wheels
RUN pip install --no-cache-dir --root-user-action=ignore /tmp/wheels/*.whl \
 && rm -rf /tmp/wheels

# Overpass response cache (see IMVT_CACHE_DIR). Mount a volume here to keep it across container rebuilds.
RUN mkdir -p /data/cache && chown -R imvt:imvt /data

ENV IMVT_HOST=0.0.0.0 \
    IMVT_PORT=8080 \
    IMVT_CACHE_DIR=/data/cache

VOLUME ["/data/cache"]

USER imvt
WORKDIR /home/imvt
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8080/api/health', timeout=4)"]

CMD ["imvt", "serve", "--host", "0.0.0.0", "--port", "8080"]
