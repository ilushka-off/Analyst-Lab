FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e AS libxml2-bookworm
ARG SOURCE_REVISION=working-tree
COPY configs/dependencies/libxml2 /build/recipe
RUN sh /build/recipe/bootstrap.sh bookworm "$SOURCE_REVISION"

FROM postgres:18.7-bookworm@sha256:e742a2668255221388004f3a42b6150a2103f5054ab3a4a93ae9e4f01e551c35
ARG SOURCE_REVISION=working-tree
LABEL org.opencontainers.image.revision=$SOURCE_REVISION
USER root
# Refresh supported vendor security packages before the reviewed native backport.
# A changed libxml2 baseline is still refused by install.sh, never downgraded.
RUN apt-get update \
 && apt-get upgrade -y --no-install-recommends \
 && rm -rf /var/lib/apt/lists/*
COPY --from=libxml2-bookworm /out /opt/analyst-parser
COPY configs/dependencies/libxml2/install.sh /opt/analyst-parser-install.sh
RUN sh /opt/analyst-parser-install.sh /opt/analyst-parser bookworm \
 && rm -rf /opt/analyst-parser /opt/analyst-parser-install.sh
