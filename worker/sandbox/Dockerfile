# syntax=docker/dockerfile:1
#
# Every version, URL and checksum is a build argument supplied from config/versions.lock.yaml; there are no
# defaults for pins.
#
# NOT YET BUILT: the Docker daemon was unavailable when this file was written. Treat the first build as the
# verification step and record the result in docs/implementation-status.md.

ARG BASE_IMAGE
FROM ${BASE_IMAGE}

SHELL ["/bin/bash", "-Eeuo", "pipefail", "-c"]
ENV DEBIAN_FRONTEND=noninteractive

# Distro packages come from the digest-pinned base image's archive.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl git tmux ripgrep jq xz-utils unzip \
      build-essential clang pkg-config libssl-dev sqlite3 libsqlite3-dev \
      python3 python3-venv poppler-utils \
 && rm -rf /var/lib/apt/lists/*

ARG NODE_VERSION
ARG NODE_SHA256
ARG PNPM_VERSION
RUN : "${NODE_VERSION:?build arg NODE_VERSION is required}" "${NODE_SHA256:?build arg NODE_SHA256 is required}" "${PNPM_VERSION:?build arg PNPM_VERSION is required}" \
 && curl -fsSLo /tmp/node.tar.xz "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" \
 && echo "${NODE_SHA256}  /tmp/node.tar.xz" | sha256sum -c - \
 && tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 --no-same-owner \
 && rm /tmp/node.tar.xz \
 && npm install -g "pnpm@${PNPM_VERSION}" \
 && npm cache clean --force

ARG BUN_VERSION
ARG BUN_SHA256
RUN : "${BUN_VERSION:?build arg BUN_VERSION is required}" "${BUN_SHA256:?build arg BUN_SHA256 is required}" \
 && curl -fsSLo /tmp/bun.zip "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-x64.zip" \
 && echo "${BUN_SHA256}  /tmp/bun.zip" | sha256sum -c - \
 && unzip -q /tmp/bun.zip -d /tmp/bun \
 && install -m 0755 /tmp/bun/bun-linux-x64/bun /usr/local/bin/bun \
 && rm -rf /tmp/bun /tmp/bun.zip

ARG UV_VERSION
ARG UV_SHA256
RUN : "${UV_VERSION:?build arg UV_VERSION is required}" "${UV_SHA256:?build arg UV_SHA256 is required}" \
 && curl -fsSLo /tmp/uv.tar.gz "https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-x86_64-unknown-linux-gnu.tar.gz" \
 && echo "${UV_SHA256}  /tmp/uv.tar.gz" | sha256sum -c - \
 && tar -xzf /tmp/uv.tar.gz -C /usr/local/bin --strip-components=1 --no-same-owner \
 && rm /tmp/uv.tar.gz

# The toolchain is system-wide and read-only; cargo's writable home is set at run time.
ARG RUSTUP_VERSION
ARG RUSTUP_SHA256
ARG RUST_TOOLCHAIN
ENV RUSTUP_HOME=/opt/rustup
RUN : "${RUSTUP_VERSION:?build arg RUSTUP_VERSION is required}" "${RUSTUP_SHA256:?build arg RUSTUP_SHA256 is required}" "${RUST_TOOLCHAIN:?build arg RUST_TOOLCHAIN is required}" \
 && curl -fsSLo /tmp/rustup-init "https://static.rust-lang.org/rustup/archive/${RUSTUP_VERSION}/x86_64-unknown-linux-gnu/rustup-init" \
 && echo "${RUSTUP_SHA256}  /tmp/rustup-init" | sha256sum -c - \
 && chmod 0755 /tmp/rustup-init \
 && CARGO_HOME=/opt/cargo /tmp/rustup-init -y --no-modify-path --profile minimal --default-toolchain "${RUST_TOOLCHAIN}" -c clippy -c rustfmt \
 && rm /tmp/rustup-init \
 && chmod -R a+rX /opt/rustup /opt/cargo
ENV PATH=/opt/cargo/bin:${PATH}

# The release asset name is not fixed by the OpenCode docs, so the resolver supplies the full URL.
ARG OPENCODE_URL
ARG OPENCODE_SHA256
RUN : "${OPENCODE_URL:?build arg OPENCODE_URL is required}" "${OPENCODE_SHA256:?build arg OPENCODE_SHA256 is required}" \
 && curl -fsSLo /tmp/opencode.pkg "${OPENCODE_URL}" \
 && echo "${OPENCODE_SHA256}  /tmp/opencode.pkg" | sha256sum -c - \
 && mkdir /tmp/opencode \
 && case "${OPENCODE_URL}" in \
      *.zip) unzip -q /tmp/opencode.pkg -d /tmp/opencode ;; \
      *.tar.gz|*.tgz) tar -xzf /tmp/opencode.pkg -C /tmp/opencode --no-same-owner ;; \
      *) echo "OPENCODE_URL must end in .zip, .tar.gz or .tgz" >&2; exit 1 ;; \
    esac \
 && binary="$(find /tmp/opencode -type f -name opencode | head -n 1)" \
 && test -n "${binary}" \
 && install -m 0755 "${binary}" /usr/local/bin/opencode \
 && rm -rf /tmp/opencode /tmp/opencode.pkg

# The flags used with Playwright MCP are defined in worker/tools/browser/config.ts and were checked against
# version 0.0.86.
ARG PLAYWRIGHT_MCP_VERSION=""
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
RUN if [ -n "${PLAYWRIGHT_MCP_VERSION}" ]; then \
      npm install -g "@playwright/mcp@${PLAYWRIGHT_MCP_VERSION}" \
   && node /usr/local/lib/node_modules/@playwright/mcp/node_modules/playwright/cli.js install --with-deps chromium \
   && chromium="$(find /opt/ms-playwright -type f -name chrome | head -n 1)" \
   && test -n "${chromium}" \
   && ln -s "${chromium}" /usr/local/bin/lab-chromium \
   && chmod -R a+rX /opt/ms-playwright \
   && npm cache clean --force \
   && rm -rf /var/lib/apt/lists/*; \
    fi

ARG AGENT_UID=10001
ARG AGENT_GID=10001
RUN groupadd --gid "${AGENT_GID}" agent \
 && useradd --uid "${AGENT_UID}" --gid "${AGENT_GID}" --home-dir /home/agent --no-create-home --shell /bin/bash agent \
 && printf '#!/bin/sh\nexec bun "${LAB_TOOL_CLI:-/opt/lab/worker/tools/cli.ts}" "$@"\n' > /usr/local/bin/lab-tool \
 && chmod 0755 /usr/local/bin/lab-tool

COPY --chmod=0755 entrypoint.sh /usr/local/bin/lab-sandbox-entrypoint

USER agent
WORKDIR /home/agent
ENTRYPOINT ["/usr/local/bin/lab-sandbox-entrypoint"]
CMD ["bash", "-l"]
