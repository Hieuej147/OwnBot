# ownbot-egress-proxy:6.1b. Built only by apps/egress-proxy/build-image.sh, whose
# staged context holds the two verified tarballs and the wrapper. Nothing is downloaded here: Go
# comes from the verified tarball, Smokescreen's dependencies from its vendor/ tree (GOPROXY=off,
# -mod=vendor). The wrapper's tests run in the build; a failing test fails the build.
ARG BUILD_IMAGE

FROM ${BUILD_IMAGE} AS build
ARG BUILD_IMAGE
ARG TARGETARCH
RUN case "$BUILD_IMAGE" in *@sha256:*) ;; *) echo "BUILD_IMAGE must be pinned by digest" >&2; exit 1 ;; esac
COPY SHA256SUMS go.tar.gz smokescreen.tar.gz /in/
RUN cd /in && sha256sum -c SHA256SUMS \
 && tar -C /usr/local -xzf go.tar.gz \
 && mkdir /src && tar -C /src --strip-components=1 -xzf smokescreen.tar.gz
COPY wrapper/ /src/cmd/ownbot-egress/
ENV PATH=/usr/local/go/bin:$PATH \
    GOFLAGS=-mod=vendor \
    GOPROXY=off \
    GOSUMDB=off \
    GOTOOLCHAIN=local \
    CGO_ENABLED=0 \
    GOOS=linux
WORKDIR /src
RUN go telemetry off \
 && test "$(go env GOARCH)" = "${TARGETARCH:-$(dpkg --print-architecture)}" \
 && go version \
 && go vet ./cmd/ownbot-egress/ \
 && go test -count=1 -v ./cmd/ownbot-egress/ \
 && go build -trimpath -ldflags='-s -w -buildid=' -o /out/egress-proxy ./cmd/ownbot-egress/ \
 && mkdir -p /out/licenses && cp LICENSE.txt /out/licenses/smokescreen-LICENSE.txt && cp /usr/local/go/LICENSE /out/licenses/go-LICENSE

FROM scratch
COPY --from=build /out/egress-proxy /egress-proxy
COPY --from=build /out/licenses/ /licenses/
USER 65534:65534
EXPOSE 4750
ENTRYPOINT ["/egress-proxy"]
