# arkwarden GHA-like test container.
#
# baked once at image build time, used by `pnpm docker`. all runtime cost
# (apt-get, useradd, sudoers wiring) is paid here so each `docker` invocation
# is a single `docker run` with no in-container setup.
#
# rebuild is content-hash gated by docker.ts (Dockerfile + docker-entrypoint.sh).
# bump anything in this file or the entrypoint and the next `pnpm docker` rebuilds.

# Pinned by digest (the :26.04 tag is for humans, the @sha256 is the authoritative
# pin) so a re-tagged/compromised upstream image can't be substituted. This is the
# local dogfood/test container (not the prod security boundary — see the note below),
# but pinning costs nothing and keeps the build reproducible. Bump both together:
# `docker buildx imagetools inspect public.ecr.aws/docker/library/ubuntu:26.04`. The image is the
# Docker official one, pulled from AWS's mirror of it (same digests) because Docker Hub's
# token service has refused GitHub runners' anonymous pulls mid-release.
FROM public.ecr.aws/docker/library/ubuntu:26.04@sha256:a8417def3fc37c2d8cf513fe69ef871d415a45a27847779fae461c5047710edd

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

# Node and gh are installed from the upstream release tarballs at a pinned version
# and a pinned sha256 per architecture, so no remote script runs as root at build
# time and a re-pointed download fails the build. The hashes were taken from the
# release's published checksum file (nodejs.org SHASUMS256.txt, gh_<v>_checksums.txt).
# Bump a version and its two hashes together; the build stops on any mismatch.

# node 24 + corepack (provides pnpm without a global install). Keep the major in
# step with package.json `engines` and the workflows' setup-node.
ARG NODE_VERSION=24.24.0
ARG NODE_SHA256_AMD64=e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17
ARG NODE_SHA256_ARM64=1d72b6c0f94bed300f455af7a57c373b1b899cf6768c51176b336a200db5de31
RUN case "$(dpkg --print-architecture)" in \
        amd64) NODE_ARCH=x64; NODE_SHA256="${NODE_SHA256_AMD64}" ;; \
        arm64) NODE_ARCH=arm64; NODE_SHA256="${NODE_SHA256_ARM64}" ;; \
        *) echo "unsupported architecture" >&2; exit 1 ;; \
    esac \
    && curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${NODE_ARCH}.tar.xz" -o /tmp/node.tar.xz \
    && echo "${NODE_SHA256}  /tmp/node.tar.xz" | sha256sum -c - \
    && tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 --no-same-owner \
    && rm /tmp/node.tar.xz \
    && node --version | grep -qxF "v${NODE_VERSION}" \
    && corepack enable

# gh cli (matches GHA pre-installed tooling).
ARG GH_VERSION=2.106.1
ARG GH_SHA256_AMD64=1bbab1a7006c882dcfb729ea48dd592958b0a681b38da26692018f941955266d
ARG GH_SHA256_ARM64=b661012cb007e5bb27ddc95946c1a4280d266f93af0c99cae7623b7480b72024
RUN ARCH="$(dpkg --print-architecture)" \
    && case "${ARCH}" in \
        amd64) GH_SHA256="${GH_SHA256_AMD64}" ;; \
        arm64) GH_SHA256="${GH_SHA256_ARM64}" ;; \
        *) echo "unsupported architecture" >&2; exit 1 ;; \
    esac \
    && curl -fsSL "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_${ARCH}.tar.gz" -o /tmp/gh.tar.gz \
    && echo "${GH_SHA256}  /tmp/gh.tar.gz" | sha256sum -c - \
    && tar -xzf /tmp/gh.tar.gz -C /tmp \
    && install -m 0755 "/tmp/gh_${GH_VERSION}_linux_${ARCH}/bin/gh" /usr/local/bin/gh \
    && rm -rf /tmp/gh.tar.gz "/tmp/gh_${GH_VERSION}_linux_${ARCH}" \
    && gh --version | head -1 | grep -qF "${GH_VERSION}"

# Terraform best-practice toolchain — the scanners the Remediator's
# `terraform_scan` / `terraform_validate` tools shell out to. Mirrors what a
# consumer CI would install on the runner; baked in here so local dogfooding
# and tests have terraform/tflint/trivy/checkov on PATH. The tools degrade
# gracefully (reported "skipped") when absent, so this block is only required
# for the local/dogfood path, not for the action to load.
# Versions are pinned and every release asset (terraform, tflint, trivy) is verified
# against a sha256 written below, one per architecture, so a download re-pointed at the
# origin (zip AND a sums file served from the same place) fails the build and no upstream
# install script runs as root at build time. tflint dropped its install script from v0.65.0
# on, so its release zip is fetched and verified directly. To bump terraform or tflint, take
# the new sums from the release (HashiCorp signs SHA256SUMS: check the .sig against the key
# with fingerprint C874 011F 0AB4 0511 0D02 1055 3436 5D94 72D7 468F; tflint publishes
# checksums.txt with a cosign keyless signature, and GitHub shows each asset's digest).
# (This is the local dogfood image only — see the SECURITY BOUNDARY NOTE below —
# but pinning costs nothing and keeps the build reproducible.)
#
# The tool version has to be pinned, not just fetched: trivy's old upstream installer
# defaulted to floating-latest (the exposure behind the March 2026 backdoored-trivy
# window), which is why the build-time assertion below stays. checkov is pinned with `==` for the same reason, and lives in its own venv
# (/opt/checkov): Ubuntu 26.04 ships python3-packaging, which pip cannot replace.
# uv (pinned by image digest below) builds that venv and installs checkov into it:
# faster than pip, and it needs neither python3-venv nor pip in the image. Its
# dependency tree is pinned too, by version and sha256 (docker/checkov-requirements.txt,
# installed with --require-hashes), so a re-pointed or newly published dependency
# fails the build instead of landing in the image. --no-deps installs that file as the
# complete set it is: it overrides checkov's exact asteval pin (see its header).
#
# These pins are HAND-MAINTAINED. Renovate's custom regex manager used to
# bump them in place; Dependabot has no equivalent (its Docker support covers
# `FROM` images, not ARG-shaped version pins), so bumping them is a manual step —
# and a hand-maintained pin rots, as this one already did once. The build-time
# assertion below fails the image when a tool resolves off-pin, so a stale pin
# breaks the build instead of silently installing floating-latest.
# TRIVY_VERSION must stay in step with the `version:` pin the templates ship
# (README.md, docs/i18n/README.<lang>.md, examples/**); update both together.
ARG TF_VERSION=1.17.3
ARG TF_SHA256_AMD64=c020da3e2b9e6ab1484119034bfe4233aa2b1669fc10e2455edded020ccd0510
ARG TF_SHA256_ARM64=f776c79bfd8ab9c2ddef36a2a2c27b8b44f9cd0ab56f7e6ce1e39e5884a985db
ARG TFLINT_VERSION=v0.66.0
ARG TFLINT_SHA256_AMD64=22be11cadc25cd02401e94c0ccc91aa63467debb8485c2a755d98f4c0a9d1e2e
ARG TFLINT_SHA256_ARM64=1105a0a5ddee7cdac7957a3475571a946b839192ea1bc0c722c6c4686001067e
ARG TRIVY_VERSION=v0.76.2
ARG TRIVY_SHA256_AMD64=bc0fc726e017b8927a62b2d3531d7a84ee01769daf5c99ed866dced54089fdbf
ARG TRIVY_SHA256_ARM64=ab9d51f86e6a5fb936f605faff6b593ac51bc378fff4d3e8b9d58358b9c367c3
ARG CHECKOV_VERSION=3.3.22

COPY --from=ghcr.io/astral-sh/uv:0.13.14@sha256:c27ad011934a5ce853963fef628d402706dac38f6621bf9ccdae416e8fb225e8 /uv /usr/local/bin/uv
COPY docker/checkov-requirements.txt /tmp/checkov-requirements.txt

RUN ARCH="$(dpkg --print-architecture)" \
    && case "${ARCH}" in \
        amd64) TF_SHA256="${TF_SHA256_AMD64}"; TFLINT_SHA256="${TFLINT_SHA256_AMD64}" ;; \
        arm64) TF_SHA256="${TF_SHA256_ARM64}"; TFLINT_SHA256="${TFLINT_SHA256_ARM64}" ;; \
        *) echo "unsupported architecture" >&2; exit 1 ;; \
    esac \
    && curl -fsSL "https://releases.hashicorp.com/terraform/${TF_VERSION}/terraform_${TF_VERSION}_linux_${ARCH}.zip" -o /tmp/terraform.zip \
    && echo "${TF_SHA256}  /tmp/terraform.zip" | sha256sum -c - \
    && unzip -q /tmp/terraform.zip -d /usr/local/bin \
    && rm /tmp/terraform.zip \
    && curl -fsSL "https://github.com/terraform-linters/tflint/releases/download/${TFLINT_VERSION}/tflint_linux_${ARCH}.zip" -o /tmp/tflint.zip \
    && echo "${TFLINT_SHA256}  /tmp/tflint.zip" | sha256sum -c - \
    && unzip -q /tmp/tflint.zip -d /usr/local/bin \
    && rm /tmp/tflint.zip \
    && case "${ARCH}" in \
        amd64) TRIVY_ASSET="Linux-64bit"; TRIVY_SHA256="${TRIVY_SHA256_AMD64}" ;; \
        arm64) TRIVY_ASSET="Linux-ARM64"; TRIVY_SHA256="${TRIVY_SHA256_ARM64}" ;; \
        *) echo "unsupported architecture" >&2; exit 1 ;; \
    esac \
    && curl -fsSL "https://github.com/aquasecurity/trivy/releases/download/${TRIVY_VERSION}/trivy_${TRIVY_VERSION#v}_${TRIVY_ASSET}.tar.gz" -o /tmp/trivy.tar.gz \
    && echo "${TRIVY_SHA256}  /tmp/trivy.tar.gz" | sha256sum -c - \
    && tar -xzf /tmp/trivy.tar.gz -C /usr/local/bin trivy \
    && rm /tmp/trivy.tar.gz \
    && UV_PYTHON_DOWNLOADS=never uv venv --quiet --python /usr/bin/python3 /opt/checkov \
    && uv pip install --quiet --no-cache --no-deps --require-hashes --python /opt/checkov/bin/python -r /tmp/checkov-requirements.txt \
    && rm /tmp/checkov-requirements.txt \
    && ln -s /opt/checkov/bin/checkov /usr/local/bin/checkov

# Fail the BUILD if any tool resolved to something other than the pin above. The
# installers fail *open* — an unrecognised version argument silently yields
# latest — so without this the pins could regress to floating again and nothing
# would say so. This is the assertion the previous comment-only "pinning" lacked.
RUN terraform version | head -1 | grep -qF "v${TF_VERSION}" \
    && tflint --version | grep -qF "${TFLINT_VERSION#v}" \
    && trivy --version | head -1 | grep -qF "${TRIVY_VERSION#v}" \
    && checkov --version | tail -1 | grep -qF "${CHECKOV_VERSION}"

# ubuntu ships a default `ubuntu` user at uid 1000 — remove it so we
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
# and `mount` from regaining it (see the notes on the drop in `@arkwarden/sandbox/runner`).
# Do not treat security
# tests that pass in THIS container as proof of the production seal — CI must
# exercise the sudo-unshare configuration.
#
# ACCEPTED (14 Dec 2026, review item L5): the container is for local tests only. It is never
# shipped and never run in CI (CI only builds it, to check the tool pins), so the
# `NOPASSWD: ALL` sudoers entry below and the `--privileged` run in docker.ts stay as they are.
RUN userdel -r ubuntu 2>/dev/null || true \
    && groupadd -g 1000 testuser \
    && useradd -u 1000 -g 1000 -m -s /bin/bash testuser \
    && echo "testuser ALL=(ALL) NOPASSWD: ALL" > /etc/sudoers.d/testuser \
    && chmod 0440 /etc/sudoers.d/testuser

# layout matching the bind mount + named volume targets in docker.ts.
RUN mkdir -p /app/action /app/action/node_modules /tmp/home/.config /tmp/home/.cache \
    && chown -R testuser:testuser /app /tmp/home

# CI=true is critical: the PID-namespace sandbox (`@arkwarden/sandbox/runner`) keys off it. baking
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
