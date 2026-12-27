FROM oven/bun:1.5.0-debian

ENV DEBIAN_FRONTEND=noninteractive

ARG TARGETARCH
ARG HERDR_APP_VERSION=0.1.21
ARG HERDR_CORE_VERSION=0.1.23
ARG HERDR_KEEPD_VERSION=0.21.0

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    fonts-dejavu-core \
    fonts-noto-cjk \
    fonts-noto-color-emoji \
    git \
    imagemagick \
    iproute2 \
    jq \
    libfontconfig1 \
    libfreetype6 \
    libvulkan1 \
    libwayland-client0 \
    libwayland-cursor0 \
    libwayland-egl1 \
    libx11-6 \
    libxcb1 \
    libxkbcommon-x11-0 \
    libxkbcommon0 \
    mesa-vulkan-drivers \
    openbox \
    openssh-client \
    openssh-server \
    procps \
    python3 \
    scrot \
    sqlite3 \
    sudo \
    vulkan-tools \
    weston \
    x11-utils \
    xdotool \
    xvfb \
    zsh \
    && rm -rf /var/lib/apt/lists/*

# Download upstream Linux binaries matching TARGETARCH (no binary blobs committed in repo)
RUN case "${TARGETARCH}" in \
      arm64) ARCH="aarch64" ;; \
      amd64) ARCH="x86_64" ;; \
      *) echo "Unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
    esac \
    && curl -fsSL "https://releases.herdr.dev/app/${HERDR_APP_VERSION}/herdr-app-linux-${ARCH}.tar.gz" -o /tmp/herdr-app.tar.gz \
    && curl -fsSL "https://releases.herdr.dev/core/${HERDR_CORE_VERSION}/herdr-core-linux-${ARCH}.tar.gz" -o /tmp/herdr-core.tar.gz \
    && curl -fsSL "https://github.com/isac322/herdr-keep/releases/download/v${HERDR_KEEPD_VERSION}/herdr-keepd-linux-${ARCH}.tar.gz" -o /tmp/herdr-keepd.tar.gz \
    && tar -xzf /tmp/herdr-app.tar.gz -C /tmp \
    && install -m 0755 /tmp/herdr-app/herdr-app /usr/local/bin/herdr-app \
    && tar -xzf /tmp/herdr-core.tar.gz -C /tmp \
    && install -m 0755 /tmp/herdr-core /usr/local/bin/herdr-core \
    && ln -sf /usr/local/bin/herdr-core /usr/local/bin/hc \
    && tar -xzf /tmp/herdr-keepd.tar.gz -C /tmp \
    && mkdir -p /usr/local/lib/qa \
    && install -m 0755 /tmp/herdr-keepd /usr/local/lib/qa/herdr-keepd.baked \
    && printf '%s\n' \
      '#!/bin/sh' \
      'if [ -n "${QA_KEEPD_BIN:-}" ] && [ -x "$QA_KEEPD_BIN" ]; then exec "$QA_KEEPD_BIN" "$@"; fi' \
      'if [ -x /repo/server/target/qa-linux/herdr-keepd ]; then exec /repo/server/target/qa-linux/herdr-keepd "$@"; fi' \
      'exec /usr/local/lib/qa/herdr-keepd.baked "$@"' \
      > /usr/local/bin/herdr-keepd \
    && chmod 0755 /usr/local/bin/herdr-keepd \
    && rm -rf /tmp/herdr-* /tmp/LICENSE /tmp/THIRD-PARTY-NOTICES

# Verify binaries execute cleanly inside the container image
RUN ldd /usr/local/bin/herdr-app \
    && /usr/local/bin/herdr-app --version \
    && /usr/local/bin/hc --version \
    && /usr/local/bin/herdr-keepd version --json

# Instrumented mock agent CLIs (codex / claude / omp / omo / agy)
COPY mock-agent.py /usr/local/lib/qa/mock-agent.py
RUN chmod 0755 /usr/local/lib/qa/mock-agent.py \
    && for cmd in codex claude omp omo agy; do \
         ln -sf /usr/local/lib/qa/mock-agent.py "/usr/local/bin/${cmd}"; \
       done

COPY qa-helper.sh /usr/local/bin/qa-helper
RUN chmod 0755 /usr/local/bin/qa-helper

# Create non-root qa user with passwordless SSH keypair for loopback & peer tunnel tests
RUN useradd -m -s /bin/zsh -u 1001 qa \
    && echo 'qa ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/qa \
    && chmod 0440 /etc/sudoers.d/qa \
    && mkdir -p /home/qa/.ssh /run/sshd \
    && ssh-keygen -t ed25519 -N '' -f /home/qa/.ssh/id_ed25519 \
    && cp /home/qa/.ssh/id_ed25519.pub /home/qa/.ssh/authorized_keys \
    && printf "Host *\n  StrictHostKeyChecking no\n  UserKnownHostsFile /dev/null\n  LogLevel ERROR\n" > /home/qa/.ssh/config \
    && printf "export PATH=/usr/local/bin:\$HOME/.local/bin:\$PATH\nPROMPT='%%n@%%m:%%~ %%# '\n" > /home/qa/.zshrc \
    && chown -R qa:qa /home/qa \
    && chmod 700 /home/qa/.ssh \
    && chmod 600 /home/qa/.ssh/id_ed25519 /home/qa/.ssh/authorized_keys /home/qa/.ssh/config

# Preserve PATH for non-interactive SSH commands (peer `herdr-keepd connect` & `hc`)
RUN sed -i 's/#PermitUserEnvironment no/PermitUserEnvironment yes/' /etc/ssh/sshd_config \
    && printf "PATH=/usr/local/bin:/usr/bin:/bin\n" > /home/qa/.ssh/environment \
    && chown qa:qa /home/qa/.ssh/environment

USER qa
WORKDIR /home/qa
ENV SHELL=/bin/zsh
ENV PATH="/usr/local/bin:/usr/bin:/bin"
