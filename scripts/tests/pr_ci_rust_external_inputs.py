#!/usr/bin/env python3
"""Print repo-relative files that Rust sources read from outside their cargo lane.

The changes job must select the full Rust lane or the dedicated job for
a known input whose only reader is covered by that job.

Three kinds of reference are extracted from every `.rs` file in the two roots:
  * `include_str!` / `include_bytes!` / `include!` with a string literal,
    resolved against the including file's directory (rustc semantics);
  * string literals in a statement that mentions `CARGO_MANIFEST_DIR`
    (`concat!`, `format!`, `.join(..)`), resolved against the crate root
    (the nearest ancestor with a Cargo.toml). This over-approximates; only
    candidates that exist in the repository and lie outside both roots count.
  * in a file that mentions `CARGO_MANIFEST_DIR`, any string literal that starts
    with a top-level repo directory (`repo_root().join("packages/...")`, a path
    passed to a `read(..)` helper, `root.pop(); root.join("infra")`, ...), resolved
    against the repo root. Without this the first two rules miss paths that are
    built over several statements.
A directory target (for example `server/Migrations/`) is printed with a
trailing `/` so the caller can decide how to probe it.

Output: one repo-relative path per line, sorted, unique.

With `--check-pr-ci <workflow>`, verifies both:
  1. every extracted external Rust input (directories probed with a synthetic
     child file) is matched by the `rust` lane filter in `<workflow>`;
  2. if any `server-rust/**/*.rs` doc comment contains an executable rustdoc
     code fence, the `rust` job in `<workflow>` runs `cargo test ... --doc`
     (because `cargo nextest` skips doc tests, #5495).
"""
import argparse
import os
import re
import subprocess
import sys

ROOTS = ("server-rust", "clients/desktop/src-tauri")
SKIP_DIRS = {"target", "node_modules", ".git"}
TOP_LEVEL = (
    "clients", "packages", "docs", "infra", "server", "scripts", "legal",
)
INCLUDE = re.compile(r'\binclude_(?:str|bytes)?!\s*\(\s*"([^"\\]+)"\s*\)')
LITERAL = re.compile(r'"((?:[^"\\]|\\.)*)"')
DOC_COMMENT_RE = re.compile(r"^[ \t]*//[/!]")
DOC_FENCE_RE = re.compile(r"^(?:```+|~~~+)[ \t]*(.*)$")
DOC_EXEC_INFO_RE = re.compile(
    r"^(?:rust|no_run|should_panic|ignore|compile_fail|edition[0-9]+|test_harness)(?:[, ]|$)"
)
MIN_RUST_INPUTS = 20


TOKEN = re.compile(
    r"//[^\n]*"  # line comment (also ///, //!)
    r"|/\*.*?\*/"  # block comment
    r'|\br(#*)".*?"\1'  # raw string
    r'|"(?:[^"\\]|\\.)*"'  # string
    r"|'(?:\\.|[^'\\])'",  # char literal such as '"'
    re.S,
)


def strip_comments(text):
    """Blank out comments so quotes inside them cannot unbalance literals."""

    def keep(match):
        token = match.group(0)
        return " " if token.startswith(("//", "/*")) else token

    return TOKEN.sub(keep, text)


def string_literals(text):
    """String literal bodies of cleaned source, skipping char literals like '"'."""
    for match in TOKEN.finditer(text):
        token = match.group(0)
        if token.startswith('"'):
            yield token[1:-1]


def crate_root(repo, file_dir):
    cur = file_dir
    while True:
        if os.path.isfile(os.path.join(cur, "Cargo.toml")):
            return cur
        parent = os.path.dirname(cur)
        if parent == cur or not cur.startswith(repo):
            return file_dir
        cur = parent


def inside_roots(rel):
    return any(rel == r or rel.startswith(r + "/") for r in ROOTS)


def scan_external_inputs(repo, readers=None):
    found = set()

    def consider(abs_path):
        abs_path = os.path.normpath(abs_path)
        if not abs_path.startswith(repo + os.sep):
            return
        rel = os.path.relpath(abs_path, repo)
        if inside_roots(rel) or not os.path.exists(abs_path):
            return
        found.add(rel + ("/" if os.path.isdir(abs_path) else ""))
        if readers is not None:
            readers.setdefault(rel, set()).add(os.path.relpath(path, repo))

    for root in ROOTS:
        for dirpath, dirnames, filenames in os.walk(os.path.join(repo, root)):
            dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
            for name in filenames:
                if not name.endswith(".rs"):
                    continue
                path = os.path.join(dirpath, name)
                with open(path, encoding="utf-8", errors="replace") as handle:
                    text = strip_comments(handle.read())
                for match in INCLUDE.finditer(text):
                    consider(os.path.join(dirpath, match.group(1)))
                if "CARGO_MANIFEST_DIR" not in text:
                    continue
                manifest = crate_root(repo, dirpath)
                for lit in string_literals(text):
                    head = lit.split("/", 1)[0]
                    if "/" in lit and head in TOP_LEVEL:
                        consider(os.path.join(repo, lit))
                for match in re.finditer(r"CARGO_MANIFEST_DIR", text):
                    # +1 skips the closing quote of the "CARGO_MANIFEST_DIR" literal itself
                    statement = text[match.end() + 1:].split(";", 1)[0][:600]
                    for lit in LITERAL.findall(statement):
                        # strip format placeholders such as "{}/../x"
                        lit = re.sub(r"^\{[^}]*\}", "", lit).lstrip("/")
                        if lit and ("/" in lit or lit.startswith("..")):
                            consider(os.path.join(manifest, lit))
    return sorted(found)


def has_executable_doc_fence(text):
    infence = False
    for line in text.splitlines():
        m = DOC_COMMENT_RE.match(line)
        if m:
            body = line[m.end():].lstrip()
            fm = DOC_FENCE_RE.match(body)
            if fm:
                if not infence:
                    infence = True
                    info = fm.group(1)
                    if info == "" or DOC_EXEC_INFO_RE.match(info):
                        return True
                else:
                    infence = False
        else:
            infence = False
    return False


def scan_exec_doc_fences(repo):
    hits = []
    server_root = os.path.join(repo, "server-rust")
    for dirpath, dirnames, filenames in os.walk(server_root):
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
        for name in sorted(filenames):
            if not name.endswith(".rs"):
                continue
            path = os.path.join(dirpath, name)
            with open(path, encoding="utf-8", errors="replace") as handle:
                if has_executable_doc_fence(handle.read()):
                    hits.append(os.path.relpath(path, repo))
    return sorted(hits)


def extract_job_block(workflow_text, job_name):
    marker = f"  {job_name}:"
    lines = []
    active = False
    for line in workflow_text.splitlines():
        if line == marker:
            active = True
        elif active and re.match(r"^  [A-Za-z0-9_-]+:$", line) and line != marker:
            break
        if active:
            lines.append(line)
    return "\n".join(lines)


def extract_rust_lane_pattern(workflow_text, lane='rust'):
    changes = extract_job_block(workflow_text, "changes")
    if not changes:
        return None
    m = re.search(
        r"lane_hit\s+\\\n\s+'([^']+)'\s+\\\n\s+&&\s+" + lane + r"=true\b",
        changes,
    )
    return m.group(1) if m else None


def check_pr_ci(repo, workflow_path):
    with open(workflow_path, encoding="utf-8") as handle:
        workflow_text = handle.read()

    pattern = extract_rust_lane_pattern(workflow_text)
    if not pattern:
        print(
            f"[rust-pr-ci-guard] FAIL: could not extract rust lane_hit pattern from {workflow_path}",
            file=sys.stderr,
        )
        return 1

    readers = {}
    inputs = scan_external_inputs(repo, readers)
    if len(inputs) < MIN_RUST_INPUTS:
        print(
            f"[rust-pr-ci-guard] FAIL: only {len(inputs)} external rust inputs found (expected >= {MIN_RUST_INPUTS})",
            file=sys.stderr,
        )
        return 1

    probes = [
        (item + "new-file.probe") if item.endswith("/") else item
        for item in inputs
    ]
    proc = subprocess.run(
        ["grep", "-Ev", "--", pattern],
        input="\n".join(probes) + "\n",
        text=True,
        capture_output=True,
    )
    if proc.returncode not in (0, 1):
        print(
            f"[rust-pr-ci-guard] FAIL: rust lane regex check errored (grep exit {proc.returncode}): {proc.stderr.strip()}",
            file=sys.stderr,
        )
        return 1
    uncovered = [line for line in proc.stdout.splitlines() if line.strip()]
    # Narrow lanes cover only these readers. New readers still require the full lane.
    narrow = {
        "clients/desktop/src-tauri/src/rotation_hold.rs": (
            "rust_inputs", "python3 scripts/tests/test_rotation_bound.py",
            {"packages/momo-core/src/lib/http.ts", "clients/web/src/lib/session.ts"}),
        "server-rust/crates/momo-push/tests/vocabulary_parity.rs": (
            "push_inputs", "cargo test --locked --manifest-path server-rust/Cargo.toml -p momo-push --test vocabulary_parity",
            {"clients/mobile/src/push/contract.ts", "clients/mobile/ios/MomoPushKit/PushNotification.swift",
             "clients/mobile/modules/momo-push-action-native/ios/MomoPushActionCore.swift",
             "clients/mobile/modules/momo-push-action-native/sim-check/main.swift"}),
    }
    job = extract_job_block(workflow_text, "rust_inputs")
    for reader, (lane, command, paths) in narrow.items():
        regex = extract_rust_lane_pattern(workflow_text, lane)
        if not regex or command not in job:
            continue
        for path in paths:
            if path in uncovered and readers.get(path) == {reader} and re.search(regex, path):
                uncovered.remove(path)
    if uncovered:
        print(
            "[rust-pr-ci-guard] FAIL: Rust sources read files outside server-rust/ and src-tauri/ "
            f"that are not covered by the rust lane filter in {workflow_path}:",
            file=sys.stderr,
        )
        for path in uncovered:
            print(f"  - {path}", file=sys.stderr)
        return 1

    fences = scan_exec_doc_fences(repo)
    if fences:
        rust_job = extract_job_block(workflow_text, "rust")
        has_doc_test = any(
            re.search(r"cargo test[^#]*--doc", line)
            for line in rust_job.splitlines()
            if not line.lstrip().startswith("#")
        )
        if not has_doc_test:
            print(
                "[rust-pr-ci-guard] FAIL: executable rustdoc code fences exist in server-rust/ "
                "but the rust job does not run `cargo test --doc` (cargo nextest skips doc tests):",
                file=sys.stderr,
            )
            for path in fences:
                print(f"  - {path}", file=sys.stderr)
            return 1

    print(
        f"[rust-pr-ci-guard] PASS: {len(inputs)} external Rust inputs covered by Rust lanes; "
        f"executable doc fences={len(fences)}"
    )
    return 0


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument(
        "--check-pr-ci",
        metavar="WORKFLOW",
        help="verify rust lane filter coverage and nextest doc-test guard against WORKFLOW",
    )
    ap.add_argument("repo", help="repository root path")
    args = ap.parse_args()

    repo = os.path.abspath(args.repo)
    if args.check_pr_ci:
        sys.exit(check_pr_ci(repo, args.check_pr_ci))
    for item in scan_external_inputs(repo):
        print(item)


if __name__ == "__main__":
    main()
