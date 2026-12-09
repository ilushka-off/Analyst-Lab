FROM debian:trixie-slim AS libxml2-trixie
ARG SOURCE_REVISION=working-tree
COPY configs/dependencies/libxml2 /build/recipe
RUN sh /build/recipe/bootstrap.sh trixie "$SOURCE_REVISION"

FROM clamav/clamav-debian:1.5.5
USER root
COPY --from=libxml2-trixie /out /opt/analyst-parser
COPY configs/dependencies/libxml2/install.sh /opt/analyst-parser-install.sh
RUN sh /opt/analyst-parser-install.sh /opt/analyst-parser trixie \
 && rm -rf /opt/analyst-parser /opt/analyst-parser-install.sh
