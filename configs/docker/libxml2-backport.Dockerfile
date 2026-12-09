ARG DEBIAN_SUITE=trixie
FROM debian:${DEBIAN_SUITE}-slim AS build
ARG DEBIAN_SUITE
ARG SOURCE_REVISION=working-tree
COPY configs/dependencies/libxml2 /build/recipe
RUN sh /build/recipe/bootstrap.sh "$DEBIAN_SUITE" "$SOURCE_REVISION"

FROM scratch AS artifact
COPY --from=build /out/ /
