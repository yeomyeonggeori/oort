#!/usr/bin/env python3
"""Classify Rust workspace integration test targets for PR CI (#6388).

PR CI builds all targets with nextest. Check that every tests/*.rs appears
exactly once and retain the independent static and runtime classification checks.

Classification is derived automatically from `cargo metadata` and the Rust sources (no
hand-maintained list) and uses a two-layer safety model:
  1. Static classification (this script, run in PR CI) is fail-closed toward RUN — anything
     outside the explicit allowlist closes to RUN:
       - Any target with `harness = false` -> RUN.
       - Any target with an unresolved `mod <name>;`, nested `mod <name>;` or `#[path = ...]`
         inside `{ ... }` (e.g. inline `mod x { #[path = "..."] mod y; }`), dynamic/unresolved
         `include!(...)`, or non-literal `#[path = ...]` -> RUN.
       - Any target with zero detected test attributes (e.g. custom macro harness) -> RUN.
       - Any target containing an outer attribute outside the explicit IGNORE_ONLY allowlist
         below (including whitespace/newline-separated `# [attr]` / `# ! [attr]`), an inner
         attribute outside `#![allow(...)]` / `#![cfg(...)]`, or a `#[derive(...)]` naming any
         trait outside the standard derive allowlist -> RUN.
       - Any target containing a `use ... as <name>` or `extern crate ... as <name>` that
         aliases an allowlisted attribute/path segment, standard macro, or standard derive
         trait name -> RUN.
       - Any target containing an item-level macro invocation (top-level or inside an inline
         `mod { ... }`) outside same-file `macro_rules!` or the standard non-test macro
         allowlist, OR any unknown macro invocation inside a same-file `macro_rules!` body or
         a local item-level macro call's arguments -> RUN.
       - Any target containing any test attribute without an unconditional `#[ignore]` /
         `#[ignore = "..."]` in the same outer attribute group -> RUN.
       - Only targets where every reachable file was resolved, every attribute, derive trait,
         alias, and item/macro-body macro invocation is allowlisted, at least one test
         attribute was found, and every test attribute carries an unconditional `#[ignore]`
         are classified as IGNORE_ONLY.
  2. Nightly runtime cross-check (`--verify-runtime-list`, run in `security-nightly.yml`'s
     `pg-all` job right after all workspace test binaries are built) queries `--list` and
     `--ignored --list` on every compiled integration test binary and fails the nightly job
     (opening/commenting the nightly failure issue) if any IGNORE_ONLY target has even one
     non-ignored test at runtime.

Known static limitations (caught by layer 2 at runtime within 24 hours):
  - An external crate re-exporting a test-generating proc-macro under an allowlisted bare
    name without `use ... as` (e.g. `use evil::async_trait;` or glob `use evil::*;`) is not
    distinguishable from the allowlisted attribute/macro by syntax alone.
  - Exotic token-pasting or build-script-generated (`OUT_DIR`) test harnesses that happen to
    satisfy every static rule without visible `include!` or non-allowlisted syntax.

IGNORE_ONLY allowlist (derived from the workspace's IGNORE_ONLY targets; add new entries
only after verifying the attribute/macro cannot register a test):
  - Outer attributes (`_ALLOWED_OUTER_ATTRS`):
      * `test`, `core::prelude::v1::test`, `std::prelude::v1::test`, `tokio::test`:
        known test attributes — permitted ONLY when paired with an unconditional `#[ignore]`
        in the same outer attribute group.
      * `ignore`, `core::prelude::v1::ignore`, `std::prelude::v1::ignore`:
        built-in unconditional test ignore marker; never registers a test.
      * `allow`: built-in rustc lint suppression (`#[allow(...)]`); never registers a test.
      * `derive`: permitted ONLY when every listed trait is in `_ALLOWED_DERIVE_TRAITS`
        (`Debug`, `Clone`, `Copy`, `Default`, `PartialEq`, `Eq`, `Hash`, `PartialOrd`, `Ord`);
        any external or path-qualified derive closes to RUN.
      * `path`: built-in module file path (`#[path = "..."]`); resolved recursively to its
        target file (non-literal or inside `{ ... }` closes to RUN).
      * `async_trait`, `async_trait::async_trait`: `async-trait` proc-macro on `trait`/`impl`
        blocks that desugars async trait methods into pinned futures; never registers tests.
      * `cfg`: built-in conditional compilation (`#[cfg(...)]`); gates items/blocks in or out
        and never registers a test on its own.
      * `default`: built-in `#[derive(Default)]` enum variant marker; never registers a test.
  - Inner attributes (`_ALLOWED_INNER_ATTRS`):
      * `allow`: crate/module lint suppression (`#![allow(...)]`); never registers a test.
      * `cfg`: crate/module conditional compilation (`#![cfg(...)]`); can only exclude code,
        never registers a test.
  - Standard item-level macros (`_STD_NON_TEST_MACROS`, bare or `core::`/`std::`-prefixed):
      * `include`: recursively resolved by the classifier (dynamic/missing closes to RUN).
      * `include_str`, `include_bytes`, `env`, `option_env`, `concat`, `stringify`, `cfg`,
        `file`, `line`, `column`, `module_path`, `compile_error`: compile-time value/string
        or compile-failure macros; never register tests.
"""

import argparse
import json
import os
import re
import subprocess
import sys
from pathlib import Path

# Fast C-level regex to jump directly to comments, strings, raw strings, or char literals.
_LEX_RE = re.compile(
    r"//[^\n]*"
    r"|/\*"
    r'|(?<![A-Za-z0-9_])[bc]?r(#*)"'
    r"|(?<![A-Za-z0-9_])b?'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]+\}|.)|[^'\\\n])'"
    r'|(?<![A-Za-z0-9_])[bc]?"',
)

_OUTER_ATTR_START_RE = re.compile(r"#\s*\[")
_INNER_ATTR_START_RE = re.compile(r"#\s*!\s*\[")
_ATTR_PATH_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*(?:::[A-Za-z_][A-Za-z0-9_]*)*$")
_MOD_DECL_RE = re.compile(r"\bmod\s+([A-Za-z_][A-Za-z0-9_]*)\s*;")
_INCLUDE_CALL_RE = re.compile(
    r"(?<![A-Za-z0-9_.:])(?:(?:::)?(?:core|std)::)?include\s*!\s*([(\[{])"
)
_HARNESS_FALSE_RE = re.compile(r"^\s*harness\s*=\s*false\b", re.M)
_TEST_TABLE_RE = re.compile(r"^\s*\[\[test\]\]", re.M)
_TABLE_HEADER_RE = re.compile(r"^\s*\[", re.M)
_NAME_KV_RE = re.compile(r'^\s*name\s*=\s*"([^"]+)"', re.M)
_PATH_ATTR_LITERAL_RE = re.compile(r'^path\s*=\s*"([^"\\]+)"$')
_PATH_ATTR_ANY_RE = re.compile(r"^path\s*=")
_CFG_ATTR_PATH_RE = re.compile(r"\bpath\s*=")
_UNCONDITIONAL_IGNORE_RE = re.compile(
    r"^(?:(?:::)?(?:core|std)::prelude::v1::)?ignore(?:\s*=.*)?$",
    re.S,
)
_TEST_ATTR_NAMES = frozenset({"test", "rstest", "test_case"})
_CFG_ATTR_TEST_RE = re.compile(r"\b(?:test|rstest|test_case)\b")

# Explicit allowlists for IGNORE_ONLY candidates (see module docstring for rationale).
_ALLOWED_OUTER_TEST_ATTRS = frozenset(
    {
        "test",
        "core::prelude::v1::test",
        "std::prelude::v1::test",
        "tokio::test",
    }
)
_ALLOWED_OUTER_IGNORE_ATTRS = frozenset(
    {
        "ignore",
        "core::prelude::v1::ignore",
        "std::prelude::v1::ignore",
    }
)
_ALLOWED_OUTER_NON_TEST_ATTRS = frozenset(
    {
        "allow",
        "derive",
        "path",
        "async_trait",
        "async_trait::async_trait",
        "cfg",
        "default",
    }
)
_ALLOWED_OUTER_ATTRS = (
    _ALLOWED_OUTER_TEST_ATTRS
    | _ALLOWED_OUTER_IGNORE_ATTRS
    | _ALLOWED_OUTER_NON_TEST_ATTRS
)
_ALLOWED_INNER_ATTRS = frozenset({"allow", "cfg"})
_ALLOWED_DERIVE_TRAITS = frozenset(
    {
        "Debug",
        "Clone",
        "Copy",
        "Default",
        "PartialEq",
        "Eq",
        "Hash",
        "PartialOrd",
        "Ord",
    }
)

_STD_NON_TEST_MACROS = frozenset(
    {
        "include",
        "include_str",
        "include_bytes",
        "env",
        "option_env",
        "concat",
        "stringify",
        "cfg",
        "file",
        "line",
        "column",
        "module_path",
        "compile_error",
    }
)
_DISALLOWED_USE_ALIASES = frozenset(
    {
        seg
        for attr in _ALLOWED_OUTER_ATTRS
        for seg in attr.split("::")
    }
    | _ALLOWED_INNER_ATTRS
    | _ALLOWED_DERIVE_TRAITS
    | _STD_NON_TEST_MACROS
)
_USE_OR_EXTERN_STMT_RE = re.compile(r"\b(?:use|extern\s+crate)\b[^;]*")
_USE_ALIAS_RE = re.compile(r"\bas\s+(?:r#)?([A-Za-z_][A-Za-z0-9_]*)")
_DERIVE_CALL_RE = re.compile(r"^derive\s*\((.*)\)$", re.S)
_RUST_KEYWORDS = frozenset(
    {
        "as",
        "async",
        "await",
        "break",
        "const",
        "continue",
        "crate",
        "dyn",
        "else",
        "enum",
        "extern",
        "false",
        "fn",
        "for",
        "if",
        "impl",
        "in",
        "let",
        "loop",
        "match",
        "mod",
        "move",
        "mut",
        "pub",
        "ref",
        "return",
        "self",
        "Self",
        "static",
        "struct",
        "super",
        "trait",
        "true",
        "type",
        "unsafe",
        "use",
        "where",
        "while",
    }
)

_ITEM_TOKEN_RE = re.compile(
    r"#\s*!?\s*\[|"
    r"\bmacro_rules\s*!\s*([A-Za-z_][A-Za-z0-9_]*)\s*([(\[{])|"
    r"\bmod\s+[A-Za-z_][A-Za-z0-9_]*\s*\{|"
    r"(?<![A-Za-z0-9_:])((?:::)?(?:[A-Za-z_][A-Za-z0-9_]*\s*::\s*)*[A-Za-z_][A-Za-z0-9_]*)\s*!\s*([(\[{])|"
    r"\{"
)
_MACRO_BODY_TOKEN_RE = re.compile(
    r"#\s*!?\s*\[|"
    r"\bmacro_rules\s*!\s*([A-Za-z_][A-Za-z0-9_]*)\s*([(\[{])|"
    r"(?<![A-Za-z0-9_:])((?:::)?(?:[A-Za-z_][A-Za-z0-9_]*\s*::\s*)*[A-Za-z_][A-Za-z0-9_]*)\s*!\s*([(\[{])"
)
_CLOSE_DELIM = {"(": ")", "[": "]", "{": "}"}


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
    """Yield (raw_attrs, blanked_attrs, start_index, end_index) for consecutive `#[...]` runs."""
    n = len(blanked)
    pos = 0
    while pos < n:
        m = _OUTER_ATTR_START_RE.search(blanked, pos)
        if not m:
            break
        start_i = m.start()
        i = start_i
        raw_attrs = []
        blanked_attrs = []
        unclosed = False
        while i < n:
            while i < n and blanked[i].isspace():
                i += 1
            m_next = _OUTER_ATTR_START_RE.match(blanked, i)
            if m_next:
                open_b = m_next.end() - 1
                end_j = _match_balanced(blanked, open_b, "[", "]")
                if end_j is None:
                    unclosed = True
                    i = n
                    break
                raw_attrs.append(no_comments[open_b + 1:end_j - 1].strip())
                blanked_attrs.append(blanked[open_b + 1:end_j - 1].strip())
                i = end_j
            else:
                break
        if raw_attrs or unclosed:
            if unclosed:
                raw_attrs.append("<unclosed>")
                blanked_attrs.append("<unclosed>")
            yield raw_attrs, blanked_attrs, start_i, i
        pos = max(i, m.end())


def _normalize_attr_head(attr_blanked):
    """Return canonical attribute path (no spaces around `::`, no leading `::`), or None."""
    s = attr_blanked.strip()
    head = re.split(r"[(=]", s, maxsplit=1)[0].strip()
    if not head:
        return None
    norm = re.sub(r"\s*::\s*", "::", head).lstrip(":")
    if not _ATTR_PATH_RE.match(norm):
        return None
    return norm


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
    head = _normalize_attr_head(attr_blanked)
    if not head:
        return False
    last_seg = head.split("::")[-1]
    if last_seg in _TEST_ATTR_NAMES:
        return True
    if last_seg == "cfg_attr":
        emitted = _cfg_attr_emitted_body(attr_blanked.strip())
        return bool(_CFG_ATTR_TEST_RE.search(emitted))
    return False


def is_unconditional_ignore_attr(attr_blanked):
    """Return True only for an unconditional `#[ignore]` or `#[ignore = "..."]` attribute."""
    return bool(_UNCONDITIONAL_IGNORE_RE.match(attr_blanked.strip()))


def _is_std_non_test_macro(norm_name):
    """Return True if norm_name is a standard non-test macro (bare or `core::`/`std::`)."""
    stripped = norm_name.lstrip(":")
    if "::" not in stripped:
        return stripped in _STD_NON_TEST_MACROS
    parts = stripped.split("::")
    return len(parts) == 2 and parts[0] in ("core", "std") and parts[1] in _STD_NON_TEST_MACROS


def _check_derive_attr(a_bl, base):
    """Ensure `#[derive(...)]` lists only standard traits in `_ALLOWED_DERIVE_TRAITS`."""
    m = _DERIVE_CALL_RE.match(a_bl.strip())
    if not m:
        return f"malformed #[derive] attribute `{a_bl.strip()}` in {base}"
    inner = m.group(1).strip()
    if not inner:
        return f"empty #[derive()] in {base}"
    parts = [p.strip() for p in inner.split(",")]
    if parts and parts[-1] == "":
        parts.pop()
    if not parts:
        return f"empty #[derive()] in {base}"
    for item in parts:
        if item not in _ALLOWED_DERIVE_TRAITS:
            return f"non-allowlisted derive trait `{item}` in {base}"
    return None


def check_attr_allowlist(file_path, blanked, attr_groups):
    """Return fail-closed reason if any outer or inner attribute falls outside the allowlist."""
    base = os.path.basename(file_path)

    # Check inner attributes `#![...]` (including whitespace between `#`, `!`, `[`)
    pos = 0
    n = len(blanked)
    while pos < n:
        m = _INNER_ATTR_START_RE.search(blanked, pos)
        if not m:
            break
        open_b = m.end() - 1
        end_j = _match_balanced(blanked, open_b, "[", "]")
        if end_j is None:
            return f"unclosed inner attribute in {base}"
        body = blanked[open_b + 1:end_j - 1]
        head = _normalize_attr_head(body)
        if head is None or head not in _ALLOWED_INNER_ATTRS:
            return f"non-allowlisted inner attribute #![{head or body.strip()}] in {base}"
        pos = end_j

    # Check every outer attribute `#[...]` (including whitespace between `#` and `[`)
    for _, blanked_attrs, _, end_i in attr_groups:
        for a_bl in blanked_attrs:
            head = _normalize_attr_head(a_bl)
            if head is None or head not in _ALLOWED_OUTER_ATTRS:
                return f"non-allowlisted attribute #[{head or a_bl.strip()}] in {base}"
            if head == "derive":
                derive_err = _check_derive_attr(a_bl, base)
                if derive_err is not None:
                    return derive_err
            if head in ("async_trait", "async_trait::async_trait"):
                if not re.match(
                    r"\s*(?:pub(?:\s*\([^)]*\))?\s+)?(?:unsafe\s+)?(?:trait|impl)\b",
                    blanked[end_i:],
                ):
                    return f"#[{head}] on non-trait/impl item in {base}"

    return None


def check_use_aliases(file_path, blanked):
    """Fail-closed if `use ... as <alias>` / `extern crate ... as <alias>` rebinds an allowlisted name."""
    base = os.path.basename(file_path)
    for um in _USE_OR_EXTERN_STMT_RE.finditer(blanked):
        stmt = um.group(0)
        for am in _USE_ALIAS_RE.finditer(stmt):
            alias = am.group(1)
            if alias in _DISALLOWED_USE_ALIASES:
                return f"disallowed `use ... as {alias}` alias in {base}"
    return None


def _scan_macro_tokens(blanked, start, end, local_macros, basename, context):
    """Fail-closed scan of all macro invocations inside a macro_rules! body or local macro args.

    Deliberately does NOT skip `{ ... }` blocks so macro invocations nested inside macro rule
    bodies or forwarded token-tree arguments (e.g. `() => { pm::mk!{} }`, `fwd!{ pm::mk!{} }`)
    are inspected under the same allowlist.
    """
    scoped_macros = set(local_macros)
    pos = start
    while pos < end:
        m = _MACRO_BODY_TOKEN_RE.search(blanked, pos, end)
        if not m:
            break
        tok = m.group(0)
        if tok.startswith("#"):
            bracket_idx = m.end() - 1
            end_j = _match_balanced(blanked, bracket_idx, "[", "]")
            if end_j is None or end_j > end:
                return f"unclosed attribute bracket inside {context} in {basename}"
            pos = end_j
            continue
        if m.group(1) is not None:
            inner_name = m.group(1)
            scoped_macros.add(inner_name)
            pos = m.end()
            continue
        raw_name = m.group(3)
        delim = m.group(4)
        norm_name = re.sub(r"\s*::\s*", "::", raw_name)
        if norm_name == "macro_rules" or norm_name in _RUST_KEYWORDS:
            pos = m.end()
            continue
        if "::" not in norm_name and norm_name in scoped_macros:
            pos = m.end()
            continue
        if _is_std_non_test_macro(norm_name):
            bare = norm_name.lstrip(":").split("::")[-1]
            if bare == "stringify":
                end_j = _match_balanced(blanked, m.end() - 1, delim, _CLOSE_DELIM[delim])
                if end_j is None or end_j > end:
                    return f"unclosed stringify! inside {context} in {basename}"
                pos = end_j
            else:
                pos = m.end()
            continue
        return f"unknown macro invocation {norm_name}! inside {context} in {basename}"
    return None


def _scan_item_scope(blanked, start, end, enclosing_macros, basename):
    """Fail-closed scan of item-level macro invocations in blanked[start:end]."""
    local_macros = set(enclosing_macros)
    pos = start
    while pos < end:
        m = _ITEM_TOKEN_RE.search(blanked, pos, end)
        if not m:
            break
        tok = m.group(0)
        if tok.startswith("#"):
            bracket_idx = m.end() - 1
            end_j = _match_balanced(blanked, bracket_idx, "[", "]")
            if end_j is None or end_j > end:
                return f"unclosed attribute bracket in {basename}"
            pos = end_j
            continue
        if m.group(1) is not None:
            # `macro_rules! <ident> ( / [ / {`
            macro_name = m.group(1)
            delim = m.group(2)
            local_macros.add(macro_name)
            open_idx = m.end() - 1
            end_j = _match_balanced(blanked, open_idx, delim, _CLOSE_DELIM[delim])
            if end_j is None or end_j > end:
                return f"unclosed macro_rules! {macro_name} in {basename}"
            body_err = _scan_macro_tokens(
                blanked,
                open_idx + 1,
                end_j - 1,
                local_macros,
                basename,
                f"macro_rules! {macro_name}",
            )
            if body_err is not None:
                return body_err
            pos = end_j
            continue
        if tok == "{":
            # Non-mod, non-macro brace block (fn, struct, enum, impl, trait, use, const/static)
            end_j = _match_balanced(blanked, m.start(), "{", "}")
            if end_j is None or end_j > end:
                return f"unclosed brace block in {basename}"
            pos = end_j
            continue
        if m.group(3) is None:
            # Inline `mod <ident> { ... }`
            end_j = _match_balanced(blanked, m.end() - 1, "{", "}")
            if end_j is None or end_j > end:
                return f"unclosed inline mod block in {basename}"
            nested_err = _scan_item_scope(
                blanked, m.end(), end_j - 1, local_macros, basename
            )
            if nested_err is not None:
                return nested_err
            pos = end_j
            continue
        # Item-level `<path>! ( / [ / {`
        raw_name = m.group(3)
        delim = m.group(4)
        norm_name = re.sub(r"\s*::\s*", "::", raw_name)
        if norm_name in _RUST_KEYWORDS:
            # e.g. `impl Trait for ! { ... }` (never type, not a macro call)
            if delim == "{":
                end_j = _match_balanced(blanked, m.end() - 1, "{", "}")
                if end_j is None or end_j > end:
                    return f"unclosed block after `{norm_name} !` in {basename}"
                pos = end_j
            else:
                pos = m.end()
            continue
        if "::" not in norm_name and norm_name in local_macros:
            open_idx = m.end() - 1
            end_j = _match_balanced(blanked, open_idx, delim, _CLOSE_DELIM[delim])
            if end_j is None or end_j > end:
                return f"unclosed local macro call {norm_name}! in {basename}"
            arg_err = _scan_macro_tokens(
                blanked,
                open_idx + 1,
                end_j - 1,
                local_macros,
                basename,
                f"local macro {norm_name}!",
            )
            if arg_err is not None:
                return arg_err
            pos = end_j
            continue
        if _is_std_non_test_macro(norm_name):
            stripped = norm_name.lstrip(":")
            bare = stripped.split("::")[-1]
            if bare == "stringify":
                end_j = _match_balanced(blanked, m.end() - 1, delim, _CLOSE_DELIM[delim])
                if end_j is None or end_j > end:
                    return f"unclosed stringify! in {basename}"
                pos = end_j
            else:
                # Continue inside delimiters so nested macros (e.g. `concat!(evil!())`) are scanned.
                pos = m.end()
            continue
        return f"unknown item-level macro invocation {norm_name}! in {basename}"
    return None


def check_item_level_macros(file_path, blanked):
    """Return fail-closed reason if any unknown item-level macro invocation exists."""
    return _scan_item_scope(blanked, 0, len(blanked), (), os.path.basename(file_path))


def resolve_child_files(file_path, is_crate_root, no_comments, blanked, attr_groups):
    """Resolve child `.rs` files referenced via `include!(...)` or `mod <ident>;`.

    Returns (child_entries, fail_closed_reason). Any dynamic, nested, or unresolved
    module/include/path produces a non-None fail_closed_reason so the target is RUN.
    """
    base_dir = os.path.dirname(file_path)
    stem = os.path.splitext(os.path.basename(file_path))[0]
    children = []

    # 1. `include!(...)` / `include![...]` / `include!{...}`
    for m_inc in _INCLUDE_CALL_RE.finditer(blanked):
        open_idx = m_inc.end() - 1
        open_ch = m_inc.group(1)
        end_j = _match_balanced(blanked, open_idx, open_ch, _CLOSE_DELIM[open_ch])
        if end_j is None:
            return [], f"unclosed include! in {os.path.basename(file_path)}"
        arg = no_comments[open_idx + 1:end_j - 1]
        m_lit = re.fullmatch(r'\s*"([^"\\]+)"\s*', arg)
        if not m_lit:
            return [], f"dynamic include! in {os.path.basename(file_path)}"
        p = os.path.normpath(os.path.join(base_dir, m_lit.group(1)))
        if not os.path.isfile(p):
            return [], f"missing include! target {m_lit.group(1)}"
        children.append((p, is_crate_root))

    # 2. `#[path = "..."] mod <ident>;` and `#[cfg_attr(..., path = ...)]`
    path_mods = set()
    for raw_attrs, blanked_attrs, start_i, end_i in attr_groups:
        path_val = None
        for a_raw, a_bl in zip(raw_attrs, blanked_attrs):
            head = _normalize_attr_head(a_bl) or ""
            if head.split("::")[-1] == "cfg_attr" and _CFG_ATTR_PATH_RE.search(
                _cfg_attr_emitted_body(a_bl)
            ):
                return [], f"conditional cfg_attr(path=...) in {os.path.basename(file_path)}"
            m_lit = _PATH_ATTR_LITERAL_RE.match(a_raw)
            if m_lit:
                path_val = m_lit.group(1)
            elif head == "path" or _PATH_ATTR_ANY_RE.match(a_bl):
                return [], f"non-literal #[path = ...] in {os.path.basename(file_path)}"
        if path_val is not None:
            # Inside braces (e.g. `mod x { #[path = "y.rs"] mod y; }`), Rust resolves
            # relative paths against the inline module directory rather than base_dir.
            prefix = blanked[:start_i]
            if prefix.count("{") != prefix.count("}"):
                return [], (
                    f'nested #[path = "{path_val}"] inside block in '
                    f"{os.path.basename(file_path)}"
                )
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
                return [], f'missing #[path = "{path_val}"] target for mod {mod_name}'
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
    for _, blanked_attrs, _, _ in attr_groups:
        if any(is_test_attr(a) for a in blanked_attrs):
            file_total += 1
            if not any(is_unconditional_ignore_attr(a) for a in blanked_attrs):
                file_unignored += 1
    children, fail_reason = resolve_child_files(
        fp, is_root, no_comments, blanked, attr_groups
    )
    if fail_reason is None:
        fail_reason = check_attr_allowlist(fp, blanked, attr_groups)
    if fail_reason is None:
        fail_reason = check_use_aliases(fp, blanked)
    if fail_reason is None:
        fail_reason = check_item_level_macros(fp, blanked)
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


def _load_cargo_metadata(manifest_path, offline=False):
    """Run `cargo metadata --no-deps --locked` and return parsed JSON."""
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
    return json.loads(proc.stdout)


def check_registration(pkg):
    """Every tests/*.rs is either a Cargo target or one unconditional module."""
    root = Path(pkg["manifest_path"]).parent
    disk = set((root / "tests").glob("*.rs"))
    for target in pkg["targets"]:
        if "test" not in target["kind"] or not target["test"] or target.get("required-features"):
            continue
        path = Path(target["src_path"])
        if path == root / "integration.rs":
            if target["name"] != pkg["name"].replace("-", "_") + "_integration":
                raise RuntimeError(f"unexpected suite name: {target['name']}")
            source = re.sub(r"^//[^\n]*\n", "", path.read_text(), flags=re.M)
            source = source.removeprefix("#![allow(clippy::duplicate_mod)]\n\n")
            if pkg["name"] == "momo-server":
                source = source.replace('#[path = "tests/common/http.rs"]\nmod common;\n', "")
            while source:
                match = re.match(r'#\[path = "tests/(\w+)\.rs"\]\nmod \1;\n', source)
                if not match:
                    raise RuntimeError(f"{path}: expected unconditional module near {source[:80]!r}")
                child = root / "tests" / (match[1] + ".rs")
                if child not in disk:
                    raise RuntimeError(f"duplicate or missing test: {child}")
                disk.remove(child)
                source = source[match.end():]
        elif path in disk:
            disk.remove(path)
    if disk:
        raise RuntimeError(f"{pkg['name']}: unregistered tests: {sorted(map(str, disk))}")


def load_workspace_targets(manifest_path, offline=False, packages_filter=None):
    """Query cargo metadata and classify every eligible integration test target."""
    meta = _load_cargo_metadata(manifest_path, offline=offline)
    results = []
    parse_cache = {}
    for pkg in meta["packages"]:
        pkg_name = pkg["name"]
        if packages_filter is not None and pkg_name not in packages_filter:
            continue
        check_registration(pkg)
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
                    "custom_harness": is_custom,
                    **info,
                }
            )
    results.sort(key=lambda r: (r["package"], r["target"]))
    return results


def parse_libtest_list(stdout):
    """Extract test names from `libtest --list` / `--ignored --list` stdout."""
    tests = set()
    for line in stdout.splitlines():
        stripped = line.strip()
        if stripped.endswith(": test"):
            tests.add(stripped[:-len(": test")])
    return tests


def _query_test_binary_list(exe_path, ignored=False):
    """Query a compiled Rust libtest binary for its test names."""
    cmd = [exe_path, "--ignored", "--list"] if ignored else [exe_path, "--list"]
    proc = subprocess.run(cmd, text=True, capture_output=True)
    if proc.returncode != 0:
        raise RuntimeError(
            f"test binary listing failed (exit {proc.returncode}): "
            f"{' '.join(cmd)}: {proc.stderr.strip()}"
        )
    return parse_libtest_list(proc.stdout)


def collect_runtime_test_listings(
    manifest_path, entries, offline=False, packages_filter=None
):
    """Discover compiled integration test executables and query `--list` vs `--ignored --list`.

    Uses `cargo test --tests --no-run --message-format=json` (which performs zero rebuilds
    when run right after `cargo test --workspace`) so every binary maps unambiguously to its
    `(package, target)` pair without stderr/stdout interleaving or target-name collisions.
    """
    meta = _load_cargo_metadata(manifest_path, offline=offline)
    id_to_pkg = {pkg["id"]: pkg["name"] for pkg in meta["packages"]}
    src_to_pair = {
        os.path.normpath(e["src_path"]): (e["package"], e["target"]) for e in entries
    }

    cmd = [
        "cargo",
        "test",
        "--locked",
        "--manifest-path",
        manifest_path,
        "--tests",
        "--no-run",
        "--message-format=json",
    ]
    if packages_filter:
        for pkg in sorted(packages_filter):
            cmd.extend(["-p", pkg])
    else:
        cmd.append("--workspace")
    if offline:
        cmd.append("--offline")

    proc = subprocess.run(cmd, text=True, capture_output=True)
    if proc.returncode != 0:
        raise RuntimeError(
            f"cargo test --no-run --message-format=json failed (exit {proc.returncode}): "
            f"{proc.stderr.strip()}"
        )

    exe_map = {}
    for line in proc.stdout.splitlines():
        line = line.strip()
        if not line or not line.startswith("{"):
            continue
        try:
            msg = json.loads(line)
        except json.JSONDecodeError:
            continue
        if msg.get("reason") != "compiler-artifact":
            continue
        exe = msg.get("executable")
        if not exe:
            continue
        target = msg.get("target") or {}
        if "test" not in target.get("kind", []):
            continue
        pkg_name = id_to_pkg.get(msg.get("package_id"))
        target_name = target.get("name")
        if pkg_name and target_name:
            exe_map[(pkg_name, target_name)] = exe
        else:
            sp = target.get("src_path")
            if sp and os.path.normpath(sp) in src_to_pair:
                exe_map[src_to_pair[os.path.normpath(sp)]] = exe

    listings = {}
    for e in entries:
        if e.get("custom_harness"):
            # Custom-harness (`harness = false`) targets are always RUN and do not accept libtest `--list`.
            continue
        key = (e["package"], e["target"])
        exe = exe_map.get(key)
        if not exe or not os.path.isfile(exe):
            continue
        all_tests = _query_test_binary_list(exe, ignored=False)
        ignored_tests = _query_test_binary_list(exe, ignored=True)
        listings[key] = (all_tests, ignored_tests)
    return listings


def load_runtime_listings_from_json(json_path):
    """Load synthetic/captured runtime test listings from a JSON file for unit testing."""
    with open(json_path, encoding="utf-8") as handle:
        data = json.load(handle)
    listings = {}
    for row in data.get("targets", []):
        key = (row["package"], row["target"])
        listings[key] = (set(row.get("all_tests", [])), set(row.get("ignored_tests", [])))
    return listings


def verify_runtime_listings(entries, runtime_listings, require_non_empty_run=True):
    """Compare static classification against runtime `--list` / `--ignored --list` counts.

    Returns (errors, stats). Fails closed if any IGNORE_ONLY target is missing from runtime
    listings or exposes even one non-ignored test at runtime.
    """
    errors = []
    leaks = []
    run_entries = [e for e in entries if e["classification"] == "RUN"]
    ign_entries = [e for e in entries if e["classification"] == "IGNORE_ONLY"]

    if not entries:
        errors.append("no integration test targets found to verify")
    if require_non_empty_run and not run_entries:
        errors.append("zero RUN integration test targets found (refusing empty RUN set)")

    checked_binaries = 0
    ignore_only_checked = 0
    total_runnable_tests = 0
    total_ignored_tests = 0

    for e in entries:
        key = (e["package"], e["target"])
        listing = runtime_listings.get(key)
        if listing is None:
            if e["classification"] == "IGNORE_ONLY":
                errors.append(
                    f"missing runtime listing for IGNORE_ONLY target {e['package']}::{e['target']}"
                )
            continue
        all_tests, ignored_tests = listing
        runnable = sorted(all_tests - ignored_tests)
        checked_binaries += 1
        total_runnable_tests += len(runnable)
        total_ignored_tests += len(all_tests & ignored_tests)
        if e["classification"] == "IGNORE_ONLY":
            ignore_only_checked += 1
            if runnable:
                leaks.append(
                    {
                        "package": e["package"],
                        "target": e["target"],
                        "runnable_tests": runnable,
                    }
                )
                sample = ", ".join(runnable[:20])
                more = f" (+{len(runnable) - 20} more)" if len(runnable) > 20 else ""
                errors.append(
                    f"IGNORE_ONLY target {e['package']}::{e['target']} has "
                    f"{len(runnable)} non-ignored test(s): {sample}{more}"
                )

    stats = {
        "total_targets": len(entries),
        "run_targets": len(run_entries),
        "ignore_only_targets": len(ign_entries),
        "checked_binaries": checked_binaries,
        "ignore_only_checked": ignore_only_checked,
        "total_runnable_tests": total_runnable_tests,
        "total_ignored_tests": total_ignored_tests,
        "leaks": leaks,
    }
    return errors, stats


# ---------------------------------------------------------------------------
# Independent `--check` verifier (shares NO lexer, attribute classifier,
# child-file resolver, or item-macro scanner with the primary classifier).
# ---------------------------------------------------------------------------
_XCHECK_STR_AND_COMMENT_RE = re.compile(
    r"//[^\n]*"
    r"|/\*|(?<![A-Za-z0-9_])[bc]?r(#*)\".*?\"\1"
    r"|(?<![A-Za-z0-9_])b?'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]+\}|.)|[^'\\\n])'"
    r'|(?<![A-Za-z0-9_])[bc]?"(?:[^"\\]|\\.)*"',
    re.S,
)
_XCHECK_ALLOWED_OUTER_ATTRS = frozenset(
    {
        "test",
        "core::prelude::v1::test",
        "std::prelude::v1::test",
        "tokio::test",
        "ignore",
        "core::prelude::v1::ignore",
        "std::prelude::v1::ignore",
        "allow",
        "derive",
        "path",
        "async_trait",
        "async_trait::async_trait",
        "cfg",
        "default",
    }
)
_XCHECK_ALLOWED_INNER_ATTRS = frozenset({"allow", "cfg"})
_XCHECK_ALLOWED_DERIVE_TRAITS = frozenset(
    {
        "Debug",
        "Clone",
        "Copy",
        "Default",
        "PartialEq",
        "Eq",
        "Hash",
        "PartialOrd",
        "Ord",
    }
)
_XCHECK_TEST_ATTR_HEADS = frozenset(
    {
        "test",
        "core::prelude::v1::test",
        "std::prelude::v1::test",
        "tokio::test",
    }
)
_XCHECK_IGNORE_ATTR_RE = re.compile(
    r"^(?:(?:::)?(?:core|std)::prelude::v1::)?ignore(?:\s*=.*)?$",
    re.S,
)
_XCHECK_ATTR_HEAD_RE = re.compile(
    r"^\s*((?:::)?[A-Za-z_][A-Za-z0-9_]*(?:\s*::\s*[A-Za-z_][A-Za-z0-9_]*)*)"
)
_XCHECK_STD_MACROS = frozenset(
    {
        "include",
        "include_str",
        "include_bytes",
        "env",
        "option_env",
        "concat",
        "stringify",
        "cfg",
        "file",
        "line",
        "column",
        "module_path",
        "compile_error",
    }
)
_XCHECK_DISALLOWED_USE_ALIASES = frozenset(
    {
        seg
        for attr in _XCHECK_ALLOWED_OUTER_ATTRS
        for seg in attr.split("::")
    }
    | _XCHECK_ALLOWED_INNER_ATTRS
    | _XCHECK_ALLOWED_DERIVE_TRAITS
    | _XCHECK_STD_MACROS
)
_XCHECK_KEYWORDS = frozenset(
    {
        "as", "async", "await", "break", "const", "continue", "crate", "dyn",
        "else", "enum", "extern", "false", "fn", "for", "if", "impl", "in",
        "let", "loop", "match", "mod", "move", "mut", "pub", "ref", "return",
        "self", "Self", "static", "struct", "super", "trait", "true", "type",
        "unsafe", "use", "where", "while",
    }
)
_XCHECK_MACRO_DEF_RE = re.compile(r"\bmacro_rules\s*!\s*([A-Za-z_][A-Za-z0-9_]*)\s*[(\[{]")
_XCHECK_MACRO_CALL_RE = re.compile(
    r"(?<![A-Za-z0-9_:])((?:::)?(?:[A-Za-z_][A-Za-z0-9_]*\s*::\s*)*[A-Za-z_][A-Za-z0-9_]*)\s*!\s*[(\[{]"
)
_XCHECK_INLINE_MOD_RE = re.compile(r"\bmod\s+[A-Za-z_][A-Za-z0-9_]*\s*\{")
_XCHECK_INCLUDE_RE = re.compile(
    r"(?<![A-Za-z0-9_.:])(?:(?:::)?(?:core|std)::)?include\s*!\s*([(\[{])"
)
_XCHECK_PATH_ATTR_RE = re.compile(r"#\s*\[\s*path\s*=\s*([^\]]*)\]")
_XCHECK_MOD_SEMI_RE = re.compile(r"\bmod\s+([A-Za-z_][A-Za-z0-9_]*)\s*;")
_XCHECK_USE_STMT_RE = re.compile(r"\b(?:use|extern\s+crate)\b[^;]*")
_XCHECK_AS_IDENT_RE = re.compile(r"\bas\s+(?:r#)?([A-Za-z_][A-Za-z0-9_]*)")
_XCHECK_STRINGIFY_RE = re.compile(
    r"(?<![A-Za-z0-9_:])(?:(?:::)?(?:core|std)::)?stringify\s*!\s*([(\[{])"
)


def _xcheck_strip(src):
    """Independently strip comments (including nested /* */) and blank literals."""
    nc_out = []
    bl_out = []
    pos = 0
    n = len(src)
    while pos < n:
        m = _XCHECK_STR_AND_COMMENT_RE.search(src, pos)
        if not m:
            nc_out.append(src[pos:])
            bl_out.append(src[pos:])
            break
        s, e = m.span()
        if s > pos:
            nc_out.append(src[pos:s])
            bl_out.append(src[pos:s])
        tok = m.group(0)
        if tok == "/*":
            depth = 1
            j = e
            while j < n and depth > 0:
                if src[j:j + 2] == "/*":
                    depth += 1
                    j += 2
                elif src[j:j + 2] == "*/":
                    depth -= 1
                    j += 2
                else:
                    j += 1
            pad = " " * (j - s)
            nc_out.append(pad)
            bl_out.append(pad)
            pos = j
        elif tok.startswith("//"):
            pad = " " * (e - s)
            nc_out.append(pad)
            bl_out.append(pad)
            pos = e
        else:
            nc_out.append(tok)
            bl_out.append(" " * (e - s))
            pos = e
    return "".join(nc_out), "".join(bl_out)


def _xcheck_extract_all_attrs(blanked):
    """Return (attrs_list, unclosed_err) where each item is (is_inner, start, end, body)."""
    attrs = []
    n = len(blanked)
    i = 0
    while i < n:
        idx = blanked.find("#", i)
        if idx == -1:
            break
        k = idx + 1
        while k < n and blanked[k].isspace():
            k += 1
        if k < n and blanked[k] == "!":
            k += 1
            while k < n and blanked[k].isspace():
                k += 1
            if k < n and blanked[k] == "[":
                is_inner = True
                open_b = k
            else:
                i = idx + 1
                continue
        elif k < n and blanked[k] == "[":
            is_inner = False
            open_b = k
        else:
            i = idx + 1
            continue
        depth = 1
        j = open_b + 1
        while j < n and depth > 0:
            if blanked[j] == "[":
                depth += 1
            elif blanked[j] == "]":
                depth -= 1
            j += 1
        if depth != 0:
            return [], f"unclosed attribute at offset {idx}"
        attrs.append((is_inner, idx, j, blanked[open_b + 1:j - 1].strip()))
        i = j
    return attrs, None


def _xcheck_find_close(text, open_idx):
    """Independently find index right after matching delimiter for text[open_idx], or None."""
    pairs = {"(": ")", "[": "]", "{": "}"}
    open_ch = text[open_idx]
    close_ch = pairs.get(open_ch)
    if close_ch is None:
        return None
    depth = 1
    j = open_idx + 1
    n = len(text)
    while j < n and depth > 0:
        ch = text[j]
        if ch == open_ch:
            depth += 1
        elif ch == close_ch:
            depth -= 1
        j += 1
    return j if depth == 0 else None


def _xcheck_item_level_mask(blanked, attr_spans):
    """Linear brace-stack pass returning bytearray (1 = item-level scope, 0 = inside non-mod body)."""
    n = len(blanked)
    mask = bytearray(n)
    # Mark attribute spans as non-macro regions
    in_attr = bytearray(n)
    for a_start, a_end in attr_spans:
        for k in range(a_start, a_end):
            in_attr[k] = 1

    # Pre-mark `{` positions that open an inline `mod <ident> {`
    inline_mod_braces = {m.end() - 1 for m in _XCHECK_INLINE_MOD_RE.finditer(blanked)}

    # Stack entries: True if this `{` belongs to an inline `mod`, False for any other `{`
    stack = []
    # Track macro_rules! definitions that use `(` or `[` delimiters too
    paren_skip_until = -1
    for i, ch in enumerate(blanked):
        if i < paren_skip_until:
            continue
        if in_attr[i]:
            continue
        if ch == "{":
            is_mod = (not stack or stack[-1]) and (i in inline_mod_braces)
            stack.append(is_mod)
            continue
        if ch == "}":
            if stack:
                stack.pop()
            continue
        if not stack or stack[-1]:
            mask[i] = 1
    return mask


def _xcheck_verify_file(fp, is_root, xcheck_cache):
    """Independently check one file; return (test_count, child_entries, err)."""
    key = (fp, is_root)
    if key in xcheck_cache:
        return xcheck_cache[key]

    try:
        with open(fp, encoding="utf-8", errors="replace") as handle:
            src = handle.read()
    except OSError as exc:
        res = (0, [], f"unreadable file {fp}: {exc}")
        xcheck_cache[key] = res
        return res

    no_comments, blanked = _xcheck_strip(src)
    attrs, attr_err = _xcheck_extract_all_attrs(blanked)
    if attr_err is not None:
        res = (0, [], f"{attr_err} in {fp}")
        xcheck_cache[key] = res
        return res

    # 1. Every outer and inner attribute head must be in the independent allowlist
    for is_inner, _, _, body in attrs:
        hm = _XCHECK_ATTR_HEAD_RE.match(body)
        if not hm:
            res = (0, [], f"malformed attribute in {fp}: {body!r}")
            xcheck_cache[key] = res
            return res
        head = re.sub(r"\s*::\s*", "::", hm.group(1)).lstrip(":")
        allowed = _XCHECK_ALLOWED_INNER_ATTRS if is_inner else _XCHECK_ALLOWED_OUTER_ATTRS
        if head not in allowed:
            kind = "inner" if is_inner else "outer"
            res = (0, [], f"disallowed {kind} attribute `{head}` in {fp}")
            xcheck_cache[key] = res
            return res
        if not is_inner and head == "derive":
            rest = body[hm.end():].strip()
            if not (rest.startswith("(") and rest.endswith(")")):
                res = (0, [], f"malformed derive attribute in {fp}: {body!r}")
                xcheck_cache[key] = res
                return res
            inner = rest[1:-1].strip()
            items = [p.strip() for p in inner.split(",")] if inner else []
            if items and items[-1] == "":
                items.pop()
            if not items:
                res = (0, [], f"empty derive attribute in {fp}")
                xcheck_cache[key] = res
                return res
            for tr in items:
                if tr not in _XCHECK_ALLOWED_DERIVE_TRAITS:
                    res = (0, [], f"disallowed derive trait `{tr}` in {fp}")
                    xcheck_cache[key] = res
                    return res

    # 1b. Disallow `use ... as <alias>` / `extern crate ... as <alias>` shadowing allowlisted names
    for um in _XCHECK_USE_STMT_RE.finditer(blanked):
        for am in _XCHECK_AS_IDENT_RE.finditer(um.group(0)):
            alias = am.group(1)
            if alias in _XCHECK_DISALLOWED_USE_ALIASES:
                res = (0, [], f"disallowed use-as alias `{alias}` in {fp}")
                xcheck_cache[key] = res
                return res

    # 2. Group consecutive outer attributes and verify every test attr has unconditional ignore
    outer_attrs = [(s, e, body) for (is_inner, s, e, body) in attrs if not is_inner]
    test_count = 0
    idx = 0
    while idx < len(outer_attrs):
        group = [outer_attrs[idx][2]]
        last_end = outer_attrs[idx][1]
        idx += 1
        while idx < len(outer_attrs) and not blanked[last_end:outer_attrs[idx][0]].strip():
            group.append(outer_attrs[idx][2])
            last_end = outer_attrs[idx][1]
            idx += 1
        has_test = False
        has_ignore = False
        has_async_trait = False
        for body in group:
            hm = _XCHECK_ATTR_HEAD_RE.match(body)
            head = re.sub(r"\s*::\s*", "::", hm.group(1)).lstrip(":") if hm else ""
            if head in _XCHECK_TEST_ATTR_HEADS:
                has_test = True
            if _XCHECK_IGNORE_ATTR_RE.match(body):
                has_ignore = True
            if head in ("async_trait", "async_trait::async_trait"):
                has_async_trait = True
        if has_async_trait and not re.match(
            r"\s*(?:pub(?:\s*\([^)]*\))?\s+)?(?:unsafe\s+)?(?:trait|impl)\b",
            blanked[last_end:],
        ):
            res = (0, [], f"#[async_trait] on non-trait/impl item in {fp}")
            xcheck_cache[key] = res
            return res
        if has_test:
            test_count += 1
            if not has_ignore:
                res = (0, [], f"unignored test attribute group in {fp}: {group!r}")
                xcheck_cache[key] = res
                return res

    # 3. Independent item-level + macro-body/argument macro check via linear mask
    attr_spans = [(s, e) for (_, s, e, _) in attrs]
    mask = _xcheck_item_level_mask(blanked, attr_spans)
    in_attr = bytearray(len(blanked))
    for a_start, a_end in attr_spans:
        for k in range(a_start, a_end):
            in_attr[k] = 1

    # Collect local `macro_rules!` names and mark their bodies for full macro-call scanning
    local_defs = set()
    scan_ranges = []
    for dm in _XCHECK_MACRO_DEF_RE.finditer(blanked):
        if mask[dm.start()]:
            local_defs.add(dm.group(1))
            open_idx = dm.end() - 1
            close_end = _xcheck_find_close(blanked, open_idx)
            if close_end is None:
                res = (0, [], f"unclosed macro_rules! {dm.group(1)} in {fp}")
                xcheck_cache[key] = res
                return res
            scan_ranges.append((open_idx + 1, close_end - 1))

    # Also mark argument spans of every item-level local macro invocation for full scanning
    for cm in _XCHECK_MACRO_CALL_RE.finditer(blanked):
        if not mask[cm.start()]:
            continue
        norm_name = re.sub(r"\s*::\s*", "::", cm.group(1))
        stripped = norm_name.lstrip(":")
        if "::" not in stripped and stripped in local_defs:
            open_idx = cm.end() - 1
            close_end = _xcheck_find_close(blanked, open_idx)
            if close_end is None:
                res = (0, [], f"unclosed local macro call `{stripped}!` in {fp}")
                xcheck_cache[key] = res
                return res
            scan_ranges.append((open_idx + 1, close_end - 1))

    scan_mask = bytearray(mask)
    for r_start, r_end in scan_ranges:
        for k in range(r_start, min(r_end, len(scan_mask))):
            if not in_attr[k]:
                scan_mask[k] = 1

    # Exclude tokens inside `stringify!(...)` arguments from macro-call checks
    for sm in _XCHECK_STRINGIFY_RE.finditer(blanked):
        if scan_mask[sm.start()]:
            open_idx = sm.end() - 1
            close_end = _xcheck_find_close(blanked, open_idx)
            if close_end is None:
                res = (0, [], f"unclosed stringify! in {fp}")
                xcheck_cache[key] = res
                return res
            for k in range(open_idx + 1, close_end - 1):
                scan_mask[k] = 0

    for cm in _XCHECK_MACRO_CALL_RE.finditer(blanked):
        if not scan_mask[cm.start()]:
            continue
        norm_name = re.sub(r"\s*::\s*", "::", cm.group(1))
        if norm_name == "macro_rules" or norm_name in _XCHECK_KEYWORDS:
            continue
        stripped = norm_name.lstrip(":")
        if "::" not in stripped and stripped in local_defs:
            continue
        parts = stripped.split("::")
        is_std = (
            (len(parts) == 1 and parts[0] in _XCHECK_STD_MACROS)
            or (len(parts) == 2 and parts[0] in ("core", "std") and parts[1] in _XCHECK_STD_MACROS)
        )
        if not is_std:
            res = (0, [], f"disallowed item-level macro `{norm_name}!` in {fp}")
            xcheck_cache[key] = res
            return res

    # 4. Independently discover child files (`include!`, `#[path = "..."]`, `mod <name>;`)
    base_dir = os.path.dirname(fp)
    stem = os.path.splitext(os.path.basename(fp))[0]
    children = []
    for im in _XCHECK_INCLUDE_RE.finditer(blanked):
        open_idx = im.end() - 1
        open_ch = im.group(1)
        close_ch = ")" if open_ch == "(" else ("]" if open_ch == "[" else "}")
        d = 1
        j = open_idx + 1
        while j < len(blanked) and d > 0:
            if blanked[j] == open_ch:
                d += 1
            elif blanked[j] == close_ch:
                d -= 1
            j += 1
        if d != 0:
            res = (0, [], f"unclosed include! in {fp}")
            xcheck_cache[key] = res
            return res
        arg = no_comments[open_idx + 1:j - 1]
        lm = re.fullmatch(r'\s*"([^"\\]+)"\s*', arg)
        if not lm:
            res = (0, [], f"non-literal include! in {fp}")
            xcheck_cache[key] = res
            return res
        child = os.path.normpath(os.path.join(base_dir, lm.group(1)))
        if not os.path.isfile(child):
            res = (0, [], f"missing include! target {lm.group(1)} in {fp}")
            xcheck_cache[key] = res
            return res
        children.append((child, is_root))

    path_mods = set()
    for pm in _XCHECK_PATH_ATTR_RE.finditer(no_comments):
        if not re.match(r"#\s*\[", blanked[pm.start():]):
            continue
        # Brace depth before `#[path = ...]` must be 0
        pref = blanked[:pm.start()]
        if pref.count("{") != pref.count("}"):
            res = (0, [], f"nested #[path = ...] inside braces in {fp}")
            xcheck_cache[key] = res
            return res
        lm = re.fullmatch(r'\s*"([^"\\]+)"\s*', pm.group(1))
        if not lm:
            res = (0, [], f"non-literal #[path = ...] in {fp}")
            xcheck_cache[key] = res
            return res
        # Skip any adjacent outer attrs to reach `mod <name>;`
        tail_idx = pm.end()
        while True:
            while tail_idx < len(blanked) and blanked[tail_idx].isspace():
                tail_idx += 1
            m_adj = re.match(r"#\s*\[", blanked[tail_idx:])
            if m_adj:
                open_b = tail_idx + m_adj.end() - 1
                close_end = _xcheck_find_close(blanked, open_b)
                if close_end is None:
                    break
                tail_idx = close_end
            else:
                break
        mm = re.match(
            r"(?:pub(?:\s*\([^)]*\))?\s+)?mod\s+([A-Za-z_][A-Za-z0-9_]*)\s*;",
            blanked[tail_idx:],
        )
        if not mm:
            res = (0, [], f"#[path = ...] without external mod in {fp}")
            xcheck_cache[key] = res
            return res
        child = os.path.normpath(os.path.join(base_dir, lm.group(1)))
        if not os.path.isfile(child):
            res = (0, [], f"missing #[path] target {lm.group(1)} in {fp}")
            xcheck_cache[key] = res
            return res
        path_mods.add(mm.group(1))
        children.append((child, False))

    for mm in _XCHECK_MOD_SEMI_RE.finditer(blanked):
        pref = blanked[:mm.start()]
        if pref.count("{") != pref.count("}"):
            res = (0, [], f"nested mod {mm.group(1)}; inside braces in {fp}")
            xcheck_cache[key] = res
            return res
        mod_name = mm.group(1)
        if mod_name in path_mods:
            continue
        if is_root or os.path.basename(fp) == "mod.rs":
            cands = [
                os.path.join(base_dir, f"{mod_name}.rs"),
                os.path.join(base_dir, mod_name, "mod.rs"),
                os.path.join(base_dir, stem, f"{mod_name}.rs"),
                os.path.join(base_dir, stem, mod_name, "mod.rs"),
            ]
        else:
            cands = [
                os.path.join(base_dir, stem, f"{mod_name}.rs"),
                os.path.join(base_dir, stem, mod_name, "mod.rs"),
                os.path.join(base_dir, f"{mod_name}.rs"),
                os.path.join(base_dir, mod_name, "mod.rs"),
            ]
        hit = next((c for c in cands if os.path.isfile(c)), None)
        if hit is None:
            res = (0, [], f"unresolved mod {mod_name} in {fp}")
            xcheck_cache[key] = res
            return res
        children.append((os.path.normpath(hit), False))

    res = (test_count, children, None)
    xcheck_cache[key] = res
    return res


def independent_crosscheck_ignore_only(entry, xcheck_cache=None):
    """Independent verification on every IGNORE_ONLY target.

    Starts from `entry['src_path']` directly and shares no lexer, attribute classifier,
    macro scanner, or child-file resolver with the primary classifier.
    """
    if xcheck_cache is None:
        xcheck_cache = {}
    root = os.path.normpath(entry["src_path"])
    visited = set()
    stack = [(root, True)]
    total_tests = 0
    while stack:
        fp, is_root = stack.pop()
        if fp in visited:
            continue
        visited.add(fp)
        f_tests, children, f_err = _xcheck_verify_file(fp, is_root, xcheck_cache)
        if f_err is not None:
            return f"{entry['package']}::{entry['target']}: {f_err}"
        total_tests += f_tests
        for c_path, c_root in children:
            if c_path not in visited:
                stack.append((c_path, c_root))
    primary_visited = {os.path.normpath(p) for p in entry.get("visited_files", ())}
    if visited != primary_visited:
        return (
            f"{entry['package']}::{entry['target']}: visited file mismatch "
            f"(primary={sorted(primary_visited)} vs xcheck={sorted(visited)})"
        )
    if total_tests == 0:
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
    ap.add_argument(
        "--runtime-list-json",
        help="optional JSON file of runtime test listings (for unit tests of --verify-runtime-list)",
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
        help="verify partition, non-empty RUN set, and independent fail-closed static cross-check",
    )
    mode.add_argument(
        "--verify-runtime-list",
        action="store_true",
        help="query compiled integration test binaries (--list vs --ignored --list) and fail if any IGNORE_ONLY target has non-ignored tests",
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
        return

    if args.verify_runtime_list:
        try:
            if args.runtime_list_json:
                listings = load_runtime_listings_from_json(args.runtime_list_json)
            else:
                listings = collect_runtime_test_listings(
                    args.manifest_path,
                    entries,
                    offline=args.offline,
                    packages_filter=pkg_filter,
                )
        except (RuntimeError, OSError, ValueError) as exc:
            print(f"[rust-pr-test-targets] RUNTIME VERIFY FAIL: {exc}", file=sys.stderr)
            if os.environ.get("GITHUB_ACTIONS") == "true":
                print(f"::error title=PR Rust 시험 분류기 실행 기준 대조 실패::{exc}")
            sys.exit(1)

        errors, stats = verify_runtime_listings(
            entries,
            listings,
            require_non_empty_run=(pkg_filter is None),
        )
        if errors:
            for err in errors:
                print(f"[rust-pr-test-targets] RUNTIME VERIFY FAIL: {err}", file=sys.stderr)
            if os.environ.get("GITHUB_ACTIONS") == "true":
                print(
                    f"::error title=PR Rust 시험 분류기 실행 기준 대조 실패::"
                    f"IGNORE_ONLY 대상 누출/오류 {len(errors)}건 — 잡 로그와 요약을 확인해 주세요"
                )
            summary_path = os.environ.get("GITHUB_STEP_SUMMARY")
            if summary_path:
                try:
                    with open(summary_path, "a", encoding="utf-8") as sf:
                        sf.write("\n### PR Rust 시험 분류기 실행 기준 대조 빨강 (#6388)\n\n")
                        for err in errors:
                            sf.write(f"- {err}\n")
                except OSError:
                    pass
            sys.exit(1)

        print(
            f"[rust-pr-test-targets] RUNTIME VERIFY PASS: "
            f"ignore_only_checked={stats['ignore_only_checked']}/{stats['ignore_only_targets']} "
            f"(0 non-ignored tests leaked), "
            f"checked_binaries={stats['checked_binaries']}/{stats['total_targets']}, "
            f"runnable_tests={stats['total_runnable_tests']}, "
            f"ignored_tests={stats['total_ignored_tests']}"
        )


if __name__ == "__main__":
    main()
