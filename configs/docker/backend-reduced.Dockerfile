# Reduced training API: no media executables or native libxml2 runtime.
# Full/media deployments keep configs/docker/backend.Dockerfile.
FROM ghcr.io/astral-sh/uv:0.13.13@sha256:b22461f453ec935bce4a4c3f81f6a0b108868936a28d19ba268187a561bb27af AS uv
FROM python:3.14.11-slim-trixie@sha256:38252129834048ebaf378a26f982717f92dc6328708291e8638eb3d9c5940e58 AS reduced
ARG SOURCE_REVISION=working-tree
LABEL org.opencontainers.image.revision=$SOURCE_REVISION org.analyst.image.capabilities=training
COPY --from=uv /uv /usr/local/bin/uv
WORKDIR /app
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PYTHONPATH=/app/backend API_HOST=0.0.0.0 API_PORT=3001 UV_NO_CACHE=1 \
    ANALYST_REDUCED_IMAGE=1 MEDIA_ENABLED=0 REGISTRATION_ENABLED=0
COPY .python-version .python-version
COPY backend/pyproject.toml backend/uv.lock ./backend/
RUN uv sync --project backend --frozen --no-dev --no-install-project \
 && groupadd --gid 10001 analyst \
 && useradd --uid 10001 --gid analyst --no-create-home --shell /usr/sbin/nologin analyst \
 && ! command -v ffmpeg \
 && ! command -v ffprobe \
 && if dpkg-query -W -f='${Status}' libxml2 2>/dev/null | grep -q 'install ok installed'; then echo 'Reduced image unexpectedly contains libxml2' >&2; exit 1; fi
COPY backend/app backend/app
COPY backend/data/catalog.json backend/data/catalog.json
COPY backend/data/customer-scenarios.json backend/data/customer-scenarios.json
COPY backend/migrations backend/migrations
COPY backend/tools/serve.py backend/tools/media_services.py backend/tools/local_services.py backend/tools/installation.py backend/tools/seed_demo.py backend/tools/bootstrap_admin.py backend/tools/upgrade_db.py backend/tools/docker_model_bridge.py backend/tools/
USER 10001:10001
EXPOSE 3001
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=3 CMD /app/backend/.venv/bin/python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:3001/healthz',timeout=2)"
CMD ["uv", "run", "--project", "backend", "--frozen", "--no-sync", "python", "backend/tools/serve.py"]

# Public-only profile intentionally excludes server XLSX/XML parsing until the
# outstanding upstream Expat issues have a reviewed fix. The reduced target
# retains private pilot XLSX; target selection is enforced by the operator CLI.
FROM reduced AS public
USER root
ENV ANALYST_PUBLIC_IMAGE=1 PROTOCOL_BUFFERS_PYTHON_IMPLEMENTATION=python
# Public runtime is immutable: no package installation or server SQLite path.
# liblastlog2 makes SQLite a Debian essential-package dependency; retain package
# metadata and exclude inactive native bytes instead of forcing an APT break.
RUN /usr/local/bin/python -m pip uninstall -y pip \
 && rm -rf /usr/local/lib/python3.14/ensurepip \
 && rm -f /usr/local/bin/uv \
 && ! command -v uv \
 && rm -f /usr/local/bin/pip /usr/local/bin/pip3 /usr/local/bin/pip3.14 \
 && find /usr/local/lib/python3.14/lib-dynload -maxdepth 1 \
       \( -name 'pyexpat*.so' -o -name '_elementtree*.so' -o -name '_sqlite3*.so' \) -delete \
 && if dpkg-query -W -f='${Status}' libexpat1 2>/dev/null | grep -q 'install ok installed'; then apt-get purge -y libexpat1; fi \
 && find /usr/lib /usr/local/lib /app/backend/.venv \( -type f -o -type l \) \( -name 'libsqlite3*.so*' -o -name 'libsqlite3*.a' \) -delete \
 && rm -rf /var/lib/apt/lists/* \
 && test -z "$(find /usr/lib /usr/local/lib /app/backend/.venv -type f \( -name 'libexpat*.so*' -o -name 'libexpat*.a' -o -name 'pyexpat*.so' -o -name 'libxml2*.so*' -o -name 'libxml2*.a' -o -name 'libsqlite3*.so*' -o -name 'libsqlite3*.a' \) -print -quit)" \
 && /app/backend/.venv/bin/python -c "import importlib.util; assert all(importlib.util.find_spec(name) is None for name in ['pyexpat', '_elementtree', '_sqlite3', 'pip', 'ensurepip'])" \
 && /usr/local/bin/python -c "import importlib.util; assert all(importlib.util.find_spec(name) is None for name in ['pip', 'ensurepip'])"
# C++ protobuf is an optional backend. The public target keeps the supported
# Python implementation and removes all compiled protobuf and APT C++ consumers.
# APT is Essential in this Debian snapshot: retain its honest package metadata;
# remove only guarded package-owned native tooling bytes, never force a purge.
COPY configs/dependencies/public-runtime/native_cpp.py /usr/local/lib/analyst-public-runtime/native_cpp.py
COPY configs/dependencies/public-api/verify.py /usr/local/lib/analyst-public-runtime/verify_api.py
RUN ANALYST_PUBLIC_NATIVE_STRIP=1 /app/backend/.venv/bin/python /usr/local/lib/analyst-public-runtime/verify_api.py --strip
USER 10001:10001
CMD ["/app/backend/.venv/bin/python", "backend/tools/serve.py"]
