# Public-only PostgreSQL: keep the full/private recipe and its features separate.
FROM postgres:18.7-bookworm@sha256:e742a2668255221388004f3a42b6150a2103f5054ab3a4a93ae9e4f01e551c35 AS upstream-tools

FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e AS postgres-build
ARG SOURCE_REVISION=working-tree
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
 && apt-get install -y --no-install-recommends gcc make bison flex perl pkg-config ca-certificates python3 binutils libssl-dev zlib1g-dev liblz4-dev libzstd-dev \
 && rm -rf /var/lib/apt/lists/*
COPY configs/dependencies/postgres-public /build/recipe
RUN python3 /build/recipe/bootstrap.py build --source-revision "$SOURCE_REVISION"

FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e AS runtime-files
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update \
 && apt-get upgrade -y --no-install-recommends \
 && apt-get install -y --no-install-recommends ca-certificates locales libssl3 zlib1g liblz4-1 libzstd1 tzdata \
 && localedef -i en_US -f UTF-8 en_US.UTF-8 \
 && locale -a | grep -Fx en_US.utf8 \
 && locale -a | grep -Fx C.utf8 \
 && groupadd --system --gid 999 postgres \
 && useradd --system --uid 999 --gid postgres --home-dir /var/lib/postgresql --no-create-home --shell /bin/bash postgres \
 && install -d -o postgres -g postgres -m 2775 /var/run/postgresql \
 && install -d -o postgres -g postgres -m 1777 /var/lib/postgresql \
 && install -d -m 755 /docker-entrypoint-initdb.d \
 && rm -rf /var/lib/apt/lists/*
COPY --from=postgres-build /out/rootfs/ /
COPY --from=upstream-tools /usr/local/bin/docker-entrypoint.sh /usr/local/bin/gosu /usr/local/bin/
RUN printf '%s\n' /usr/lib/postgresql/18/lib > /etc/ld.so.conf.d/analyst-postgres.conf \
 && ldconfig

# The shared audit works on a virtual root; no Python or compiler enters final.
FROM postgres-build AS public-finalize
ARG SOURCE_REVISION=working-tree
COPY --from=runtime-files / /target/
COPY configs/dependencies/public-runtime/native_cpp.py /build/native_cpp.py
RUN python3 /build/native_cpp.py --root /target --strip > /target/usr/share/analyst-postgres-public/native-cpp.json \
 && ldconfig -r /target \
 && python3 /build/recipe/bootstrap.py finalize --root /target --source-revision "$SOURCE_REVISION"

FROM scratch AS public
ARG SOURCE_REVISION=working-tree
LABEL org.opencontainers.image.revision=$SOURCE_REVISION org.analyst.image.profile=public org.analyst.postgres.features=metadata-c-runtime
COPY --from=public-finalize /target/ /
ENV PATH=/usr/lib/postgresql/18/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin PG_MAJOR=18 PG_VERSION=18.7 \
    PGDATA=/var/lib/postgresql/18/docker LANG=en_US.utf8 ANALYST_PUBLIC_POSTGRES=1
VOLUME /var/lib/postgresql
STOPSIGNAL SIGINT
EXPOSE 5432
ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["postgres"]
