# syntax=docker/dockerfile:1
#
# One immutable momo **Rust** application image, eight runtime commands:
# api (momo-server), relay (momo-relay), agent-worker (momo-agent-worker),
# webhook-sender (momo-webhook-sender), notifier (momo-notifier),
# push-relay (momo-push-relay), migrate (momo-migrate), web-assets (SPA staging).
# ADR-0145 B안 / batch B1.7 — the deploy path for the Rust stack.
#
#   docker build -f server-rust/Dockerfile -t momo-rust:dev .
#
# The build context is the **repo root**, not `server-rust/`: the image must be
# source-checkout-free at run time (prod contract), and the migration set plus
# the two role SQL files it applies live outside `server-rust/`
# (`server/Migrations`, `infra/rust/sql`). Those files are copied in,
# never modified.
#
# B5.1 adds `agent-worker`: the agent turn loop is what makes a mention produce
# an answer, so an image that cannot run it cannot dogfood the product. It ships
# beside api/relay rather than in an image of its own because all four are one
# `cargo build` of one workspace.
#
# #1222 adds `webhook-sender`: the outbound event-subscription drain. It is a
# separate command rather than a branch inside `relay` because the relay's single
# HTTP destination (Centrifugo) is what makes invariant #2 checkable from its
# dependency graph — a relay able to POST an operator-supplied URL would make the
# invariant unprovable even while it stayed true. Shipping the binary changes no
# running deployment; it only makes the drain reachable once compose names it.
#
# P2 adds `notifier`. It was previously excluded because "its compose wiring is
# still open" — but it now carries the ADR-0120 push-candidate drain, and an
# image that cannot run it is an image where a message can never wake a device.
# Both of its opt-in loops (T3 reconciler, push drain) are default-off, so
# shipping the binary changes no running deployment; it only makes the drain
# reachable once compose points at it.
#
# #1255 adds `push-relay`. The notifier holds no APNs key (ADR-0120 D1-A); this
# command is the hop that does. Same image, same entrypoint, overlay-only
# compose (`docker-compose.push.yml`). Shipping the binary changes no running
# deployment; a second `-f` is what starts it.
#
# #1228 adds the **web SPA**. It was the last thing a deploy had to carry by
# hand: `npm run build` on a laptop, `tar | ssh`, bind-mount into Caddy. That
# made web and API two independently versioned deployments of one product, and
# it left no way to ask which commit the live bundle came from (audit B §4-1,
# B-6/B-10). It also was not new ground — the Swift image already bundled its
# dist and staged it with a `web-assets` command, and the Rust path had simply
# lost that. So: one image, and pinning it pins the browser too.
#
# Not in this image (deliberate): T3 sidecar and LinkShort are out of this
# binary. The retired Swift image lived at f399e417:infra/prod/docker/momo.Dockerfile.
#
# No APNs credential is baked in, here or anywhere: this image cannot talk to
# Apple. The notifier posts id-only dispatches to the push relay, which is the
# only component that holds a `.p8` (ADR-0120 D1-A).

ARG RUST_IMAGE=rust:1-slim-bookworm
ARG NODE_IMAGE=node:22-bookworm-slim
ARG RUNTIME_IMAGE=debian:bookworm-slim
# Second source of the ONNX Runtime library (stage `ort-payload`): an already-published oort app image,
# pinned by its multi-arch list digest (never a tag). Resolved only when ORT_SOURCE=own-image.
ARG ORT_SOURCE=own-image
ARG ORT_OWN_IMAGE=ghcr.io/yeomyeonggeori/oort@sha256:90de32c299efc5fffa8cdc7c504a1d9f050b8ca06d09542700b7fb40e8aacdc8

# Cheap proof stage: `docker build --target sql-payload` copies the bootstrap
# SQL without waiting on cargo/npm. The runtime stage still COPYs the same
# files from context so a production image stays source-checkout-free.
FROM ${RUNTIME_IMAGE} AS sql-payload
COPY server/Migrations /opt/momo/migrations
COPY infra/rust/sql/bootstrap_roles.sql /opt/momo/sql/bootstrap_roles.sql
COPY infra/rust/sql/bootstrap_runtime_roles.sql /opt/momo/sql/bootstrap_runtime_roles.sql
COPY infra/rust/sql/set_initial_owner.sql /opt/momo/sql/set_initial_owner.sql
COPY infra/rust/sql/bootstrap_owner_if_absent.sql /opt/momo/sql/bootstrap_owner_if_absent.sql
COPY infra/rust/sql/bootstrap_owner_claim_if_absent.sql /opt/momo/sql/bootstrap_owner_claim_if_absent.sql
RUN set -eux; \
    test -s /opt/momo/migrations/001_init.sql; \
    test -s /opt/momo/sql/bootstrap_roles.sql; \
    test -s /opt/momo/sql/bootstrap_runtime_roles.sql; \
    test -s /opt/momo/sql/set_initial_owner.sql; \
    test -s /opt/momo/sql/bootstrap_owner_if_absent.sql; \
    test -s /opt/momo/sql/bootstrap_owner_claim_if_absent.sql

# The commit this image was built from. Stamped into the OCI labels AND into
# the SPA's `<meta name="momo-build">`, because a deployed artifact that cannot
# name its own source is a deployment you can only audit by guessing (B-10).
# `unknown` is honest: an unstamped build says so instead of claiming a commit.
ARG MOMO_BUILD_SHA=unknown

# ---------------------------------------------------------------------------
# model-payload — the memory embedding model (#3173, ADR-0196 D8 증보)
# ---------------------------------------------------------------------------
# `intfloat/multilingual-e5-small` (MIT), int8 ONNX, at a PINNED Hugging Face revision, with every
# file checked against `server-rust/model/e5-small-int8.sha256` — a moved tag, a swapped file or a
# truncated download fails the build. The weights are never committed (118 MB) and never fetched at
# run time: the worker loads them from `/opt/momo/models/e5-small-int8`. This stage shares nothing
# with `build`, so a code change does not re-download the model and a model bump does not recompile.
#
# Build-time external downloads of the whole image (both hash-pinned): this stage (huggingface.co)
# and `ort-payload` below (github.com/microsoft/onnxruntime releases, with our own published image
# on ghcr.io as its other source, one of the two per build). cargo itself needs neither.
FROM ${RUNTIME_IMAGE} AS model-payload
ARG E5_SMALL_REVISION=614241f622f53c4eeff9890bdc4f31cfecc418b3
WORKDIR /models/e5-small-int8
COPY server-rust/model/e5-small-int8.sha256 /models/e5-small-int8.sha256
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl; \
    rm -rf /var/lib/apt/lists/*; \
    base="https://huggingface.co/intfloat/multilingual-e5-small/resolve/${E5_SMALL_REVISION}"; \
    curl --fail --silent --show-error --proto '=https' --proto-redir '=https' --location --retry 3 --retry-delay 2 \
      -o model_qint8.onnx "${base}/onnx/model_qint8_avx512_vnni.onnx"; \
    for f in tokenizer.json config.json special_tokens_map.json tokenizer_config.json; do \
      curl --fail --silent --show-error --proto '=https' --proto-redir '=https' --location --retry 3 --retry-delay 2 -o "$f" "${base}/$f"; \
    done; \
    sha256sum -c /models/e5-small-int8.sha256; \
    ls -l

# ---------------------------------------------------------------------------
# ort-payload — ONNX Runtime shared library for the memory embedder (#3173)
# ---------------------------------------------------------------------------
# Microsoft's own release build (MIT), loaded at run time through `ORT_DYLIB_PATH` (`ort-load-dynamic`,
# see crates/momo-embed/Cargo.toml). Why not `ort`'s prebuilt static library: it is built with a newer
# GCC than bookworm's, so linking it here fails on libstdc++ symbols (`__cxa_call_terminate`). This
# library needs GLIBCXX <= 3.4.21 and GLIBC <= 2.27, which the runtime base has. LICENSE and
# ThirdPartyNotices.txt travel with it.
#
# Two sources, one result — chosen per build by `--build-arg ORT_SOURCE=` (#5995, #6012, ADR-0196 D8 증보):
#   own-image (default for now) — the same three files from `ORT_OWN_IMAGE`, an earlier oort app image
#      built from that same pinned tgz, pinned by digest and resolved to the build's target platform.
#   upstream — Microsoft's release tgz for the pinned version, checked against its sha256 per CPU
#      architecture. A tgz that does not match FAILS the build; a failed download fails it too (there is
#      no silent switch to the other source any more: pick the source you mean).
# The sources are separate stages (`ort-raw-upstream` / `ort-raw-own-image`) and `ort-payload` starts from
# the chosen one, so BuildKit never resolves the stage of the source you did not pick: an `upstream`
# build does not pull `ORT_OWN_IMAGE`, and an `own-image` build does not call github.com.
# Either way `ort-payload` then checks the library against its own sha256 per architecture and both
# licence files against theirs — the same check for both, so the image carries the same bytes — and the
# log says which source ran (`ort-payload: source=upstream` / `source=own-image@sha256:...`).
# While the default is own-image, that digest must stay readable on GHCR (docs/RELEASING.md,
# scripts/check_ort_own_image.sh); if it is deleted, own-image builds fail until ORT_OWN_IMAGE points at
# another release or the default moves to upstream. Bumping ORT_VERSION means new ORT_LIB_SHA256_* values,
# and the own-image source cannot pass until ORT_OWN_IMAGE moves to a release built with that version.
FROM ${ORT_OWN_IMAGE} AS ort-own-image

FROM ${RUNTIME_IMAGE} AS ort-raw-own-image
ARG ORT_OWN_IMAGE
COPY --from=ort-own-image /opt/momo/lib/libonnxruntime.so /raw/lib/libonnxruntime.so
COPY --from=ort-own-image /usr/share/licenses/momo-rust/onnxruntime/ /raw/licenses/
RUN printf '%s\n' "${ORT_OWN_IMAGE}" | grep -Eq '@sha256:[0-9a-f]{64}$' \
      || { echo "ORT_OWN_IMAGE must be pinned by digest: ${ORT_OWN_IMAGE}" >&2; exit 1; }

FROM ${RUNTIME_IMAGE} AS ort-raw-upstream
ARG ORT_VERSION=1.28.2
ARG ORT_SHA256_X64=d7209b8751b27b862b0c76332c2e20e203396edb5dab700ecf4bb485cf147415
ARG ORT_SHA256_AARCH64=f020b3d31106cc7db03889b4a5c21e7c38ce4a09ad26119c11d1ad6d3fa0ec04
WORKDIR /ort
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl; \
    rm -rf /var/lib/apt/lists/*; \
    case "$(uname -m)" in \
      x86_64)  arch=x64;     sha="${ORT_SHA256_X64}" ;; \
      aarch64) arch=aarch64; sha="${ORT_SHA256_AARCH64}" ;; \
      *) echo "no pinned ONNX Runtime for $(uname -m)" >&2; exit 1 ;; \
    esac; \
    curl --fail --silent --show-error --proto '=https' --proto-redir '=https' --location --retry 3 --retry-delay 2 -o ort.tgz \
      "https://github.com/microsoft/onnxruntime/releases/download/v${ORT_VERSION}/onnxruntime-linux-${arch}-${ORT_VERSION}.tgz"; \
    echo "${sha}  ort.tgz" | sha256sum -c; \
    tar -xzf ort.tgz --strip-components=1; \
    install -Dm755 "lib/libonnxruntime.so.${ORT_VERSION}" /raw/lib/libonnxruntime.so; \
    install -Dm644 LICENSE /raw/licenses/LICENSE; \
    install -Dm644 ThirdPartyNotices.txt /raw/licenses/ThirdPartyNotices.txt

FROM ort-raw-${ORT_SOURCE} AS ort-payload
ARG ORT_SOURCE
ARG ORT_OWN_IMAGE
# sha256 of lib/libonnxruntime.so.<version> inside the upstream tgz files (= the library of either source).
ARG ORT_LIB_SHA256_X64=088f24b1fc56714d3efaaeb3ac2ee486a5d7b50ccfbb3dd26fd1a612534a05fb
ARG ORT_LIB_SHA256_AARCH64=01fc142511bd585db60446eb7531e07cc4160e90fb4664fe04a988457d62305f
# The two licence files are byte-identical in both architectures' tgz.
ARG ORT_LICENSE_SHA256=2f07c72751aed99790b8a4869cf2311df85a860b22ded05fa22803587a48922c
ARG ORT_NOTICES_SHA256=0e07b95f3a8d6230037707c5c4a2b554d12c4cb67369669ac255635528ffcee2
RUN set -eux; \
    case "$(uname -m)" in \
      x86_64)  lib_sha="${ORT_LIB_SHA256_X64}" ;; \
      aarch64) lib_sha="${ORT_LIB_SHA256_AARCH64}" ;; \
      *) echo "no pinned ONNX Runtime for $(uname -m)" >&2; exit 1 ;; \
    esac; \
    echo "${lib_sha}  /raw/lib/libonnxruntime.so" | sha256sum -c; \
    echo "${ORT_LICENSE_SHA256}  /raw/licenses/LICENSE" | sha256sum -c; \
    echo "${ORT_NOTICES_SHA256}  /raw/licenses/ThirdPartyNotices.txt" | sha256sum -c; \
    install -Dm755 /raw/lib/libonnxruntime.so /out/lib/libonnxruntime.so; \
    install -Dm644 /raw/licenses/LICENSE /out/licenses/LICENSE; \
    install -Dm644 /raw/licenses/ThirdPartyNotices.txt /out/licenses/ThirdPartyNotices.txt; \
    case "${ORT_SOURCE}" in \
      upstream) echo "ort-payload: source=upstream" ;; \
      *) echo "ort-payload: source=${ORT_SOURCE}@${ORT_OWN_IMAGE##*@}" ;; \
    esac; \
    ls -lR /out

# ---------------------------------------------------------------------------
# build — one workspace build for every binary
# ---------------------------------------------------------------------------
FROM ${RUST_IMAGE} AS build
WORKDIR /src/server-rust
ENV CARGO_TERM_COLOR=never \
    CARGO_INCREMENTAL=0

# Dependency layer: manifests + lockfile only, with stub sources, so the ~200
# third-party crates recompile only when Cargo.toml/Cargo.lock changes and not
# on every source edit. The stubs are deleted immediately afterwards — the real
# sources land in the next COPY and only the workspace crates rebuild.
#
# **This list must mirror `crates/*` and `bins/*` exactly.** The workspace at
# Cargo.toml:6 is `members = ["crates/*", "bins/*"]`, so a new crate that is not
# added here does not produce a cache miss — it produces a hard build failure
# (`failed to load manifest for dependency <crate>`) in the RUN below, and only
# for whoever builds the IMAGE. Measured: commit 9b437626 (PR #1119, goal #1111)
# added `crates/momo-drive` and left this list alone, which broke
# `server-rust/Dockerfile` on track/engine for every deploy path while
# `cargo build` on the host stayed green. The lane
# (`clients/mobile/scripts/lane-phone.sh`) now builds this image on every run,
# so the next omission surfaces in a gate instead of at deploy time.
COPY server-rust/Cargo.toml server-rust/Cargo.lock ./
COPY server-rust/crates/momo-agent/Cargo.toml crates/momo-agent/
COPY server-rust/crates/momo-auth/Cargo.toml crates/momo-auth/
COPY server-rust/crates/momo-blind-pty/Cargo.toml crates/momo-blind-pty/
COPY server-rust/crates/momo-db/Cargo.toml crates/momo-db/
COPY server-rust/crates/momo-drive/Cargo.toml crates/momo-drive/
COPY server-rust/crates/momo-egress/Cargo.toml crates/momo-egress/
COPY server-rust/crates/momo-embed/Cargo.toml crates/momo-embed/
COPY server-rust/crates/momo-github/Cargo.toml crates/momo-github/
COPY server-rust/crates/momo-ephemeral/Cargo.toml crates/momo-ephemeral/
COPY server-rust/crates/momo-expressions/Cargo.toml crates/momo-expressions/
COPY server-rust/crates/momo-image-model/Cargo.toml crates/momo-image-model/
COPY server-rust/crates/momo-messaging/Cargo.toml crates/momo-messaging/
COPY server-rust/crates/momo-mcp/Cargo.toml crates/momo-mcp/
COPY server-rust/crates/momo-outbox/Cargo.toml crates/momo-outbox/
COPY server-rust/crates/momo-provider/Cargo.toml crates/momo-provider/
COPY server-rust/crates/momo-provider-probe/Cargo.toml crates/momo-provider-probe/
COPY server-rust/crates/momo-push/Cargo.toml crates/momo-push/
COPY server-rust/crates/momo-settings/Cargo.toml crates/momo-settings/
COPY server-rust/crates/momo-t3/Cargo.toml crates/momo-t3/
COPY server-rust/crates/momo-test-support/Cargo.toml crates/momo-test-support/
COPY server-rust/crates/momo-unfurl/Cargo.toml crates/momo-unfurl/
COPY server-rust/crates/momo-webhook/Cargo.toml crates/momo-webhook/
COPY server-rust/crates/momo-wire/Cargo.toml crates/momo-wire/
COPY server-rust/crates/momo-workspace-actions/Cargo.toml crates/momo-workspace-actions/
COPY server-rust/bins/momo-agent-worker/Cargo.toml bins/momo-agent-worker/
COPY server-rust/bins/momo-box-agent/Cargo.toml bins/momo-box-agent/
COPY server-rust/bins/momo-box-runner/Cargo.toml bins/momo-box-runner/
COPY server-rust/bins/momo-migrate/Cargo.toml bins/momo-migrate/
COPY server-rust/bins/momo-notifier/Cargo.toml bins/momo-notifier/
COPY server-rust/bins/momo-push-relay/Cargo.toml bins/momo-push-relay/
COPY server-rust/bins/momo-relay/Cargo.toml bins/momo-relay/
COPY server-rust/bins/momo-server/Cargo.toml bins/momo-server/
COPY server-rust/bins/momo-webhook-sender/Cargo.toml bins/momo-webhook-sender/
COPY server-rust/bins/momo-workd/Cargo.toml bins/momo-workd/
COPY server-rust/bins/oort-cli/Cargo.toml bins/oort-cli/
RUN set -eux; \
    for manifest in crates/*/Cargo.toml bins/*/Cargo.toml; do \
      dir=$(dirname "$manifest"); \
      mkdir -p "$dir/src"; \
      : > "$dir/src/lib.rs"; \
      printf 'fn main() {}\n' > "$dir/src/main.rs"; \
    done; \
    # `momo-expression-assembler` is deliberately NOT named in this stub-stage build: its target
    # file (`src/bin/…`) does not exist among the stubs, and cargo refuses to resolve a selected
    # `--bin` whose file is missing. It adds no dependency beyond the decoder's crate, so the
    # dependency cache is the same; the real build below names it.
    cargo build --release --locked \
      --bin momo-server --bin momo-relay --bin momo-agent-worker --bin momo-expression-decoder \
      --bin momo-webhook-sender --bin momo-migrate --bin momo-notifier \
      --bin momo-push-relay; \
    find crates bins -name '*.rs' -delete

# Real sources. `--locked` keeps the dependency graph byte-identical to the
# committed Cargo.lock: a build can never silently resolve a different version.
COPY server-rust/crates crates
COPY server-rust/bins bins
COPY packages/momo-core/src/features/emoji/emojiCatalog.json ../packages/momo-core/src/features/emoji/emojiCatalog.json
# The hosted door's failure-card sentences are the client's golden file, read by
# `momo-workspace-actions` at compile time (ADR-0218 G3.8, #4911). Only that one file.
COPY packages/momo-core/src/features/approvals/expression-failure-copy.json ../packages/momo-core/src/features/approvals/expression-failure-copy.json
# Same-revision messenger map read by `momo-workspace-actions` at compile time (ADR-0230, #7941).
COPY packages/momo-core/src/features/messengerMap/generated/messengerMap.json ../packages/momo-core/src/features/messengerMap/generated/messengerMap.json
RUN set -eux; \
    # cargo rebuild detection is mtime-based and COPY'd files can carry stale
    # timestamps, so the stub-compiled (empty) workspace rlibs would be reused
    # verbatim — momo-migrate then fails with E0432 on `momo_db::migrate`
    # (B1.7 docker-gate 실측). Touch every real source so the workspace crates
    # always rebuild; the ~200 third-party deps stay cached.
    find crates bins -name '*.rs' -exec touch {} +; \
    cargo build --release --locked \
      --bin momo-server --bin momo-relay --bin momo-agent-worker --bin momo-expression-decoder \
      --bin momo-expression-assembler \
      --bin momo-webhook-sender --bin momo-migrate --bin momo-notifier \
      --bin momo-push-relay; \
    install -Dm755 target/release/momo-server /out/momo-server; \
    install -Dm755 target/release/momo-expression-decoder /out/momo-expression-decoder; \
    install -Dm755 target/release/momo-expression-assembler /out/momo-expression-assembler; \
    install -Dm755 target/release/momo-relay /out/momo-relay; \
    install -Dm755 target/release/momo-agent-worker /out/momo-agent-worker; \
    install -Dm755 target/release/momo-webhook-sender /out/momo-webhook-sender; \
    install -Dm755 target/release/momo-migrate /out/momo-migrate; \
    install -Dm755 target/release/momo-notifier /out/momo-notifier; \
    install -Dm755 target/release/momo-push-relay /out/momo-push-relay

# ---------------------------------------------------------------------------
# web — the SPA Caddy serves (#1228)
# ---------------------------------------------------------------------------
# A stage of its own, sharing nothing with `build`: node and cargo never
# invalidate each other's layers, so touching a React component does not
# recompile ~200 crates and touching a crate does not reinstall npm. That
# independence is a requirement of this ticket, not a nicety — the deploy host
# builds this image and a cache miss there is measured in tens of minutes.
FROM ${NODE_IMAGE} AS web-build
WORKDIR /src/clients/web

# `clients/web` is NOT a member of the root npm workspace (root package.json:
# `"workspaces": ["packages/*"]`), so it installs from its own lockfile with no
# root install first. PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD is not an optimisation:
# the `playwright` devDependency (the e2e gates') downloads three browser
# bundles in postinstall, none of which a production build can use.
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    npm_config_audit=false \
    npm_config_fund=false
COPY clients/web/package.json clients/web/package-lock.json ./
RUN npm ci

# `@momo/core` is resolved BY PATH, not through node_modules — vite.config.ts
# aliases it to `../../packages/momo-core/src` and tsconfig.app.json maps the
# same paths (ADR-0137 D3, deliberately so an alias cannot drift with a
# lockfile). The consequence for the image is that the shared package must be
# in the build context; `npm ci` alone does not bring it.
COPY packages/momo-core /src/packages/momo-core
# 16KB of plugin manifests that `src/**/*.test.ts` imports by repo-relative path
# (`../../../../../server/Fixtures/...`). The bundle does not need them, but the
# type check does (tsconfig.app.json includes all of `src`), so with them here
# `npm run typecheck` still works inside this stage.
# scripts/tests/test_web_image_context_imports.sh keeps the list complete.
COPY server/Fixtures /src/server/Fixtures
# Same reason, for the API contract goldens that web tests import by
# repo-relative path (`../../../../../docs/api/*.golden.json`, #3006 GC-8 and
# #3035 permission decision). Only the JSON contract files (goldens and signing vectors, #3123), not the rest of docs/ (#3037).
COPY docs/api/*.json /src/docs/api/
# The words the Mac shell and the web share when a repository is attached (#8080).
COPY clients/desktop/src-tauri/tests/fixtures/repo_attach.json /src/clients/desktop/src-tauri/tests/fixtures/repo_attach.json
COPY clients/web/ ./

ARG MOMO_BUILD_SHA=unknown
ENV MOMO_BUILD_SHA=${MOMO_BUILD_SHA}
# Bundle only: `vite build`, not `npm run build` (`tsc -b && vite build`). The
# type check changes nothing in the bundle and CI runs it on every commit
# (`npm run typecheck`), but its heap grows with the tree: 2.5GB for 3,025 files
# on 2026-11-13, 4.7GB for 4,520 files on 2026-12-27. A limit stated here has to
# be raised again and again, and the build dies with "JavaScript heap out of
# memory" when it is not (#5722). Bundling needs under 2GB. The limit is stated
# for this command only, so the result does not depend on the builder; nothing
# of it reaches the runtime image.
RUN set -eux; \
    NODE_OPTIONS=--max-old-space-size=4096 ./node_modules/.bin/vite build; \
    test -s dist/index.html; \
    # The stamp is the point of the ARG — if the vite plugin ever stops
    # injecting it, this build fails here rather than shipping a bundle that
    # cannot be traced back to a commit.
    grep -q "content=\"${MOMO_BUILD_SHA}\"" dist/index.html

# ---------------------------------------------------------------------------
# runtime
# ---------------------------------------------------------------------------
FROM ${RUNTIME_IMAGE}
ARG MOMO_BUILD_SHA
LABEL org.opencontainers.image.title="momo-rust" \
      org.opencontainers.image.description="momo Rust runtime — api | relay | agent-worker | webhook-sender | notifier | push-relay | migrate | web-assets" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.revision="${MOMO_BUILD_SHA}"

# postgresql-client-18 (PGDG) is NOT optional: the migration runner shells out
# to psql because migrations 002/006/012 use psql *client* meta-commands (`\if`,
# `\getenv`) that the wire protocol cannot execute (B0 lesson, momo-db::migrate),
# and T2 `oort backup` needs pg_dump that will talk to a PG18 server. Bookworm's
# `postgresql-client` is 15.x — pg_dump then refuses the dump (#2346 / SH-11e-2).
# python3 (full, not python3-minimal) is required for `oort doctor --json`
# (`oort_doctor_emit_json` imports json; measured: python3-minimal has no json).
# Pin at the 3.11.* series so bookworm does not float to a later python3.
# curl exists so the api service has a container-local healthcheck.
#
# PGDG signing key ACCC4CF8, fingerprint
# B97B 0AFC AA1A 47F0 44F2  44A0 7FCC 7D46 ACCC 4CF8.
# Bytes pinned by sha256. Never a piped installer script.
COPY server-rust/apt/ACCC4CF8.asc /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc
RUN set -eux; \
    echo "0144068502a1eddd2a0280ede10ef607d1ec592ce819940991203941564e8e76  /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc" | sha256sum -c; \
    chmod 0644 /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      tzdata; \
    printf 'deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main\n' \
      > /etc/apt/sources.list.d/pgdg.list; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
      postgresql-client-18=18.6-1.pgdg12+2 \
      'python3=3.11.*'; \
    test "$(dpkg-query -W -f='${Version}' postgresql-client-18)" = "18.6-1.pgdg12+2"; \
    pg_dump --version | grep -E '^pg_dump \(PostgreSQL\) 18\.'; \
    test -x /usr/lib/postgresql/18/bin/pg_dump; \
    python3 --version | grep -E '^Python 3\.11\.'; \
    python3 -c 'import json'; \
    rm -rf /var/lib/apt/lists/*; \
    useradd --system --create-home --uid 10001 momo; \
    mkdir -p /opt/momo/sql /opt/momo/web /srv/web /usr/share/licenses/momo-rust; \
    # /srv/web is the mount point for the serving volume. Its ownership here is
    # what Docker copies onto a fresh named volume, and `web-assets` runs as
    # uid 10001 — a root-owned mount point is a one-shot that cannot write.
    chown momo:momo /srv/web

COPY --from=build /out/ /usr/local/bin/

# #3173: the memory embedding model, root-owned and read-only to the `momo` user ...
COPY --from=model-payload /models/e5-small-int8/ /opt/momo/models/e5-small-int8/
# ... and the ONNX Runtime library it runs on (loaded via ORT_DYLIB_PATH), with its MIT license and
# third-party notices beside the other license copies.
COPY --from=ort-payload /out/lib/ /opt/momo/lib/
COPY --from=ort-payload /out/licenses/ /usr/share/licenses/momo-rust/onnxruntime/
ENV ORT_DYLIB_PATH=/opt/momo/lib/libonnxruntime.so

# Source-checkout-free migration payload. The SQL is copied verbatim; the image
# owns no migration of its own and edits none of these files.
COPY server/Migrations /opt/momo/migrations
COPY infra/rust/sql/bootstrap_roles.sql /opt/momo/sql/bootstrap_roles.sql
COPY infra/rust/sql/bootstrap_runtime_roles.sql /opt/momo/sql/bootstrap_runtime_roles.sql
COPY infra/rust/sql/set_initial_owner.sql /opt/momo/sql/set_initial_owner.sql
# #1227: the only-if-absent twin the `migrate` command applies at first boot.
COPY infra/rust/sql/bootstrap_owner_if_absent.sql /opt/momo/sql/bootstrap_owner_if_absent.sql
COPY infra/rust/sql/bootstrap_owner_claim_if_absent.sql /opt/momo/sql/bootstrap_owner_claim_if_absent.sql
# #1332: four attribution files + sha256sum + Debian copyright scanner.
# The hash file names the four files as they appear in this directory.
COPY LICENSE NOTICE legal/THIRD_PARTY_NOTICES.md legal/generated/GHCR_THIRD_PARTY_NOTICES.txt /usr/share/licenses/momo-rust/
COPY legal/generated/GHCR_NOTICE_BUNDLE.sha256 /usr/share/licenses/momo-rust/
COPY scripts/check_debian_copyrights.sh /usr/local/bin/check_debian_copyrights.sh
# SH-11e: day-2 CLI inside the image (`scripts/oort backup --tier t2` one-off).
COPY scripts/oort scripts/self_host_pg_dump.sh scripts/self_host_pg_restore.sh scripts/self_host_env.sh /opt/momo/scripts/
COPY scripts/lib/oort_common.sh scripts/lib/oort_doctor.sh scripts/lib/oort_day2.sh scripts/lib/pg_dump_custom.sh /opt/momo/scripts/lib/
COPY server-rust/docker-entrypoint.sh /usr/local/bin/momo-rust-entrypoint

# The SPA payload, LAST of the COPYs on purpose: a web-only change then
# invalidates one thin layer at the end instead of every layer after it.
# Owned by `momo` so `web-assets` can `cp -a` (ownership preservation by a
# non-root process only succeeds when the source is already its own).
COPY --from=web-build --chown=momo:momo /src/clients/web/dist/ /opt/momo/web/
RUN mkdir -p /opt/momo/web/legal && chown momo:momo /opt/momo/web/legal
COPY --chown=momo:momo LICENSE NOTICE legal/THIRD_PARTY_NOTICES.md legal/generated/GHCR_THIRD_PARTY_NOTICES.txt /opt/momo/web/legal/

RUN set -eux; \
    chmod +x /usr/local/bin/momo-rust-entrypoint /usr/local/bin/check_debian_copyrights.sh \
      /opt/momo/scripts/oort /opt/momo/scripts/self_host_pg_dump.sh /opt/momo/scripts/self_host_pg_restore.sh; \
    test -s /opt/momo/scripts/oort; \
    test -s /opt/momo/scripts/lib/pg_dump_custom.sh; \
    test -s /opt/momo/migrations/001_init.sql; \
    test -s /opt/momo/sql/bootstrap_roles.sql; \
    test -s /opt/momo/sql/bootstrap_runtime_roles.sql; \
    test -s /opt/momo/sql/set_initial_owner.sql; \
    test -s /opt/momo/sql/bootstrap_owner_if_absent.sql; \
    test -s /opt/momo/sql/bootstrap_owner_claim_if_absent.sql; \
    test -s /usr/share/licenses/momo-rust/LICENSE; \
    test -s /usr/share/licenses/momo-rust/NOTICE; \
    test -s /usr/share/licenses/momo-rust/THIRD_PARTY_NOTICES.md; \
    test -s /usr/share/licenses/momo-rust/GHCR_THIRD_PARTY_NOTICES.txt; \
    test -s /usr/share/licenses/momo-rust/onnxruntime/LICENSE; \
    test -s /usr/share/licenses/momo-rust/onnxruntime/ThirdPartyNotices.txt; \
    test -s /opt/momo/web/legal/GHCR_THIRD_PARTY_NOTICES.txt; \
    ( cd /usr/share/licenses/momo-rust && sha256sum -c GHCR_NOTICE_BUNDLE.sha256 ); \
    /usr/local/bin/check_debian_copyrights.sh --output /usr/share/licenses/momo-rust/DEBIAN_COPYRIGHT_INVENTORY.txt; \
    test -s /opt/momo/web/index.html; \
    momo-migrate --help >/dev/null; \
    # #3173: the model loads under the image's ONNX Runtime and embeds a sentence (a missing or
    # corrupt model, or a library this base cannot load, fails the build — not a running worker).
    MEMORY_EMBED_MODEL_DIR=/opt/momo/models/e5-small-int8 momo-agent-worker --embed-check

# The binary binds the production image to these baked `/opt/momo` payloads and
# rejects every migration/role/owner path override. Source-checkout fixtures may
# still use repo-relative paths when this immutable image marker is absent.
ENV MOMO_IN_CONTAINER=1

USER momo
WORKDIR /opt/momo

# Same contract as the Swift image: the role is the first argument
# (`command: ["api"]`), so compose files are interchangeable between them.
ENTRYPOINT ["momo-rust-entrypoint"]
CMD ["migrate"]
