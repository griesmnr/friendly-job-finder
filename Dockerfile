# Dev container for the job-application tracker/manager project.
#
# A few technical notes on choices made below:
#
#   1. CA certificates are installed and activated (update-ca-certificates)
#      BEFORE any step that talks to the network over HTTPS (go
#      build/install, npm, curl) -- otherwise `go install` (and anything
#      else doing TLS) fails with "tls: failed to verify certificate".
#   2. `go install github.com/git-bug/git-bug@v0.10.1` would in fact work
#      standalone at this tag: go.mod has no `replace` directives, and the
#      web UI ships as committed, pre-generated Go source
#      (webui/packed_assets.go, produced by vfsgen) rather than an embedded
#      `dist/` directory that has to be built at compile time --
#      v0.10.1's Makefile `install` target is just `go generate; go install`,
#      with no webui/pnpm/Vite step (that lives in a separate `pack-webui`
#      target that `install` never calls). We still clone and `make install`
#      below instead -- a stylistic preference, not because `go install` is
#      broken at this tag. If this Dockerfile ever tracks a newer git-bug
#      tag where the webui build IS back on the `install` path, re-check
#      this comment.
#   3. Ubuntu 24.04's `apt install nodejs` gives Node 18, which is too old for
#      current pnpm. Fix: install Node 22 from the NodeSource repository
#      instead of the Ubuntu package. (This project's own toolchain needs
#      Node 22 + pnpm regardless of git-bug -- see CLAUDE.md's pnpm
#      workspaces monorepo layout -- so both stay in this image even though
#      git-bug's build no longer exercises them.)
#
# Note: git-bug v0.10.1's go.mod pins `go 1.24.0` (toolchain go1.24.2), newer
# than the Ubuntu 24.04 apt package (golang-go, currently 1.22.x). Go's
# GOTOOLCHAIN=auto default (set explicitly below) handles this transparently
# -- `make install` will download the required toolchain on first use. That
# download needs working CA certs (reason ca-certificates is installed
# first) and network access, and can add a few minutes to the first
# `docker compose build`. This is normal, not a hang.
#
# Claude Code ships in this image so Claude can run as project manager from
# inside a reproducible container rather than a hand-built one. Installed
# before the verification RUN below, so that RUN's `claude --version` check
# (alongside node/pnpm/go/git-bug/rtk) catches a broken npm registry fetch
# for the (occasionally-updated) Claude Code package instead of letting it
# fail silently later.

FROM ubuntu:24.04

# Use bash with pipefail for every RUN below. Without this, Ubuntu's default
# /bin/sh (dash) does not support pipefail, so `curl ... | sh` style
# installers that fail mid-pipe (e.g. RTK's installer) exit 0 and leave a
# broken image with no error -- and CLAUDE.md mandates `rtk` for every
# command, so a silently-missing rtk breaks everything downstream with no
# clue why.
SHELL ["/bin/bash", "-o", "pipefail", "-c"]

ENV DEBIAN_FRONTEND=noninteractive
ENV GOTOOLCHAIN=auto

# Nicole's local timezone, not the base image's UTC default. tzdata ships
# in Ubuntu 24.04 already; this just points /etc/localtime at it instead of
# leaving it on UTC.
ENV TZ=America/Los_Angeles
RUN ln -snf "/usr/share/zoneinfo/${TZ}" /etc/localtime \
    && echo "${TZ}" > /etc/timezone

# Pin what we build/install from moving targets, so a rebuild next month
# doesn't silently pick up a different git-bug or rtk release.
ENV GIT_BUG_VERSION=v0.10.1
ENV RTK_VERSION=v0.45.0

# --- Base tools + CA certificates FIRST ---
# ca-certificates must be installed and activated before any step below that
# performs HTTPS (go build/install, npm, curl scripts) or TLS verification
# fails.
# build-essential: nothing in git-bug v0.10.1's module graph was found to
# require cgo (checked go.mod directly -- bleve v1.0.14 here is pure Go, and
# there is no go-faiss dependency at this tag). Kept anyway as cheap
# insurance: a missing C toolchain turns into a confusing cgo/linker error
# far from its cause, and the package costs comparatively little next to the
# base image. Revisit if image size becomes a real concern.
RUN apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates \
        curl \
        gnupg \
        git \
        make \
        build-essential \
        golang-go \
        postgresql-client \
    && update-ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# --- Node 22 (NodeSource, not the Ubuntu 24.04 apt package which is Node 18) ---
RUN curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \
    && apt-get install -y --no-install-recommends nodejs \
    && rm -rf /var/lib/apt/lists/*

# --- pnpm ---
RUN npm install -g pnpm

# --- git-bug, built from source at a pinned tag ---
# `go install github.com/git-bug/git-bug@v0.10.1` would also work standalone
# at this tag -- see the top-of-file note. We still clone and `make install`
# here as a matter of style, not because `go install` is broken. GOBIN is
# pinned to a directory already on PATH so the resulting binary is usable
# without further PATH changes. The Go module/build cache from this compile
# is pruned in the same layer so it doesn't bloat the image.
ENV GOBIN=/usr/local/bin
RUN git clone --branch "${GIT_BUG_VERSION}" --depth 1 \
        https://github.com/git-bug/git-bug.git /tmp/git-bug \
    && cd /tmp/git-bug \
    && make install \
    && cd / \
    && rm -rf /tmp/git-bug \
    && go clean -cache -modcache

# --- RTK, pinned via RTK_VERSION (supported by its install script) ---
RUN curl -fsSL https://raw.githubusercontent.com/rtk-ai/rtk/refs/heads/master/install.sh | sh
ENV PATH="/root/.local/bin:${PATH}"

# --- Claude Code ---
# npm package requires Node 22+ as of v2.1.198, which we already have above.
RUN npm install -g @anthropic-ai/claude-code

# --- Playwright's headless Chromium (ApplyBot, ticket fb67794) ---
# apps/api's ApplyBot worker drives a real headless browser. Ubuntu 24.04's
# own `chromium` package is a snap stub that does not work in a container,
# so this uses Playwright's bundled build instead. `--with-deps` apt-installs
# the shared libraries it needs (~90 packages, ~320MB); `--only-shell`
# fetches just chromium-headless-shell (~280MB), not the full headed
# Chromium, which the worker never uses.
#
# PLAYWRIGHT_VERSION MUST equal the exact `playwright` version pinned in
# apps/api/package.json: each Playwright release looks for its own browser
# build under $PLAYWRIGHT_BROWSERS_PATH and refuses to launch any other.
# test/applybot.test.ts fails if the two drift apart. The browser lands in
# /opt/ms-playwright (the image), not /workspace (the bind mount), so it
# survives `docker compose up` replacing /workspace with the host checkout.
# It is /opt, world-readable, rather than Playwright's default ~/.cache:
# the worker runs as the non-root `applybot` user (below), which cannot
# read /root.
ENV PLAYWRIGHT_VERSION=1.65.2
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
RUN npx -y "playwright@${PLAYWRIGHT_VERSION}" install --with-deps --only-shell chromium \
    && chmod -R a+rX "${PLAYWRIGHT_BROWSERS_PATH}" \
    && rm -rf /var/lib/apt/lists/* /root/.npm/_npx

# --- Non-root user for the ApplyBot worker (ticket 88c8cc0) ---
# Chromium refuses to run its sandbox as root, and the worker must not be
# root anyway: it drives a browser that loads arbitrary third-party pages.
# `pnpm applybot:worker` started as root drops to this user before doing
# anything else (apps/api/scripts/applybot-privileges.ts). A system account:
# no password, no login shell, no sudo, its own group and nothing else. Its
# home exists only because Chromium expects a writable $HOME.
RUN useradd --system --user-group --create-home --home-dir /home/applybot \
        --shell /usr/sbin/nologin applybot

# --- Build-time verification ---
# Fail the build here, in CI/on this machine, rather than leaving Nicole to
# discover a broken tool on her Mac with no diagnostic. Every tool this
# Dockerfile is supposed to provide must actually answer --version/version.
RUN node --version \
    && pnpm --version \
    && go version \
    && git-bug version \
    && rtk --version \
    && pg_isready --version \
    && claude --version \
    && ls -d /opt/ms-playwright/chromium_headless_shell-* \
    && id applybot

WORKDIR /workspace

# Stay running in the background under `docker compose up -d` so Nicole can
# attach a shell with `docker compose exec dev bash` at any time. A plain
# `bash` CMD would exit immediately with no attached TTY.
CMD ["sleep", "infinity"]
