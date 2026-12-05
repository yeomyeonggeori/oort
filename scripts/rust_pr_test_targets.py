#!/usr/bin/env python3
"""Classify Rust workspace integration test targets for PR CI (#6388).

PR CI's `rust` job compiles and checks every test target (`cargo check --workspace --tests`)
so broken `#[ignore]`-only tests still fail the PR, while linking and running only:
  - `--lib` and `--bins` unit tests across the workspace, plus
  - integration test targets (`tests/*.rs`) that may execute at least one test in PR CI.

Classification is derived automatically from `cargo metadata` and the Rust sources (no
hand-maintained list) and is strictly fail-closed toward RUN:
  - Any target with `harness = false` -> RUN.
  - Any target with an unresolved `mod <name>;`, dynamic/unresolved `include!(...)`,
    or non-literal `#[path = ...]` -> RUN.
  - Any target with zero detected test attributes (e.g. custom macro harness) -> RUN.
  - Any target containing any test attribute (`#[test]`, `#[tokio::test]`, `#[sqlx::test]`,
    `#[rstest]`, `#[test_case]`, `#[cfg_attr(..., test)]`, etc.) without an unconditional
    `#[ignore]` / `#[ignore = "..."]` in the same outer attribute group -> RUN.
    (Conditional `#[cfg_attr(..., ignore)]` is NOT treated as unconditional ignore.)
  - Only targets where every reachable file was resolved, at least one test attribute was
    found, and every test attribute carries an unconditional `#[ignore]` are classified as
    IGNORE_ONLY.
"""

import argparse
import json
import os
import re
import subprocess
import sys

# Fast C-level regex to jump directly to comments, strings, raw strings, or char literals.
_LEX_RE = re.compile(
    r"//[^\n]*"
    r"|/\*"
    r'|(?<![A-Za-z0-9_])[bc]?r(#*)"'
    r"|(?<![A-Za-z0-9_])b?'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]+\}|.)|[^'\\\n])'"
    r'|(?<![A-Za-z0-9_])[bc]?"',
)

_OUTER_ATTR_START_RE = re.compile(r"#\[")
_MOD_DECL_RE = re.compile(r"\bmod\s+([A-Za-z_][A-Za-z0-9_]*)\s*;")
_INCLUDE_CALL_RE = re.compile(r"(?<![A-Za-z0-9_.:])include!\s*\(")
_HARNESS_FALSE_RE = re.compile(r"^\s*harness\s*=\s*false\b", re.M)
_TEST_TABLE_RE = re.compile(r"^\s*\[\[test\]\]", re.M)
_TABLE_HEADER_RE = re.compile(r"^\s*\[", re.M)
_NAME_KV_RE = re.compile(r'^\s*name\s*=\s*"([^"]+)"', re.M)
_PATH_ATTR_LITERAL_RE = re.compile(r'^path\s*=\s*"([^"\\]+)"$')
_PATH_ATTR_ANY_RE = re.compile(r"^path\s*=")
_CFG_ATTR_PATH_RE = re.compile(r"\bpath\s*=")
_UNCONDITIONAL_IGNORE_RE = re.compile(
    r"^(?:(?:core|std)::prelude::v1::)?ignore(?:\s*=.*)?$",
    re.S,
)
_TEST_ATTR_NAMES = frozenset({"test", "rstest", "test_case"})
_CFG_ATTR_TEST_RE = re.compile(r"\b(?:test|rstest|test_case)\b")


def _blank_preserving_newlines(segment, quote='"'):
    """Return a string of identical length to segment with inner chars blanked."""
    n = len(segment)
    if n <= 2:
        return quote * n
    inner = "".join("\n" if ch == "\n" else " " for ch in segment[1:-1])
    return quote + inner + quote


def lex_rust(src):
    """Return (no_comments, blanked) with identical length and character offsets.

    - `no_comments`: `//` and nested `/* ... */` comments are replaced by spaces/newlines;
      string and char literals stay intact.
    - `blanked`: comments AND string/char literal bodies are replaced by spaces/newlines so
      C-level regex scans cannot match syntax inside comments or literals while offsets
      still index directly into `no_comments`.
    """
    nc_parts = []
    bl_parts = []
    pos = 0
    n = len(src)
    while pos < n:
        m = _LEX_RE.search(src, pos)
        if not m:
            tail = src[pos:]
            nc_parts.append(tail)
            bl_parts.append(tail)
            break
        start, end = m.span()
        if start > pos:
            chunk = src[pos:start]
            nc_parts.append(chunk)
            bl_parts.append(chunk)
        tok = m.group(0)
        if tok.startswith("//"):
            spaces = " " * (end - start)
            nc_parts.append(spaces)
            bl_parts.append(spaces)
            pos = end
        elif tok == "/*":
            depth = 1
            j = end
            while j < n and depth > 0:
                if src[j] == "/" and j + 1 < n and src[j + 1] == "*":
                    depth += 1
                    j += 2
                elif src[j] == "*" and j + 1 < n and src[j + 1] == "/":
                    depth -= 1
                    j += 2
                else:
                    j += 1
            spaces = "".join("\n" if ch == "\n" else " " for ch in src[start:j])
            nc_parts.append(spaces)
            bl_parts.append(spaces)
            pos = j
        elif tok.endswith('"') and "r" in tok[:-1]:
            hashes = m.group(1) or ""
            close_pat = '"' + hashes
            close_idx = src.find(close_pat, end)
            lit_end = n if close_idx == -1 else close_idx + len(close_pat)
            seg = src[start:lit_end]
            nc_parts.append(seg)
            bl_parts.append(_blank_preserving_newlines(seg, '"'))
            pos = lit_end
        elif tok.endswith('"'):
            j = end
            while j < n:
                ch = src[j]
                if ch == "\\":
                    j += 2
                elif ch == '"':
                    j += 1
                    break
                else:
                    j += 1
            seg = src[start:j]
            nc_parts.append(seg)
            bl_parts.append(_blank_preserving_newlines(seg, '"'))
            pos = j
        else:
            # Char or byte-char literal
            nc_parts.append(tok)
            bl_parts.append(_blank_preserving_newlines(tok, "'"))
            pos = end
    return "".join(nc_parts), "".join(bl_parts)


def _match_balanced(blanked, open_idx, open_ch, close_ch):
    """Return index immediately after matching close_ch using blanked text, or None."""
    n = len(blanked)
    depth = 1
    j = open_idx + 1
    while j < n and depth > 0:
        ch = blanked[j]
        if ch == open_ch:
            depth += 1
        elif ch == close_ch:
            depth -= 1
        j += 1
    return j if depth == 0 else None


def parse_outer_attr_groups(no_comments, blanked):
    """Yield (raw_attrs, blanked_attrs, end_index) for every consecutive run of `#[...]`."""
    n = len(blanked)
    pos = 0
    while pos < n:
        m = _OUTER_ATTR_START_RE.search(blanked, pos)
        if not m:
            break
        i = m.start()
        raw_attrs = []
        blanked_attrs = []
        while i < n:
            while i < n and blanked[i].isspace():
                i += 1
            if i + 1 < n and blanked[i] == "#" and blanked[i + 1] == "[":
                end_j = _match_balanced(blanked, i + 1, "[", "]")
                if end_j is None:
                    i = n
                    break
                raw_attrs.append(no_comments[i + 2:end_j - 1].strip())
                blanked_attrs.append(blanked[i + 2:end_j - 1].strip())
                i = end_j
            else:
                break
        if raw_attrs:
            yield raw_attrs, blanked_attrs, i
        pos = max(i, m.end())


def _cfg_attr_emitted_body(attr_blanked):
    """Return the part of `cfg_attr(<predicate>, <emitted...>)` after the first top-level comma."""
    open_idx = attr_blanked.find("(")
    close_idx = attr_blanked.rfind(")")
    if open_idx == -1 or close_idx <= open_idx:
        return attr_blanked
    inner = attr_blanked[open_idx + 1:close_idx]
    depth = 0
    for idx, ch in enumerate(inner):
        if ch in "([{":
            depth += 1
        elif ch in ")]}":
            depth -= 1
        elif ch == "," and depth == 0:
            return inner[idx + 1:]
    return ""


def is_test_attr(attr_blanked):
    """Return True if an outer attribute (already string-blanked) can register a test."""
    s = attr_blanked.strip()
    head = re.split(r"[(=]", s, maxsplit=1)[0].strip()
    if not head:
        return False
    last_seg = head.split("::")[-1].strip()
    if last_seg in _TEST_ATTR_NAMES:
        return True
    if last_seg == "cfg_attr":
        emitted = _cfg_attr_emitted_body(s)
        return bool(_CFG_ATTR_TEST_RE.search(emitted))
    return False


def is_unconditional_ignore_attr(attr_blanked):
    """Return True only for an unconditional `#[ignore]` or `#[ignore = "..."]` attribute."""
    return bool(_UNCONDITIONAL_IGNORE_RE.match(attr_blanked.strip()))


def resolve_child_files(file_path, is_crate_root, no_comments, blanked, attr_groups):
    """Resolve child `.rs` files referenced via `include!(...)` or `mod <ident>;`.

    Returns (child_entries, fail_closed_reason). Any dynamic or unresolved module/include
    produces a non-None fail_closed_reason so the target is classified as RUN.
    """
    base_dir = os.path.dirname(file_path)
    stem = os.path.splitext(os.path.basename(file_path))[0]
    children = []

    # 1. `include!(...)`
    for m_inc in _INCLUDE_CALL_RE.finditer(blanked):
        open_paren = m_inc.end() - 1
        end_j = _match_balanced(blanked, open_paren, "(", ")")
        if end_j is None:
            return [], f"unclosed include! in {os.path.basename(file_path)}"
        arg = no_comments[open_paren + 1:end_j - 1]
        m_lit = re.fullmatch(r'\s*"([^"\\]+)"\s*', arg)
        if not m_lit:
            return [], f"dynamic include! in {os.path.basename(file_path)}"
        p = os.path.normpath(os.path.join(base_dir, m_lit.group(1)))
        if not os.path.isfile(p):
            return [], f"missing include! target {m_lit.group(1)}"
        children.append((p, is_crate_root))

    # 2. `#[path = "..."] mod <ident>;` and `#[cfg_attr(..., path = ...)]`
    path_mods = set()
    for raw_attrs, blanked_attrs, end_i in attr_groups:
        path_val = None
        for a_raw, a_bl in zip(raw_attrs, blanked_attrs):
            head = re.split(r"[(=]", a_bl.strip(), maxsplit=1)[0].strip()
            if head.split("::")[-1].strip() == "cfg_attr" and _CFG_ATTR_PATH_RE.search(
                _cfg_attr_emitted_body(a_bl)
            ):
                return [], f"conditional cfg_attr(path=...) in {os.path.basename(file_path)}"
            m_lit = _PATH_ATTR_LITERAL_RE.match(a_raw)
            if m_lit:
                path_val = m_lit.group(1)
            elif _PATH_ATTR_ANY_RE.match(a_bl):
                return [], f"non-literal #[path = ...] in {os.path.basename(file_path)}"
        if path_val is not None:
            tail = blanked[end_i:]
            mm = re.match(
                r"\s*(?:pub(?:\s*\([^)]*\))?\s+)?mod\s+([A-Za-z_][A-Za-z0-9_]*)\s*;",
                tail,
            )
            if not mm:
                return [], f"#[path = ...] on non-external mod in {os.path.basename(file_path)}"
            mod_name = mm.group(1)
            p = os.path.normpath(os.path.join(base_dir, path_val))
            if not os.path.isfile(p):
                return [], f"missing #[path = \"{path_val}\"] target for mod {mod_name}"
            path_mods.add(mod_name)
            children.append((p, False))

    # 3. Plain `mod <ident>;` declarations (external modules)
    for mm in _MOD_DECL_RE.finditer(blanked):
        # If `mod <ident>;` sits inside braces (e.g. an inline `mod outer { mod inner; }`),
        # Rust resolves it relative to the inline module path; fail closed to RUN.
        prefix = blanked[:mm.start()]
        if prefix.count("{") != prefix.count("}"):
            return [], f"nested mod {mm.group(1)} inside block in {os.path.basename(file_path)}"
        mod_name = mm.group(1)
        if mod_name in path_mods:
            continue
        if is_crate_root or os.path.basename(file_path) == "mod.rs":
            candidates = [
                os.path.join(base_dir, f"{mod_name}.rs"),
                os.path.join(base_dir, mod_name, "mod.rs"),
                os.path.join(base_dir, stem, f"{mod_name}.rs"),
                os.path.join(base_dir, stem, mod_name, "mod.rs"),
            ]
        else:
            candidates = [
                os.path.join(base_dir, stem, f"{mod_name}.rs"),
                os.path.join(base_dir, stem, mod_name, "mod.rs"),
                os.path.join(base_dir, f"{mod_name}.rs"),
                os.path.join(base_dir, mod_name, "mod.rs"),
            ]
        hit = next((c for c in candidates if os.path.isfile(c)), None)
        if hit is None:
            return [], f"unresolved mod {mod_name} in {os.path.basename(file_path)}"
        children.append((os.path.normpath(hit), False))

    return children, None


def harness_false_targets(manifest_path):
    """Return set of [[test]] target names in manifest_path that set `harness = false`."""
    try:
        text = open(manifest_path, encoding="utf-8", errors="replace").read()
    except OSError:
        return set()
    lines = [re.sub(r"#.*$", "", line) for line in text.splitlines()]
    cleaned = "\n".join(lines)
    found = set()
    for m in _TEST_TABLE_RE.finditer(cleaned):
        start = m.end()
        nxt = _TABLE_HEADER_RE.search(cleaned, start)
        block = cleaned[start:nxt.start() if nxt else len(cleaned)]
        if _HARNESS_FALSE_RE.search(block):
            nm = _NAME_KV_RE.search(block)
            if nm:
                found.add(nm.group(1))
            else:
                found.add("*")
    return found


def _parse_file_cached(fp, is_root, cache):
    key = (fp, is_root)
    if key in cache:
        return cache[key]
    with open(fp, encoding="utf-8", errors="replace") as handle:
        src = handle.read()
    no_comments, blanked = lex_rust(src)
    attr_groups = list(parse_outer_attr_groups(no_comments, blanked))
    file_total = 0
    file_unignored = 0
    for _, blanked_attrs, _ in attr_groups:
        if any(is_test_attr(a) for a in blanked_attrs):
            file_total += 1
            if not any(is_unconditional_ignore_attr(a) for a in blanked_attrs):
                file_unignored += 1
    children, fail_reason = resolve_child_files(
        fp, is_root, no_comments, blanked, attr_groups
    )
    res = (file_total, file_unignored, children, fail_reason)
    cache[key] = res
    return res


def classify_target(src_path, custom_harness=False, parse_cache=None):
    """Classify one integration test target as RUN or IGNORE_ONLY."""
    if custom_harness:
        return {
            "classification": "RUN",
            "reason": "harness = false (custom test harness)",
            "total_tests": 0,
            "unignored_tests": 0,
            "visited_files": [os.path.normpath(src_path)],
        }

    if parse_cache is None:
        parse_cache = {}
    visited = set()
    visited_order = []
    stack = [(os.path.normpath(src_path), True)]
    total_tests = 0
    unignored_tests = 0

    while stack:
        fp, is_root = stack.pop()
        if fp in visited:
            continue
        if not os.path.isfile(fp):
            return {
                "classification": "RUN",
                "reason": f"missing source file {fp}",
                "total_tests": total_tests,
                "unignored_tests": unignored_tests,
                "visited_files": visited_order,
            }
        visited.add(fp)
        visited_order.append(fp)
        file_total, file_unignored, children, fail_reason = _parse_file_cached(
            fp, is_root, parse_cache
        )
        total_tests += file_total
        unignored_tests += file_unignored

        if fail_reason is not None:
            return {
                "classification": "RUN",
                "reason": f"fail-closed: {fail_reason}",
                "total_tests": total_tests,
                "unignored_tests": unignored_tests,
                "visited_files": visited_order,
            }
        for child_path, child_is_root in children:
            if child_path not in visited:
                stack.append((child_path, child_is_root))

    if total_tests == 0:
        return {
            "classification": "RUN",
            "reason": "fail-closed: no test attributes found",
            "total_tests": 0,
            "unignored_tests": 0,
            "visited_files": visited_order,
        }
    if unignored_tests > 0:
        return {
            "classification": "RUN",
            "reason": f"{unignored_tests}/{total_tests} runnable tests",
            "total_tests": total_tests,
            "unignored_tests": unignored_tests,
            "visited_files": visited_order,
        }
    return {
        "classification": "IGNORE_ONLY",
        "reason": f"0/{total_tests} runnable ({total_tests} unconditionally ignored)",
        "total_tests": total_tests,
        "unignored_tests": 0,
        "visited_files": visited_order,
    }


def load_workspace_targets(manifest_path, offline=False, packages_filter=None):
    """Query cargo metadata and classify every eligible integration test target."""
    cmd = [
        "cargo",
        "metadata",
        "--no-deps",
        "--locked",
        "--format-version",
        "1",
        "--manifest-path",
        manifest_path,
    ]
    if offline:
        cmd.append("--offline")
    proc = subprocess.run(cmd, text=True, capture_output=True)
    if proc.returncode != 0:
        raise RuntimeError(
            f"cargo metadata failed (exit {proc.returncode}): {proc.stderr.strip()}"
        )
    meta = json.loads(proc.stdout)
    results = []
    parse_cache = {}
    for pkg in meta["packages"]:
        pkg_name = pkg["name"]
        if packages_filter is not None and pkg_name not in packages_filter:
            continue
        custom_harnesses = harness_false_targets(pkg["manifest_path"])
        for target in pkg["targets"]:
            if "test" not in target.get("kind", []):
                continue
            if not target.get("test", True):
                continue
            if target.get("required-features"):
                # Targets gated by non-default required-features are skipped by default
                # `cargo test --workspace` and would fail if passed explicitly via `--test`.
                continue
            is_custom = "*" in custom_harnesses or target["name"] in custom_harnesses
            info = classify_target(
                target["src_path"],
                custom_harness=is_custom,
                parse_cache=parse_cache,
            )
            results.append(
                {
                    "package": pkg_name,
                    "target": target["name"],
                    "src_path": os.path.normpath(target["src_path"]),
                    **info,
                }
            )
    results.sort(key=lambda r: (r["package"], r["target"]))
    return results


_XCHECK_TOKEN_RE = re.compile(
    r"//[^\n]*"
    r"|/\*.*?\*/"
    r'|(?<![A-Za-z0-9_])[bc]?r(#*)".*?"\1'
    r"|(?<![A-Za-z0-9_])b?'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]+\}|.)|[^'\\\n])'"
    r'|(?<![A-Za-z0-9_])[bc]?"(?:[^"\\]|\\.)*"',
    re.S,
)
_XCHECK_GROUP_RE = re.compile(r"(?:#\[[^\]]*\]\s*)+")
_XCHECK_ATTR_RE = re.compile(r"#\[([^\]]*)\]")


def independent_crosscheck_ignore_only(entry, xcheck_cache=None):
    """Independent regex-based verification on every IGNORE_ONLY target.

    Uses a separate tokenizer/attribute-group regex (not `lex_rust`) so a subtle bug in
    the primary parser cannot hide an unignored test inside an IGNORE_ONLY target.
    """
    if xcheck_cache is None:
        xcheck_cache = {}
    test_count = 0
    for fp in entry["visited_files"]:
        if fp in xcheck_cache:
            f_tests, f_err = xcheck_cache[fp]
            if f_err is not None:
                return f"{entry['package']}::{entry['target']}: {f_err}"
            test_count += f_tests
            continue
        with open(fp, encoding="utf-8", errors="replace") as handle:
            src = handle.read()
        cleaned = _XCHECK_TOKEN_RE.sub(" ", src)
        f_tests = 0
        f_err = None
        for gm in _XCHECK_GROUP_RE.finditer(cleaned):
            attrs = [am.group(1).strip() for am in _XCHECK_ATTR_RE.finditer(gm.group(0))]
            if any(is_test_attr(a) for a in attrs):
                f_tests += 1
                if not any(is_unconditional_ignore_attr(a) for a in attrs):
                    f_err = f"unignored test attribute found in {fp}: {attrs!r}"
                    break
        xcheck_cache[fp] = (f_tests, f_err)
        if f_err is not None:
            return f"{entry['package']}::{entry['target']}: {f_err}"
        test_count += f_tests
    if test_count == 0:
        return f"{entry['package']}::{entry['target']}: classified IGNORE_ONLY with 0 tests"
    return None


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument(
        "--manifest-path",
        default="server-rust/Cargo.toml",
        help="path to workspace Cargo.toml (default: server-rust/Cargo.toml)",
    )
    ap.add_argument(
        "--offline",
        action="store_true",
        help="pass --offline to cargo metadata",
    )
    ap.add_argument(
        "--packages",
        help="optional comma-separated package names to restrict classification",
    )
    mode = ap.add_mutually_exclusive_group(required=True)
    mode.add_argument(
        "--list-run-targets",
        action="store_true",
        help="print sorted unique integration test target names to build and run in PR CI",
    )
    mode.add_argument(
        "--list-run-pairs",
        action="store_true",
        help="print `<package> <target>` lines for every RUN integration test target",
    )
    mode.add_argument(
        "--list-ignore-only",
        action="store_true",
        help="print `<package> <target>` lines for every IGNORE_ONLY integration test target",
    )
    mode.add_argument(
        "--json",
        action="store_true",
        help="print full classification JSON",
    )
    mode.add_argument(
        "--check",
        action="store_true",
        help="verify partition, non-empty RUN set, and independent zero-leak cross-check",
    )
    args = ap.parse_args()

    pkg_filter = None
    if args.packages:
        pkg_filter = {p.strip() for p in args.packages.split(",") if p.strip()}

    try:
        entries = load_workspace_targets(
            args.manifest_path,
            offline=args.offline,
            packages_filter=pkg_filter,
        )
    except RuntimeError as exc:
        print(f"[rust-pr-test-targets] FAIL: {exc}", file=sys.stderr)
        sys.exit(1)

    run_entries = [e for e in entries if e["classification"] == "RUN"]
    ign_entries = [e for e in entries if e["classification"] == "IGNORE_ONLY"]
    unique_run_names = sorted({e["target"] for e in run_entries})

    if args.list_run_targets:
        for name in unique_run_names:
            print(name)
        return

    if args.list_run_pairs:
        for e in run_entries:
            print(f"{e['package']} {e['target']}")
        return

    if args.list_ignore_only:
        for e in ign_entries:
            print(f"{e['package']} {e['target']}")
        return

    if args.json:
        print(
            json.dumps(
                {
                    "total": len(entries),
                    "run_count": len(run_entries),
                    "unique_run_target_names": len(unique_run_names),
                    "ignore_only_count": len(ign_entries),
                    "targets": entries,
                },
                indent=2,
            )
        )
        return

    if args.check:
        if len(run_entries) + len(ign_entries) != len(entries):
            print(
                "[rust-pr-test-targets] FAIL: partition mismatch between RUN and IGNORE_ONLY",
                file=sys.stderr,
            )
            sys.exit(1)
        if not run_entries:
            print(
                "[rust-pr-test-targets] FAIL: zero RUN integration test targets found "
                "(refusing to skip all integration tests)",
                file=sys.stderr,
            )
            sys.exit(1)
        xcheck_cache = {}
        for e in ign_entries:
            err = independent_crosscheck_ignore_only(e, xcheck_cache=xcheck_cache)
            if err:
                print(f"[rust-pr-test-targets] FAIL: {err}", file=sys.stderr)
                sys.exit(1)
        run_name_set = set(unique_run_names)
        collisions = [
            f"{e['package']}::{e['target']}"
            for e in ign_entries
            if e["target"] in run_name_set
        ]
        print(
            f"[rust-pr-test-targets] PASS: total={len(entries)} "
            f"run={len(run_entries)} (unique --test args={len(unique_run_names)}) "
            f"ignore_only={len(ign_entries)} "
            f"(name-collision conservative links={len(collisions)})"
        )


if __name__ == "__main__":
    main()
