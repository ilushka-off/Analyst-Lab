ARG BACKEND_BASE
ARG FRONTEND_BASE
ARG MINIO_BASE
ARG STORAGE_CLIENT_BASE
ARG GRAFANA_BASE

FROM ${BACKEND_BASE} AS backend
USER root
# Keep audited OS/dependency layers reusable for code-only backend releases.
RUN rm -rf /app/backend/app
COPY backend/app /app/backend/app
COPY configs/stage/entrypoint.py /opt/analyst/stage-entrypoint.py
COPY configs/stage/model_bridge.py /opt/analyst/stage-model-bridge.py
ENTRYPOINT ["/app/backend/.venv/bin/python", "/opt/analyst/stage-entrypoint.py"]
CMD ["api"]

FROM ${FRONTEND_BASE} AS frontend
USER root
# Stage security patch: remove unused ABI-pinned modules before upgrading nginx.
# Runtime nginx -T confirms no load_module directive in either ingress role.
RUN apk del --no-network nginx-module-geoip nginx-module-image-filter nginx-module-njs nginx-module-xslt \
 && apk add --no-cache --upgrade nginx=1.28.3-r12 libcrypto3=3.5.10-r0 libssl3=3.5.10-r0 brotli-libs=1.2.1-r0
COPY configs/stage/entrypoint.py /opt/analyst/stage-entrypoint.py
ENTRYPOINT ["python3", "/opt/analyst/stage-entrypoint.py"]
CMD ["frontend"]

FROM postgres:18.7-bookworm AS postgres
RUN apt-get update && apt-get install -y --no-install-recommends python3 \
 && rm -rf /var/lib/apt/lists/*
COPY configs/stage/entrypoint.py /opt/analyst/stage-entrypoint.py
ENTRYPOINT ["python3", "/opt/analyst/stage-entrypoint.py"]
CMD ["postgres"]

FROM redis:8.12.1-alpine AS redis
USER root
RUN apk add --no-cache python3
COPY configs/stage/entrypoint.py /opt/analyst/stage-entrypoint.py
COPY configs/redis/entrypoint.sh /opt/analyst/redis-entrypoint.sh
ENTRYPOINT ["python3", "/opt/analyst/stage-entrypoint.py"]
CMD ["redis"]

FROM ${MINIO_BASE} AS minio
USER root
RUN apt-get update && apt-get install -y --no-install-recommends python3 \
 && rm -rf /var/lib/apt/lists/*
COPY configs/stage/entrypoint.py /opt/analyst/stage-entrypoint.py
ENTRYPOINT ["python3", "/opt/analyst/stage-entrypoint.py"]
CMD ["minio"]

FROM ${STORAGE_CLIENT_BASE} AS storage-init
USER root
RUN apt-get update && apt-get install -y --no-install-recommends python3 \
 && rm -rf /var/lib/apt/lists/*
COPY configs/stage/entrypoint.py /opt/analyst/stage-entrypoint.py
ENTRYPOINT ["python3", "/opt/analyst/stage-entrypoint.py"]
CMD ["storage-init"]

FROM ${GRAFANA_BASE} AS grafana
USER root
RUN if command -v apk >/dev/null; then apk add --no-cache python3; \
 else apt-get update && apt-get install -y --no-install-recommends python3 && rm -rf /var/lib/apt/lists/*; fi
COPY configs/stage/entrypoint.py /opt/analyst/stage-entrypoint.py
ENTRYPOINT ["python3", "/opt/analyst/stage-entrypoint.py"]
CMD ["grafana"]
