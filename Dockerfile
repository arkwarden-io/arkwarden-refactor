# arkwarden GHA-like test container.
#
# baked once at image build time, used by `pnpm docker`. all runtime cost
# (apt-get, useradd, sudoers wiring) is paid here so each `docker` invocation
# is a single `docker run` with no in-container setup.
#
# rebuild is content-hash gated by docker.ts (Dockerfile + docker-entrypoint.sh).
# bump anything in this file or the entrypoint and the next `pnpm docker` rebuilds.

# Pinned by digest (the :24.04 tag is for humans, the @sha256 is the authoritative
# pin) so a re-tagged/compromised upstream image can't be substituted. This is the
# local dogfood/test container (not the prod security boundary — see the note below),
# but pinning costs nothing and keeps the build reproducible. Bump both together:
# `docker buildx imagetools inspect ubuntu:24.04` (or the Docker Hub tags API).
FROM ubuntu:26.04@sha256:d66b366dac61b575bee2aef07e9c26e8070096fbe84a3d4d3eb0da069b5d76db

ENV DEBIAN_FRONTEND=noninteractive

# core toolset matching what GHA `ubuntu-24.04` runners ship: gh, jq, git,
# python3, ssh client, plus the compression + build-essential surface that
# `pnpm install` / `node-gyp` / agent shell calls regularly need. keeps
# test-time invocations of these tools honest (no "works on the runner,
# breaks in the local container").
RUN apt-get update -qq \
    && apt-get install -qq -y --no-install-recommends \
        build-essential \
        ca-certificates \
        curl \
        file \
        git \
        gnupg \
        jq \
        openssh-client \
        python3 \
        sudo \
        unzip \
        wget \
        xz-utils \
    && rm -rf /var/lib/apt/lists/*

# node 24 from nodesource + corepack (provides pnpm without a global install).
RUN curl -fsSL https://deb.nodesource.com/setup_24.x | bash - \
    && apt-get install -y nodejs \
    && rm -rf /var/lib/apt/lists/* \
    && corepack enable

# gh cli (matches GHA pre-installed tooling).
RUN mkdir -p /etc/apt/keyrings \
    && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
        | gpg --dearmor -o /etc/apt/keyrings/githubcli-archive-keyring.gpg \
    && chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
        > /etc/apt/sources.list.d/github-cli.list \
    && apt-get update -qq \
    && apt-get install -qq -y gh \
    && rm -rf /var/lib/apt/lists/*

# Terraform best-practice toolchain — the scanners the Remediator's
# `terraform_scan` / `terraform_validate` tools shell out to. Mirrors what a
# consumer CI would install on the runner; baked in here so local dogfooding
# and tests have terraform/tflint/trivy/checkov on PATH. The tools degrade
# gracefully (reported "skipped") when absent, so this block is only required
# for the local/dogfood path, not for the action to load.
# Versions are pinned and the terraform and tflint zips are checksum-verified
# against the release's published SHA256SUMS / checksums.txt. trivy is installed
# via its upstream script fetched at a RELEASE TAG (not master/main) so a
# compromise of the upstream default branch can't inject code that runs as root
# at build time. tflint dropped its install script from v0.65.0 on, so its
# release zip is fetched and verified directly.
# (This is the local dogfood image only — see the SECURITY BOUNDARY NOTE below —
# but pinning costs nothing and keeps the build reproducible.)
#
# PINNING THE SCRIPT IS NOT PINNING THE TOOL. trivy's upstream installer defaults
# to floating-latest and takes the tag as a trailing POSITIONAL argument. Without
# it, this RUN installs whatever shipped today —
# exactly the exposure that made the March 2026 backdoored-trivy window dangerous.
# checkov is pinned with `==` for the same reason, and lives in its own venv
# (/opt/checkov): Ubuntu 26.04 ships python3-packaging, which pip cannot replace.
#
# These four pins are HAND-MAINTAINED. Renovate's custom regex manager used to
# bump them in place; Dependabot has no equivalent (its Docker support covers
# `FROM` images, not ARG-shaped version pins), so bumping them is a manual step —
# and a hand-maintained pin rots, as this one already did once. The build-time
# assertion below fails the image when a tool resolves off-pin, so a stale pin
# breaks the build instead of silently installing floating-latest.
# TRIVY_VERSION must stay in step with the `version:` pin the templates ship
# (README.md, docs/i18n/README.<lang>.md, examples/**); update both together.
ARG TF_VERSION=1.17.3
ARG TFLINT_VERSION=v0.66.0
ARG TRIVY_VERSION=v0.76.2
ARG CHECKOV_VERSION=3.3.22

RUN ARCH="$(dpkg --print-architecture)" \
    && curl -fsSL "https://releases.hashicorp.com/terraform/${TF_VERSION}/terraform_${TF_VERSION}_linux_${ARCH}.zip" -o "/tmp/terraform_${TF_VERSION}_linux_${ARCH}.zip" \
    && curl -fsSL "https://releases.hashicorp.com/terraform/${TF_VERSION}/terraform_${TF_VERSION}_SHA256SUMS" -o /tmp/terraform.sums \
    && (cd /tmp && grep "terraform_${TF_VERSION}_linux_${ARCH}.zip" terraform.sums | sha256sum -c -) \
    && unzip -q "/tmp/terraform_${TF_VERSION}_linux_${ARCH}.zip" -d /usr/local/bin \
    && rm "/tmp/terraform_${TF_VERSION}_linux_${ARCH}.zip" /tmp/terraform.sums \
    && curl -fsSL "https://github.com/terraform-linters/tflint/releases/download/${TFLINT_VERSION}/tflint_linux_${ARCH}.zip" -o "/tmp/tflint_linux_${ARCH}.zip" \
    && curl -fsSL "https://github.com/terraform-linters/tflint/releases/download/${TFLINT_VERSION}/checksums.txt" -o /tmp/tflint.sums \
    && (cd /tmp && grep " tflint_linux_${ARCH}.zip\$" tflint.sums | sha256sum -c -) \
    && unzip -q "/tmp/tflint_linux_${ARCH}.zip" -d /usr/local/bin \
    && rm "/tmp/tflint_linux_${ARCH}.zip" /tmp/tflint.sums \
    && curl -fsSL "https://raw.githubusercontent.com/aquasecurity/trivy/${TRIVY_VERSION}/contrib/install.sh" | sh -s -- -b /usr/local/bin "${TRIVY_VERSION}" \
    && apt-get update -qq \
    && apt-get install -qq -y --no-install-recommends python3-venv \
    && python3 -m venv /opt/checkov \
    && /opt/checkov/bin/pip install --no-cache-dir "checkov==${CHECKOV_VERSION}" \
    && ln -s /opt/checkov/bin/checkov /usr/local/bin/checkov \
    && rm -rf /var/lib/apt/lists/*

# Fail the BUILD if any tool resolved to something other than the pin above. The
# installers fail *open* — an unrecognised version argument silently yields
# latest — so without this the pins could regress to floating again and nothing
# would say so. This is the assertion the previous comment-only "pinning" lacked.
RUN terraform version | head -1 | grep -qF "v${TF_VERSION}" \
    && tflint --version | grep -qF "${TFLINT_VERSION#v}" \
    && trivy --version | head -1 | grep -qF "${TRIVY_VERSION#v}" \
    && checkov --version | tail -1 | grep -qF "${CHECKOV_VERSION}"

# ubuntu:24.04 ships a default `ubuntu` user at uid 1000 — remove it so we
# can place `testuser` at 1000 (the typical macOS dev uid). the entrypoint
# remaps to the host uid/gid at runtime if they differ.
#
# SECURITY BOUNDARY NOTE: this image is the LOCAL dogfood/test harness only
# (built + run by `docker.ts` / `pnpm docker`). It is NOT the production
# security boundary. `testuser` gets passwordless `NOPASSWD: ALL` sudo here so
# the test harness can exercise the FS/PID sandbox under `--privileged`; that
# unprivileged-unshare path is deliberately weaker than production. In a real
# GitHub Actions run the agent sandbox uses the `sudo-unshare` path, whose
# `setpriv --no-new-privs` drop seals CAP_SYS_ADMIN and keeps setuid `sudo`, `su`
# and `mount` from regaining it (see the notes on the drop in src/mcp/shell.ts).
# Do not treat security
# tests that pass in THIS container as proof of the production seal — CI must
# exercise the sudo-unshare configuration.
RUN userdel -r ubuntu 2>/dev/null || true \
    && groupadd -g 1000 testuser \
    && useradd -u 1000 -g 1000 -m -s /bin/bash testuser \
    && echo "testuser ALL=(ALL) NOPASSWD: ALL" > /etc/sudoers.d/testuser \
    && chmod 0440 /etc/sudoers.d/testuser

# layout matching the bind mount + named volume targets in docker.ts.
RUN mkdir -p /app/action /app/action/node_modules /tmp/home/.config /tmp/home/.cache \
    && chown -R testuser:testuser /app /tmp/home

# CI=true is critical: `shell.ts` PID-namespace sandbox keys off it. baking
# it ensures security tests can't pass vacuously because someone forgot the
# flag.
ENV HOME=/tmp/home \
    TMPDIR=/tmp \
    CI=true \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0

COPY docker-entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

WORKDIR /app/action
ENTRYPOINT ["/entrypoint.sh"]
