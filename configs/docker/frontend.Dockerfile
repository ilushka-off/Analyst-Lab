FROM node:24-alpine AS frontend-build
WORKDIR /build
ARG S3_ENDPOINT_INTERNAL=http://minio:9000
ARG API_UPSTREAM=api:3001
# The local dist supplies previous immutable graphs; current source is rebuilt.
COPY frontend frontend
COPY configs/nginx configs/nginx
RUN mkdir -p frontend/image-dist \
 && if [ -d frontend/dist ]; then cp -a frontend/dist/. frontend/image-dist/; fi \
 && node frontend/build.mjs --out frontend/image-dist \
 && node configs/nginx/render.mjs --out /build/nginx --root /srv/analyst/frontend/dist --upstream "$API_UPSTREAM" --host 0.0.0.0 --port 8080 --media-endpoint "$S3_ENDPOINT_INTERNAL"

FROM nginxinc/nginx-unprivileged:1.28-alpine
USER root
WORKDIR /srv/analyst
COPY --from=frontend-build /build/frontend/image-dist frontend/dist
COPY --from=frontend-build /build/nginx nginx
COPY configs/nginx/proxy-api.conf /srv/analyst/proxy-api.conf.template
COPY configs/nginx/guest-shell-auth-proxy.conf /srv/analyst/guest-shell-auth-proxy.conf.template
COPY backend/tools/runtime_logs.py /srv/analyst/runtime_logs.py
COPY configs/docker/nginx_runner.py /srv/analyst/nginx_runner.py
COPY configs/docker/nginx-entrypoint.sh /srv/analyst/nginx-entrypoint.sh
RUN apk add --no-cache python3 \
 && rm /srv/analyst/nginx/proxy-api.conf /srv/analyst/nginx/guest-shell-auth-proxy.conf \
 && ln -s runtime/proxy-api.conf /srv/analyst/nginx/proxy-api.conf \
 && ln -s runtime/guest-shell-auth-proxy.conf /srv/analyst/nginx/guest-shell-auth-proxy.conf \
 && chown -R 101:101 /srv/analyst/nginx
USER 101:101
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 CMD wget -q -O /dev/null http://127.0.0.1:8080/healthz || exit 1
CMD ["/bin/sh", "/srv/analyst/nginx-entrypoint.sh"]
