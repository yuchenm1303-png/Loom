FROM node:22-bookworm-slim AS web
ARG LOOM_BUILD_SHA=unknown
ARG LOOM_BUILD_SOURCE_TIME=0
ENV LOOM_BUILD_SHA=${LOOM_BUILD_SHA} \
    LOOM_BUILD_SOURCE_TIME=${LOOM_BUILD_SOURCE_TIME}
WORKDIR /src/desktop-react
COPY desktop-react/package.json desktop-react/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY desktop-react ./
# Only the shared renderer: the Electron part hashes the repository with git, which is not here.
RUN npm run build:renderer && node scripts/verify-web-portal-bundle.mjs

# The production host builds only this stage and mounts the bundle that GitHub built.
FROM python:3.12-slim AS gateway
ARG LOOM_BUILD_SHA=unknown
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    LOOM_WEB_STATIC_DIR=/srv/loom-web/static \
    LOOM_BUILD_SHA=${LOOM_BUILD_SHA}

LABEL org.opencontainers.image.revision=${LOOM_BUILD_SHA}

WORKDIR /srv/loom-web
COPY services/loom_web_gateway/requirements.txt ./requirements.txt
RUN pip install --no-cache-dir -r requirements.txt
COPY services/loom_web_gateway/app.py ./gateway.py
COPY services/loom_web_gateway/mobile_release.py ./mobile_release.py

RUN useradd --system --uid 10001 --home /nonexistent --shell /usr/sbin/nologin loomweb \
    && chown -R loomweb:loomweb /srv/loom-web
USER loomweb
EXPOSE 8790
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8790/api/healthz', timeout=3).read()" || exit 1
CMD ["uvicorn", "gateway:app", "--host", "0.0.0.0", "--port", "8790", "--ws-max-size", "67108864", "--proxy-headers", "--forwarded-allow-ips=*"]

# Default target, for local use: the gateway with its own bundle.
FROM gateway
COPY --from=web --chown=loomweb:loomweb /src/desktop-react/dist ./static
