#!/usr/bin/env python3
"""#6289 mechanical audit: verify every repo path read by a docs PR-tier step
is matched by its `docs_pr_step_rule()` pattern (or explicitly exempted with a
written reason).

Prevents the class of bug where a gate script starts reading another repo file
(e.g. a second workflow, entrypoint, or sibling script) while `local_gate.sh`'s
path rule stays narrow and silently skips the step on PRs editing that file.

Usage:
  python3 scripts/tests/check_local_gate_step_reads.py [--gate-script PATH] [--self-test]
"""
from __future__ import annotations

import argparse
import fnmatch
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

REPO_ROOT = Path(__file__).resolve().parents[2]

TOP_DIRS = (
    "scripts",
    ".github",
    "infra",
    "docs",
    "server-rust",
    "server",
    "clients",
    "packages",
    "adapters",
    "legal",
    "releases",
    "research",
    ".claude",
    ".conductor",
)

TOP_FILES = (
    "AGENTS.md",
    "CONTRIBUTING.md",
    "README.md",
    "CHANGELOG.md",
    "REVIEW.md",
    "SECURITY.md",
    "NOTICE",
    "Makefile",
    "package.json",
    "package-lock.json",
    "deny.toml",
    "osv-scanner.toml",
    ".gitleaksignore",
    "LICENSE",
    ".dockerignore",
)

DIR_TOKEN_RE = re.compile(
    r"(?:(?<![A-Za-z0-9_./$-])|(?:\$\{?(?:REPO_ROOT|ROOT|ROOT_DIR|OORT_ROOT|CONTRACT_ROOT)\}?/))"
    r"((?:"
    + "|".join(re.escape(d) for d in TOP_DIRS)
    + r")/[A-Za-z0-9_.*@{}-]+(?:/[A-Za-z0-9_.*@{}-]+)*)"
)
FILE_TOKEN_RE = re.compile(
    r"(?:(?<![A-Za-z0-9_./$-])|(?:\$\{?(?:REPO_ROOT|ROOT|ROOT_DIR|OORT_ROOT|CONTRACT_ROOT)\}?/))"
    r"("
    + "|".join(re.escape(f) for f in TOP_FILES)
    + r")(?![A-Za-z0-9_./-])"
)
# Match command-position script invocations (not strings inside grep/echo args)
CMD_INVOKE_RE = re.compile(
    r"(?:^|&&|\|\||;|\||\b(?:bash|sh|python3|node|\.|source)\s+)"
    r'(?:\s*[A-Z_][A-Z0-9_]*=(?:"[^"]*"|\'[^\']*\'|\S+)\s+)*'
    r'["\']?((?:scripts|infra|adapters|clients|packages)/[A-Za-z0-9_./-]+\.(?:sh|py|mjs)|scripts/oort)["\']?'
    r"(?=\s|$|;|&&|\|)"
)
SUB_INVOKE_RE = re.compile(
    r"(?:^\s*|[;&|(]\s*|\b(?:then|do|else|if|while|until)\s+)"
    r'(?:\s*[A-Z_][A-Z0-9_]*=(?:"[^"]*"|\'[^\']*\'|\S+)\s+)*'
    r"(?:\.|source|bash|sh|python3|node)\s+"
    r'["\']?(?:\$\{?(?:REPO_ROOT|ROOT|ROOT_DIR|OORT_ROOT|SCRIPT_DIR)\}?(?:/))?'
    r'((?:scripts|infra|adapters|clients|packages)/[A-Za-z0-9_./-]+\.(?:sh|py|mjs)|scripts/oort)["\']?'
    r"(?=\s|$|;|&&|\|)",
    re.M,
)

# Explicit reasoned exemptions: (step_label, repo_path_token) -> reason.
# Every entry must explain why the step does NOT actually read the live repo
# file at that path (synthetic temp fixture, diagnostic prose, early-exit
# --verify-cleanup-contract branch, or literal string asserted inside another file).
EXEMPTIONS: dict[tuple[str, str], str] = {
    # workflow yaml parse embeds GATE_RUBY_SELECT_CMD whose error hint mentions docs/api/openapi.yaml
    (
        "workflow yaml parse",
        "docs/api/openapi.yaml",
    ): "Mentioned only in GATE_RUBY_SELECT_CMD error prose; step only parses .github/workflows/*.yml",
    # compose env template completeness: table labels/reasons mention doc names; checks scripts/tests dir exists
    (
        "compose env template completeness",
        "AGENTS.md",
    ): "Mentioned only in NON_COMPOSE_ENV_TEMPLATES prose reason string",
    (
        "compose env template completeness",
        "Makefile",
    ): "Mentioned only in NON_COMPOSE_ENV_TEMPLATES prose reason string",
    (
        "compose env template completeness",
        "docs/SELF_HOST.md",
    ): "Mentioned only in RENDERINGS label string; file is never opened",
    (
        "compose env template completeness",
        "docs/SELF_HOST_AGENT.md",
    ): "Mentioned only in RENDERINGS label string; file is never opened",
    (
        "compose env template completeness",
        "docs/cicd/12-push-relay-deploy-runbook.md",
    ): "Mentioned only in RENDERINGS label string; file is never opened",
    (
        "compose env template completeness",
        "docs/runbooks/pgbackrest-pitr.md",
    ): "Mentioned only in RENDERINGS label string; file is never opened",
    (
        "compose env template completeness",
        "scripts/tests",
    ): "Directory existence guard [ -d scripts/tests ]; concrete contract test scripts are explicitly matched",
    # json syntax runs `find research/11-agent-runtime/fixtures server/Fixtures -name "*.json"`
    (
        "json syntax",
        "research/11-agent-runtime/fixtures",
    ): "Parent directory argument to find -name '*.json'; any JSON file under it matches *.json",
    (
        "json syntax",
        "server/Fixtures",
    ): "Parent directory argument to find -name '*.json'; any JSON file under it matches *.json",
    # removed-tree script lint regression builds synthetic fixtures in $T
    (
        "removed-tree script lint regression (red proofs)",
        "scripts/momo",
    ): "Synthetic temp file written inside mktemp sandbox $T/scripts/momo; live repo file is never read",
    (
        "removed-tree script lint regression (red proofs)",
        "server/Migrations",
    ): "Literal string written into a synthetic fixture inside $T",
    # unsafe_code regression creates a synthetic temp crate directory inside $T/t/
    (
        "unsafe_code policy gate regression (red proofs)",
        "server-rust/crates/momo-wire",
    ): "Directory prefix of server-rust/crates/momo-wire/Cargo.toml, which is covered by server-rust/crates/*/Cargo.toml",
    (
        "unsafe_code policy gate regression (red proofs)",
        "server-rust/Cargo.lock",
    ): "Only copied inside optional --compile mode; default gate invocation does not pass --compile",
    # docs command gate regression runs check_docs_commands.py (already always-on) + synthetic trees in $SANDBOX_ROOT
    (
        "docs command gate regression (red proofs: #1472 fmt form, deleted executor, unknown profile/target/script/flag)",
        "Makefile",
    ): "Synthetic fixture file created in $SANDBOX_ROOT; live repo coverage runs always-on via docs command drift contract",
    (
        "docs command gate regression (red proofs: #1472 fmt form, deleted executor, unknown profile/target/script/flag)",
        "clients/web",
    ): "Synthetic fixture dir created in $SANDBOX_ROOT; live repo coverage runs always-on via docs command drift contract",
    (
        "docs command gate regression (red proofs: #1472 fmt form, deleted executor, unknown profile/target/script/flag)",
        "docs/RELEASING.md",
    ): "Synthetic fixture file created in $SANDBOX_ROOT; live repo coverage runs always-on via docs command drift contract",
    (
        "docs command gate regression (red proofs: #1472 fmt form, deleted executor, unknown profile/target/script/flag)",
        "docs/SELF_HOST.ko.md",
    ): "String checked inside check_docs_commands.py GATED_DOCS + synthetic fixture in $SANDBOX_ROOT",
    (
        "docs command gate regression (red proofs: #1472 fmt form, deleted executor, unknown profile/target/script/flag)",
        "docs/SELF_HOST.md",
    ): "String checked inside check_docs_commands.py GATED_DOCS + synthetic fixture in $SANDBOX_ROOT",
    (
        "docs command gate regression (red proofs: #1472 fmt form, deleted executor, unknown profile/target/script/flag)",
        "docs/SELF_HOST_AGENT.ko.md",
    ): "String checked inside check_docs_commands.py GATED_DOCS + synthetic fixture in $SANDBOX_ROOT",
    (
        "docs command gate regression (red proofs: #1472 fmt form, deleted executor, unknown profile/target/script/flag)",
        "docs/SELF_HOST_AGENT.md",
    ): "String checked inside check_docs_commands.py GATED_DOCS + synthetic fixture in $SANDBOX_ROOT",
    (
        "docs command gate regression (red proofs: #1472 fmt form, deleted executor, unknown profile/target/script/flag)",
        "docs/SELF_HOST_FIRST_DAY.ko.md",
    ): "String checked inside check_docs_commands.py GATED_DOCS + synthetic fixture in $SANDBOX_ROOT",
    (
        "docs command gate regression (red proofs: #1472 fmt form, deleted executor, unknown profile/target/script/flag)",
        "docs/SELF_HOST_FIRST_DAY.md",
    ): "String checked inside check_docs_commands.py GATED_DOCS + synthetic fixture in $SANDBOX_ROOT",
    (
        "docs command gate regression (red proofs: #1472 fmt form, deleted executor, unknown profile/target/script/flag)",
        "package.json",
    ): "Synthetic fixture file created in $SANDBOX_ROOT; live repo coverage runs always-on via docs command drift contract",
    (
        "docs command gate regression (red proofs: #1472 fmt form, deleted executor, unknown profile/target/script/flag)",
        "server-rust/Cargo.toml",
    ): "Synthetic fixture file created in $SANDBOX_ROOT; live repo coverage runs always-on via docs command drift contract",
    # Rust image publication contract asserts string literals inside Dockerfile / local_gate.sh / SELF_HOST.md
    (
        "Rust image publication contract",
        "releases/latest.json",
    ): "String asserted inside docs/SELF_HOST.md; releases/latest.json itself is not opened",
    (
        "Rust image publication contract",
        "scripts/check_debian_copyrights.sh",
    ): "COPY line string asserted inside server-rust/Dockerfile; script itself is not opened",
    (
        "Rust image publication contract",
        "scripts/oort",
    ): "COPY line string asserted inside server-rust/Dockerfile; script itself is not opened",
    (
        "Rust image publication contract",
        "scripts/self_host_pg_dump.sh",
    ): "COPY line string asserted inside server-rust/Dockerfile; script itself is not opened",
    (
        "Rust image publication contract",
        "scripts/self_host_pg_restore.sh",
    ): "COPY line string asserted inside server-rust/Dockerfile; script itself is not opened",
    (
        "Rust image publication contract",
        "scripts/tests/test_image_day2_tools.sh",
    ): "Wiring string asserted inside scripts/local_gate.sh; test script itself is not opened",
    (
        "Rust image publication contract",
        "scripts/tests/test_self_host_env_modes.sh",
    ): "Wiring string asserted inside scripts/local_gate.sh; test script itself is not opened",
    # self_host_env.sh help/diagnostic strings (transitive from test_self_host_env_modes / build_sha / public_edge)
    (
        "self-host local-build/published-digest mode contract",
        "docs/SELF_HOST.md",
    ): "Printed only in scripts/self_host_env.sh usage/operator guidance text",
    (
        "self-host local-build/published-digest mode contract",
        "docs/SELF_HOST_AGENT.md",
    ): "Printed only in scripts/self_host_env.sh usage/operator guidance text",
    (
        "self-host local-build/published-digest mode contract",
        "infra/hermes",
    ): "Mentioned only in scripts/self_host_env.sh --help text",
    (
        "self-host local-build/published-digest mode contract",
        "infra/hermes/config.yaml",
    ): "Mentioned only in scripts/self_host_env.sh --help text",
    (
        "self-host local-build/published-digest mode contract",
        "scripts/oort",
    ): "Printed only in scripts/self_host_env.sh operator guidance text",
    (
        "self-host local-build/published-digest mode contract",
        "server-rust/Dockerfile",
    ): "Mentioned only in scripts/self_host_env.sh comments/guidance; Dockerfile is not opened",
    (
        "self-host MOMO_BUILD_SHA build-arg/Dockerfile stamp contract (#2258, #6011)",
        "docs/SELF_HOST.md",
    ): "Printed only in scripts/self_host_env.sh guidance text",
    (
        "self-host MOMO_BUILD_SHA build-arg/Dockerfile stamp contract (#2258, #6011)",
        "docs/SELF_HOST_AGENT.md",
    ): "Printed only in scripts/self_host_env.sh guidance text",
    (
        "self-host MOMO_BUILD_SHA build-arg/Dockerfile stamp contract (#2258, #6011)",
        "infra/hermes",
    ): "Mentioned only in scripts/self_host_env.sh --help text",
    (
        "self-host MOMO_BUILD_SHA build-arg/Dockerfile stamp contract (#2258, #6011)",
        "infra/hermes/config.yaml",
    ): "Mentioned only in scripts/self_host_env.sh --help text",
    (
        "self-host MOMO_BUILD_SHA build-arg/Dockerfile stamp contract (#2258, #6011)",
        "infra/railway/railway.json",
    ): "Only used in scripts/self_host_env.sh --railway mode, not exercised by test_self_host_build_sha.sh",
    (
        "self-host MOMO_BUILD_SHA build-arg/Dockerfile stamp contract (#2258, #6011)",
        "infra/rust",
    ): "Parent directory normalized by scripts/self_host_env.sh; concrete compose files under it are matched",
    (
        "self-host MOMO_BUILD_SHA build-arg/Dockerfile stamp contract (#2258, #6011)",
        "infra/rust/docker-compose.host-network.yml",
    ): "Only used in scripts/self_host_env.sh --platform host-network, not exercised by test_self_host_build_sha.sh",
    (
        "self-host MOMO_BUILD_SHA build-arg/Dockerfile stamp contract (#2258, #6011)",
        "releases/latest.json",
    ): "Only used in scripts/self_host_env.sh --published-image latest lookup, not exercised by test_self_host_build_sha.sh",
    (
        "self-host MOMO_BUILD_SHA build-arg/Dockerfile stamp contract (#2258, #6011)",
        "scripts/oort",
    ): "Printed only in scripts/self_host_env.sh operator guidance text",
    # oort dispatcher/day-2 bash -n + shellcheck only parses syntax (does not execute oort_day2.sh)
    (
        "oort dispatcher/day-2 bash -n + shellcheck (#2124)",
        "releases/latest.json",
    ): "Step only runs bash -n + shellcheck -x on scripts/oort and scripts/lib/oort_*.sh; runtime JSON is never read",
    (
        "oort dispatcher/day-2 bash -n + shellcheck (#2124)",
        "scripts/self_host_env.sh",
    ): "Step only runs bash -n + shellcheck -x (not sourced by oort_day2.sh); syntax is covered by shell syntax step",
    (
        "oort dispatcher/day-2 bash -n + shellcheck (#2124)",
        "scripts/self_host_pg_dump.sh",
    ): "Step only runs bash -n + shellcheck -x (not sourced by oort_day2.sh); syntax is covered by shell syntax step",
    (
        "oort dispatcher/day-2 bash -n + shellcheck (#2124)",
        "scripts/self_host_pg_restore.sh",
    ): "Step only runs bash -n + shellcheck -x (not sourced by oort_day2.sh); syntax is covered by shell syntax step",
    # python contract tests: test_agent_seed_policy_contract.py asserts literal "scripts/verify_rls.sh" inside local_gate.sh
    (
        "python contract tests (openapi shape + agent seed policy)",
        "scripts/verify_rls.sh",
    ): "Literal string asserted inside scripts/local_gate.sh; scripts/verify_rls.sh itself is not opened",
    # prime adapter contracts: docstring mentions Rust twin path
    (
        "prime adapter contracts",
        "server-rust/crates/momo-messaging/src/refine.rs",
    ): "Mentioned only in a Python docstring comment; file is not opened",
    # --verify-cleanup-contract steps exit early before the runtime Docker/Cargo body
    (
        "Hosted Agent Port cleanup ownership contract",
        "server-rust/Dockerfile",
    ): "Referenced only in runtime body after --verify-cleanup-contract exits early",
    (
        "Hosted agent inbox cleanup ownership contract",
        "server/Migrations",
    ): "Referenced only in runtime body after --verify-cleanup-contract exits early",
    (
        "Agent Port tools cleanup ownership contract",
        "server/Migrations",
    ): "Referenced only in runtime body after --verify-cleanup-contract exits early",
    (
        "Hosted disconnect cleanup ownership contract",
        "server/Migrations",
    ): "Referenced only in runtime body after --verify-cleanup-contract exits early",
    (
        "Display attach cleanup ownership contract",
        "clients/web/src/features/work/DisplayObserver.tsx",
    ): "Referenced only in runtime body after --verify-cleanup-contract exits early",
    (
        "Display attach cleanup ownership contract",
        "clients/web/src/features/work/displayStream.ts",
    ): "Referenced only in runtime body after --verify-cleanup-contract exits early",
    (
        "Display attach cleanup ownership contract",
        "clients/web/src/features/work/observerStream.ts",
    ): "Referenced only in display_signaling_probe.py docstring, not opened during --verify-cleanup-contract",
    (
        "Display attach cleanup ownership contract",
        "docs/runbooks/cubesandbox-host-install.md",
    ): "Referenced only in runtime note after --verify-cleanup-contract exits early",
    (
        "Display attach cleanup ownership contract",
        "infra/cubesandbox/display-template/README.md",
    ): "Referenced only in runtime note after --verify-cleanup-contract exits early",
    (
        "Display attach cleanup ownership contract",
        "infra/cubesandbox/display-template/template.spec.json",
    ): "Referenced only in runtime body after --verify-cleanup-contract exits early",
    (
        "Display attach cleanup ownership contract",
        "scripts/display_input_e2e.py",
    ): "Referenced only in runtime note after --verify-cleanup-contract exits early",
    (
        "Display attach cleanup ownership contract",
        "scripts/display_microvm_seed.py",
    ): "Referenced only in runtime note after --verify-cleanup-contract exits early",
    (
        "Display attach cleanup ownership contract",
        "scripts/display_signaling_probe.py",
    ): "Referenced only in runtime body after --verify-cleanup-contract exits early",
    (
        "Display attach cleanup ownership contract",
        "scripts/terminal_attach_probe.py",
    ): "Mentioned only in display_signaling_probe.py docstring",
    (
        "Display attach cleanup ownership contract",
        "server-rust/bins/momo-server/src/lib.rs",
    ): "Referenced only in runtime body after --verify-cleanup-contract exits early",
    (
        "Display attach cleanup ownership contract",
        "server-rust/bins/momo-server/src/work_host_auth.rs",
    ): "Referenced only in runtime body after --verify-cleanup-contract exits early",
    (
        "Display attach cleanup ownership contract",
        "server-rust/crates/momo-t3/src/terminal_attach.rs",
    ): "Referenced only in runtime body after --verify-cleanup-contract exits early",
    (
        "Display signalling view-only contract",
        "scripts/terminal_attach_probe.py",
    ): "Mentioned only in module docstring prose; never opened",
    (
        "Display signalling red proof",
        "clients/web/src/features/work/observerStream.ts",
    ): "Mentioned only in module docstring prose; never opened",
    (
        "Display signalling red proof",
        "infra/cubesandbox/display-template/README.md",
    ): "Mentioned only in module docstring prose; never opened",
    (
        "Display signalling red proof",
        "scripts/terminal_attach_probe.py",
    ): "Mentioned only in module docstring prose; never opened",
    (
        "CubeSandbox bootstrap receiver invariants",
        "scripts/display_signaling_probe.py",
    ): "Mentioned only in module docstring prose; never opened",
    (
        "CubeSandbox bootstrap receiver invariants",
        "scripts/local_gate.sh",
    ): "Mentioned only in module docstring prose; never opened",
    (
        "CubeSandbox bootstrap receiver red proof",
        "scripts/display_signaling_probe.py",
    ): "Mentioned only in module docstring prose; never opened",
    (
        "CubeSandbox bootstrap receiver red proof",
        "scripts/local_gate.sh",
    ): "Mentioned only in module docstring prose; never opened",
    (
        "Rust OpenAPI verifier foreign-resource contract",
        "infra/rust/docker-compose.rust.build.yml",
    ): "Referenced only in runtime body after --verify-cleanup-contract exits early",
    (
        "Rust OpenAPI verifier foreign-resource contract",
        "infra/rust/docker-compose.rust.yml",
    ): "Referenced only in runtime body after --verify-cleanup-contract exits early",
    (
        "Rust OpenAPI verifier foreign-resource contract",
        "scripts/openapi_sampled_on_rust.txt",
    ): "Referenced only in runtime body after --verify-cleanup-contract exits early",
    (
        "Rust OpenAPI verifier foreign-resource contract",
        "server-rust/Dockerfile",
    ): "Referenced only in runtime body after --verify-cleanup-contract exits early",
    # local gate drift guard / runtime-db bootstrap
    (
        "local gate drift guard isolated regression",
        ".conductor/setup.sh",
    ): "Only run by ensure_runtime_env.sh when ENV_FILE is unset/.env.worktree; test passes explicit temp ENV_FILE",
    (
        "local gate drift guard isolated regression",
        "infra/rust/pitr-bindings.env.example",
    ): "Literal string asserted inside scripts/local_gate.sh auto_classify_path; file itself is not opened",
    (
        "runtime-db gate bootstrap isolated regression",
        ".conductor/setup.sh",
    ): "Only run by ensure_runtime_env.sh when ENV_FILE is unset/.env.worktree; test passes explicit temp ENV_FILE",
    # leftover check regression creates synthetic scripts/momo in $SANDBOX; live scripts/* runs container removals lint
    (
        "leftover check regression (#5606: hung daemon, run scope, -v lint)",
        "scripts/momo",
    ): "Synthetic fixture path written inside $SANDBOX; live repo scan runs via 'container removals keep -v (#5606 lint)'",
    # local gate hardening asserts string presence inside scripts/local_gate.sh
    (
        "local gate hardening isolated regression",
        "scripts/check_release_manifest.sh",
    ): "Wiring string asserted inside scripts/local_gate.sh; script itself is not executed by hardening test",
    (
        "local gate hardening isolated regression",
        "scripts/lib/oort_common.sh",
    ): "Wiring string asserted inside scripts/local_gate.sh; script itself is not executed by hardening test",
    (
        "local gate hardening isolated regression",
        "scripts/lib/oort_day2.sh",
    ): "Wiring string asserted inside scripts/local_gate.sh; script itself is not executed by hardening test",
    (
        "local gate hardening isolated regression",
        "scripts/lib/oort_doctor.sh",
    ): "Wiring string asserted inside scripts/local_gate.sh; script itself is not executed by hardening test",
    (
        "local gate hardening isolated regression",
        "scripts/oort",
    ): "Wiring string asserted inside scripts/local_gate.sh; script itself is not executed by hardening test",
    (
        "local gate hardening isolated regression",
        "scripts/tests/test_oort_day2.sh",
    ): "Wiring string asserted inside scripts/local_gate.sh; script itself is not executed by hardening test",
    (
        "local gate hardening isolated regression",
        "scripts/tests/test_oort_doctor.sh",
    ): "Wiring string asserted inside scripts/local_gate.sh; script itself is not executed by hardening test",
    (
        "local gate hardening isolated regression",
        "scripts/tests/test_pgbackrest_pitr_contract.sh",
    ): "Wiring string asserted inside scripts/local_gate.sh; script itself is not executed by hardening test",
    (
        "local gate hardening isolated regression",
        "scripts/tests/test_release_manifest.sh",
    ): "Wiring string asserted inside scripts/local_gate.sh; script itself is not executed by hardening test",
    # lint timeout regression emits stub actionlint finding string mentioning pr-ci.yml
    (
        "local gate ambient-toolchain timeout/fallback regression",
        ".github/workflows/pr-ci.yml",
    ): "Literal string printed by fake actionlint stub; workflow file itself is not opened",
    # goal claim base resolution writes synthetic docs/TRACKS.md and issue body text in $FIXTURE
    (
        "goal claim base resolution isolated regression",
        "clients/web",
    ): "Synthetic string in fixture docs/TRACKS.md and fake issue body",
    (
        "goal claim base resolution isolated regression",
        "clients/web/src/features/timeline/MessageRow.tsx",
    ): "Synthetic string in fake issue body text",
    (
        "goal claim base resolution isolated regression",
        "docs/TRACKS.md",
    ): "Synthetic fixture file created inside $FIXTURE/docs/TRACKS.md; live file is never read",
    # GitHub track guardrails passes workflow names as JSON strings to fake gh
    (
        "GitHub track guardrails isolated regression",
        ".github/workflows/policy-integrity.yml",
    ): "Fake JSON workflow_path string in synthetic gh fixture; live workflow file is not read",
    (
        "GitHub track guardrails isolated regression",
        ".github/workflows/pr-ci.yml",
    ): "Fake JSON workflow_path string in synthetic gh fixture; live workflow file is not read",
    # oort doctor diagnostic prose strings
    (
        "oort doctor contract (#2124)",
        "docs/SELF_HOST.md",
    ): "Mentioned only in doctor human-guidance fix messages; file is never opened",
    (
        "oort doctor contract (#2124)",
        "infra/rust/docker-compose.push.yml",
    ): "Mentioned only in doctor outbox diagnostic text; file is never opened",
    # public edge contract: transitive guidance strings from scripts/self_host_env.sh
    (
        "public edge contract (#2124)",
        "docs/SELF_HOST.md",
    ): "Printed only in scripts/self_host_env.sh guidance text",
    (
        "public edge contract (#2124)",
        "docs/SELF_HOST_AGENT.md",
    ): "Printed only in scripts/self_host_env.sh guidance text",
    (
        "public edge contract (#2124)",
        "infra/hermes",
    ): "Mentioned only in scripts/self_host_env.sh --help text",
    (
        "public edge contract (#2124)",
        "infra/hermes/config.yaml",
    ): "Mentioned only in scripts/self_host_env.sh --help text",
    (
        "public edge contract (#2124)",
        "infra/railway/railway.json",
    ): "Only used in scripts/self_host_env.sh --railway mode, not exercised by test_public_edge.sh",
    (
        "public edge contract (#2124)",
        "infra/rust",
    ): "Parent directory normalized by scripts/self_host_env.sh; concrete compose/Caddyfile inputs under it are matched",
    (
        "public edge contract (#2124)",
        "infra/rust/docker-compose.host-network.yml",
    ): "Only used in scripts/self_host_env.sh --platform host-network, not exercised by test_public_edge.sh",
    (
        "platform template contract — Railway (#2297 · ADR-0184 D5)",
        "scripts/tests/fixtures",
    ): "Docker bind-mount parent directory; the actual scripts read under it (hermes_image_guard_*.py) are explicitly matched",
    (
        "public edge contract (#2124)",
        "releases/latest.json",
    ): "Only used in scripts/self_host_env.sh --published-image lookup, not exercised by test_public_edge.sh",
    (
        "public edge contract (#2124)",
        "scripts/oort",
    ): "Printed only in scripts/self_host_env.sh operator guidance text",
    (
        "public edge contract (#2124)",
        "server-rust/Dockerfile",
    ): "Mentioned only in scripts/self_host_env.sh comments/guidance; not opened by test_public_edge.sh",
    # AWS / Cloudflare recipe tests read $AWS_DIR/README.md and $RECIPE/README.md (not repo-root README.md)
    (
        "platform template contract — AWS Lightsail/EC2 T1 (SH-11c · #2377 · ADR-0184 D1)",
        "README.md",
    ): "Basename inside infra/aws/README.md (covered by infra/aws/*), not repo-root README.md",
    (
        "platform template contract — Cloudflare T3 (SH-11d · #2386 · ADR-0184 D1)",
        "README.md",
    ): "Basename inside infra/cloudflare/README.md (covered by infra/cloudflare/*), not repo-root README.md",
    # PR CI track/contract wiring regression (#6314): workflow run: wiring strings asserted inside pr-ci.yml / security-nightly.yml
    (
        "PR CI track/contract wiring regression",
        "clients/mobile/scripts/check-maestro-syntax.sh",
    ): "Workflow run: string asserted inside .github/workflows/pr-ci.yml (maestro_syntax/node_mobile) and synthetic classifier fixture; script itself is not opened or executed",
    (
        "PR CI track/contract wiring regression",
        "scripts/check_cargo_licenses.sh",
    ): "Workflow run: string asserted inside .github/workflows/pr-ci.yml (rust job); script itself is not opened or executed",
    (
        "PR CI track/contract wiring regression",
        "scripts/design_preflight_web.sh",
    ): "Workflow run: string asserted inside .github/workflows/pr-ci.yml (node_web job) and synthetic classifier fixture; script itself is not opened or executed",
    (
        "PR CI track/contract wiring regression",
        "scripts/tests/test_github_track_guardrails.sh",
    ): "Workflow run: string asserted inside .github/workflows/pr-ci.yml (guard_track_guardrails, excluded from policy) and security-nightly.yml (guard-red-proofs), plus synthetic classifier fixture; script itself is not opened or executed",
    (
        "PR CI track/contract wiring regression",
        "scripts/tests/test_security_claims.sh",
    ): "Workflow run: string asserted inside .github/workflows/pr-ci.yml (guard_security_claims) and security-nightly.yml (guard-red-proofs), plus synthetic classifier fixture; script itself is not opened or executed",
    (
        "PR CI track/contract wiring regression",
        "scripts/tests/test_security_pack.sh",
    ): "Workflow run: string asserted inside .github/workflows/pr-ci.yml (guard_security_pack, excluded from security_pack) and security-nightly.yml (guard-red-proofs), plus synthetic classifier fixture; script itself is not opened or executed",
    (
        "PR CI track/contract wiring regression",
        "scripts/tests/test_unsafe_policy_gate.sh",
    ): "Workflow run: string asserted inside .github/workflows/pr-ci.yml (guard_unsafe_policy) and security-nightly.yml (guard-red-proofs), plus synthetic classifier fixture; script itself is not opened or executed",
}

# Steps whose own test fixture files intentionally enumerate synthetic repo path
# strings as classifier/routing test data rather than opening those live files:
#   - test_policy_integrity_gate.sh: passes fake GitHub PR changed-files JSON
#     to verify_policy_integrity.sh (live files are never opened).
#   - test_pr_ci_guardrails.sh: passes fake PR changed-files JSON to the
#     extracted pr-ci classifier (actual live inputs are matched by patterns).
#   - test_local_gate_path_routing.sh: creates probe paths in mktemp repos for
#     every single step in docs_pr_step_rule().
SYNTHETIC_FIXTURE_STRING_STEPS: dict[str, tuple[set[str], str]] = {
    "trusted policy integrity isolated regression": (
        {
            ".github/labels.json",
            ".github/workflows/pr-ci.yml",
            "AGENTS.md",
            "CONTRIBUTING.md",
            "deny.toml",
            "docs/GITHUB_OPS.md",
            "docs/LOCAL_PR_GATE.md",
            "docs/TRACKS.md",
            "docs/adr/0153-ci-stack-selfhosted-runners.md",
            "osv-scanner.toml",
            "scripts/check_advisories.py",
            "scripts/check_branch_skew.sh",
            "scripts/github_bootstrap.sh",
            "scripts/local_gate.sh",
            "scripts/tests/fixtures/advisories/smallvec-1.6.0.Cargo.lock.fixture",
            "scripts/tests/test_advisory_gate.sh",
            "scripts/tests/test_license_gate.sh",
            "scripts/tests/test_trusted_policy_runner.sh",
            "scripts/verify_policy_integrity_from_base.sh",
        },
        "Fake PR changed-files JSON strings fed to verify_policy_integrity.sh --evaluate; live files are never opened",
    ),
    "PR CI track/contract wiring regression": (
        {
            ".github/ISSUE_TEMPLATE/chore.md",
            ".github/labels.json",
            ".gitleaksignore",
            "CHANGELOG.md",
            "CONTRIBUTING.md",
            "NOTICE",
            "README.md",
            "SECURITY.md",
            "clients/mobile",
            "clients/mobile/maestro",
            "clients/mobile/maestro/00-login.yaml",
            "clients/mobile/measure/run-enter.sh",
            "clients/mobile/measure/sheet-drag-run.mjs",
            "clients/mobile/package.json",
            "clients/mobile/scripts/install_maestro.sh",
            "clients/mobile/scripts/lane-api-ctl.mjs",
            "clients/mobile/scripts/lane-phone.sh",
            "clients/mobile/scripts/measure.sh",
            "clients/web",
            "clients/web/src/lib/session.ts",
            "deny.toml",
            "docs/GITHUB_OPS.md",
            "docs/LOCAL_PR_GATE.md",
            "docs/TRACKS.md",
            "docs/adr/0153-ci-stack-selfhosted-runners.md",
            "docs/adr/0214-security-claims-need-tests.md",
            "docs/api/command-suggest-settings-open.golden.json",
            "docs/api/human-control-signing-v4.vectors.json",
            "docs/api/openapi.yaml",
            "docs/api/refresh-proof.vector.json",
            "docs/api/work-instruction.golden.json",
            "docs/security/README.ko.md",
            "docs/security/claims.yaml",
            "infra/rust/docker-compose.rust.yml",
            "infra/security-pack",
            "infra/security-pack/nightly-quarantine.txt",
            "infra/security-pack/selection.txt",
            "legal/generated/spdx-texts",
            "legal/generated/spdx-texts/MIT.txt",
            "osv-scanner.toml",
            "package.json",
            "packages/momo-core/src/features/ai/aiHubModel.ts",
            "packages/momo-core/src/i18n/tooling/direct-copy-baseline.json",
            "packages/momo-core/src/i18n/tooling/direct-copy.mjs",
            "packages/momo-core/src/lib/api.ts",
            "scripts/check_advisories.py",
            "scripts/check_ghcr_notice_bundle.sh",
            "scripts/check_npm_licenses.mjs",
            "scripts/check_security_claims.py",
            "scripts/check_track_alignment.sh",
            "scripts/check_unsafe_policy.py",
            "scripts/design_preflight_core.mjs",
            "scripts/github_track_guardrails.sh",
            "scripts/local_gate.sh",
            "scripts/tests",
            "scripts/tests/test_advisory_gate.sh",
            "scripts/tests/test_ghcr_notice_bundle.sh",
            "server/Fixtures/plugin-manifests/drive.json",
        },
        "Synthetic PR changed-files JSON classifier fixtures or workflow grep strings; live files are not opened",
    ),
}


def parse_rules(gate_text: str) -> dict[str, tuple[str, list[str]]]:
    start = gate_text.index("docs_pr_step_rule() {")
    end = gate_text.index("\ndocs_pr_should_run()", start)
    lines = gate_text[start:end].splitlines()
    rules: dict[str, tuple[str, list[str]]] = {}
    i = 0
    while i < len(lines):
        line = lines[i]
        if re.match(r'^\s{4}"', line):
            arm_header = line
            while not arm_header.rstrip().endswith(")"):
                i += 1
                arm_header += "\n" + lines[i]
            labels = re.findall(r'"([^"]+)"', arm_header)
            body_lines: list[str] = []
            i += 1
            while i < len(lines) and not re.match(r"^\s{6};;\s*$", lines[i]):
                body_lines.append(lines[i])
                i += 1
            body = "\n".join(body_lines)
            mode_m = re.search(r'DOCS_STEP_MODE="([^"]+)"', body)
            mode = mode_m.group(1) if mode_m else "unknown"
            pats: list[str] = []
            pat_m = re.search(r"DOCS_STEP_PATTERNS=\((.*?)\)", body, re.S)
            if pat_m:
                pats = re.findall(r'"([^"]+)"', pat_m.group(1))
            for lbl in labels:
                rules[lbl] = (mode, pats)
        i += 1
    return rules


def list_docs_full_steps(gate_script: Path, rules: dict[str, tuple[str, list[str]]]) -> list[tuple[str, str]]:
    out = subprocess.check_output(
        ["bash", str(gate_script), "--profile", "docs-full", "--list"],
        cwd=REPO_ROOT,
        text=True,
    )
    planned: list[tuple[str, str]] = []
    in_planned = False
    for line in out.splitlines():
        if line == "planned commands:":
            in_planned = True
            continue
        if line == "skipped commands:":
            in_planned = False
            continue
        if in_planned and re.match(r"^  \d+\. ", line):
            rest = re.sub(r"^  \d+\. ", "", line)
            matched_lbl = None
            cmd = ""
            for lbl in sorted(rules.keys(), key=len, reverse=True):
                if rest.startswith(lbl + ": "):
                    matched_lbl = lbl
                    cmd = rest[len(lbl) + 2 :]
                    break
            if matched_lbl is None:
                raise RuntimeError(
                    f"docs-full step has no explicit arm in docs_pr_step_rule(): {rest[:120]}"
                )
            planned.append((matched_lbl, cmd))
    return planned


def matches_any(token: str, patterns: list[str]) -> bool:
    t = token.rstrip("/")
    for pat in patterns:
        if fnmatch.fnmatchcase(t, pat) or fnmatch.fnmatchcase(token, pat):
            return True
        if pat.endswith("/*") and t == pat[:-2]:
            return True
    return False


def extract_repo_tokens(text: str) -> set[str]:
    tokens: set[str] = set()
    for m in DIR_TOKEN_RE.finditer(text):
        tok = m.group(1).rstrip(".,;:)'\"")
        tokens.add(tok)
    for m in FILE_TOKEN_RE.finditer(text):
        tokens.add(m.group(1))
    for m in re.finditer(
        r'(?:REPO_ROOT|ROOT|repo_root|root)((?:\s*/\s*["\'][^"\']+["\'])+)',
        text,
    ):
        segs = re.findall(r'["\']([^"\']+)["\']', m.group(1))
        if segs:
            tokens.add("/".join(segs))
    for m in re.finditer(
        r'os\.path\.join\((?:REPO_ROOT|ROOT|repo_root|root)((?:\s*,\s*["\'][^"\']+["\'])+)\)',
        text,
    ):
        segs = re.findall(r'["\']([^"\']+)["\']', m.group(1))
        if segs:
            tokens.add("/".join(segs))
    return tokens


def strip_comments(text: str) -> str:
    return "\n".join(
        ln for ln in text.splitlines() if not ln.lstrip().startswith("#")
    )


def audit(gate_script: Path) -> list[str]:
    errors: list[str] = []
    gate_text = gate_script.read_text(encoding="utf-8")
    rules = parse_rules(gate_text)
    steps = list_docs_full_steps(gate_script, rules)

    seen_step_labels = {lbl for lbl, _ in steps}
    for rule_lbl in sorted(rules.keys()):
        if rule_lbl not in seen_step_labels:
            errors.append(f"stale rule in docs_pr_step_rule() not present in docs-full: {rule_lbl!r}")

    used_exemptions: set[tuple[str, str]] = set()
    used_bulk: dict[str, set[str]] = {k: set() for k in SYNTHETIC_FIXTURE_STRING_STEPS}

    for lbl, cmd in steps:
        mode, pats = rules[lbl]
        if mode == "always":
            continue
        if mode != "paths":
            errors.append(f"step {lbl!r} has unexpected DOCS_STEP_MODE={mode!r}")
            continue

        # Syntax loops: verify every concrete file listed in the command matches the step's patterns
        if lbl in ("shell syntax", "python syntax"):
            for tok in sorted(extract_repo_tokens(cmd)):
                if (REPO_ROOT / tok).exists() and not matches_any(tok, pats):
                    errors.append(
                        f"[{lbl}] listed file {tok!r} is NOT covered by patterns {pats}"
                    )
            continue

        # Path routing test itself intentionally creates synthetic probe paths for every rule
        if lbl == "local gate docs path routing regression (#6289)":
            continue

        cmd_tokens = extract_repo_tokens(cmd)
        invoked: list[str] = []
        for m in CMD_INVOKE_RE.finditer(cmd):
            sc = m.group(1)
            if sc != "scripts/local_gate.sh" and sc not in invoked and (REPO_ROOT / sc).is_file():
                invoked.append(sc)

        all_tokens = set(cmd_tokens)
        seen_scripts = set(invoked)
        queue = list(invoked)
        while queue:
            sc = queue.pop(0)
            txt = (REPO_ROOT / sc).read_text(encoding="utf-8", errors="replace")
            nc = strip_comments(txt)
            all_tokens.update(extract_repo_tokens(nc))
            # Only follow real command-position invocations (ignore grep/echo strings)
            for line in nc.splitlines():
                ls = line.lstrip()
                if ls.startswith(("grep ", "grep\t", "echo ", "printf ", "pass ", "fail ", "note ")):
                    continue
                for sm in SUB_INVOKE_RE.finditer(line):
                    sub = sm.group(1)
                    if sub != "scripts/local_gate.sh" and sub not in seen_scripts and (REPO_ROOT / sub).is_file():
                        seen_scripts.add(sub)
                        queue.append(sub)

        for tok in sorted(all_tokens):
            if any(c in tok for c in "*?[{}$"):
                continue
            if not (REPO_ROOT / tok).exists():
                continue
            if matches_any(tok, pats):
                continue
            if (lbl, tok) in EXEMPTIONS:
                reason = EXEMPTIONS[(lbl, tok)].strip()
                if not reason:
                    errors.append(f"[{lbl}] exemption for {tok!r} has an empty reason")
                used_exemptions.add((lbl, tok))
                continue
            if lbl in SYNTHETIC_FIXTURE_STRING_STEPS and tok in SYNTHETIC_FIXTURE_STRING_STEPS[lbl][0]:
                used_bulk[lbl].add(tok)
                continue
            errors.append(
                f"[{lbl}] script references existing repo path {tok!r} which matches NO pattern in docs_pr_step_rule() and has NO reasoned exemption"
            )

    # Check for stale exemptions (only when auditing the real gate script)
    if gate_script.resolve() == (REPO_ROOT / "scripts/local_gate.sh").resolve():
        for key in sorted(EXEMPTIONS.keys()):
            if key not in used_exemptions:
                errors.append(f"stale exemption (no longer triggered): {key[0]!r} -> {key[1]!r}")
        for lbl, (toks, reason) in SYNTHETIC_FIXTURE_STRING_STEPS.items():
            if not reason.strip():
                errors.append(f"bulk exemption for {lbl!r} has an empty reason")
            stale = toks - used_bulk[lbl]
            if stale:
                errors.append(f"stale bulk exemption(s) for {lbl!r}: {sorted(stale)}")

    return errors


def self_test() -> int:
    """Mutate scratch copies of scripts/local_gate.sh by deleting real patterns
    and prove the auditor fails on each mutation."""
    orig = (REPO_ROOT / "scripts/local_gate.sh").read_text(encoding="utf-8")
    mutations = [
        (
            "drop scripts/security_pack.sh from PR CI wiring",
            '        "scripts/security_pack.sh"\n',
            "scripts/security_pack.sh",
        ),
        (
            "drop server-rust/Dockerfile.dockerignore from Rust image publication",
            '        "server-rust/Dockerfile.dockerignore"\n',
            "server-rust/Dockerfile.dockerignore",
        ),
        (
            "drop clients/mobile/scripts/lane-phone.sh from PITR contract",
            '        "clients/mobile/scripts/lane-phone.sh"\n',
            "clients/mobile/scripts/lane-phone.sh",
        ),
        (
            "drop scripts/verify_backup_restore_rehearsal.sh from pg_dump contract",
            '        "scripts/verify_backup_restore_rehearsal.sh"\n',
            "scripts/verify_backup_restore_rehearsal.sh",
        ),
    ]
    with tempfile.TemporaryDirectory(prefix="momo-step-reads-selftest.") as tmp:
        for name, needle, expect_tok in mutations:
            if needle not in orig:
                print(f"[step-reads-audit] FAIL self-test anchor missing: {name}", file=sys.stderr)
                return 1
            mutated_text = orig.replace(needle, "", 1)
            mut_path = Path(tmp) / "local_gate.sh"
            mut_path.write_text(mutated_text, encoding="utf-8")
            os.chmod(mut_path, 0o755)
            errs = audit(mut_path)
            if not any(expect_tok in e for e in errs):
                print(
                    f"[step-reads-audit] FAIL self-test mutation '{name}' was NOT caught (got: {errs})",
                    file=sys.stderr,
                )
                return 1
            print(f"[step-reads-audit] PASS self-test mutation caught RED: {name}")
    return 0


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument(
        "--gate-script",
        default=str(REPO_ROOT / "scripts/local_gate.sh"),
        help="Path to local_gate.sh to audit",
    )
    ap.add_argument(
        "--self-test",
        action="store_true",
        help="Run mutation proofs confirming dropped rules turn the audit RED",
    )
    args = ap.parse_args()

    errs = audit(Path(args.gate_script))
    if errs:
        for e in errs:
            print(f"[step-reads-audit] FAIL: {e}", file=sys.stderr)
        print(f"[step-reads-audit] FAIL ({len(errs)} violation(s))", file=sys.stderr)
        return 1
    print(f"[step-reads-audit] PASS all docs-full step script reads match docs_pr_step_rule() or reasoned exemptions")

    if args.self_test:
        return self_test()
    return 0


if __name__ == "__main__":
    sys.exit(main())
