# Adapted from Rakazo (infra/sandboxes/computer/Dockerfile), Apache-2.0. Modified by OwnBot contributors.
# Bot computer image. Build with apps/agent-computer/build-image.sh.
ARG NODE_IMAGE
ARG BUILD_IMAGE
ARG BROWSER=chromium

FROM ${NODE_IMAGE} AS node-runtime

FROM ${BUILD_IMAGE} AS guard
ARG NODE_IMAGE
ARG BUILD_IMAGE
RUN for image in "$NODE_IMAGE" "$BUILD_IMAGE"; do \
      printf '%s\n' "$image" | grep -Eq '@sha256:[0-9a-f]{64}$' || exit 1; \
    done
COPY apps/agent-computer/guard/ownbot_guard.c /src/ownbot_guard.c
COPY apps/agent-computer/guard/ownbot_jail.c /src/ownbot_jail.c
RUN mkdir -p /out && gcc -O2 -fPIC -shared -Wall -Wextra -Werror \
      -fstack-protector-strong -D_FORTIFY_SOURCE=2 -Wl,-z,relro,-z,now \
      -DNODE_GYP_MODULE_NAME=ownbot_guard -I/usr/local/include/node \
      -o /out/ownbot_guard.node /src/ownbot_guard.c \
    && gcc -O2 -static -Wall -Wextra -Werror -fstack-protector-strong -D_FORTIFY_SOURCE=2 \
      -o /out/ownbot-jail /src/ownbot_jail.c

FROM debian:bookworm-slim@sha256:3783cc01769c7b2b1b83a5c5ad96c815348e28ed7da68e2e3687004faa906251 AS debian-base
COPY apps/agent-computer/desktop/apt-security.sh /tmp/apt-security.sh
RUN bash /tmp/apt-security.sh && rm /tmp/apt-security.sh

FROM debian-base AS capture-builder
RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential libx11-dev libxdamage-dev libxext-dev libxfixes-dev libxtst-dev libpng-dev \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /build
COPY apps/agent-computer/desktop/xcapture.c apps/agent-computer/desktop/teach-desktop.c ./
RUN cc -O3 -fPIC -shared -Wall -Wextra -Werror -o libownbot-xcapture.so xcapture.c \
      -lX11 -lXext -lXdamage -lXfixes -lXtst -lpng \
    && cc -O2 -Wall -Wextra -Werror -o ownbot-teach-desktop teach-desktop.c -lX11 -lXtst

FROM debian-base AS browser-keyring
ARG BROWSER
COPY apps/agent-computer/desktop/browser-keyring.sh /tmp/browser-keyring.sh
RUN bash /tmp/browser-keyring.sh "$BROWSER"

FROM debian-base
ARG BROWSER
COPY --from=browser-keyring /browser.gpg /usr/share/keyrings/ownbot-browser.gpg
COPY apps/agent-computer/desktop/install-agent-browser.sh apps/agent-computer/desktop/install-browser.sh /tmp/
RUN export DEBIAN_FRONTEND=noninteractive \
    && apt-get update && apt-get install -y --no-install-recommends \
      xvfb xauth x11vnc fluxbox xdotool wmctrl x11-utils x11-xserver-utils \
      novnc websockify dbus-x11 xdg-desktop-portal xdg-desktop-portal-gtk xdg-utils xclip xsel imagemagick \
      libxdamage1 libxfixes3 libxtst6 libpng16-16 libgcc-s1 libstdc++6 \
      curl git jq openssh-client unzip ripgrep fd-find file sqlite3 tmux poppler-utils pandoc \
      python3 python3-pip python3-venv python3-dev python3-openpyxl build-essential pkg-config procps bash ca-certificates libnss-wrapper locales tzdata \
      fonts-liberation fonts-dejavu-core fonts-noto-cjk fonts-noto-color-emoji \
      fonts-crosextra-carlito fonts-crosextra-caladea \
      libreoffice-writer libreoffice-calc libreoffice-impress libreoffice-gtk3 \
      tesseract-ocr tesseract-ocr-vie mousepad ffmpeg \
    && bash /tmp/install-browser.sh "$BROWSER" \
    && sh /tmp/install-agent-browser.sh /usr/local/bin \
    && rm -f /tmp/install-agent-browser.sh /tmp/install-browser.sh \
    && rm -rf /var/lib/apt/lists/* \
    && ln -s /usr/bin/fdfind /usr/local/bin/fd \
    && ln -s /usr/bin/python3 /usr/local/bin/python \
    && ln -s "$(dpkg -L libnss-wrapper | grep '/libnss_wrapper.so$')" /usr/local/lib/libnss_wrapper.so \
    && sed -i 's/^# zh_CN.UTF-8 UTF-8/zh_CN.UTF-8 UTF-8/' /etc/locale.gen && locale-gen \
    && groupadd --gid 1000 ownbot \
    && useradd --uid 1000 --gid 1000 --home-dir /workspace --no-create-home --shell /opt/ownbot/shell-shims/bash ownbot \
    && groupadd --gid 1001 ownbot-desktop \
    && useradd --uid 1001 --gid 1001 --home-dir /var/lib/ownbot-desktop/home --no-create-home --shell /bin/bash ownbot-desktop \
    && printf '%s\n' '#!/bin/sh' 'exec xsetroot -solid "#111113" "$@"' > /usr/bin/fbsetbg \
    && chmod 755 /usr/bin/fbsetbg

# uv and gh as in Rakazo's computer: upstream binaries pinned by version and sha256 (see apps/supervisor/NOTICE).
ARG TARGETARCH
ARG UV_VERSION=0.12.19
RUN set -eux; \
  arch="${TARGETARCH:-$(dpkg --print-architecture)}"; case "$arch" in \
    amd64) uv_arch=x86_64; uv_sha256=23bf5552d220e0842b65c862097b2ebaeba0064b74eda5e565e77fd25969d8c8 ;; \
    arm64) uv_arch=aarch64; uv_sha256=0804e9b164c64b6914182d5920c08551958a095986f10a3731056df701126436 ;; \
    *) echo "unsupported architecture: $arch" >&2; exit 1 ;; \
  esac; \
  archive="$(mktemp)"; \
  curl -fsSL "https://releases.astral.sh/github/uv/releases/download/${UV_VERSION}/uv-${uv_arch}-unknown-linux-gnu.tar.gz" -o "$archive"; \
  echo "$uv_sha256  $archive" | sha256sum -c -; \
  tar -xzf "$archive" -C /usr/local/bin --strip-components=1 "uv-${uv_arch}-unknown-linux-gnu/uv" "uv-${uv_arch}-unknown-linux-gnu/uvx"; \
  rm -f "$archive"; \
  uv --version
# Bookworm has no gh package; pin the upstream binary and verify sha256, same as uv.
ARG GH_VERSION=2.100.0
RUN set -eux; \
  arch="${TARGETARCH:-$(dpkg --print-architecture)}"; case "$arch" in \
    amd64) gh_arch=amd64; gh_sha256=e4d4bb4498e8d007abe545b6568926793ace1b6447da598294a610018cb164be ;; \
    arm64) gh_arch=arm64; gh_sha256=ea4e7a581a32ccad6cc7923cb1576ac5859ba4b9a16ab22eb8f8a96e78e2e961 ;; \
    *) echo "unsupported architecture: $arch" >&2; exit 1 ;; \
  esac; \
  archive="$(mktemp)"; \
  curl -fsSL "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_${gh_arch}.tar.gz" -o "$archive"; \
  echo "$gh_sha256  $archive" | sha256sum -c -; \
  tar -xzf "$archive" -C /usr/local/bin --strip-components=2 "gh_${GH_VERSION}_linux_${gh_arch}/bin/gh"; \
  rm -f "$archive"; \
  gh --version
COPY apps/agent-computer/python-packages.txt /tmp/python-packages.txt
RUN /usr/bin/python3 -I -m pip install --disable-pip-version-check --no-cache-dir \
      --require-hashes --only-binary=:all: --target=/usr/local/lib/python3.11/dist-packages \
      -r /tmp/python-packages.txt && rm /tmp/python-packages.txt

COPY --from=node-runtime /usr/local/bin/node /usr/local/bin/node
COPY --from=node-runtime /usr/local/lib/node_modules/npm/ /usr/local/lib/node_modules/npm/
COPY --from=node-runtime /usr/local/lib/node_modules/corepack/ /usr/local/lib/node_modules/corepack/
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
 && ln -s ../lib/node_modules/corepack/dist/corepack.js /usr/local/bin/corepack
COPY apps/agent-computer/desktop/libreoffice-policy.xcd /etc/libreoffice/registry/ownbot-policy.xcd
COPY --from=capture-builder /build/libownbot-xcapture.so /usr/local/lib/libownbot-xcapture.so
COPY --from=capture-builder /build/ownbot-teach-desktop /usr/local/bin/ownbot-teach-desktop
COPY apps/agent-computer/desktop/ownbot-browser apps/agent-computer/desktop/ownbot-focus-or-launch apps/agent-computer/desktop/ownbot-page-browser /usr/local/bin/
COPY apps/agent-computer/desktop/start.sh /usr/local/bin/ownbot-desktop
COPY apps/agent-computer/desktop/desktop-ready.py /usr/local/bin/ownbot-desktop-ready
COPY apps/agent-computer/desktop/control.py /usr/local/bin/ownbot-computer-control
COPY apps/agent-computer/desktop/open-live-browser.py /usr/local/lib/ownbot/open-live-browser.py
COPY apps/agent-computer/desktop/page_secrets.py /usr/local/lib/ownbot/page_secrets.py
COPY apps/agent-computer/desktop/ownbot-browser.desktop /usr/share/applications/ownbot-browser.desktop
COPY apps/agent-computer/desktop/mimeapps.list /etc/xdg/mimeapps.list
COPY apps/agent-computer/desktop/browser-policy.json /etc/chromium/policies/managed/ownbot-browser.json
COPY apps/agent-computer/desktop/browser-policy.json /etc/brave/policies/managed/ownbot-browser.json
COPY apps/agent-computer/desktop/browser-policy.json /etc/opt/chrome/policies/managed/ownbot-browser.json
COPY apps/agent-computer/desktop/fluxbox.init /etc/ownbot/fluxbox/init
COPY apps/agent-computer/desktop/fluxbox.apps /etc/ownbot/fluxbox/apps
COPY packages/contracts/src/desktop-apps.json /opt/ownbot/packages/contracts/src/desktop-apps.json
COPY apps/agent-computer/desktop/open-app.py /usr/local/bin/ownbot-open-app
RUN chmod 0755 /usr/local/bin/ownbot-open-app \
 && /usr/local/bin/ownbot-open-app --menu > /etc/ownbot/fluxbox/menu
COPY apps/agent-computer/desktop/fluxbox.keys /etc/ownbot/fluxbox/keys
COPY apps/agent-computer/desktop/embed.html apps/agent-computer/desktop/clipboard-bridge.js apps/agent-computer/desktop/mobile-keyboard.js /usr/share/novnc/
COPY apps/supervisor/NOTICE apps/supervisor/scripts/LICENSE.rakazo /usr/share/doc/ownbot/

# Code, the guard, the jail and zod are root-owned (the rootfs is read-only at run time).
COPY --from=guard --chown=root:root /out/ownbot_guard.node /opt/ownbot/guard/ownbot_guard.node
COPY --from=guard --chown=root:root /out/ownbot-jail /opt/ownbot/bin/ownbot-jail
COPY --chown=root:root --chmod=0555 apps/agent-computer/jailed-shell /opt/ownbot/bin/jailed-bash
RUN ln -s jailed-bash /opt/ownbot/bin/jailed-sh \
 && mkdir -p /opt/ownbot/shell-shims \
 && ln -s ../bin/jailed-bash /opt/ownbot/shell-shims/bash \
 && ln -s ../bin/jailed-sh /opt/ownbot/shell-shims/sh
COPY --chown=root:root packages/contracts/src/ /opt/ownbot/packages/contracts/src/
COPY --chown=root:root apps/agent-computer/src/ /opt/ownbot/apps/agent-computer/src/
COPY --chown=root:root apps/agent-computer/package.json /opt/ownbot/apps/agent-computer/package.json
COPY --chown=root:root node_modules/ /opt/ownbot/node_modules/
COPY --chown=root:root apps/agent-computer/agent-catalog.json /opt/ownbot/agent-catalog.json
RUN chmod 0755 /usr/local/bin/ownbot-* /usr/local/lib/ownbot/open-live-browser.py /usr/local/lib/libownbot-xcapture.so \
 && ln -sf /bin/false /usr/bin/xdg-open \
 && chmod 0644 /usr/local/lib/ownbot/page_secrets.py /etc/ownbot/fluxbox/* \
      /etc/chromium/policies/managed/ownbot-browser.json /etc/brave/policies/managed/ownbot-browser.json /etc/opt/chrome/policies/managed/ownbot-browser.json \
      /usr/share/applications/ownbot-browser.desktop /etc/xdg/mimeapps.list /usr/share/novnc/embed.html \
      /usr/share/novnc/clipboard-bridge.js /usr/share/novnc/mobile-keyboard.js \
      /usr/share/doc/ownbot/NOTICE /usr/share/doc/ownbot/LICENSE.rakazo \
 && chmod -R a-w,a+rX /opt/ownbot \
 && chmod 0755 /opt/ownbot/bin/ownbot-jail \
 && mkdir -p /workspace && chown 1000:1000 /workspace && chmod 0750 /workspace \
 && install -d -m 0755 /team/bots && install -d -m 1777 /team/shared \
 && install -d -m 0700 -o 1001 -g 1001 /var/lib/ownbot-desktop /var/lib/ownbot-desktop/home /var/lib/ownbot-desktop/chromium \
 && mkdir -p /opt/ownbot/desktop-run \
 && mkdir -p /opt/ownbot/provider-home /opt/ownbot/provider-runtime /opt/ownbot/team-login \
 && chown 1000:1000 /opt/ownbot/provider-home && chmod 0700 /opt/ownbot/provider-home \
 && rm -f /usr/bin/apt /usr/bin/apt-get
USER 1000:1000
WORKDIR /workspace
# Image helpers use system executables and skip Python and Node user module search paths.
# Bot commands get their own explicit environment from the API.
ENV NODE_ENV=production SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt LANG=C.UTF-8 \
    PATH=/usr/local/bin:/usr/bin:/bin PYTHONNOUSERSITE=1 NODE_OPTIONS=--no-global-search-paths
# Check that model discovery can load from the image without running a provider CLI.
RUN --network=none node --disable-warning=ExperimentalWarning --input-type=module -e 'await import("/opt/ownbot/apps/agent-computer/src/list-models.ts")'
EXPOSE 4100
CMD ["/usr/local/bin/node", "--disable-warning=ExperimentalWarning", "/opt/ownbot/apps/agent-computer/src/main.ts"]
