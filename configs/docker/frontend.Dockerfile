FROM node:24-alpine AS frontend-build
WORKDIR /build
ARG S3_ENDPOINT_INTERNAL=http://minio:9000
ARG API_UPSTREAM=api:3001
ARG ANALYST_BUILD_PROFILE=full
ARG EDGE_PROXY_IP=
# The local dist supplies previous immutable graphs; current source is rebuilt.
COPY frontend frontend
COPY configs/nginx configs/nginx
RUN mkdir -p frontend/image-dist \
 && if [ -d frontend/dist ]; then cp -a frontend/dist/. frontend/image-dist/; fi \
 && node frontend/build.mjs --out frontend/image-dist --profile "$ANALYST_BUILD_PROFILE" \
 && if [ "$ANALYST_BUILD_PROFILE" = public ]; then test -n "$EDGE_PROXY_IP"; fi \
 && node configs/nginx/render.mjs --out /build/nginx --root /srv/analyst/frontend/dist --upstream "$API_UPSTREAM" --host 0.0.0.0 --port 8080 --media-endpoint "$S3_ENDPOINT_INTERNAL" --edge-proxy-ip "$EDGE_PROXY_IP"

FROM nginxinc/nginx-unprivileged:1.28-alpine@sha256:7377697a821c131a924a7105fafbe7414db4e9fcc77a6f08f776f33f141ec3f8
USER root
ARG ANALYST_BUILD_PROFILE=full
ARG SOURCE_REVISION=working-tree
LABEL org.analyst.image.profile=$ANALYST_BUILD_PROFILE org.opencontainers.image.revision=$SOURCE_REVISION
WORKDIR /srv/analyst
COPY --from=frontend-build /build/frontend/image-dist frontend/dist
COPY --from=frontend-build /build/nginx nginx
COPY --from=frontend-build --chown=101:101 /build/nginx/proxy-api.conf.template /srv/analyst/proxy-api.conf.template
COPY --from=frontend-build --chown=101:101 /build/nginx/guest-shell-auth-proxy.conf.template /srv/analyst/guest-shell-auth-proxy.conf.template
COPY backend/tools/runtime_logs.py /srv/analyst/runtime_logs.py
COPY configs/docker/nginx_runner.py /srv/analyst/nginx_runner.py
COPY configs/docker/nginx-entrypoint.sh /srv/analyst/nginx-entrypoint.sh
RUN apk del --no-network nginx-module-geoip nginx-module-image-filter nginx-module-njs nginx-module-xslt curl \
 && apk add --no-cache --upgrade nginx=1.28.3-r12 libcrypto3=3.5.10-r0 libssl3=3.5.10-r0 brotli-libs=1.2.1-r0 python3 \
 && if [ "$ANALYST_BUILD_PROFILE" = public ]; then \
      rm -f /usr/lib/python3.*/lib-dynload/pyexpat*.so /usr/lib/python3.*/lib-dynload/_elementtree*.so /usr/lib/python3.*/lib-dynload/_sqlite3*.so /usr/lib/libexpat.so* /usr/lib/libsqlite3.so*; \
      python3 -c "import importlib.util, pathlib; assert importlib.util.find_spec('pyexpat') is None; assert not list(pathlib.Path('/usr/lib').glob('libexpat*.so*')); assert importlib.util.find_spec('_sqlite3') is None; assert not list(pathlib.Path('/usr/lib').glob('libsqlite3*.so*')); import json,subprocess"; \
    fi \
 && rm /srv/analyst/nginx/proxy-api.conf /srv/analyst/nginx/guest-shell-auth-proxy.conf \
 && ln -s runtime/proxy-api.conf /srv/analyst/nginx/proxy-api.conf \
 && ln -s runtime/guest-shell-auth-proxy.conf /srv/analyst/nginx/guest-shell-auth-proxy.conf \
 && chown -R 101:101 /srv/analyst/nginx
USER 101:101
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 CMD wget -q -O /dev/null http://127.0.0.1:8080/healthz || exit 1
CMD ["/bin/sh", "/srv/analyst/nginx-entrypoint.sh"]
