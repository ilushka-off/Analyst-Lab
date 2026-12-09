FROM debian:bookworm-slim AS libxml2-bookworm
ARG SOURCE_REVISION=working-tree
COPY configs/dependencies/libxml2 /build/recipe
RUN sh /build/recipe/bootstrap.sh bookworm "$SOURCE_REVISION"

FROM postgres:18.7-bookworm
USER root
COPY --from=libxml2-bookworm /out /opt/analyst-parser
COPY configs/dependencies/libxml2/install.sh /opt/analyst-parser-install.sh
RUN sh /opt/analyst-parser-install.sh /opt/analyst-parser bookworm \
 && rm -rf /opt/analyst-parser /opt/analyst-parser-install.sh
