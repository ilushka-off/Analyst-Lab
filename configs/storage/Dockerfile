# Archived official community sources: keep module versions explicit.
FROM golang:1.26.5-bookworm AS minio-build
ARG MINIO_MODULE_VERSION=v0.0.0-20260212201848-7aac2a2c5b7c
ENV CGO_ENABLED=0 GOBIN=/out
RUN go install -trimpath github.com/minio/minio@${MINIO_MODULE_VERSION}

FROM golang:1.26.5-bookworm AS client-build
ARG MC_MODULE_VERSION=v0.0.0-20251106162529-77f82e18b540
ENV CGO_ENABLED=0 GOBIN=/out
RUN go install -trimpath github.com/minio/mc@${MC_MODULE_VERSION}

FROM debian:bookworm-slim AS common
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --gid 10002 storage \
 && useradd --uid 10002 --gid storage --no-create-home --shell /usr/sbin/nologin storage
ENV HOME=/tmp/storage

FROM common AS minio
COPY --from=minio-build /out/minio /usr/local/bin/minio
COPY --from=minio-build /go/pkg/mod/github.com/minio/minio@*/LICENSE /usr/share/doc/minio/LICENSE
RUN mkdir -p /data && chown 10002:10002 /data
USER 10002:10002
EXPOSE 9000 9001
ENTRYPOINT ["minio"]
CMD ["server", "/data", "--address", ":9000", "--console-address", ":9001", "--quiet"]

FROM common AS client
COPY --from=client-build /out/mc /usr/local/bin/mc
COPY --from=client-build /go/pkg/mod/github.com/minio/mc@*/LICENSE /usr/share/doc/mc/LICENSE
COPY configs/storage/init.sh /opt/analyst/storage-init.sh
USER 10002:10002
ENTRYPOINT ["/bin/sh", "/opt/analyst/storage-init.sh"]
