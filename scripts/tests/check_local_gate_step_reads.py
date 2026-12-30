#!/usr/bin/env python3
"""#6289 mechanical audit: verify every repo path read by a docs PR-tier step
is matched by its `docs_pr_step_rule()` pattern (or explicitly exempted with a
written reason).

Prevents the class of bug where a gate script starts reading another repo file
(e.g. a second workflow, entrypoint, or sibling script) while `local_gate.sh`'s
path rule stays narrow and silently skips the step on PRs editing that file.

Usage:
  python3 scripts/tests/check_local_gate_step_reads.py [--repo-root PATH] [--gate-script PATH] [--self-test]
"""
from __future__ import annotations

import argparse
import ast
import fnmatch
import os
from pathlib import Path
import posixpath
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
    ".claude",
    ".conductor",
)

TOP_FILES = (
    "AGENTS.md",
    "CONTRIBUTING.md",
    "README.md",
    "CHANGELOG.md",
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
    + r")/[A-Za-z0-9_.*@-]+(?:/[A-Za-z0-9_.*@-]+)*)"
)
TOP_DIRS_SET = frozenset(TOP_DIRS)
TOP_FILES_SET = frozenset(TOP_FILES)
ROOT_VAR_NAMES = frozenset(
    ("REPO_ROOT", "ROOT", "ROOT_DIR", "OORT_ROOT", "CONTRACT_ROOT", "repo_root", "root")
)

# #6339 / #6379: exact set of docs PR-tier path-matched step names that still contain
# at least one dynamic repo-path expression or dynamic script invocation that
# simple variable-assignment + concatenation tracing cannot resolve statically.
# Comparing by step-name set (instead of count) catches a new untraceable step even
# when an existing baseline step is fixed in the same change.
UNTRACEABLE_STEP_BASELINE: frozenset[str] = frozenset(
    {
        "PR CI track/contract wiring regression",
        "Rust image publication contract",
        # #7148: scripts/migration_number.sh resolves "$TOP/$DIR" (a sandbox repo in the test)
        "migration number allocator next/check/move regression (#6827)",
        "goal claim base resolution isolated regression",
        "hermes adapter contracts",
        "huddle media server installer contract (#2799 · ADR-0122 D-H10..D-H17)",
        "platform template contract — Fly T1 (SH-11b · ADR-0184 D1/D5)",
        "platform template contract — Railway (#2297 · ADR-0184 D5)",
        "public edge contract (#2124)",
        "python contract tests (openapi shape + agent seed policy)",
        "security claims lint regression (red proofs)",
        # #8031: modules.py joins the selected package under server-rust/{bins,crates}; the step's server-rust/* pattern covers it
        "security pack contract & red proofs (#4241)",
        "self-host day-2 contract (#2124)",
        "unsafe_code policy gate regression (red proofs)",
    }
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
    # compose env template gate regression runs check_compose_env_templates.sh via $GUARD; same label/prose strings
    (
        "compose env template gate regression (red proofs: #1246 reintroduced, empty value, untabled file)",
        "AGENTS.md",
    ): "Mentioned only in NON_COMPOSE_ENV_TEMPLATES prose reason string inside check_compose_env_templates.sh",
    (
        "compose env template gate regression (red proofs: #1246 reintroduced, empty value, untabled file)",
        "Makefile",
    ): "Mentioned only in NON_COMPOSE_ENV_TEMPLATES prose reason string inside check_compose_env_templates.sh",
    (
        "compose env template gate regression (red proofs: #1246 reintroduced, empty value, untabled file)",
        "docs/SELF_HOST.md",
    ): "Mentioned only in RENDERINGS label string inside check_compose_env_templates.sh; file is never opened",
    (
        "compose env template gate regression (red proofs: #1246 reintroduced, empty value, untabled file)",
        "docs/SELF_HOST_AGENT.md",
    ): "Mentioned only in RENDERINGS label string inside check_compose_env_templates.sh; file is never opened",
    (
        "compose env template gate regression (red proofs: #1246 reintroduced, empty value, untabled file)",
        "docs/cicd/12-push-relay-deploy-runbook.md",
    ): "Mentioned only in RENDERINGS label string inside check_compose_env_templates.sh; file is never opened",
    (
        "compose env template gate regression (red proofs: #1246 reintroduced, empty value, untabled file)",
        "docs/runbooks/pgbackrest-pitr.md",
    ): "Mentioned only in RENDERINGS label string inside check_compose_env_templates.sh; file is never opened",
    (
        "compose env template gate regression (red proofs: #1246 reintroduced, empty value, untabled file)",
        "scripts/tests",
    ): "Directory existence guard [ -d scripts/tests ] inside check_compose_env_templates.sh; concrete contract test scripts are explicitly matched",
    # json syntax runs `find docs/research/11-agent-runtime/fixtures server/Fixtures -name "*.json"`
    (
        "json syntax",
        "docs/research/11-agent-runtime/fixtures",
    ): "Parent directory argument to find -name '*.json'; any JSON file under it matches *.json",
    (
        "json syntax",
        "server/Fixtures",
    ): "Parent directory argument to find -name '*.json'; any JSON file under it matches *.json",
    # removed-tree script lint regression builds synthetic fixtures in $T
    (
        "removed-tree script lint regression (red proofs)",
        "scripts/github_bootstrap.sh",
    ): "Literal allowlist entry inside scripts/check_removed_tree_refs.sh; live repo scan runs via removed-tree script lint",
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
    # security claims regression transitively follows scripts/check_security_claims.py via $GATE;
    # prefix strings in check_security_claims.py are checked with startswith(), never opened as paths
    (
        "security claims lint regression (red proofs)",
        ".github/workflows",
    ): "Directory prefix checked via startswith('.github/workflows/') inside check_security_claims.py",
    (
        "security claims lint regression (red proofs)",
        "clients/mobile",
    ): "TS_ROOTS prefix string inside check_security_claims.py; live test files are resolved from claims.yaml",
    (
        "security claims lint regression (red proofs)",
        "clients/web",
    ): "TS_ROOTS prefix string inside check_security_claims.py; live test files are resolved from claims.yaml",
    (
        "security claims lint regression (red proofs)",
        "packages/momo-core",
    ): "TS_ROOTS prefix string inside check_security_claims.py; live test files are resolved from claims.yaml",
    (
        "security claims lint regression (red proofs)",
        "scripts/tests",
    ): "Prefix string checked via startswith('scripts/tests/') inside check_security_claims.py",
    # docs command gate regression runs check_docs_commands.py (already always-on) + synthetic trees in $SANDBOX_ROOT
    (
        "docs command gate regression (red proofs: #1472 fmt form, deleted executor, unknown profile/target/script/flag)",
        "AGENTS.md",
    ): "String checked inside check_docs_commands.py GATED_DOCS; live repo coverage runs always-on via docs command drift contract",
    (
        "docs command gate regression (red proofs: #1472 fmt form, deleted executor, unknown profile/target/script/flag)",
        "CONTRIBUTING.md",
    ): "String checked inside check_docs_commands.py GATED_DOCS; live repo coverage runs always-on via docs command drift contract",
    (
        "docs command gate regression (red proofs: #1472 fmt form, deleted executor, unknown profile/target/script/flag)",
        "docs/NEXT_CHANNEL.md",
    ): "String checked inside check_docs_commands.py GATED_DOCS; live repo coverage runs always-on via docs command drift contract",
    (
        "docs command gate regression (red proofs: #1472 fmt form, deleted executor, unknown profile/target/script/flag)",
        "docs/runbooks/*.md",
    ): "GATED_GLOBS pattern inside check_docs_commands.py; live repo coverage runs always-on via docs command drift contract",
    (
        "docs command gate regression (red proofs: #1472 fmt form, deleted executor, unknown profile/target/script/flag)",
        "infra/rust",
    ): "Default compose directory string inside check_docs_commands.py; live repo coverage runs always-on via docs command drift contract",
    (
        "docs command gate regression (red proofs: #1472 fmt form, deleted executor, unknown profile/target/script/flag)",
        "scripts/*",
    ): "Glob string inside check_docs_commands.py; live repo coverage runs always-on via docs command drift contract",
    (
        "docs command gate regression (red proofs: #1472 fmt form, deleted executor, unknown profile/target/script/flag)",
        "scripts/momo",
    ): "Example script name inside check_docs_commands.py; live repo coverage runs always-on via docs command drift contract",
    (
        "docs command gate regression (red proofs: #1472 fmt form, deleted executor, unknown profile/target/script/flag)",
        "infra/*.yml",
    ): "Synthetic glob pattern inside $SANDBOX_ROOT; live repo has no infra/*.yml files",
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
        "infra/livekit.yaml",
    ): "Output path written inside isolated fixtures by --huddle; committed infra/livekit.yaml is gated by test_livekit_node_ip.sh",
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
        "infra/livekit.yaml",
    ): "Only written by scripts/self_host_env.sh --huddle, not exercised by test_self_host_build_sha.sh",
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
        "Display signalling red proof",
        "clients/web/src/features/work/observerStream.ts",
    ): "Mentioned only in module docstring prose; never opened",
    (
        "Display signalling red proof",
        "infra/cubesandbox/display-template/README.md",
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
        "docs/api/openapi.yaml",
    ): "Referenced only in runtime body after --verify-cleanup-contract exits early",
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
        "scripts/openapi_shape_check.py",
    ): "Referenced only in runtime body after --verify-cleanup-contract exits early",
    (
        "Rust OpenAPI verifier foreign-resource contract",
        "scripts/sample_expression_contract.py",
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
        "clients/*",
    ): "Literal auto_classify_path glob string asserted inside scripts/local_gate.sh; files under clients/ are not opened",
    (
        "local gate drift guard isolated regression",
        "clients/iOS/*",
    ): "Historical deleted-tree glob probe passed to auto_classify_path in test_local_gate_drift_guard.sh",
    (
        "local gate drift guard isolated regression",
        "infra/rust/backup*.env.example",
    ): "Literal auto_classify_path glob string asserted inside scripts/local_gate.sh; files are not opened",
    (
        "local gate drift guard isolated regression",
        "infra/rust/pitr-bindings.env.example",
    ): "Literal string asserted inside scripts/local_gate.sh auto_classify_path; file itself is not opened",
    (
        "local gate drift guard isolated regression",
        "scripts/mock_hermes.py*",
    ): "Process command-line match pattern inside scripts/runtime_process_guard.sh; script itself is not opened",
    (
        "runtime-db gate bootstrap isolated regression",
        ".conductor/setup.sh",
    ): "Only run by ensure_runtime_env.sh when ENV_FILE is unset/.env.worktree; test passes explicit temp ENV_FILE",
    (
        "runtime-db gate bootstrap isolated regression",
        "server-rust/Cargo.toml",
    ): "Argument passed to stub cargo inside verify_huddle_lifecycle.sh during libpq lookup regression; file is not opened",
    # leftover check regression creates synthetic scripts/momo in $SANDBOX; live scripts/* runs container removals lint
    (
        "leftover check regression (#5606: hung daemon, run scope, -v lint)",
        "scripts/compose_janitor.sh",
    ): "Allowlist literal string inside scripts/check_docker_rm_volumes.sh; live repo scan runs via 'container removals keep -v (#5606 lint)'",
    (
        "leftover check regression (#5606: hung daemon, run scope, -v lint)",
        "scripts/momo",
    ): "Synthetic fixture path written inside $SANDBOX; live repo scan runs via 'container removals keep -v (#5606 lint)'",
    (
        "leftover check regression (#5606: hung daemon, run scope, -v lint)",
        "scripts/run_pitr_gated_migrate.sh",
    ): "Allowlist literal string inside scripts/check_docker_rm_volumes.sh; live repo scan runs via 'container removals keep -v (#5606 lint)'",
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
        ".conductor/setup.sh",
    ): "Only run by goal_claim.sh when a real worktree is created outside the isolated fake-origin fixture",
    (
        "goal claim base resolution isolated regression",
        "clients/mobile",
    ): "Ownership hint string printed by scripts/goal_claim.sh; files under clients/mobile are not opened",
    (
        "goal claim base resolution isolated regression",
        "clients/mobile/**",
    ): "Synthetic ownership glob in fixture docs/TRACKS.md inside $FIXTURE",
    (
        "goal claim base resolution isolated regression",
        "clients/web",
    ): "Synthetic string in fixture docs/TRACKS.md and fake issue body",
    (
        "goal claim base resolution isolated regression",
        "clients/web/**",
    ): "Synthetic ownership glob in fixture docs/TRACKS.md inside $FIXTURE",
    (
        "goal claim base resolution isolated regression",
        "clients/web/src/features/timeline/MessageRow.tsx",
    ): "Synthetic string in fake issue body text",
    (
        "goal claim base resolution isolated regression",
        "docs/TRACKS.md",
    ): "Synthetic fixture file created inside $FIXTURE/docs/TRACKS.md; live file is never read",
    (
        "goal claim base resolution isolated regression",
        "scripts/**",
    ): "Synthetic ownership glob in fixture docs/TRACKS.md inside $FIXTURE",
    (
        "goal claim base resolution isolated regression",
        "server-rust/**",
    ): "Synthetic ownership glob in fixture docs/TRACKS.md inside $FIXTURE",
    # GitHub track guardrails passes workflow names as JSON strings to fake gh
    (
        "GitHub track guardrails isolated regression",
        ".github/workflows/policy-integrity.yml",
    ): "Fake JSON workflow_path string in synthetic gh fixture; live workflow file is not read",
    (
        "GitHub track guardrails isolated regression",
        ".github/workflows/pr-ci.yml",
    ): "Fake JSON workflow_path string in synthetic gh fixture; live workflow file is not read",
    # oort doctor diagnostic prose strings and unused non-doctor scripts/oort branch
    (
        "oort doctor contract (#2124)",
        "docs/SELF_HOST.md",
    ): "Mentioned only in doctor human-guidance fix messages; file is never opened",
    (
        "oort doctor contract (#2124)",
        "infra/rust/docker-compose.push.yml",
    ): "Mentioned only in doctor outbox diagnostic text; file is never opened",
    (
        "oort doctor contract (#2124)",
        "scripts/lib/oort_day2.sh",
    ): "Sourced by scripts/oort only for non-doctor subcommands (status/logs/upgrade/backup/restore/member)",
    (
        "oort doctor contract (#2124)",
        "scripts/self_host_pg_dump.sh",
    ): "Mentioned only in scripts/oort usage help text; never executed by oort doctor",
    (
        "oort doctor contract (#2124)",
        "scripts/self_host_pg_restore.sh",
    ): "Mentioned only in scripts/oort usage help text; never executed by oort doctor",
    # oort day-2 contract sources oort_doctor.sh only for the helpers under oort_upgrade_refresh_edges (#4253)
    (
        "self-host day-2 contract (#2124)",
        "docs/SELF_HOST.md",
    ): "Mentioned only in doctor guidance messages inside sourced oort_doctor.sh; file is never opened",
    (
        "self-host day-2 contract (#2124)",
        "infra/rust/docker-compose.push.yml",
    ): "Mentioned only in doctor outbox diagnostic text inside sourced oort_doctor.sh; file is never opened",
    (
        "self-host day-2 contract (#2124)",
        "infra/rust/sql/bootstrap_runtime_roles.sql",
    ): "Read by the doctor's stack checks, which the day-2 test never reaches (no stack runs); owned by the oort doctor step",
    (
        "self-host day-2 contract (#2124)",
        "server/Migrations",
    ): "Counted by the doctor's T2 stack checks, which the day-2 test never reaches; owned by the oort doctor step",
    # oort doctor outbox verdict sources oort_doctor.sh only to unit-test oort_doctor_classify_outbox / apply_outbox_query / outbox_sql in isolation
    (
        "oort doctor outbox verdict (#2264)",
        "docs/SELF_HOST.md",
    ): "Mentioned only in doctor guidance messages inside sourced oort_doctor.sh; never opened by outbox unit test",
    (
        "oort doctor outbox verdict (#2264)",
        "infra/rust/Caddyfile.local",
    ): "Referenced only in non-outbox functions of sourced oort_doctor.sh; never opened by test_oort_doctor_outbox.sh",
    (
        "oort doctor outbox verdict (#2264)",
        "infra/rust/docker-compose.push.yml",
    ): "Mentioned only in doctor outbox diagnostic text; file is never opened",
    (
        "oort doctor outbox verdict (#2264)",
        "infra/rust/docker-compose.rust.build.yml",
    ): "Referenced only in non-outbox functions of sourced oort_doctor.sh; never opened by test_oort_doctor_outbox.sh",
    (
        "oort doctor outbox verdict (#2264)",
        "infra/rust/docker-compose.rust.yml",
    ): "Referenced only in non-outbox functions of sourced oort_doctor.sh; never opened by test_oort_doctor_outbox.sh",
    (
        "oort doctor outbox verdict (#2264)",
        "infra/rust/local.override.yml",
    ): "Referenced only in non-outbox functions of sourced oort_doctor.sh; never opened by test_oort_doctor_outbox.sh",
    (
        "oort doctor outbox verdict (#2264)",
        "infra/rust/sql/bootstrap_runtime_roles.sql",
    ): "Referenced only in non-outbox functions of sourced oort_doctor.sh; never opened by test_oort_doctor_outbox.sh",
    (
        "oort doctor outbox verdict (#2264)",
        "releases/latest.json",
    ): "Referenced only in non-outbox functions of sourced oort_doctor.sh; never opened by test_oort_doctor_outbox.sh",
    (
        "oort doctor outbox verdict (#2264)",
        "scripts/self_host_env.sh",
    ): "Referenced only in non-outbox functions of sourced oort_doctor.sh; never opened by test_oort_doctor_outbox.sh",
    (
        "oort doctor outbox verdict (#2264)",
        "server/Migrations",
    ): "Referenced only in non-outbox migration-count check of sourced oort_doctor.sh; never opened by test_oort_doctor_outbox.sh",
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
        "infra/livekit.yaml",
    ): "Only written by scripts/self_host_env.sh --huddle, not exercised by test_public_edge.sh",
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
        "self-host pg_dump operator contract",
        "scripts/oort",
    ): "Printed only in momo_t2_done_condition_line() inside scripts/lib/pg_dump_custom.sh; never opened or executed",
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
    # #7148: newly wired tool tests and the workflow lines that run them
    (
        "PR CI track/contract wiring regression",
        "scripts/check_migration_numbers.sh",
    ): "Workflow run: string asserted inside .github/workflows/pr-ci.yml (alignment job, merged-tree --base check); script itself is not opened or executed",
    (
        "PR CI track/contract wiring regression",
        "scripts/migrate.sh",
    ): "Synthetic classifier fixture path (rust lane, #8031 review); script itself is not opened or executed",
    (
        "PR CI track/contract wiring regression",
        "scripts/migration_number.sh",
    ): "Synthetic classifier fixture path (rust lane, #8031 review); script itself is not opened or executed",
    (
        "PR CI track/contract wiring regression",
        "scripts/tests/test_verify_rls_catalog.sh",
    ): "Workflow run: string asserted inside .github/workflows/pr-ci.yml (security_pack_2); script itself is not opened or executed",
    (
        "migration number --base/--contiguous red proofs (#6810 · #6835)",
        "scripts/migration_number.sh",
    ): "Named only in check_migration_numbers.sh comment and the --contiguous failure hint; never opened or executed",
    (
        "migration number --base/--contiguous red proofs (#6810 · #6835)",
        "server/Migrations",
    ): "Default DIR of check_migration_numbers.sh; the test always passes directories of throwaway git repos under its sandbox",
    (
        "migration number allocator next/check/move regression (#6827)",
        "README.md",
    ): "Path inside a fake gh pulls/files JSON fixture; the live README.md is never opened",
    (
        "migration number allocator next/check/move regression (#6827)",
        "server/Migrations",
    ): "Migrations directory of throwaway git repos built under the test sandbox; the live directory is never read",
    (
        "migration number allocator next/check/move regression (#6827)",
        "server/Migrations/001_init.sql",
    ): "Fixture file written into a throwaway git repo under the test sandbox; the live file is never read",
    (
        "merge-tree light lanes red/green (#6808)",
        "clients/web",
    ): "Tree name inside a synthetic fixture repository the test builds; verify_merge_tree.sh never sees the live clients/web here",
    (
        "merge-tree light lanes red/green (#6808)",
        "clients/mobile",
    ): "Tree name inside a synthetic fixture repository the test builds; verify_merge_tree.sh never sees the live clients/mobile here",
    (
        "merge-tree light lanes red/green (#6808)",
        "packages/momo-core",
    ): "Tree name inside the synthetic fixture repository; the live package.json it reads for the i18n:check drift guard is matched explicitly",
    (
        "PR CI track/contract wiring regression",
        "scripts/tests/test_security_pack.sh",
    ): "Workflow run: string asserted inside .github/workflows/pr-ci.yml (guard_security_pack, excluded from security_pack) and security-nightly.yml (guard-red-proofs), plus synthetic classifier fixture; script itself is not opened or executed",
    (
        "PR CI track/contract wiring regression",
        "scripts/tests/test_unsafe_policy_gate.sh",
    ): "Workflow run: string asserted inside .github/workflows/pr-ci.yml (guard_unsafe_policy) and security-nightly.yml (guard-red-proofs), plus synthetic classifier fixture; script itself is not opened or executed",
    # security pack contract & red proofs (#4241): test_security_pack.sh runs lint/list/report and fake-cargo run/nightly only;
    # setup/negative DB subcommands (migrate.sh, bootstrap_roles.sql) are never executed by this unit test.
    (
        "security pack contract & red proofs (#4241)",
        "NOTICE",
    ): "PostgreSQL 'NOTICE:' log fixture token inside test_security_pack.sh; repo-root NOTICE file is never opened",
    (
        "security pack contract & red proofs (#4241)",
        "infra/rust/sql/bootstrap_roles.sql",
    ): "Synthetic fake path '/x/infra/rust/sql/bootstrap_roles.sql' passed to fake psql shim and security_pack.sh setup (uninvoked); live SQL file is never opened",
    (
        "security pack contract & red proofs (#4241)",
        "scripts/migrate.sh",
    ): "Only invoked by security_pack.sh setup/negative DB subcommands, which test_security_pack.sh never executes",
    (
        "ORT own-image digest pin contract (#6012)",
        "docs/RELEASING.md",
    ): "Only cited in the stderr remediation hint of scripts/check_ort_own_image.sh; never opened or parsed",
    # oort coding-tool plugin bundle (#6696): checks plugin-local README.md and LICENSE under
    # adapters/oort-plugin/, never the repo-root README.md or LICENSE.
    (
        "oort coding-tool plugin bundle contract (#6696)",
        "LICENSE",
    ): "Refers to adapters/oort-plugin/LICENSE inside plugin_dir; repo-root LICENSE is never opened",
    (
        "oort coding-tool plugin bundle contract (#6696)",
        "README.md",
    ): "Refers to adapters/oort-plugin/README.md inside plugin_dir; repo-root README.md is never opened",
    (
        "oort coding-tool plugin bundle gate regression (red proofs)",
        "LICENSE",
    ): "Refers to adapters/oort-plugin/LICENSE inside sandboxed copies; repo-root LICENSE is never opened",
    (
        "oort coding-tool plugin bundle gate regression (red proofs)",
        "README.md",
    ): "Refers to adapters/oort-plugin/README.md inside sandboxed copies; repo-root README.md is never opened",
    (
        "PR CI track/contract wiring regression",
        "scripts/check_oort_plugin.py",
    ): "Workflow run: string asserted inside .github/workflows/pr-ci.yml (alignment job); script itself is not opened or executed by test_pr_ci_guardrails.sh",
    (
        "PR CI track/contract wiring regression",
        "scripts/nightly_failure_issue.sh",
    ): "Workflow run: string asserted inside .github/workflows/track-push-ci.yml (notify job, #6809); script itself is not opened or executed by test_pr_ci_guardrails.sh (its behavior is covered by test_nightly_failure_issue.sh)",
    (
        "nightly failure issue contract (#6382)",
        "scripts/security_pack.sh",
    ): "Workflow run: string asserted inside .github/workflows/track-pg-nightly.yml (pg job, #7245); script itself is not opened or executed by test_nightly_failure_issue.sh (its behavior is covered by test_security_pack.sh)",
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
            "scripts/design_preflight_names.digests",
            "scripts/design_preflight_names.mjs",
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
            "clients/mobile/*",
            "clients/mobile/__tests__/deviceKeyContract.test.ts",
            "clients/mobile/ios/MomoPushKit/PushNotification.swift",
            "clients/mobile/maestro",
            "clients/mobile/maestro/00-login.yaml",
            "clients/mobile/modules/momo-push-action-native/ios/MomoPushActionCore.swift",
            "clients/mobile/modules/momo-push-action-native/sim-check/main.swift",
            "clients/mobile/package.json",
            "clients/mobile/scripts/install_maestro.sh",
            "clients/mobile/scripts/lane-api-ctl.mjs",
            "clients/mobile/scripts/lane-phone.sh",
            "clients/mobile/scripts/measure.sh",
            "clients/mobile/src/push/contract.ts",
            "clients/web",
            "clients/web/*",
            "clients/web/gates/gate-shell-layout.mjs",
            "clients/web/gates/gate-theme-bundle.mjs",
            "clients/web/package-lock.json",
            "clients/web/package.json",
            "clients/web/src/design/theme.ts",
            "clients/web/src/design/themeCache.ts",
            "clients/web/src/design/themes/applyDerived.ts",
            "clients/web/src/design/themes/derivedApplier.ts",
            "clients/web/src/design/userThemes.ts",
            "clients/web/src/design/userThemesWrite.ts",
            "clients/web/src/features/chat/ChatShell.tsx",
            "clients/web/src/features/settings/AppearanceSection.tsx",
            "clients/web/src/features/settings/appearance",
            "clients/web/src/features/settings/appearance/ThemeGallery.tsx",
            "clients/web/src/features/settings/appearance/ThemeTile.tsx",
            "clients/web/src/features/settings/appearance/ThisSettingBody.tsx",
            "clients/web/src/features/settings/shell/ThemePreviewCard.tsx",
            "clients/web/src/features/timeline/ThemeFileCard.tsx",
            "clients/web/src/features/timeline/ThemeFileCardBody.tsx",
            "clients/web/src/lib/session.keychain.test.ts",
            "clients/web/src/lib/session.ts",
            "clients/web/src/main.tsx",
            "clients/web/vite.config.ts",
            "deny.toml",
            "docs/GITHUB_OPS.md",
            "docs/LOCAL_PR_GATE.md",
            "docs/TRACKS.md",
            "docs/adr/0153-ci-stack-selfhosted-runners.md",
            "docs/adr/0214-security-claims-need-tests.md",
            "docs/api/command-suggest-settings-open.golden.json",
            "docs/api/human-control-signing-v4.vectors.json",
            "docs/api/openapi.parts/components/schemas/0040-huddles.yaml.part",
            "docs/api/openapi.parts/paths/0040-huddles.yaml.part",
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
            "packages",
            "packages/*",
            "packages/momo-core/src/design",
            "packages/momo-core/src/design/derive.ts",
            "packages/momo-core/src/design/themeCatalog.generated.ts",
            "packages/momo-core/src/design/themeFileVerdict.ts",
            "packages/momo-core/src/design/userThemeDerive.ts",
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
            "scripts/openapi_parts.py",
            "scripts/openapi_shape_check.py",
            "scripts/tests",
            "scripts/tests/test_advisory_gate.sh",
            "scripts/tests/test_ghcr_notice_bundle.sh",
            "scripts/tests/test_openapi_parts.py",
            "server/Fixtures/*",
            "server/Fixtures/plugin-manifests/drive.json",
            "server/Migrations",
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


_GIT_ENV_STRIP = ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR")


def _clean_git_env() -> dict[str, str]:
    return {k: v for k, v in os.environ.items() if k not in _GIT_ENV_STRIP}


def load_tracked_paths(repo_root: Path) -> tuple[frozenset[str], frozenset[str]]:
    """Return (tracked_files, tracked_paths) from `git ls-files -z` with exact case.

    tracked_files: POSIX relative paths of git-tracked entries.
    tracked_paths: tracked_files union all non-empty ancestor directories of tracked files.
    """
    proc = subprocess.run(
        ["git", "-C", str(repo_root), "ls-files", "-z"],
        capture_output=True,
        check=False,
        env=_clean_git_env(),
    )
    if proc.returncode != 0:
        err = proc.stderr.decode("utf-8", errors="replace").strip()
        raise RuntimeError(f"git ls-files -z failed in {repo_root}: {err}")
    tracked_files: set[str] = set()
    tracked_dirs: set[str] = set()
    for raw in proc.stdout.split(b"\x00"):
        if not raw:
            continue
        rel = os.fsdecode(raw)
        tracked_files.add(rel)
        parts = rel.split("/")
        for idx in range(1, len(parts)):
            tracked_dirs.add("/".join(parts[:idx]))
    files_fs = frozenset(tracked_files)
    paths_fs = frozenset(tracked_files | tracked_dirs)
    return files_fs, paths_fs


def _glob_match_parts(rel_parts: tuple[str, ...], pat_parts: tuple[str, ...]) -> bool:
    """Case-sensitive segment-aware glob matching supporting `*`, `?`, `[...]`, and `**`."""
    n_rel = len(rel_parts)
    n_pat = len(pat_parts)
    memo: dict[tuple[int, int], bool] = {}

    def match(ri: int, pi: int) -> bool:
        key = (ri, pi)
        cached = memo.get(key)
        if cached is not None:
            return cached
        if pi == n_pat:
            res = ri == n_rel
        elif pat_parts[pi] == "**":
            res = match(ri, pi + 1) or (ri < n_rel and match(ri + 1, pi))
        elif ri == n_rel:
            res = False
        else:
            res = fnmatch.fnmatchcase(rel_parts[ri], pat_parts[pi]) and match(ri + 1, pi + 1)
        memo[key] = res
        return res

    return match(0, 0)


def match_tracked_glob(pattern: str, tracked_paths: frozenset[str]) -> list[str]:
    """Return sorted tracked paths matching `pattern` with exact case and segment boundaries."""
    clean = pattern.rstrip("/")
    if not clean:
        return []
    pat_parts = tuple(p for p in clean.split("/") if p)
    if not pat_parts:
        return []
    first = pat_parts[0]
    has_literal_head = not any(c in first for c in "*?[") and first != "**"
    head_prefix = first + "/"
    matched: list[str] = []
    for rel in tracked_paths:
        if has_literal_head and rel != first and not rel.startswith(head_prefix):
            continue
        if _glob_match_parts(tuple(rel.split("/")), pat_parts):
            matched.append(rel)
    matched.sort()
    return matched


def list_docs_full_steps(
    gate_script: Path,
    rules: dict[str, tuple[str, list[str]]],
    *,
    repo_root: Path = REPO_ROOT,
) -> list[tuple[str, str]]:
    out = subprocess.check_output(
        ["bash", str(gate_script), "--profile", "docs-full", "--list"],
        cwd=repo_root,
        text=True,
        env=_clean_git_env(),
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


def extract_repo_tokens(text: str, *, is_python: bool = False) -> set[str]:
    tokens: set[str] = set()
    for m in DIR_TOKEN_RE.finditer(text):
        tok = m.group(1).rstrip(".,;:)'\"")
        tokens.add(tok)
    for m in FILE_TOKEN_RE.finditer(text):
        tokens.add(m.group(1))
    if is_python:
        for m in re.finditer(
            r'(?:REPO_ROOT|ROOT|repo_root|root)((?:\s*/\s*["\'][^"\'\n]+["\'])+)',
            text,
        ):
            segs = re.findall(r'["\']([^"\'\n]+)["\']', m.group(1))
            if segs:
                tokens.add("/".join(segs))
        for m in re.finditer(
            r'os\.path\.join\((?:REPO_ROOT|ROOT|repo_root|root)((?:\s*,\s*["\'][^"\'\n]+["\'])+)\)',
            text,
        ):
            segs = re.findall(r'["\']([^"\'\n]+)["\']', m.group(1))
            if segs:
                tokens.add("/".join(segs))
    return tokens


def strip_comments(text: str) -> str:
    return "\n".join(
        ln for ln in text.splitlines() if not ln.lstrip().startswith("#")
    )


def norm_repo_rel(path_str: str) -> str | None:
    s = path_str.strip().strip("\"'")
    if not s:
        return None
    n = posixpath.normpath(s)
    if n in (".", "..") or n.startswith("../") or n.startswith("/"):
        return None
    head = n.split("/", 1)[0]
    if head in TOP_DIRS_SET or n in TOP_FILES_SET:
        return n
    return None


SH_ASSIGN_RE = re.compile(
    r"^\s*(?:(?:local|export|readonly)\s+)*([A-Za-z_][A-Za-z0-9_]*)=(.*)$"
)
SH_VAR_REF_RE = re.compile(
    r"\$\{([A-Za-z_][A-Za-z0-9_]*)(?::?-([^}]+))?\}|\$([A-Za-z_][A-Za-z0-9_]*)"
)
SH_TOKEN_RE = re.compile(r'(?:"([^"\n]+)"|\'([^\'\n]+)\'|([^\s;|&<>()"\']+))')
SH_INVOKE_VAR_RE = re.compile(
    r"(?:^\s*|[;&|(]\s*|\b(?:then|do|else|if|while|until)\s+)"
    r'(?:\s*[A-Z_][A-Z0-9_]*=(?:"[^"]*"|\'[^\']*\'|\S+)\s+)*'
    r"(?:\.|source|bash|sh|python3|node)\s+"
    r"((?:-[A-Za-z]+\s+)*)"
    r'["\']?([^\s"\';&|()]+)["\']?'
)
SH_DIRECT_VAR_CALL_RE = re.compile(
    r'(?:^|[;&|(]\s*|\b(?:then|do|else|if)\s+)["\']?\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?["\']?(?=\s|$|;|&&|\|)'
)


def trace_shell_paths(
    text: str,
    script_rel: str,
    *,
    repo_root: Path = REPO_ROOT,
    tracked_files: frozenset[str] | None = None,
) -> tuple[set[str], set[str], list[str]]:
    """Resolve simple shell variable assignments and string concatenations into repo paths.

    Returns (resolved_tokens, invoked_subscripts, untraceable_expressions).
    """
    if tracked_files is None:
        tracked_files, _ = load_tracked_paths(repo_root)
    nc = strip_comments(text)
    script_dir = posixpath.dirname(script_rel) if "/" in script_rel else ""
    env: dict[str, str] = {
        "REPO_ROOT": ".",
        "ROOT": ".",
        "ROOT_DIR": ".",
        "OORT_ROOT": ".",
        "CONTRACT_ROOT": ".",
        "SCRIPT_DIR": script_dir or ".",
    }
    temp_vars: set[str] = set()
    raw_assigns: list[tuple[int, str, str]] = []
    lines = nc.splitlines()
    for lineno, line in enumerate(lines, 1):
        m = SH_ASSIGN_RE.match(line)
        if not m:
            continue
        var, rhs = m.group(1), m.group(2).strip()
        if any(k in rhs for k in ("mktemp", "TMPDIR", "TMP_ROOT", "SANDBOX", "FIXTURE", "WORKDIR", "TEMP_")):
            if var not in ROOT_VAR_NAMES and var != "SCRIPT_DIR":
                temp_vars.add(var)
        raw_assigns.append((lineno, var, rhs))

    # Propagate temp/sandbox provenance across chained assignments (e.g. BASE_TREE="$TMP_ROOT/base").
    for _ in range(4):
        added = False
        for _, var, rhs in raw_assigns:
            if var in temp_vars or var in ROOT_VAR_NAMES or var == "SCRIPT_DIR":
                continue
            for tv in list(temp_vars):
                if re.search(rf"\$\{{?{re.escape(tv)}\}}?(?![A-Za-z0-9_])", rhs):
                    temp_vars.add(var)
                    added = True
                    break
        if not added:
            break

    def eval_sh_expr(expr: str) -> str | None:
        s = expr.strip()
        if not s or "$(" in s or "`" in s:
            return None
        parts: list[str] = []
        i, n = 0, len(s)
        while i < n:
            ch = s[i]
            if ch in " \t;|&<>":
                break
            if ch == "'":
                j = s.find("'", i + 1)
                if j < 0:
                    return None
                parts.append(s[i + 1 : j])
                i = j + 1
            elif ch == '"':
                j = i + 1
                buf: list[str] = []
                while j < n and s[j] != '"':
                    if s[j] == "\\" and j + 1 < n:
                        buf.append(s[j + 1])
                        j += 2
                    else:
                        buf.append(s[j])
                        j += 1
                if j >= n:
                    return None
                parts.append("".join(buf))
                i = j + 1
            else:
                j = i
                while j < n and s[j] not in " \t;|&<>\"'":
                    j += 1
                parts.append(s[i:j])
                i = j
        joined = "".join(parts)
        if not joined:
            return None
        unresolved = False

        def repl(m: re.Match[str]) -> str:
            nonlocal unresolved
            vname = m.group(1) or m.group(3)
            default = m.group(2)
            if vname in env:
                return env[vname]
            if default is not None:
                sub_val = eval_sh_expr(default)
                if sub_val is not None:
                    return sub_val
            unresolved = True
            return m.group(0)

        out = SH_VAR_REF_RE.sub(repl, joined)
        return None if unresolved else out

    # Fixed-point resolution for chained assignments (`AWS_DIR -> TF_DIR -> "$TF_DIR/main.tf"`).
    for _ in range(6):
        changed = False
        for _, var, rhs in raw_assigns:
            if var in ROOT_VAR_NAMES or var == "SCRIPT_DIR" or var in temp_vars:
                continue
            val = eval_sh_expr(rhs)
            if val is not None:
                nr = norm_repo_rel(val)
                if nr and env.get(var) != nr:
                    env[var] = nr
                    changed = True
        if not changed:
            break

    resolved: set[str] = set()
    sub_scripts: set[str] = set()
    untraceable: list[str] = []

    for var, val in env.items():
        if var in ROOT_VAR_NAMES or var == "SCRIPT_DIR":
            continue
        nr = norm_repo_rel(val)
        # Emit concrete tracked repo files (avoid noisy top-level dir prefixes like `SCRIPTS="$REPO_ROOT/scripts"`).
        if nr and nr in tracked_files:
            resolved.add(nr)

    for lineno, line in enumerate(lines, 1):
        ls = line.lstrip()
        is_log = ls.startswith(("grep ", "grep\t", "echo ", "printf ", "fail ", "pass ", "note "))
        if not is_log:
            for m in SH_DIRECT_VAR_CALL_RE.finditer(line):
                v = m.group(1)
                if v in env and env[v] != ".":
                    cand = env[v]
                    if cand in tracked_files and (repo_root / cand).is_file() and cand != "scripts/local_gate.sh":
                        sub_scripts.add(cand)
            for m in SH_INVOKE_VAR_RE.finditer(line):
                flags = m.group(1) or ""
                arg = m.group(2)
                if arg.startswith("-"):
                    continue
                # Inline code (`bash -c`, `bash -lc`, `python3 -c`, `node -e`) is not a script path.
                if re.search(r"-(?:[a-z]*[ce])\b", flags):
                    continue
                syntax_only = bool(re.search(r"-(?:[a-z]*n)\b", flags))
                if "$" in arg:
                    val = eval_sh_expr(arg)
                    if val is not None:
                        nr = norm_repo_rel(val)
                        if nr:
                            resolved.add(nr)
                            if (
                                not syntax_only
                                and nr in tracked_files
                                and (repo_root / nr).is_file()
                                and nr != "scripts/local_gate.sh"
                            ):
                                sub_scripts.add(nr)
                    else:
                        vnames = [vm.group(1) or vm.group(3) for vm in SH_VAR_REF_RE.finditer(arg)]
                        if vnames and not any(v in temp_vars for v in vnames):
                            untraceable.append(f"{script_rel}:{lineno}: invoke {arg}")
                else:
                    nr = norm_repo_rel(arg)
                    if nr:
                        resolved.add(nr)
                        if (
                            not syntax_only
                            and nr in tracked_files
                            and (repo_root / nr).is_file()
                            and nr != "scripts/local_gate.sh"
                        ):
                            sub_scripts.add(nr)

        for tm in SH_TOKEN_RE.finditer(line):
            raw_tok = tm.group(1) or tm.group(2) or tm.group(3)
            if not raw_tok or "$" not in raw_tok or "/" not in raw_tok:
                continue
            if raw_tok.startswith(("http://", "https://", "postgres://", "ws://", "wss://")):
                continue
            vars_in_tok = [vm.group(1) or vm.group(3) for vm in SH_VAR_REF_RE.finditer(raw_tok)]
            if not any(v in env for v in vars_in_tok):
                continue
            val = eval_sh_expr(raw_tok)
            if val is not None:
                nr = norm_repo_rel(val)
                if nr:
                    resolved.add(nr)
            else:
                if "/.tmp-" in raw_tok or "mktemp" in line:
                    continue
                if not is_log:
                    untraceable.append(f"{script_rel}:{lineno}: {raw_tok}")

    return resolved, sub_scripts, untraceable


def trace_python_paths(
    text: str,
    script_rel: str,
    *,
    repo_root: Path = REPO_ROOT,
    tracked_files: frozenset[str] | None = None,
) -> tuple[set[str], list[str]]:
    """Resolve simple Python variable assignments, Path joins, os.path.join, + concat, and f-strings."""
    if tracked_files is None:
        tracked_files, _ = load_tracked_paths(repo_root)
    resolved: set[str] = set()
    untraceable: list[str] = []
    try:
        tree = ast.parse(text)
    except SyntaxError:
        return resolved, [f"{script_rel}: SyntaxError"]

    parent: dict[ast.AST, ast.AST] = {}
    for pnode in ast.walk(tree):
        for child in ast.iter_child_nodes(pnode):
            parent[child] = pnode

    script_dir = posixpath.dirname(script_rel) if "/" in script_rel else ""
    script_parts = [p for p in script_dir.split("/") if p]
    env: dict[str, str] = {
        "REPO_ROOT": ".",
        "ROOT": ".",
        "repo_root": ".",
        "root": ".",
        "HERE": script_dir or ".",
        "SCRIPT_DIR": script_dir or ".",
    }

    def eval_node(node: ast.AST) -> tuple[str | None, bool]:
        if isinstance(node, ast.Constant) and isinstance(node.value, str):
            return node.value, False
        if isinstance(node, ast.Name):
            if node.id in env:
                return env[node.id], True
            return None, False
        # Path(__file__).resolve().parent / .parents[k]
        if isinstance(node, ast.Attribute) and node.attr == "parent":
            src = ast.unparse(node)
            if "__file__" in src:
                return script_dir or ".", True
        if isinstance(node, ast.Subscript) and isinstance(node.value, ast.Attribute) and node.value.attr == "parents":
            src = ast.unparse(node.value)
            if "__file__" in src and isinstance(node.slice, ast.Constant) and isinstance(node.slice.value, int):
                idx = node.slice.value
                if idx == len(script_parts):
                    return ".", True
                if 0 <= idx < len(script_parts):
                    return "/".join(script_parts[: len(script_parts) - idx]), True
        if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Div):
            lv, lr = eval_node(node.left)
            rv, rr = eval_node(node.right)
            if lv is not None and rv is not None:
                return posixpath.normpath(posixpath.join(lv, rv)), (lr or rr)
            return None, (lr or rr)
        if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
            lv, lr = eval_node(node.left)
            rv, rr = eval_node(node.right)
            if lv is not None and rv is not None:
                return lv + rv, (lr or rr)
            return None, (lr or rr)
        if isinstance(node, ast.JoinedStr):
            parts: list[str] = []
            any_repo = False
            ok = True
            for v in node.values:
                if isinstance(v, ast.Constant) and isinstance(v.value, str):
                    parts.append(v.value)
                elif isinstance(v, ast.FormattedValue):
                    sv, sr = eval_node(v.value)
                    if sr:
                        any_repo = True
                    if sv is None:
                        ok = False
                    else:
                        parts.append(sv)
            return ("".join(parts), any_repo) if ok else (None, any_repo)
        if isinstance(node, ast.Call):
            fn = (
                node.func.attr
                if isinstance(node.func, ast.Attribute)
                else (node.func.id if isinstance(node.func, ast.Name) else "")
            )
            if fn == "join" and node.args:
                vals: list[str] = []
                any_repo = False
                ok = True
                for a in node.args:
                    av, ar = eval_node(a)
                    if ar:
                        any_repo = True
                    if av is None:
                        ok = False
                    else:
                        vals.append(av)
                return (posixpath.normpath(posixpath.join(*vals)), any_repo) if (ok and vals) else (None, any_repo)
            if fn == "Path" and len(node.args) == 1:
                return eval_node(node.args[0])
        return None, False

    assigns: list[tuple[str, ast.AST]] = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
            assigns.append((node.targets[0].id, node.value))
        elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name) and node.value is not None:
            assigns.append((node.target.id, node.value))

    for _ in range(6):
        changed = False
        for name, val_node in assigns:
            if name in ROOT_VAR_NAMES:
                continue
            val, is_repo = eval_node(val_node)
            if val is not None:
                nr = norm_repo_rel(val)
                if nr and env.get(name) != nr:
                    env[name] = nr
                    changed = True
                elif is_repo and val == "." and env.get(name) != ".":
                    env[name] = "."
                    changed = True
        if not changed:
            break

    for name, val in env.items():
        if name in ROOT_VAR_NAMES or name in ("HERE", "SCRIPT_DIR"):
            continue
        nr = norm_repo_rel(val)
        if nr and nr in tracked_files:
            resolved.add(nr)

    for node in ast.walk(tree):
        if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Div):
            p = parent.get(node)
            if isinstance(p, ast.BinOp) and isinstance(p.op, ast.Div) and p.left is node:
                continue
            val, is_repo = eval_node(node)
            if is_repo:
                if val is not None:
                    nr = norm_repo_rel(val)
                    if nr:
                        resolved.add(nr)
                else:
                    untraceable.append(f"{script_rel}:{getattr(node, 'lineno', 0)}: {ast.unparse(node)}")
        elif isinstance(node, ast.JoinedStr):
            val, is_repo = eval_node(node)
            if is_repo:
                if val is not None:
                    nr = norm_repo_rel(val)
                    if nr:
                        resolved.add(nr)
                else:
                    untraceable.append(f"{script_rel}:{getattr(node, 'lineno', 0)}: {ast.unparse(node)}")
        elif isinstance(node, ast.Call):
            fn = (
                node.func.attr
                if isinstance(node.func, ast.Attribute)
                else (node.func.id if isinstance(node.func, ast.Name) else "")
            )
            if fn == "join" and node.args:
                val, is_repo = eval_node(node)
                if is_repo:
                    if val is not None:
                        nr = norm_repo_rel(val)
                        if nr:
                            resolved.add(nr)
                    else:
                        untraceable.append(f"{script_rel}:{getattr(node, 'lineno', 0)}: {ast.unparse(node)}")
            elif fn in ("glob", "rglob") and isinstance(node.func, ast.Attribute):
                bv, br = eval_node(node.func.value)
                if br and node.args:
                    pv, _ = eval_node(node.args[0])
                    if bv is not None and pv is not None:
                        pat = (
                            posixpath.normpath(posixpath.join(bv, "**", pv))
                            if fn == "rglob"
                            else posixpath.normpath(posixpath.join(bv, pv))
                        )
                        nr = norm_repo_rel(pat)
                        if nr:
                            resolved.add(nr)
                    else:
                        untraceable.append(f"{script_rel}:{getattr(node, 'lineno', 0)}: {ast.unparse(node)}")
    return resolved, untraceable


_SCRIPT_ANALYSIS_CACHE: dict[
    tuple[str, frozenset[str], str, int, int],
    tuple[set[str], set[str], list[str], set[str]],
] = {}


def analyze_script_cached(
    sc: str,
    *,
    repo_root: Path = REPO_ROOT,
    tracked_files: frozenset[str] | None = None,
) -> tuple[set[str], set[str], list[str], set[str]]:
    """Return (tokens, var_sub_scripts, untraceable_exprs, literal_sub_scripts) for a repo script."""
    if tracked_files is None:
        tracked_files, _ = load_tracked_paths(repo_root)
    path = repo_root / sc
    st = path.stat()
    key = (str(repo_root.resolve()), tracked_files, sc, st.st_mtime_ns, st.st_size)
    cached = _SCRIPT_ANALYSIS_CACHE.get(key)
    if cached is not None:
        return cached
    txt = path.read_text(encoding="utf-8", errors="replace")
    nc = strip_comments(txt)
    is_py = sc.endswith(".py")
    tokens = extract_repo_tokens(nc, is_python=is_py)
    var_subs: set[str] = set()
    ut: list[str] = []
    if is_py:
        traced, ut = trace_python_paths(txt, sc, repo_root=repo_root, tracked_files=tracked_files)
        tokens.update(traced)
    else:
        traced, var_subs, ut = trace_shell_paths(txt, sc, repo_root=repo_root, tracked_files=tracked_files)
        tokens.update(traced)
    lit_subs: set[str] = set()
    for line in nc.splitlines():
        ls = line.lstrip()
        if ls.startswith(("grep ", "grep\t", "echo ", "printf ", "pass ", "fail ", "note ")):
            continue
        for sm in SUB_INVOKE_RE.finditer(line):
            lit_subs.add(sm.group(1))
    result = (tokens, var_subs, ut, lit_subs)
    _SCRIPT_ANALYSIS_CACHE[key] = result
    return result


def audit(
    gate_script: Path,
    *,
    repo_root: Path = REPO_ROOT,
) -> tuple[list[str], dict[str, list[str]]]:
    errors: list[str] = []
    untraceable_by_step: dict[str, list[str]] = {}
    tracked_files, tracked_paths = load_tracked_paths(repo_root)
    gate_text = gate_script.read_text(encoding="utf-8")
    rules = parse_rules(gate_text)
    steps = list_docs_full_steps(gate_script, rules, repo_root=repo_root)

    seen_step_labels = {lbl for lbl, _ in steps}
    for rule_lbl in sorted(rules.keys()):
        if rule_lbl not in seen_step_labels:
            errors.append(f"stale rule in docs_pr_step_rule() not present in docs-full: {rule_lbl!r}")

    used_exemptions: set[tuple[str, str]] = set()
    used_bulk: dict[str, set[str]] = {k: set() for k in SYNTHETIC_FIXTURE_STRING_STEPS}

    def check_token(lbl: str, tok: str, pats: list[str], step_untrace: list[str]) -> None:
        tok = tok.rstrip("/") if tok.endswith("/") else tok
        if "$" in tok:
            step_untrace.append(f"unexpanded token: {tok}")
            return
        if any(c in tok for c in "*?["):
            if (lbl, tok) in EXEMPTIONS:
                reason = EXEMPTIONS[(lbl, tok)].strip()
                if not reason:
                    errors.append(f"[{lbl}] exemption for {tok!r} has an empty reason")
                used_exemptions.add((lbl, tok))
                return
            if lbl in SYNTHETIC_FIXTURE_STRING_STEPS and tok in SYNTHETIC_FIXTURE_STRING_STEPS[lbl][0]:
                used_bulk[lbl].add(tok)
                return
            matched_files = match_tracked_glob(tok, tracked_paths)
            if matched_files:
                for rel in matched_files:
                    if matches_any(rel, pats):
                        continue
                    if (lbl, rel) in EXEMPTIONS:
                        reason = EXEMPTIONS[(lbl, rel)].strip()
                        if not reason:
                            errors.append(f"[{lbl}] exemption for {rel!r} has an empty reason")
                        used_exemptions.add((lbl, rel))
                        continue
                    if lbl in SYNTHETIC_FIXTURE_STRING_STEPS and rel in SYNTHETIC_FIXTURE_STRING_STEPS[lbl][0]:
                        used_bulk[lbl].add(rel)
                        continue
                    errors.append(
                        f"[{lbl}] glob {tok!r} matches existing repo path {rel!r} which matches NO pattern in docs_pr_step_rule() and has NO reasoned exemption"
                    )
                return
            if matches_any(tok, pats):
                return
            errors.append(
                f"[{lbl}] glob token {tok!r} matches 0 live files and has NO pattern match or reasoned exemption"
            )
            return

        if tok not in tracked_paths:
            return
        if matches_any(tok, pats):
            return
        if (lbl, tok) in EXEMPTIONS:
            reason = EXEMPTIONS[(lbl, tok)].strip()
            if not reason:
                errors.append(f"[{lbl}] exemption for {tok!r} has an empty reason")
            used_exemptions.add((lbl, tok))
            return
        if lbl in SYNTHETIC_FIXTURE_STRING_STEPS and tok in SYNTHETIC_FIXTURE_STRING_STEPS[lbl][0]:
            used_bulk[lbl].add(tok)
            return
        errors.append(
            f"[{lbl}] script references existing repo path {tok!r} which matches NO pattern in docs_pr_step_rule() and has NO reasoned exemption"
        )

    for lbl, cmd in steps:
        mode, pats = rules[lbl]
        if mode == "always":
            continue
        if mode == "full-only":
            if pats:
                errors.append(f"step {lbl!r} is full-only but carries unused DOCS_STEP_PATTERNS={pats!r}")
            continue
        if mode != "paths":
            errors.append(f"step {lbl!r} has unexpected DOCS_STEP_MODE={mode!r}")
            continue

        # Syntax loops: verify every concrete tracked file listed in the command matches the step's patterns
        if lbl in ("shell syntax", "python syntax"):
            for tok in sorted(extract_repo_tokens(cmd)):
                if tok in tracked_paths and not matches_any(tok, pats):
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
            if (
                sc != "scripts/local_gate.sh"
                and sc not in invoked
                and sc in tracked_files
                and (repo_root / sc).is_file()
            ):
                invoked.append(sc)

        all_tokens = set(cmd_tokens)
        step_untrace: list[str] = []
        seen_scripts = set(invoked)
        queue = list(invoked)
        while queue:
            sc = queue.pop(0)
            sc_tokens, var_subs, ut, lit_subs = analyze_script_cached(
                sc,
                repo_root=repo_root,
                tracked_files=tracked_files,
            )
            all_tokens.update(sc_tokens)
            step_untrace.extend(ut)
            for sub in sorted(var_subs | lit_subs):
                if (lbl, sub) in EXEMPTIONS:
                    all_tokens.add(sub)
                    continue
                if (
                    sub != "scripts/local_gate.sh"
                    and sub not in seen_scripts
                    and sub in tracked_files
                    and (repo_root / sub).is_file()
                ):
                    seen_scripts.add(sub)
                    queue.append(sub)

        for tok in sorted(all_tokens):
            check_token(lbl, tok, pats, step_untrace)

        if step_untrace:
            # Preserve insertion order while deduplicating identical expressions.
            deduped = list(dict.fromkeys(step_untrace))
            untraceable_by_step[lbl] = deduped

    actual_untraceable = set(untraceable_by_step.keys())
    unexpected_untraceable = sorted(actual_untraceable - UNTRACEABLE_STEP_BASELINE)
    if unexpected_untraceable:
        errors.append(
            f"untraceable dynamic-path step(s) outside baseline ({len(unexpected_untraceable)}): "
            f"{', '.join(unexpected_untraceable)}"
        )

    # Check for stale exemptions and stale baseline entries (only when auditing the real gate script)
    if (
        repo_root.resolve() == REPO_ROOT.resolve()
        and gate_script.resolve() == (REPO_ROOT / "scripts/local_gate.sh").resolve()
    ):
        stale_baseline = sorted(UNTRACEABLE_STEP_BASELINE - actual_untraceable)
        if stale_baseline:
            errors.append(
                f"stale UNTRACEABLE_STEP_BASELINE entry (step is now traceable; remove from baseline): "
                f"{', '.join(stale_baseline)}"
            )
        for key in sorted(EXEMPTIONS.keys()):
            if key not in used_exemptions:
                errors.append(f"stale exemption (no longer triggered): {key[0]!r} -> {key[1]!r}")
        for lbl, (toks, reason) in SYNTHETIC_FIXTURE_STRING_STEPS.items():
            if not reason.strip():
                errors.append(f"bulk exemption for {lbl!r} has an empty reason")
            stale = toks - used_bulk[lbl]
            if stale:
                errors.append(f"stale bulk exemption(s) for {lbl!r}: {sorted(stale)}")

    return errors, untraceable_by_step


def self_test() -> int:
    """Mutate scratch copies of scripts/local_gate.sh by deleting real patterns
    and adding an untraceable step, proving the auditor fails RED on each mutation."""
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
        (
            "drop variable-traced scripts/tests/fixtures/oort-doctor/* from self-host day-2",
            '        "scripts/tests/fixtures/oort-doctor/*"\n',
            "scripts/tests/fixtures/oort-doctor/valid.env.template",
        ),
        (
            "drop chained variable-traced infra/aws/* from AWS Lightsail/EC2 T1",
            '        "infra/aws/*"\n',
            "infra/aws/terraform/main.tf",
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
            errs, _ = audit(mut_path)
            if not any(expect_tok in e for e in errs):
                print(
                    f"[step-reads-audit] FAIL self-test mutation '{name}' was NOT caught (got: {errs})",
                    file=sys.stderr,
                )
                return 1
            print(f"[step-reads-audit] PASS self-test mutation caught RED: {name}")

        # Mutation 7 (#6339) & Mutation 8 (#6379): adding an untraceable step outside the
        # baseline set fails RED both when count increases (14 vs 13) and when an existing
        # baseline step is fixed in the same edit so the count stays equal (13 vs 13).
        # Reuses an already-tracked untraceable script so REPO_ROOT stays completely clean.
        dyn_probe_rel = "scripts/tests/test_goal_claim_base_resolution.sh"
        rule_anchor = '    "release manifest contract")\n'
        cmd_anchor = "  add_cmd_once \"release manifest contract\" 'scripts/tests/test_release_manifest.sh'\n"
        swap_cmd_anchor = (
            '  add_cmd_once "goal claim base resolution isolated regression" '
            "'scripts/tests/test_goal_claim_base_resolution.sh'\n"
        )
        if rule_anchor not in orig or cmd_anchor not in orig or swap_cmd_anchor not in orig:
            print("[step-reads-audit] FAIL self-test untraceable anchor missing", file=sys.stderr)
            return 1
        extra_rule = (
            '    "selftest untraceable dynamic step")\n'
            '      DOCS_STEP_MODE="paths"\n'
            f'      DOCS_STEP_RULE="{dyn_probe_rel}"\n'
            '      DOCS_STEP_PATTERNS=("*")\n'
            "      ;;\n"
        )
        extra_cmd = f'  add_cmd_once "selftest untraceable dynamic step" \'bash {dyn_probe_rel}\'\n'
        mutated_dyn = orig.replace(rule_anchor, extra_rule + rule_anchor, 1).replace(
            cmd_anchor, extra_cmd + cmd_anchor, 1
        )
        mut_path = Path(tmp) / "local_gate.dyn.sh"
        mut_path.write_text(mutated_dyn, encoding="utf-8")
        os.chmod(mut_path, 0o755)
        errs, untrace = audit(mut_path)
        if "selftest untraceable dynamic step" not in untrace or not any(
            "outside baseline" in e and "selftest untraceable dynamic step" in e for e in errs
        ):
            print(
                f"[step-reads-audit] FAIL self-test untraceable ceiling was NOT caught (errs={errs}, untrace={sorted(untrace)})",
                file=sys.stderr,
            )
            return 1
        print("[step-reads-audit] PASS self-test mutation caught RED: untraceable dynamic-path step outside baseline")

        # Mutation 8 (#6379): 1-out, 1-in swap keeping total untraceable count equal to baseline.
        mutated_swap = mutated_dyn.replace(
            swap_cmd_anchor,
            '  add_cmd_once "goal claim base resolution isolated regression" \'true\'\n',
            1,
        )
        mut_swap_path = Path(tmp) / "local_gate.swap.sh"
        mut_swap_path.write_text(mutated_swap, encoding="utf-8")
        os.chmod(mut_swap_path, 0o755)
        errs_swap, untrace_swap = audit(mut_swap_path)
        if (
            len(untrace_swap) != len(UNTRACEABLE_STEP_BASELINE)
            or "goal claim base resolution isolated regression" in untrace_swap
            or "selftest untraceable dynamic step" not in untrace_swap
            or not any(
                "outside baseline" in e and "selftest untraceable dynamic step" in e
                for e in errs_swap
            )
        ):
            print(
                f"[step-reads-audit] FAIL self-test same-count baseline swap was NOT caught "
                f"(count={len(untrace_swap)}/{len(UNTRACEABLE_STEP_BASELINE)}, errs={errs_swap}, untrace={sorted(untrace_swap)})",
                file=sys.stderr,
            )
            return 1
        print(
            "[step-reads-audit] PASS self-test mutation caught RED: "
            f"same-count untraceable step swap ({len(untrace_swap)}/{len(UNTRACEABLE_STEP_BASELINE)}) outside baseline"
        )

    return self_test_tracked_paths()


def _write_mini_gate(path: Path, rule_arms: str, planned_lines: list[str]) -> None:
    planned_block = "\n".join(f"  {i}. {line}" for i, line in enumerate(planned_lines, 1))
    content = (
        "#!/usr/bin/env bash\n"
        "docs_pr_step_rule() {\n"
        '  case "$1" in\n'
        f"{rule_arms}"
        "  esac\n"
        "}\n"
        "\n"
        "docs_pr_should_run() { :; }\n"
        "cat <<'EOF'\n"
        "planned commands:\n"
        f"{planned_block}\n"
        "skipped commands:\n"
        "EOF\n"
    )
    path.write_text(content, encoding="utf-8")
    os.chmod(path, 0o755)


def self_test_tracked_paths() -> int:
    """Isolated git-repo proofs for #7925:
    - untracked files/dirs and case-only variants do NOT fail the audit;
    - tracked files, tracked parent dirs, tracked glob matches, and tracked syntax entries
      missing from rules/exemptions STILL fail RED;
    - non-git directories fail closed instead of silently ignoring all paths.
    """
    git_env = _clean_git_env()
    with tempfile.TemporaryDirectory(prefix="momo-step-reads-tracked.") as tmp:
        repo = Path(tmp) / "repo"
        (repo / "docs/nested").mkdir(parents=True)
        (repo / "server-rust/src").mkdir(parents=True)
        (repo / "scripts/tests").mkdir(parents=True)

        (repo / "docs/TRACKS.md").write_text("# tracks\n", encoding="utf-8")
        (repo / "docs/tracks_lower.md").write_text("# lowercase tracked\n", encoding="utf-8")
        (repo / "docs/nested/keep.md").write_text("# nested\n", encoding="utf-8")
        (repo / "server-rust/src/lib.rs").write_text("pub fn ok() {}\n", encoding="utf-8")
        (repo / "scripts/listed_helper.sh").write_text("#!/usr/bin/env bash\ntrue\n", encoding="utf-8")
        (repo / "scripts/unlisted_helper.sh").write_text("#!/usr/bin/env bash\ntrue\n", encoding="utf-8")
        (repo / "scripts/tests/probe_clean.sh").write_text(
            "#!/usr/bin/env bash\n"
            'UNTRACKED_VAR="$REPO_ROOT/infra/local.env"\n'
            'CASE_VAR="$REPO_ROOT/docs/tracks.md"\n'
            "echo server-rust/target\n"
            "echo server-rust/target/debug/app.bin\n"
            "echo infra/local.env\n"
            "echo clients/iOS/OldView.swift\n"
            "echo docs/tracks.md\n"
            "echo DOCS/TRACKS.md\n"
            "echo docs/tracks*.md\n"
            "echo server-rust/**/*.rs\n",
            encoding="utf-8",
        )
        (repo / "scripts/tests/probe_clean_py.py").write_text(
            "from pathlib import Path\n"
            "REPO_ROOT = Path(__file__).resolve().parents[2]\n"
            '_a = REPO_ROOT / "docs" / "tracks.md"\n'
            '_b = REPO_ROOT / "infra" / "local.env"\n'
            '_c = REPO_ROOT / "server-rust" / "target" / "debug" / "app.bin"\n',
            encoding="utf-8",
        )
        (repo / "scripts/tests/probe_tracked_file.sh").write_text(
            "#!/usr/bin/env bash\ncat docs/TRACKS.md\n",
            encoding="utf-8",
        )
        (repo / "scripts/tests/probe_tracked_dir.sh").write_text(
            "#!/usr/bin/env bash\nls docs/nested\n",
            encoding="utf-8",
        )

        subprocess.run(["git", "-C", str(repo), "init", "-q"], check=True, env=git_env)
        subprocess.run(["git", "-C", str(repo), "config", "user.name", "Step Reads Test"], check=True, env=git_env)
        subprocess.run(["git", "-C", str(repo), "config", "user.email", "step-reads@oort.invalid"], check=True, env=git_env)
        subprocess.run(["git", "-C", str(repo), "add", "-A"], check=True, env=git_env)
        subprocess.run(["git", "-C", str(repo), "commit", "-qm", "seed tracked fixture"], check=True, env=git_env)

        # Untracked on-disk files/dirs placed after commit (must NOT be treated as repo paths).
        (repo / "server-rust/target/debug").mkdir(parents=True)
        (repo / "server-rust/target/debug/app.bin").write_text("artifact\n", encoding="utf-8")
        (repo / "server-rust/target/gen.rs").write_text("// generated\n", encoding="utf-8")
        (repo / "infra").mkdir(parents=True)
        (repo / "infra/local.env").write_text("LOCAL_FLAG=1\n", encoding="utf-8")
        (repo / "clients/iOS").mkdir(parents=True)
        (repo / "clients/iOS/OldView.swift").write_text("// leftover\n", encoding="utf-8")
        (repo / "scripts/untracked_only.sh").write_text("#!/usr/bin/env bash\ntrue\n", encoding="utf-8")

        # 1) Untracked files + case-only variants pass cleanly.
        gate_clean = Path(tmp) / "gate_clean.sh"
        _write_mini_gate(
            gate_clean,
            '    "probe clean sh")\n'
            '      DOCS_STEP_MODE="paths"\n'
            "      DOCS_STEP_PATTERNS=(\n"
            '        "scripts/tests/probe_clean.sh"\n'
            '        "docs/tracks_*.md"\n'
            '        "server-rust/src/*"\n'
            "      )\n"
            "      ;;\n"
            '    "probe clean py")\n'
            '      DOCS_STEP_MODE="paths"\n'
            "      DOCS_STEP_PATTERNS=(\n"
            '        "scripts/tests/probe_clean_py.py"\n'
            "      )\n"
            "      ;;\n"
            '    "shell syntax")\n'
            '      DOCS_STEP_MODE="paths"\n'
            "      DOCS_STEP_PATTERNS=(\n"
            '        "scripts/listed_helper.sh"\n'
            "      )\n"
            "      ;;\n",
            [
                "probe clean sh: bash scripts/tests/probe_clean.sh",
                "probe clean py: python3 scripts/tests/probe_clean_py.py",
                "shell syntax: for f in scripts/listed_helper.sh scripts/untracked_only.sh; do bash -n \"$f\"; done",
            ],
        )
        errs_clean, _ = audit(gate_clean, repo_root=repo)
        if errs_clean:
            print(
                f"[step-reads-audit] FAIL self-test tracked-paths clean fixture failed: {errs_clean}",
                file=sys.stderr,
            )
            return 1
        print("[step-reads-audit] PASS self-test tracked-paths fixture ignores untracked files and case-only variants")

        # 2) Tracked file missing from rule/exemptions MUST fail RED.
        gate_file = Path(tmp) / "gate_tracked_file.sh"
        _write_mini_gate(
            gate_file,
            '    "probe tracked file")\n'
            '      DOCS_STEP_MODE="paths"\n'
            '      DOCS_STEP_PATTERNS=("scripts/tests/probe_tracked_file.sh")\n'
            "      ;;\n",
            ["probe tracked file: bash scripts/tests/probe_tracked_file.sh"],
        )
        errs_file, _ = audit(gate_file, repo_root=repo)
        if not any("docs/TRACKS.md" in e for e in errs_file):
            print(
                f"[step-reads-audit] FAIL self-test tracked file violation was NOT caught (errs={errs_file})",
                file=sys.stderr,
            )
            return 1
        print("[step-reads-audit] PASS self-test tracked file missing from rule caught RED")

        # 3) Tracked parent directory missing from rule/exemptions MUST fail RED.
        gate_dir = Path(tmp) / "gate_tracked_dir.sh"
        _write_mini_gate(
            gate_dir,
            '    "probe tracked dir")\n'
            '      DOCS_STEP_MODE="paths"\n'
            '      DOCS_STEP_PATTERNS=("scripts/tests/probe_tracked_dir.sh")\n'
            "      ;;\n",
            ["probe tracked dir: bash scripts/tests/probe_tracked_dir.sh"],
        )
        errs_dir, _ = audit(gate_dir, repo_root=repo)
        if not any("docs/nested" in e for e in errs_dir):
            print(
                f"[step-reads-audit] FAIL self-test tracked parent dir violation was NOT caught (errs={errs_dir})",
                file=sys.stderr,
            )
            return 1
        print("[step-reads-audit] PASS self-test tracked parent directory missing from rule caught RED")

        # 4) Once a file matched by glob becomes tracked, the same clean gate MUST fail RED.
        (repo / "server-rust/unlisted").mkdir(parents=True)
        (repo / "server-rust/unlisted/mod.rs").write_text("pub fn unlisted() {}\n", encoding="utf-8")
        subprocess.run(["git", "-C", str(repo), "add", "server-rust/unlisted/mod.rs"], check=True, env=git_env)
        subprocess.run(["git", "-C", str(repo), "commit", "-qm", "track unlisted rs"], check=True, env=git_env)
        errs_glob, _ = audit(gate_clean, repo_root=repo)
        if not any("server-rust/unlisted/mod.rs" in e for e in errs_glob):
            print(
                f"[step-reads-audit] FAIL self-test tracked glob violation was NOT caught (errs={errs_glob})",
                file=sys.stderr,
            )
            return 1
        print("[step-reads-audit] PASS self-test newly tracked glob match caught RED")

        # 5) Tracked file listed in shell syntax missing from rule MUST fail RED.
        gate_syntax = Path(tmp) / "gate_syntax.sh"
        _write_mini_gate(
            gate_syntax,
            '    "shell syntax")\n'
            '      DOCS_STEP_MODE="paths"\n'
            '      DOCS_STEP_PATTERNS=("scripts/listed_helper.sh")\n'
            "      ;;\n",
            ["shell syntax: for f in scripts/listed_helper.sh scripts/unlisted_helper.sh; do bash -n \"$f\"; done"],
        )
        errs_syntax, _ = audit(gate_syntax, repo_root=repo)
        if not any("scripts/unlisted_helper.sh" in e for e in errs_syntax):
            print(
                f"[step-reads-audit] FAIL self-test tracked syntax file violation was NOT caught (errs={errs_syntax})",
                file=sys.stderr,
            )
            return 1
        print("[step-reads-audit] PASS self-test tracked syntax file missing from rule caught RED")

        # 6) Non-git directory fails closed.
        non_git = Path(tmp) / "not_a_git_repo"
        non_git.mkdir()
        try:
            load_tracked_paths(non_git)
        except RuntimeError:
            print("[step-reads-audit] PASS self-test non-git directory fails closed")
        else:
            print("[step-reads-audit] FAIL self-test non-git directory did NOT raise RuntimeError", file=sys.stderr)
            return 1
    return 0


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument(
        "--repo-root",
        default=str(REPO_ROOT),
        help="Git repository root to audit against",
    )
    ap.add_argument(
        "--gate-script",
        default=None,
        help="Path to local_gate.sh to audit (defaults to <repo-root>/scripts/local_gate.sh)",
    )
    ap.add_argument(
        "--self-test",
        action="store_true",
        help="Run mutation proofs confirming dropped rules and untraceable regressions turn the audit RED",
    )
    args = ap.parse_args()

    repo_root = Path(args.repo_root)
    gate_script = Path(args.gate_script) if args.gate_script else repo_root / "scripts/local_gate.sh"

    errs, untraceable = audit(gate_script, repo_root=repo_root)
    print(
        f"[step-reads-audit] untraceable dynamic-path steps ({len(untraceable)} / baseline {len(UNTRACEABLE_STEP_BASELINE)}):"
    )
    for lbl in sorted(untraceable.keys()):
        samples = "; ".join(untraceable[lbl][:2])
        extra = f" (+{len(untraceable[lbl]) - 2} more)" if len(untraceable[lbl]) > 2 else ""
        print(f"  - {lbl} ({len(untraceable[lbl])}): {samples}{extra}")

    if errs:
        for e in errs:
            print(f"[step-reads-audit] FAIL: {e}", file=sys.stderr)
        print(f"[step-reads-audit] FAIL ({len(errs)} violation(s))", file=sys.stderr)
        return 1
    print(
        f"[step-reads-audit] PASS all docs-full step script reads match docs_pr_step_rule() or reasoned exemptions "
        f"(untraceable steps: {len(untraceable)}/{len(UNTRACEABLE_STEP_BASELINE)})"
    )

    if args.self_test:
        return self_test()
    return 0


if __name__ == "__main__":
    sys.exit(main())
