# Public build-only image, pinned to the linux/amd64 manifest. No application data.
FROM emscripten/emsdk:6.0.10@sha256:d4d9b9a07e28f8795ebca83b4b3bf98febb65f956e1364ac32483eea3d99bd8f AS build
ENV PREFIX=/prefix SOURCE_DATE_EPOCH=0 TZ=UTC LC_ALL=C LANG=C
WORKDIR /src
COPY expat.tar.gz graphviz.tar.gz ./
RUN echo 'b3e3fcbb629e4d357a9cc0af5b146b85959bcf1cefe87e529d2c0a9234be737f  expat.tar.gz' | sha256sum -c - \
 && echo 'beea483ab130f456c1c3905f4f2e40778a9c493c3d73ae8012367d552d71ca84  graphviz.tar.gz' | sha256sum -c -
RUN mkdir expat graphviz \
 && tar -xzf expat.tar.gz --strip-components=1 -C expat \
 && tar -xzf graphviz.tar.gz --strip-components=1 -C graphviz
RUN cd expat && emconfigure ./configure --host=wasm32 --disable-shared --without-xmlwf --without-examples --without-tests --without-docbook \
 --prefix="${PREFIX}" --libdir="${PREFIX}/lib" CFLAGS='-Oz -ffile-prefix-map=/src=.' CXXFLAGS='-Oz -ffile-prefix-map=/src=.' \
 && cd lib && emmake make -j2 all install
RUN cd graphviz && emconfigure ./configure --host=wasm32 --disable-ltdl --prefix="${PREFIX}" --libdir="${PREFIX}/lib" \
 EXPAT_CFLAGS="-I${PREFIX}/include" EXPAT_LIBS="-L${PREFIX}/lib -lexpat" CFLAGS='-Oz -ffile-prefix-map=/src=.' CXXFLAGS='-Oz -ffile-prefix-map=/src=.' \
 && cd lib && emmake make -j2 install \
 && cd ../plugin && emmake make -j2 install
COPY viz.c pre.js ./
RUN mkdir /output \
 && emcc -I"${PREFIX}/include" -I"${PREFIX}/include/graphviz" -L"${PREFIX}/lib" -L"${PREFIX}/lib/graphviz" \
 -lgvplugin_dot_layout -lgvplugin_neato_layout -lgvplugin_core -lgvc -lpathplan -lcgraph -lxdot -lcdt -lexpat \
 -Oz -ffile-prefix-map=/src=. --no-entry -s MODULARIZE=1 -s EXPORT_ES6=1 -s SINGLE_FILE=1 -s ASSERTIONS=0 \
 -s ALLOW_MEMORY_GROWTH=1 -s MAXIMUM_MEMORY=268435456 -s ENVIRONMENT=web -s EXPORT_KEEPALIVE=1 \
 -s EXPORTED_FUNCTIONS="['_malloc','_free','_analyst_expat_version']" \
 -s EXPORTED_RUNTIME_METHODS="['ccall','UTF8ToString','lengthBytesUTF8','stringToUTF8','getValue','FS','PATH']" \
 -s INCOMING_MODULE_JS_API="['wasm']" -s DEFAULT_TO_CXX \
 -o /output/backend.js --pre-js pre.js viz.c
FROM scratch AS export
COPY --from=build /output/ /
