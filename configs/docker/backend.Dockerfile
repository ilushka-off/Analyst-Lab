FROM debian:trixie-slim AS libxml2-trixie
ARG SOURCE_REVISION=working-tree
COPY configs/dependencies/libxml2 /build/recipe
RUN sh /build/recipe/bootstrap.sh trixie "$SOURCE_REVISION"

FROM ghcr.io/astral-sh/uv:0.13.13 AS uv
FROM python:3.14-slim-trixie
COPY --from=uv /uv /usr/local/bin/uv
WORKDIR /app
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PYTHONPATH=/app/backend API_HOST=0.0.0.0 API_PORT=3001 UV_NO_CACHE=1
COPY .python-version .python-version
COPY backend/pyproject.toml backend/uv.lock ./backend/
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg \
 && rm -rf /var/lib/apt/lists/* \
 && uv sync --project backend --frozen --no-dev --no-install-project \
 && groupadd --gid 10001 analyst \
 && useradd --uid 10001 --gid analyst --no-create-home --shell /usr/sbin/nologin analyst
COPY --from=libxml2-trixie /out /opt/analyst-parser
COPY configs/dependencies/libxml2/install.sh /opt/analyst-parser-install.sh
RUN sh /opt/analyst-parser-install.sh /opt/analyst-parser trixie \
 && rm -rf /opt/analyst-parser /opt/analyst-parser-install.sh
# No Node, previous SQLite backend, frontend source or legacy code in runtime.
COPY backend/app backend/app
COPY backend/data/catalog.json backend/data/catalog.json
COPY backend/data/customer-scenarios.json backend/data/customer-scenarios.json
COPY backend/migrations backend/migrations
COPY backend/tools/serve.py backend/tools/media_services.py backend/tools/local_services.py backend/tools/installation.py backend/tools/seed_demo.py backend/tools/bootstrap_admin.py backend/tools/upgrade_db.py backend/tools/docker_model_bridge.py backend/tools/
COPY configs/docker/ffmpeg-budget.sh /usr/local/bin/analyst-ffmpeg
RUN chmod 755 /usr/local/bin/analyst-ffmpeg
USER 10001:10001
EXPOSE 3001
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=3 CMD /app/backend/.venv/bin/python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:3001/healthz',timeout=2)"
CMD ["uv", "run", "--project", "backend", "--frozen", "--no-sync", "python", "backend/tools/serve.py"]
