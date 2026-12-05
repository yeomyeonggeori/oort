#!/usr/bin/env python3
"""SEC-02 (#4224, ADR-0214) security-claims lint.

Every public security claim lives in docs/security/claims.yaml next to the tests
that prove it. A claim with no proof does not get published; this gate makes the
absence red. It reads files only (no compiler, no database) and checks, per claim:

  E1  the claim has no proof selector at all
  E2  a proof selector matches nothing: the file is missing, the symbol is not a
      real test (Rust: a `fn NAME(` line with a #[test]/#[tokio::test]/#[sqlx::test]
      attribute above it; TS: an exact it()/test() title that is not skipped), or
      a script that no workflow/gate invokes
  E3  `runs:` promises a lane the proof does not run in. Lanes, strongest first:
        pr-ci    non-#[ignore] Rust under server-rust/ (cargo test --workspace),
                 an #[ignore] Rust test whose (package, tests/<target>) is listed
                 in infra/security-pack/selection.txt (Security pack lane), a
                 vitest/jest file in packages/momo-core, clients/web, clients/mobile,
                 or a script named in a non-comment line of pr-ci.yml
        nightly  any other #[ignore] Rust test (security-nightly.yml runs them all)
        local    a script named in local_gate.sh only, or Rust outside server-rust/
  E4  a P0 claim has no sabotage evidence: `sabotage.how` (what was broken) and
      `sabotage.evidence`: a Rust/TS test selector, or a `scripts/tests/` script,
      that resolves like a proof, runs in a lane at least as strong as the claim's
      `runs:`, and (for a selector) is named like a negative control
      (control / red / sabotage / negative)
  E5  a `limits:` entry (an honest "oort does not do this") is missing its marker
      `<!-- limit:ID -->` in a document it names, the marker sits in a code block
      or has no sentence after it, or a required limit id (LIM-1..LIM-4 by default,
      --require-limits) is absent from the file
  E0  schema/format problem (duplicate id or yaml key, unknown top-level key or
      field value, unreadable file)

Selector matching ignores comments and string contents: a name that appears only in
a comment, a block comment, a raw string, or behind #[cfg(any())] / a never-enabled
feature, or an it() inside describe.skip, is not a test.

Selector forms (always quoted in the yaml):
  path/to/file.rs#test_fn_name        Rust test
  path/to/file.test.ts::exact title   vitest/jest test title
  script:path/to/script               a script/workflow, must be invoked somewhere

Usage: scripts/check_security_claims.py [--root DIR] [--claims FILE]
       [--selection FILE] [--pr-ci FILE] [--local-gate FILE] [--nightly FILE]
Exit 0 green, 1 on any finding. Selection entries no claim cites are a note, not
an error (deriving selection.txt from this file is a separate decision, ADR-0214).
"""
import argparse
import os
import posixpath
import re
import shlex
import sys

LANE_RANK = {"pr-ci": 3, "nightly": 2, "local": 1, "release": 1}
PRIORITIES = ("P0", "P1")
RUST_TEST_ATTR = re.compile(r"#\[\s*(?:tokio::|sqlx::|async_std::)?test\b")
RUST_IGNORE_ATTR = re.compile(r"#\[\s*ignore\b")
TS_CALL = re.compile(
    r"\b(it|test)(\.(?:skip|todo|only|concurrent|fails))?\(\s*(['\"`])(.*?)\3", re.S
)
TS_TEST_FILE = re.compile(r"\.test\.(?:ts|tsx|mjs|js)$|/__tests__/.+\.(?:ts|tsx|js)$")
TS_ROOTS = ("packages/momo-core/", "clients/web/", "clients/mobile/")


# --------------------------------------------------------------------------- yaml
def _scalar(text):
    text = text.strip()
    if len(text) >= 2 and text[0] == text[-1] and text[0] in "\"'":
        body = text[1:-1]
        if text[0] == '"':
            body = body.replace('\\"', '"').replace("\\\\", "\\")
        else:
            body = body.replace("''", "'")
        return body
    if text in ("true", "false"):
        return text == "true"
    if re.fullmatch(r"-?\d+", text):
        return int(text)
    if text in ("", "~", "null"):
        return None
    return text


def _strip_comment(line):
    out, quote = [], None
    for i, ch in enumerate(line):
        if quote:
            if ch == quote:
                quote = None
        elif ch in "\"'":
            quote = ch
        elif ch == "#" and (i == 0 or line[i - 1] in " \t"):
            break
        out.append(ch)
    return "".join(out).rstrip()


def mini_yaml(text):
    """The YAML subset claims.yaml uses: block maps, block lists of scalars or maps,
    quoted or plain one-line scalars. Anything else raises ValueError (fail closed)."""
    rows = []
    for no, raw in enumerate(text.split("\n"), 1):
        line = _strip_comment(raw)
        if not line.strip():
            continue
        if "\t" in line[: len(line) - len(line.lstrip())]:
            raise ValueError(f"line {no}: tab indentation")
        rows.append((no, len(line) - len(line.lstrip(" ")), line.strip()))

    def block(i, indent):
        if rows[i][2].startswith("- "):
            return seq(i, indent)
        return mapping(i, indent)

    def mapping(i, indent):
        out = {}
        while i < len(rows) and rows[i][1] == indent and not rows[i][2].startswith("- "):
            no, _, s = rows[i]
            m = re.match(r"([A-Za-z_][\w-]*):(?:\s+(.*))?$", s)
            if not m:
                raise ValueError(f"line {no}: unsupported syntax: {s}")
            key, rest = m.group(1), m.group(2)
            if key in out:
                raise ValueError(f"line {no}: duplicate key {key}")
            i += 1
            if rest is None or rest == "":
                if i < len(rows) and rows[i][1] > indent:
                    out[key], i = block(i, rows[i][1])
                else:
                    out[key] = None
            else:
                out[key] = _scalar(rest)
        return out, i

    def seq(i, indent):
        out = []
        while i < len(rows) and rows[i][1] == indent and rows[i][2].startswith("- "):
            no, _, s = rows[i]
            body = s[2:].strip()
            m = re.match(r"([A-Za-z_][\w-]*):(?:\s+(.*))?$", body)
            if m:
                # a map item: rewrite "- k: v" as a map row at the item indent + 2
                rows[i] = (no, indent + 2, body)
                item, i = mapping(i, indent + 2)
                out.append(item)
            else:
                out.append(_scalar(body))
                i += 1
        return out, i

    if not rows:
        return {}
    value, end = block(0, rows[0][1])
    if end != len(rows):
        raise ValueError(f"line {rows[end][0]}: unexpected indentation")
    return value


def load_yaml(path):
    text = open(path, encoding="utf-8").read()
    try:
        import yaml  # noqa: PLC0415  (optional; the fallback is the same subset)
    except ImportError:
        return mini_yaml(text)

    class Strict(yaml.SafeLoader):
        pass

    def no_dup(loader, node, deep=False):
        seen = set()
        for k, _ in node.value:
            key = loader.construct_object(k, deep=deep)
            if key in seen:
                raise ValueError(f"duplicate key {key!r} (line {k.start_mark.line + 1})")
            seen.add(key)
        return yaml.SafeLoader.construct_mapping(loader, node, deep)

    Strict.add_constructor(yaml.resolver.BaseResolver.DEFAULT_MAPPING_TAG, no_dup)
    return yaml.load(text, Loader=Strict)  # noqa: S506  (SafeLoader subclass)


# ----------------------------------------------------------------------- resolvers
SHELL_RUNNERS = frozenset(("bash", "sh", "python3", "python", "node", ".", "source"))
# Flags that take a following argument on common runners (e.g. `env -u VAR`)
_ENV_ASSIGN_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=")
_REDIR_RE = re.compile(r"^(?:\d*>>?|\d*<&|\d*>&|&>>?|<<?|\d*<>).*")
_LANE_HIT_RE = re.compile(
    r"(?:lane_hit\s+|grep\s+-[A-Za-z]*E[A-Za-z]*\s+)"
    r"(?:'([^']+)'|\"([^\"]+)\")"
    r"(?:[^\n]*?&&\s*([A-Za-z_][A-Za-z0-9_]*)=true)",
    re.S,
)
_IF_LANE_RE = re.compile(r"^needs\.changes\.outputs\.([A-Za-z_][A-Za-z0-9_]*)\s*==\s*['\"]true['\"]$")


def _strip_shell_heredocs(script_text):
    """Remove heredoc bodies (`<<EOF`, `<<'EOF'`, `<<-EOF`, etc.) while keeping non-heredoc lines.

    Here-strings (`<<<`) and `<<` inside quotes or comments are not heredocs.
    An unclosed heredoc consumes to the end of the snippet (fail closed).
    """
    out_lines = []
    pending = []
    in_heredoc = None
    for raw_line in script_text.split("\n"):
        if in_heredoc is not None:
            delim, strip_tabs = in_heredoc
            cand = raw_line.lstrip("\t") if strip_tabs else raw_line
            if cand.rstrip("\r") == delim:
                in_heredoc = pending.pop(0) if pending else None
            continue
        # Scan outside quotes and comments for heredoc redirections.
        quote, i, n = None, 0, len(raw_line)
        while i < n:
            ch = raw_line[i]
            if quote:
                if ch == "\\" and quote == '"' and i + 1 < n:
                    i += 2
                    continue
                if ch == quote:
                    quote = None
                i += 1
                continue
            if ch == "\\" and i + 1 < n:
                i += 2
                continue
            if ch in ("'", '"'):
                quote = ch
                i += 1
                continue
            if ch == "#" and (i == 0 or raw_line[i - 1] in " \t"):
                break
            if raw_line.startswith("<<<", i):
                i += 3
                continue
            if raw_line.startswith("<<", i):
                j = i + 2
                strip_tabs = False
                if j < n and raw_line[j] == "-":
                    strip_tabs = True
                    j += 1
                while j < n and raw_line[j] in " \t":
                    j += 1
                buf = []
                while j < n and raw_line[j] not in " \t\r;|&<>()#":
                    c = raw_line[j]
                    if c in ("'", '"'):
                        q = c
                        j += 1
                        while j < n and raw_line[j] != q:
                            if q == '"' and raw_line[j] == "\\" and j + 1 < n:
                                buf.append(raw_line[j + 1])
                                j += 2
                            else:
                                buf.append(raw_line[j])
                                j += 1
                        if j < n and raw_line[j] == q:
                            j += 1
                    elif c == "\\" and j + 1 < n:
                        buf.append(raw_line[j + 1])
                        j += 2
                    else:
                        buf.append(c)
                        j += 1
                if buf:
                    pending.append(("".join(buf), strip_tabs))
                i = j
                continue
            i += 1
        out_lines.append(raw_line)
        # Enter the first pending heredoc once the logical line ends (not backslash-continued).
        if pending and not raw_line.rstrip("\r").endswith("\\"):
            in_heredoc = pending.pop(0)
    return "\n".join(out_lines)


def _split_line_with_ops(line):
    """Split one non-comment shell line into [(segment, prev_op, next_op), ...].

    Tracks unquoted `;`, `&&`, `||`, `|`, and background `&` (ignoring redirection `&`
    such as `2>&1`, `>&`, `<&`, `&>`, `&>>`).
    """
    parts = []
    buf, quote, i, n = [], None, 0, len(line)
    prev_op = None
    while i < n:
        ch = line[i]
        if quote:
            buf.append(ch)
            if ch == "\\" and quote == '"' and i + 1 < n:
                buf.append(line[i + 1])
                i += 2
                continue
            if ch == quote:
                quote = None
            i += 1
            continue
        if ch == "\\" and i + 1 < n:
            buf.append(ch)
            buf.append(line[i + 1])
            i += 2
            continue
        if ch in ("'", '"'):
            quote = ch
            buf.append(ch)
            i += 1
            continue
        if ch == "#" and (i == 0 or line[i - 1] in " \t"):
            break
        if line.startswith("&&", i) or line.startswith("||", i):
            op = line[i : i + 2]
            seg = "".join(buf).strip()
            parts.append((seg, prev_op, op))
            buf = []
            prev_op = op
            i += 2
            continue
        if ch in (";", "|"):
            seg = "".join(buf).strip()
            parts.append((seg, prev_op, ch))
            buf = []
            prev_op = ch
            i += 1
            continue
        if ch == "&":
            prev_ch = line[i - 1] if i > 0 else ""
            next_ch = line[i + 1] if i + 1 < n else ""
            if prev_ch not in (">", "<") and next_ch not in (">", "&"):
                seg = "".join(buf).strip()
                parts.append((seg, prev_op, "&"))
                buf = []
                prev_op = "&"
                i += 1
                continue
        buf.append(ch)
        i += 1
    seg = "".join(buf).strip()
    if seg or not parts:
        if seg:
            parts.append((seg, prev_op, None))
    return parts


def _eval_int_cmp(a_str, op, b_str):
    if not (re.fullmatch(r"-?\d+", a_str) and re.fullmatch(r"-?\d+", b_str)):
        return "unknown"
    a, b = int(a_str), int(b_str)
    res = {
        "-eq": a == b,
        "==": a == b,
        "-ne": a != b,
        "!=": a != b,
        "-lt": a < b,
        "<": a < b,
        "-le": a <= b,
        "<=": a <= b,
        "-gt": a > b,
        ">": a > b,
        "-ge": a >= b,
        ">=": a >= b,
    }[op]
    return "true" if res else "false"


def _classify_shell_cond(cond_text):
    """Classify a constant shell condition as `'false'`, `'true'`, or `'unknown'`.

    Only constant expressions (no `$` variable expansion or backtick command substitution)
    are evaluated; dynamic runtime conditions return `'unknown'` so legitimate branches in
    scripts like `local_gate.sh` are preserved while always-false bypasses (`if false`,
    `if [ 0 = 1 ]`, `false && ...`, `if (( 0 ))`, `if ! true`, etc.) are caught.
    """
    s = (cond_text or "").strip().rstrip(";").strip()
    if not s:
        return "unknown"
    # Handle top-level `||` / `&&` inside a compound condition.
    segs = _split_line_with_ops(s)
    if len(segs) > 1:
        ops = {op for _, _, op in segs[:-1]}
        if ops == {"&&"}:
            vals = [_classify_shell_cond(part) for part, _, _ in segs if part]
            if "false" in vals:
                return "false"
            if vals and all(v == "true" for v in vals):
                return "true"
            return "unknown"
        if ops == {"||"}:
            vals = [_classify_shell_cond(part) for part, _, _ in segs if part]
            if "true" in vals:
                return "true"
            if vals and all(v == "false" for v in vals):
                return "false"
            return "unknown"
        return "unknown"

    # Arithmetic condition: `(( ... ))`
    m_arith = re.fullmatch(r"\(\(\s*(.+?)\s*\)\)", s)
    if m_arith:
        inner = m_arith.group(1)
        if "$" in inner or "`" in inner:
            return "unknown"
        if re.fullmatch(r"-?\d+", inner):
            return "true" if int(inner) != 0 else "false"
        m_cmp = re.fullmatch(r"(-?\d+)\s*(==|!=|<=|>=|<|>)\s*(-?\d+)", inner)
        if m_cmp:
            return _eval_int_cmp(m_cmp.group(1), m_cmp.group(2), m_cmp.group(3))
        return "unknown"

    try:
        tokens = shlex.split(s, comments=True)
    except ValueError:
        return "unknown"
    if not tokens:
        return "unknown"

    neg = False
    while tokens and tokens[0] == "!":
        neg = not neg
        tokens = tokens[1:]
    while tokens and tokens[0] in ("command", "builtin"):
        tokens = tokens[1:]
    if not tokens:
        return "unknown"

    def _finish(v):
        if v == "unknown" or not neg:
            return v
        return "false" if v == "true" else "true"

    head = tokens[0]
    if head in ("false", "/bin/false", "/usr/bin/false") and len(tokens) == 1:
        return _finish("false")
    if head in ("true", ":", "/bin/true", "/usr/bin/true") and len(tokens) == 1:
        return _finish("true")

    if head in ("test", "[", "[["):
        if "$" in s or "`" in s:
            return "unknown"
        if head == "[":
            if tokens[-1] != "]":
                return "unknown"
            args = tokens[1:-1]
        elif head == "[[":
            if tokens[-1] != "]]":
                return "unknown"
            args = tokens[1:-1]
        else:
            args = tokens[1:]
        while args and args[0] == "!":
            neg = not neg
            args = args[1:]
        if not args:
            return _finish("false")
        if len(args) == 1:
            return _finish("true" if args[0] != "" else "false")
        if len(args) == 2 and args[0] in ("-n", "-z"):
            is_nonempty = args[1] != ""
            res = is_nonempty if args[0] == "-n" else (not is_nonempty)
            return _finish("true" if res else "false")
        if len(args) == 3:
            a, op, b = args
            if op in ("=", "=="):
                return _finish("true" if a == b else "false")
            if op == "!=":
                return _finish("true" if a != b else "false")
            if op in ("-eq", "-ne", "-lt", "-le", "-gt", "-ge"):
                return _finish(_eval_int_cmp(a, op, b))
    return "unknown"


def _parse_shell_invocations(script_text, *, track_top_exit=True, track_errexit=True):
    """Parse a shell snippet into (valid_invocations, rejected_invocations).

    - Heredoc bodies (`<<EOF ... EOF`) are stripped before command parsing.
    - Failure-swallowing forms (`cmd || ...`, `! cmd`, `cmd | ...`, `cmd &`, `if cmd; then`,
      `{ cmd; } || ...`, `(cmd) || ...`, and `set +e` without restoring `set -e`) are rejected.
    - Dead / always-false shell branches (`if false`, `if [ 0 = 1 ]`, `false && cmd`,
      `true || cmd`, `if true; then ...; else cmd; fi`, `while false`, `until true`, and
      commands after a top-level unconditional `exit`) are rejected.
    - Parser boundary: dynamic runtime shell conditions (e.g. `if [ -n "$VAR" ]`) are not
      evaluated statically; constant always-false forms and condition test positions are caught.
    """
    no_heredocs = _strip_shell_heredocs(script_text)
    joined = re.sub(r"\\\r?\n", " ", no_heredocs)

    records = []  # list of {"rel": str, "args": list[str], "rejected": str | None}
    block_stack = []
    group_stack = []
    errexit_off = False
    top_exited = False
    and_chain_dead = False

    def _peel_leading_token(text):
        m = re.match(r"^([^\s]+)(?:\s+(.*))?$", text)
        if not m:
            return "", ""
        return m.group(1), (m.group(2) or "").strip()

    for raw_line in joined.split("\n"):
        stripped = raw_line.lstrip()
        if not stripped or stripped.startswith("#"):
            continue
        for seg, prev_op, next_op in _split_line_with_ops(stripped):
            if prev_op != "&&":
                and_chain_dead = False
            cur = seg.strip()
            if not cur:
                continue

            # Track opening subshell `(` (not arithmetic `((`) and brace group `{`.
            while cur:
                if cur.startswith("(") and not cur.startswith("(("):
                    group_stack.append([])
                    cur = cur[1:].strip()
                    continue
                if cur == "{" or re.match(r"^\{\s+", cur):
                    group_stack.append([])
                    cur = cur[1:].strip()
                    continue
                break

            # Detect trailing closing `)` (not `))`) or `}` on this segment.
            closed_groups = 0
            while cur:
                if cur.endswith(")") and not cur.endswith("))") and not re.search(r"\([^()]*\)$", cur):
                    closed_groups += 1
                    cur = cur[:-1].strip()
                    continue
                if cur == "}" or re.search(r"\s\}$", cur):
                    closed_groups += 1
                    cur = cur[:-1].strip()
                    continue
                break

            # Peel leading shell control keywords (`if`, `elif`, `then`, `else`, `fi`, `while`, `until`, `do`, `done`).
            while cur:
                kw, rest = _peel_leading_token(cur)
                if kw == "if":
                    block_stack.append(
                        {"kind": "if", "in_cond": True, "cond_parts": [], "any_true": False, "cur_dead": False}
                    )
                    cur = rest
                    continue
                if kw == "elif":
                    if block_stack and block_stack[-1]["kind"] == "if":
                        block_stack[-1]["in_cond"] = True
                        block_stack[-1]["cond_parts"] = []
                    cur = rest
                    continue
                if kw == "then":
                    if block_stack and block_stack[-1]["kind"] == "if":
                        frame = block_stack[-1]
                        verdict = _classify_shell_cond(" ".join(frame["cond_parts"]))
                        frame["in_cond"] = False
                        if frame["any_true"] or verdict == "false":
                            frame["cur_dead"] = True
                        else:
                            frame["cur_dead"] = False
                            if verdict == "true":
                                frame["any_true"] = True
                    cur = rest
                    continue
                if kw == "else":
                    if block_stack and block_stack[-1]["kind"] == "if":
                        frame = block_stack[-1]
                        frame["in_cond"] = False
                        frame["cur_dead"] = frame["any_true"]
                    cur = rest
                    continue
                if kw == "fi":
                    for idx in range(len(block_stack) - 1, -1, -1):
                        if block_stack[idx]["kind"] == "if":
                            del block_stack[idx]
                            break
                    cur = rest
                    continue
                if kw in ("while", "until"):
                    block_stack.append(
                        {"kind": kw, "in_cond": True, "cond_parts": [], "cur_dead": False}
                    )
                    cur = rest
                    continue
                if kw == "do":
                    if block_stack and block_stack[-1]["kind"] in ("while", "until"):
                        frame = block_stack[-1]
                        verdict = _classify_shell_cond(" ".join(frame["cond_parts"]))
                        frame["in_cond"] = False
                        if (frame["kind"] == "while" and verdict == "false") or (
                            frame["kind"] == "until" and verdict == "true"
                        ):
                            frame["cur_dead"] = True
                        else:
                            frame["cur_dead"] = False
                    cur = rest
                    continue
                if kw == "done":
                    for idx in range(len(block_stack) - 1, -1, -1):
                        if block_stack[idx]["kind"] in ("while", "until"):
                            del block_stack[idx]
                            break
                    cur = rest
                    continue
                break

            if cur:
                in_cond = bool(block_stack and block_stack[-1]["in_cond"])
                if in_cond:
                    block_stack[-1]["cond_parts"].append(cur)
                    if next_op in ("&&", "||"):
                        block_stack[-1]["cond_parts"].append(next_op)
                    inner = cur[1:].strip() if cur.startswith("!") and (len(cur) == 1 or cur[1] in " \t") else cur
                    inv = _extract_command_invocation(inner)
                    if inv is not None:
                        records.append(
                            {
                                "rel": inv[0],
                                "args": inv[1],
                                "rejected": "runs inside shell condition (non-zero exit does not fail step)",
                            }
                        )
                else:
                    in_dead = any(f["cur_dead"] for f in block_stack)
                    # Check `set +e` / `set -e` toggles when reachable.
                    if track_errexit and not in_dead and not and_chain_dead and not top_exited:
                        try:
                            stoks = shlex.split(cur, comments=True)
                        except ValueError:
                            stoks = []
                        if stoks and stoks[0] == "set":
                            ti = 1
                            while ti < len(stoks):
                                tok = stoks[ti]
                                if tok == "+o" and ti + 1 < len(stoks) and stoks[ti + 1] == "errexit":
                                    errexit_off = True
                                    ti += 2
                                    continue
                                if tok == "-o" and ti + 1 < len(stoks) and stoks[ti + 1] == "errexit":
                                    errexit_off = False
                                    ti += 2
                                    continue
                                if re.fullmatch(r"\+[A-Za-z]*e[A-Za-z]*", tok):
                                    errexit_off = True
                                elif re.fullmatch(r"-[A-Za-z]*e[A-Za-z]*", tok):
                                    errexit_off = False
                                ti += 1

                    # Check leading `!` negation (swallows/inverts non-zero exit).
                    negated = False
                    inner = cur
                    while inner.startswith("!") and (len(inner) == 1 or inner[1] in " \t"):
                        negated = not negated
                        inner = inner[1:].strip()

                    inv = _extract_command_invocation(inner)
                    if inv is not None:
                        reason = None
                        if top_exited:
                            reason = "is unreachable after unconditional exit"
                        elif in_dead:
                            reason = "is inside an always-false shell condition"
                        elif and_chain_dead:
                            reason = "is short-circuited by an always-false '&&' condition"
                        elif prev_op == "||":
                            reason = "only runs as a '||' fallback"
                        elif negated:
                            reason = "negates exit status with '!'"
                        elif next_op == "||":
                            reason = "swallows failure via '||'"
                        elif next_op == "|":
                            reason = "swallows failure in pipeline via '|'"
                        elif next_op == "&":
                            reason = "runs in background via '&'"
                        elif errexit_off:
                            reason = "runs with errexit disabled (set +e)"
                        rec = {"rel": inv[0], "args": inv[1], "rejected": reason}
                        records.append(rec)
                        for g in group_stack:
                            g.append(rec)

                    if next_op == "&&" and _classify_shell_cond(cur) == "false":
                        and_chain_dead = True

                    if (
                        track_top_exit
                        and not block_stack
                        and not and_chain_dead
                        and prev_op not in ("&&", "||")
                        and next_op != "||"
                    ):
                        try:
                            etoks = shlex.split(cur, comments=True)
                        except ValueError:
                            etoks = []
                        if etoks and etoks[0] == "exit":
                            top_exited = True

            # Close any groups ending on this segment; if followed by `||`, `|`, or `&`, reject contained invocations.
            for _ in range(closed_groups):
                if group_stack:
                    grp = group_stack.pop()
                    if next_op in ("||", "|", "&"):
                        for rec in grp:
                            if rec["rejected"] is None:
                                rec["rejected"] = f"swallows failure via group '{next_op}'"

    valid = [(r["rel"], r["args"]) for r in records if r["rejected"] is None]
    rejected = [(r["rel"], r["args"], r["rejected"]) for r in records if r["rejected"] is not None]
    return valid, rejected


def _extract_command_invocation(cmd):
    """Parse one simple shell command into (normalized_script_path, args) or None."""
    try:
        tokens = shlex.split(cmd, comments=True)
    except ValueError:
        return None
    if not tokens:
        return None
    i = 0
    # Strip leading env assignments and `env [-u VAR] [K=V]`
    while i < len(tokens):
        if _ENV_ASSIGN_RE.match(tokens[i]):
            i += 1
            continue
        if tokens[i] == "env":
            i += 1
            while i < len(tokens) and (tokens[i].startswith("-") or _ENV_ASSIGN_RE.match(tokens[i])):
                if tokens[i] == "-u" and i + 1 < len(tokens):
                    i += 2
                else:
                    i += 1
            continue
        break
    if i >= len(tokens):
        return None
    head = tokens[i]
    if head in ("echo", "printf", "grep", "test", "[", "export", "local", "set", "cd", "true", "false"):
        return None
    if head in SHELL_RUNNERS:
        i += 1
        while i < len(tokens) and tokens[i].startswith("-"):
            flag = tokens[i]
            # Inline code (-c/-lc/-e), python module (-m), or syntax-check only (-n) is not script execution.
            if re.match(r"^-[A-Za-z]*[cemn]", flag):
                return None
            i += 1
        if i >= len(tokens):
            return None
        script_tok = tokens[i]
        raw_args = tokens[i + 1 :]
    else:
        script_tok = head
        raw_args = tokens[i + 1 :]
    if not script_tok or script_tok.startswith("-") or "/" not in script_tok:
        return None
    rel = posixpath.normpath(script_tok)
    if rel.startswith("/") or rel.startswith("..") or rel == ".":
        return None
    # Strip shell redirections from trailing args
    args = []
    skip_next = False
    for tok in raw_args:
        if skip_next:
            skip_next = False
            continue
        if tok in (">", ">>", "<", "2>", "2>>", "&>", "1>", "1>>"):
            skip_next = True
            continue
        if _REDIR_RE.match(tok):
            continue
        args.append(tok)
    return rel, args


def _strip_yaml_scalar(raw):
    s = _strip_comment(raw).strip()
    if len(s) >= 2 and s[0] == s[-1] and s[0] in ("'", '"'):
        return s[1:-1]
    return s


def _parse_yaml_value(lines, idx, key_indent, rest):
    """Read a YAML one-line scalar, multi-line plain/quoted scalar, or block scalar (`|`, `>`, etc.).

    Returns (value_str, next_idx).
    """
    trimmed = rest.strip()
    if re.match(r"^[|>](?:[+-]|\d+[+-]?|[+-]\d+)?\s*(?:#.*)?$", trimmed):
        folded = trimmed.startswith(">")
        block = []
        i = idx + 1
        n = len(lines)
        block_indent = None
        while i < n:
            bl = lines[i]
            if bl.strip() == "":
                block.append("")
                i += 1
                continue
            ind = len(bl) - len(bl.lstrip(" "))
            if ind <= key_indent:
                break
            if block_indent is None:
                block_indent = ind
            block.append(bl[min(ind, block_indent) :])
            i += 1
        if folded:
            return " ".join(part.strip() for part in block if part.strip()), i
        return "\n".join(block), i
    if trimmed == "":
        # Value starts on indented lines below the key.
        raw_parts = []
        i = idx + 1
        n = len(lines)
        while i < n:
            bl = lines[i]
            if bl.strip() == "":
                i += 1
                continue
            ind = len(bl) - len(bl.lstrip(" \t"))
            if ind <= key_indent:
                break
            stripped_bl = bl.strip()
            if not raw_parts and stripped_bl.startswith("#"):
                i += 1
                continue
            raw_parts.append(stripped_bl)
            i += 1
        if raw_parts and raw_parts[0][0] in ("'", '"'):
            return _strip_yaml_scalar(" ".join(raw_parts)), i
        parts = [_strip_comment(p).strip() for p in raw_parts]
        return " ".join(p for p in parts if p), i
    if trimmed[0] in ("'", '"'):
        # Single- or double-quoted scalar starting on the same line: may continue
        # onto subsequent lines indented strictly deeper than `key_indent`.
        raw_parts = [trimmed]
        i = idx + 1
        n = len(lines)
        while i < n:
            bl = lines[i]
            if bl.strip() == "":
                i += 1
                continue
            ind = len(bl) - len(bl.lstrip(" \t"))
            if ind <= key_indent:
                break
            raw_parts.append(bl.strip())
            i += 1
        return _strip_yaml_scalar(" ".join(raw_parts)), i
    # Plain scalar starting on the same line: YAML folds any continuation lines
    # indented strictly deeper than `key_indent` into the same scalar value.
    first = _strip_comment(rest).strip()
    parts = [first] if first else []
    i = idx + 1
    n = len(lines)
    while i < n:
        bl = lines[i]
        if bl.strip() == "":
            i += 1
            continue
        ind = len(bl) - len(bl.lstrip(" \t"))
        if ind <= key_indent:
            break
        part = _strip_comment(bl).strip()
        if part:
            parts.append(part)
        i += 1
    return " ".join(parts), i


def _is_continue_on_error_enabled(val):
    """Fail-closed check for GitHub Actions `continue-on-error:`.

    Only an explicit literal `false` or `${{ false }}` guarantees failure enforcement;
    `true`, quoted/cased booleans, and any `${{ ... }}` expression are rejected.
    """
    norm = _normalize_expr(_strip_yaml_scalar(val)).lower()
    return norm != "false"


_SAFE_SHELL_EXECUTABLES = frozenset(
    ("bash", "sh", "/bin/bash", "/usr/bin/bash", "/bin/sh", "/usr/bin/sh")
)
_SAFE_SHELL_LONG_FLAGS = frozenset(("--noprofile", "--norc", "--posix"))
_SAFE_SHELL_OPTS = frozenset(("errexit", "pipefail", "nounset", "xtrace", "posix"))


def _is_safe_shell(shell_val):
    """Fail-closed check for GitHub Actions `shell:` and `defaults.run.shell`.

    Unset (`None`), built-in `bash`/`sh` (GitHub Actions runs both with `-e`), or a
    custom `bash`/`sh` template ending in `{0}` that explicitly enables `-e` or
    `-o errexit` using only safe allowlisted flags are accepted. Everything else
    (e.g. `bash {0}`, `sh {0}`, `bash +e {0}`, `bash -n -e {0}`, `pwsh`, `python`,
    `${{ ... }}` expressions, or empty values) is rejected.
    """
    if shell_val is None:
        return True, None
    s = _strip_yaml_scalar(shell_val).strip()
    raw_disp = s or "(empty)"
    if not s or "${{" in s:
        return False, f"uses unsafe shell {raw_disp!r} (errexit not guaranteed)"
    if s in ("bash", "sh"):
        return True, None
    try:
        toks = shlex.split(s)
    except ValueError:
        return False, f"uses unsafe shell {raw_disp!r} (unparseable)"
    if len(toks) < 2 or toks[0] not in _SAFE_SHELL_EXECUTABLES or toks[-1] != "{0}":
        return False, f"uses unsafe shell {raw_disp!r} (errexit not guaranteed)"
    flags = toks[1:-1]
    errexit_on = False
    ti = 0
    while ti < len(flags):
        tok = flags[ti]
        if tok in _SAFE_SHELL_LONG_FLAGS:
            ti += 1
            continue
        if tok == "-o":
            if ti + 1 >= len(flags) or flags[ti + 1] not in _SAFE_SHELL_OPTS:
                return False, f"uses unsafe shell {raw_disp!r} (disallowed shell option)"
            if flags[ti + 1] == "errexit":
                errexit_on = True
            ti += 2
            continue
        if re.fullmatch(r"-[eoux]+", tok):
            body = tok[1:]
            if "o" in body[:-1]:
                return False, f"uses unsafe shell {raw_disp!r} (disallowed flag {tok!r})"
            if "e" in body:
                errexit_on = True
            if body.endswith("o"):
                if ti + 1 >= len(flags) or flags[ti + 1] not in _SAFE_SHELL_OPTS:
                    return False, f"uses unsafe shell {raw_disp!r} (disallowed shell option)"
                if flags[ti + 1] == "errexit":
                    errexit_on = True
                ti += 2
                continue
            ti += 1
            continue
        return False, f"uses unsafe shell {raw_disp!r} (disallowed flag {tok!r})"
    if not errexit_on:
        return False, f"uses unsafe shell {raw_disp!r} (errexit not enabled)"
    return True, None


def _extract_defaults_run_shell(lines, base_indent):
    """Extract `defaults.run.shell` from a mapping block whose keys sit at `base_indent`.

    Returns the raw shell string (possibly empty) when `defaults.run.shell` is set, or
    `None` when unset. Flow-style `defaults:`/`run:` mappings are returned as raw text
    so `_is_safe_shell` rejects them fail-closed unless empty (`{}`).
    """
    prefix = " " * base_indent
    defaults_re = re.compile(rf"^{prefix}defaults:\s*(.*)$")
    result = None
    i, n = 0, len(lines)
    while i < n:
        ln = lines[i]
        m = defaults_re.match(ln)
        if not m:
            i += 1
            continue
        rest = _strip_comment(m.group(1)).strip()
        if rest:
            val, i = _parse_yaml_value(lines, i, base_indent, m.group(1))
            if val.strip() != "{}":
                result = val
            continue
        # Scan direct children of `defaults:` (indent > base_indent)
        i += 1
        defaults_child_indent = None
        while i < n:
            cl = lines[i]
            if cl.strip() == "" or cl.lstrip().startswith("#"):
                i += 1
                continue
            cind = len(cl) - len(cl.lstrip(" "))
            if cind <= base_indent:
                break
            if defaults_child_indent is None:
                defaults_child_indent = cind
            if cind == defaults_child_indent:
                m_run = re.match(r"^\s+run:\s*(.*)$", cl)
                if m_run:
                    run_rest = _strip_comment(m_run.group(1)).strip()
                    if run_rest:
                        val, i = _parse_yaml_value(lines, i, cind, m_run.group(1))
                        if val.strip() != "{}":
                            result = val
                        continue
                    # Scan direct children of `defaults.run:` (indent > cind)
                    i += 1
                    run_child_indent = None
                    while i < n:
                        rl = lines[i]
                        if rl.strip() == "" or rl.lstrip().startswith("#"):
                            i += 1
                            continue
                        rind = len(rl) - len(rl.lstrip(" "))
                        if rind <= cind:
                            break
                        if run_child_indent is None:
                            run_child_indent = rind
                        if rind == run_child_indent:
                            m_shell = re.match(r"^\s+shell:\s*(.*)$", rl)
                            if m_shell:
                                shell_val, i = _parse_yaml_value(lines, i, rind, m_shell.group(1))
                                result = shell_val
                                continue
                        i += 1
                    continue
            i += 1
    return result


def parse_workflow(text):
    """Parse a GitHub Actions workflow without PyYAML.

    Returns (jobs, lane_filters) where:
      jobs: list of {name, job_if, continue_on_error, continue_on_error_raw,
                     steps: [{step_if, continue_on_error, continue_on_error_raw,
                              invocations, rejected_invocations}]}
      lane_filters: dict[lane_name, list[regex_str]] extracted from the `changes` job
    """
    lines = text.split("\n")
    workflow_default_shell = _extract_defaults_run_shell(lines, 0)
    in_jobs = False
    job_blocks = []
    cur_name = None
    cur_lines = []
    for line in lines:
        if not in_jobs:
            if re.match(r"^jobs:\s*(?:#.*)?$", line):
                in_jobs = True
            continue
        if line and not line[0].isspace() and not line.startswith("#"):
            break
        jm = re.match(r"^  ([A-Za-z0-9_-]+):\s*(?:#.*)?$", line)
        if jm:
            if cur_name is not None:
                job_blocks.append((cur_name, cur_lines))
            cur_name = jm.group(1)
            cur_lines = []
        elif cur_name is not None:
            cur_lines.append(line)
    if cur_name is not None:
        job_blocks.append((cur_name, cur_lines))

    jobs = []
    lane_filters = {}
    for jname, jlines in job_blocks:
        job_if = None
        job_coe = False
        job_coe_raw = None
        job_default_shell = _extract_defaults_run_shell(jlines, 4)
        steps = []
        in_steps = False
        i, n = 0, len(jlines)
        while i < n:
            ln = jlines[i]
            if not in_steps:
                m_if = re.match(r"^    if:\s*(.*)$", ln)
                if m_if:
                    job_if, i = _parse_yaml_value(jlines, i, 4, m_if.group(1))
                    continue
                m_coe = re.match(r"^    continue-on-error:\s*(.*)$", ln)
                if m_coe:
                    coe_val, i = _parse_yaml_value(jlines, i, 4, m_coe.group(1))
                    if _is_continue_on_error_enabled(coe_val):
                        job_coe = True
                        job_coe_raw = coe_val or "(empty)"
                    continue
                if re.match(r"^    steps:\s*(?:#.*)?$", ln):
                    in_steps = True
                i += 1
                continue
            # Inside `steps:`; leave if back to 4-space job property
            if re.match(r"^    [A-Za-z0-9_-]+:", ln):
                in_steps = False
                continue
            # Start of a new step (`      - ...`)
            if re.match(r"^      -\s", ln):
                step_lines = ["        " + ln[8:]]
                i += 1
                while i < n:
                    nxt = jlines[i]
                    if re.match(r"^      -\s", nxt) or re.match(r"^    [A-Za-z0-9_-]+:", nxt):
                        break
                    step_lines.append(nxt)
                    i += 1
                step_if = None
                step_coe = False
                step_coe_raw = None
                step_shell = None
                run_text = None
                si, sn = 0, len(step_lines)
                while si < sn:
                    sl = step_lines[si]
                    ms_if = re.match(r"^        if:\s*(.*)$", sl)
                    if ms_if:
                        step_if, si = _parse_yaml_value(step_lines, si, 8, ms_if.group(1))
                        continue
                    ms_coe = re.match(r"^        continue-on-error:\s*(.*)$", sl)
                    if ms_coe:
                        coe_val, si = _parse_yaml_value(step_lines, si, 8, ms_coe.group(1))
                        if _is_continue_on_error_enabled(coe_val):
                            step_coe = True
                            step_coe_raw = coe_val or "(empty)"
                        continue
                    ms_shell = re.match(r"^        shell:\s*(.*)$", sl)
                    if ms_shell:
                        step_shell, si = _parse_yaml_value(step_lines, si, 8, ms_shell.group(1))
                        continue
                    ms_run = re.match(r"^        run:\s*(.*)$", sl)
                    if ms_run:
                        run_text, si = _parse_yaml_value(step_lines, si, 8, ms_run.group(1))
                        continue
                    si += 1
                if jname == "changes" and run_text:
                    # Extract `lane_hit '<regex>' && <lane>=true` (supporting `\` continuations)
                    joined_run = re.sub(r"\\\r?\n", " ", run_text)
                    for lm in _LANE_HIT_RE.finditer(joined_run):
                        pat = lm.group(1) or lm.group(2)
                        lane = lm.group(3)
                        lane_filters.setdefault(lane, []).append(pat)
                effective_shell = (
                    step_shell
                    if step_shell is not None
                    else (job_default_shell if job_default_shell is not None else workflow_default_shell)
                )
                shell_ok, shell_reason = _is_safe_shell(effective_shell)
                invocations = []
                rejected_invocations = []
                if jname != "changes" and run_text:
                    invocations, rejected_invocations = _parse_shell_invocations(
                        run_text, track_top_exit=True, track_errexit=True
                    )
                    if not shell_ok:
                        rejected_invocations = [
                            (inv_rel, inv_args, shell_reason) for inv_rel, inv_args in invocations
                        ] + rejected_invocations
                        invocations = []
                steps.append(
                    {
                        "step_if": step_if,
                        "continue_on_error": step_coe,
                        "continue_on_error_raw": step_coe_raw,
                        "invocations": invocations,
                        "rejected_invocations": rejected_invocations,
                    }
                )
                continue
            i += 1
        jobs.append(
            {
                "name": jname,
                "job_if": job_if,
                "continue_on_error": job_coe,
                "continue_on_error_raw": job_coe_raw,
                "steps": steps,
            }
        )
    return jobs, lane_filters


def parse_local_gate_invocations(text):
    """Extract (script_rel, args) invocations from local_gate.sh (add_cmd* strings and executable lines).

    Metadata-only sections (path-routing rules in `docs_pr_step_rule`, `auto_classify_path`,
    `auto_classify_script`, multi-line bash array literals like `DOCS_STEP_PATTERNS=( ... )`,
    `add_note*` prose, and heredoc bodies) are ignored so a path rule or heredoc can never
    masquerade as a script execution.
    """
    invocations = []
    add_re = re.compile(r'^\s*add_cmd(?:_once)?\s+"[^"]+"\s+(.*)$')
    skip_fn_re = re.compile(r"^\s*(?:docs_pr_step_rule|auto_classify_path|auto_classify_script)\s*\(\)\s*\{")
    array_start_re = re.compile(r"^\s*(?:local\s+)?[A-Za-z_][A-Za-z0-9_]*=\(\s*(?:#.*)?$")
    in_skip_fn = False
    in_array = False
    exec_lines = []
    no_heredocs = _strip_shell_heredocs(text)
    for raw_line in re.sub(r"\\\r?\n", " ", no_heredocs).split("\n"):
        stripped = raw_line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if in_skip_fn:
            if raw_line.startswith("}"):
                in_skip_fn = False
            continue
        if skip_fn_re.match(raw_line):
            in_skip_fn = True
            continue
        if in_array:
            if stripped == ")":
                in_array = False
            continue
        if array_start_re.match(raw_line):
            in_array = True
            continue
        if stripped.startswith(("add_note ", "add_note_once ")):
            continue
        m = add_re.match(raw_line)
        if m:
            rhs = m.group(1).strip()
            try:
                parts = shlex.split(rhs)
            except ValueError:
                parts = []
            if parts:
                cmd_str = parts[0]
                valid, _ = _parse_shell_invocations(cmd_str, track_top_exit=True, track_errexit=True)
                invocations.extend(valid)
            continue
        exec_lines.append(stripped)
    if exec_lines:
        valid, _ = _parse_shell_invocations(
            "\n".join(exec_lines), track_top_exit=False, track_errexit=False
        )
        invocations.extend(valid)
    return invocations


def _normalize_expr(expr):
    s = (expr or "").strip()
    if s.startswith("${{") and s.endswith("}}"):
        s = s[3:-2].strip()
    return s


def _check_condition_covers(cond, lane_filters, required_paths, *, allow_lane_filters=True):
    """Verify a job/step `if:` condition runs unconditionally or (when allow_lane_filters=True)
    via lane path filters covering every path in required_paths.

    Returns (ok, reason_or_None).
    """
    norm = _normalize_expr(cond)
    low = norm.lower()
    if not low or low in ("always()", "true", "success()"):
        return True, None
    if low == "false":
        return False, "condition is `if: false`"
    if not allow_lane_filters:
        return False, f"unconditional execution required; got `if: {norm}`"
    # Support one or more `||`-joined `needs.changes.outputs.<lane> == 'true'` clauses
    clauses = [c.strip() for c in norm.split("||")]
    lanes = []
    for clause in clauses:
        m = _IF_LANE_RE.match(clause)
        if not m:
            return False, f"unrecognized condition `if: {norm}`"
        lanes.append(m.group(1))
    patterns = []
    for lane in lanes:
        pats = lane_filters.get(lane)
        if not pats:
            return False, f"changes job defines no path filter for lane {lane!r}"
        patterns.extend(pats)
    missing = []
    for path in required_paths:
        matched = False
        for pat in patterns:
            try:
                if re.search(pat, path):
                    matched = True
                    break
            except re.error:
                return False, f"invalid path filter regex for lane {'|'.join(lanes)}"
        if not matched:
            missing.append(path)
    if missing:
        return False, f"path filter for lane {'|'.join(lanes)} omits {', '.join(missing)}"
    return True, None


class Repo:
    def __init__(self, root, selection, pr_ci, local_gate, nightly):
        self.root = root
        self.selection_path = selection
        self.cache = {}
        self.pr_ci_raw = self._read_raw(pr_ci)
        self.local_gate_raw = self._read_raw(local_gate)
        self.nightly_raw = self._read_raw(nightly)
        self.pr_ci_text = self._workflow_text(pr_ci)
        self.local_gate_text = self._workflow_text(local_gate)
        self.pr_ci_jobs, self.pr_ci_lane_filters = parse_workflow(self.pr_ci_raw)
        self.nightly_jobs, self.nightly_lane_filters = parse_workflow(self.nightly_raw)
        self.local_gate_invocations = parse_local_gate_invocations(self.local_gate_raw)
        self.nightly_exists = os.path.isfile(nightly)
        self.selection = self._selection(selection)

    @staticmethod
    def _read_raw(path):
        try:
            with open(path, encoding="utf-8") as fh:
                return fh.read()
        except OSError:
            return ""

    def read(self, rel):
        if rel not in self.cache:
            full = os.path.join(self.root, rel)
            try:
                with open(full, encoding="utf-8", errors="replace") as fh:
                    self.cache[rel] = fh.read()
            except OSError:
                self.cache[rel] = None
        return self.cache[rel]

    @staticmethod
    def _workflow_text(path):
        try:
            lines = open(path, encoding="utf-8").read().split("\n")
        except OSError:
            return ""
        # A name in a comment is not an invocation.
        return "\n".join(l for l in lines if not l.lstrip().startswith("#"))

    def _selection(self, path):
        pairs = set()
        try:
            lines = open(path, encoding="utf-8").read().split("\n")
        except OSError:
            return pairs
        for line in lines:
            parts = line.split()
            if len(parts) == 3 and not line.lstrip().startswith("#"):
                pairs.add((parts[1], parts[2]))
        return pairs

    def package_of(self, rel):
        d = os.path.dirname(rel)
        while d:
            cargo = self.read(os.path.join(d, "Cargo.toml"))
            if cargo and re.search(r"^\[package\]", cargo, re.M):
                m = re.search(r'^name\s*=\s*"([^"]+)"', cargo, re.M)
                return d, (m.group(1) if m else None)
            d = os.path.dirname(d)
        return None, None


def _scan(text, line_comments=("//",), block=True, rust=False):
    """Blank comments (and, with rust=True, string/raw-string contents) while keeping
    every newline, and return (blanked_text, code_mask): code_mask[i] is False inside
    a comment or inside the content of a string literal."""
    n, out, mask, i = len(text), [], [], 0

    def emit(ch, code):
        out.append(ch)
        mask.append(code)

    def blank(chunk, code=False):
        for c in chunk:
            emit("\n" if c == "\n" else " ", code)

    while i < n:
        c = text[i]
        if text.startswith("//", i):
            j = text.find("\n", i)
            j = n if j < 0 else j
            blank(text[i:j])
            i = j
        elif block and text.startswith("/*", i):
            depth, j = 1, i + 2
            while j < n and depth:
                if text.startswith("/*", j):
                    depth, j = depth + 1, j + 2
                elif text.startswith("*/", j):
                    depth, j = depth - 1, j + 2
                else:
                    j += 1
            blank(text[i:j])
            i = j
        elif rust and c == "r" and re.match(r'r#*"', text[i:i + 8]) and (i == 0 or not (text[i - 1].isalnum() or text[i - 1] == "_")):
            hashes = len(re.match(r"r(#*)\"", text[i:]).group(1))
            end = text.find('"' + "#" * hashes, i + 2 + hashes)
            end = n if end < 0 else end + 1 + hashes
            emit("r", True)
            blank(text[i + 1:end])
            i = end
        elif c in "\"'`":
            if c == "'" and rust:
                m = re.match(r"'(?:\\.|[^\\'\n])'", text[i:])
                if not m:
                    emit(c, True)  # a lifetime
                    i += 1
                    continue
            j = i + 1
            while j < n and text[j] != c:
                j += 2 if text[j] == "\\" else 1
            j = min(j, n - 1)
            emit(c, True)
            if rust:
                blank(text[i + 1:j])
            else:
                for ch in text[i + 1:j]:
                    emit(ch, False)
            emit(text[j], True)
            i = j + 1
        else:
            emit(c, True)
            i += 1
    return "".join(out), mask


# `#[cfg(...)]` shapes that compile a test out for good
RUST_CFG_OFF = re.compile(r"#\[\s*cfg\s*\(\s*(?:any\s*\(\s*\)|feature\b|not\s*\(\s*test\b|false\b)")


def rust_test(text, name):
    """(found, ignored) for a real test fn called `name`."""
    text, _ = _scan(text, rust=True)
    lines = text.split("\n")
    pat = re.compile(r"^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+" + re.escape(name) + r"\s*[(<]")
    for i, line in enumerate(lines):
        if not pat.match(line):
            continue
        attrs, j = [], i - 1
        while j >= 0 and i - j <= 14:
            s = lines[j].strip()
            if s.startswith("#[") or s.startswith("//") or s == "":
                if s.startswith("#["):
                    attrs.append(s)
            elif s.endswith(")]") or s.endswith('"]') or s.startswith('"') or s.startswith(")"):
                attrs.append(s)  # tail of a multi-line attribute
            else:
                break
            j -= 1
        joined = " ".join(attrs)
        if RUST_CFG_OFF.search(joined):
            continue
        if RUST_TEST_ATTR.search(joined):
            return True, bool(RUST_IGNORE_ATTR.search(joined))
    return False, False


def ts_test(text, title):
    """(found, skipped) for an exact it()/test() title."""
    found, skipped = False, False
    stripped, mask = _scan(text)
    if re.search(r"\b(?:x?describe\.(?:skip|todo)|xdescribe|xit|xtest)\s*[(.]", stripped):
        return False, True  # a skipped suite: nothing inside it is a running test
    for m in TS_CALL.finditer(stripped):
        if not mask[m.start()]:
            continue  # inside a string literal
        if m.group(4) == title:
            found = True
            if m.group(2) in (".skip", ".todo"):
                skipped = True
            else:
                return True, False
    return found, skipped


def split_script_spec(raw):
    """Parse `<rel_path>[ <arg> ...]` into (normalized_rel_path_or_None, args_list)."""
    try:
        tokens = shlex.split(raw.strip())
    except ValueError:
        return None, []
    if not tokens:
        return None, []
    rel = posixpath.normpath(tokens[0])
    if rel.startswith("..") or rel.startswith("/") or rel == ".":
        return None, []
    return rel, tokens[1:]


def selector_file_path(sel):
    """Extract the repo-relative file path referenced by a proof/evidence selector, or None."""
    s = sel.strip()
    if s.startswith("script:"):
        rel, _ = split_script_spec(s[len("script:") :])
        return rel
    for sep in ("::", "#"):
        if sep in s:
            rel = posixpath.normpath(s.split(sep, 1)[0])
            return None if (rel.startswith("..") or rel.startswith("/")) else rel
    rel, _ = split_script_spec(s)
    return rel


def norm_selector(sel):
    for sep in ("::", "#"):
        if sep in sel:
            rel, rest = sel.split(sep, 1)
            break
    else:
        if not sel.startswith("script:"):
            return sel
        rel, args = split_script_spec(sel[len("script:") :])
        if rel is None:
            return None
        return "script:" + (" ".join([rel] + [shlex.quote(a) for a in args]))
    rel = posixpath.normpath(rel)
    if rel.startswith("..") or rel.startswith("/"):
        return None
    return rel + sep + rest


def check_workflow_script(jobs, lane_filters, rel, expected_args, required_paths, *, check_paths=True):
    """Check whether a workflow invokes `rel` with exact `expected_args` and valid job/step conditions.

    When `check_paths=True` (pr-ci.yml), lane-filtered `if:` conditions are verified against
    `required_paths`. When `check_paths=False` (security-nightly.yml), job and step `if:`
    conditions are still checked so disabled (`if: false`) or conditional jobs cannot pass.

    Returns (matched_ok, failure_reasons).
    """
    arg_mismatches = []
    path_failures = []
    soft_failures = []
    for job in jobs:
        jname = job["name"]
        for step in job["steps"]:
            for inv_rel, inv_args in step["invocations"]:
                if inv_rel != rel:
                    continue
                if job["continue_on_error"] or step["continue_on_error"]:
                    raw_coe = job.get("continue_on_error_raw") or step.get("continue_on_error_raw") or "true"
                    soft_failures.append(f"job {jname!r} uses continue-on-error: {raw_coe}")
                    continue
                if inv_args != expected_args:
                    arg_mismatches.append(
                        f"job {jname!r} invokes {rel} with args {inv_args!r}, expected {expected_args!r}"
                    )
                    continue
                ok_job, r_job = _check_condition_covers(
                    job["job_if"], lane_filters, required_paths, allow_lane_filters=check_paths
                )
                if not ok_job:
                    path_failures.append(f"job {jname!r} ({r_job})")
                    continue
                ok_step, r_step = _check_condition_covers(
                    step["step_if"], lane_filters, required_paths, allow_lane_filters=check_paths
                )
                if not ok_step:
                    path_failures.append(f"job {jname!r} step ({r_step})")
                    continue
                return True, []
            for inv_rel, _inv_args, reason in step.get("rejected_invocations", ()):
                if inv_rel != rel:
                    continue
                soft_failures.append(f"job {jname!r} invokes {rel} but {reason}")
    return False, path_failures + arg_mismatches + soft_failures


def check_local_gate_script(invocations, rel, expected_args):
    """Check whether local_gate.sh invokes `rel` with exact `expected_args`."""
    arg_mismatches = []
    for inv_rel, inv_args in invocations:
        if inv_rel != rel:
            continue
        if inv_args == expected_args:
            return True, []
        arg_mismatches.append(
            f"local_gate.sh invokes {rel} with args {inv_args!r}, expected {expected_args!r}"
        )
    return False, arg_mismatches


def resolve(repo, sel, claim_paths=()):
    """-> (error or None, lane or None, cited selection pair or None)."""
    sel = norm_selector(sel)
    if sel is None:
        return "selector path escapes the repository", None, None
    if sel.startswith("script:"):
        rel, expected_args = split_script_spec(sel[len("script:") :])
        if rel is None:
            return "selector path escapes the repository", None, None
        if repo.read(rel) is None:
            return f"script {rel} does not exist", None, None
        required_paths = sorted(set([rel] + [p for p in claim_paths if p]))
        pr_ok, pr_reasons = check_workflow_script(
            repo.pr_ci_jobs, repo.pr_ci_lane_filters, rel, expected_args, required_paths, check_paths=True
        )
        if pr_ok:
            return None, "pr-ci", None
        nightly_ok, nightly_reasons = check_workflow_script(
            repo.nightly_jobs, repo.nightly_lane_filters, rel, expected_args, required_paths, check_paths=False
        )
        if nightly_ok:
            return None, "nightly", None
        local_ok, local_reasons = check_local_gate_script(repo.local_gate_invocations, rel, expected_args)
        if local_ok:
            return None, "local", None
        if rel.startswith(".github/workflows/"):
            return None, "release", None
        details = pr_reasons + nightly_reasons + local_reasons
        if details:
            return f"script {rel} invocation mismatch: {'; '.join(details)}", None, None
        return f"script {rel} is invoked by neither pr-ci.yml, security-nightly.yml, nor local_gate.sh", None, None
    if "::" in sel:
        rel, title = sel.split("::", 1)
        text = repo.read(rel)
        if text is None:
            return f"{rel} does not exist", None, None
        if not TS_TEST_FILE.search(rel):
            return f"{rel} is not a vitest/jest test file", None, None
        found, skipped = ts_test(text, title)
        if not found:
            return f"{rel} has no it()/test() titled exactly {title!r}", None, None
        if skipped:
            return f"{rel}: test {title!r} is skipped/todo", None, None
        lane = "pr-ci" if rel.startswith(TS_ROOTS) else "local"
        return None, lane, None
    if "#" in sel:
        rel, name = sel.split("#", 1)
        text = repo.read(rel)
        if text is None:
            return f"{rel} does not exist", None, None
        if not rel.endswith(".rs"):
            return f"{rel} is not a Rust file (use path.rs#fn or path.ts::title)", None, None
        found, ignored = rust_test(text, name)
        if not found:
            return f"{rel} has no #[test] fn {name}", None, None
        if not rel.startswith("server-rust/"):
            return None, "local", None
        if not ignored:
            return None, "pr-ci", None
        cdir, pkg = repo.package_of(rel)
        target = os.path.splitext(os.path.basename(rel))[0]
        if cdir and os.path.dirname(rel) == os.path.join(cdir, "tests") and (pkg, target) in repo.selection:
            return None, "pr-ci", (pkg, target)
        return None, ("nightly" if repo.nightly_exists else "local"), None
    return f"unrecognised selector form: {sel!r}", None, None


CONTROL_NAME = re.compile(r"control|red|sabotage|negative", re.I)


def resolve_evidence(repo, ev, runs, claim_paths=()):
    """Sabotage evidence is a test selector named like a negative control, or a
    scripts/tests/ regression script that something invokes; it must run in a lane at
    least as strong as the claim's `runs:`. -> error or None."""
    if "#" in ev or "::" in ev:
        err, lane, _ = resolve(repo, ev, claim_paths=claim_paths)
        if err:
            return err
        name = re.split(r"#|::", ev, maxsplit=1)[1]
        if not CONTROL_NAME.search(name):
            return f"{ev} is not named like a negative control (control/red/sabotage/negative)"
    else:
        rel, args = split_script_spec(ev)
        if rel is None:
            return "selector path escapes the repository"
        if not rel.startswith("scripts/tests/"):
            return f"{ev} is neither a test selector nor a scripts/tests/ regression script"
        script_sel = "script:" + " ".join([rel] + [shlex.quote(a) for a in args])
        err, lane, _ = resolve(repo, script_sel, claim_paths=claim_paths)
        if err:
            return err
        if runs == "pr-ci" and lane != "pr-ci":
            _, pr_reasons = check_workflow_script(
                repo.pr_ci_jobs,
                repo.pr_ci_lane_filters,
                rel,
                args,
                sorted(set([rel] + [p for p in claim_paths if p])),
                check_paths=True,
            )
            extra = f" ({'; '.join(pr_reasons)})" if pr_reasons else ""
            return f"{ev} only runs in the {lane} lane but the claim promises {runs}{extra}"
        if runs == "nightly" and lane not in ("pr-ci", "nightly"):
            _, nightly_reasons = check_workflow_script(
                repo.nightly_jobs,
                repo.nightly_lane_filters,
                rel,
                args,
                sorted(set([rel] + [p for p in claim_paths if p])),
                check_paths=False,
            )
            extra = f" ({'; '.join(nightly_reasons)})" if nightly_reasons else ""
            return f"{ev} only runs in the {lane} lane but the claim promises {runs}{extra}"
    if runs in LANE_RANK and LANE_RANK[lane] < LANE_RANK[runs]:
        return f"{ev} only runs in the {lane} lane but the claim promises {runs}"
    return None


def check_self_guard_job_paths(repo, all_claim_files):
    """If pr-ci.yml runs the security-claims guard in a path-filtered job,
    verify its path filter covers every file the guard inspects (nightly workflow,
    claims.yaml, limits docs, selection.txt, local_gate.sh, and all proof/evidence files),
    and that neither the job nor the guard step disables failure enforcement."""
    guard_scripts = {"scripts/tests/test_security_claims.sh", "scripts/check_security_claims.py"}
    errors = []
    for job in repo.pr_ci_jobs:
        guard_steps = [
            step
            for step in job["steps"]
            if any(inv_rel in guard_scripts for inv_rel, _ in step["invocations"])
        ]
        rejected_guard = [
            (inv_rel, reason)
            for step in job["steps"]
            for inv_rel, _inv_args, reason in step.get("rejected_invocations", ())
            if inv_rel in guard_scripts
        ]
        if not guard_steps:
            for inv_rel, reason in rejected_guard:
                errors.append(
                    f"E3 pr-ci job {job['name']!r} (security-claims guard): invokes {inv_rel} but {reason}"
                )
            continue
        if job["continue_on_error"]:
            raw_coe = job.get("continue_on_error_raw") or "true"
            errors.append(
                f"E3 pr-ci job {job['name']!r} (security-claims guard): uses continue-on-error: {raw_coe}"
            )
            continue
        if job["job_if"]:
            ok, reason = _check_condition_covers(job["job_if"], repo.pr_ci_lane_filters, sorted(all_claim_files))
            if not ok:
                errors.append(f"E3 pr-ci job {job['name']!r} (security-claims guard): {reason}")
                continue
        step_errors = []
        any_valid_step = False
        for step in guard_steps:
            if step["continue_on_error"]:
                raw_coe = step.get("continue_on_error_raw") or "true"
                step_errors.append(f"step uses continue-on-error: {raw_coe}")
                continue
            ok_s, r_s = _check_condition_covers(step["step_if"], repo.pr_ci_lane_filters, sorted(all_claim_files))
            if not ok_s:
                step_errors.append(f"step ({r_s})")
                continue
            any_valid_step = True
            break
        if not any_valid_step and step_errors:
            errors.append(f"E3 pr-ci job {job['name']!r} (security-claims guard): {'; '.join(step_errors)}")
    return errors


# ------------------------------------------------------------------------- checks
def lint(args):
    root = os.path.abspath(args.root)
    p = lambda rel, given: given if given else os.path.join(root, rel)  # noqa: E731
    claims_path = p("docs/security/claims.yaml", args.claims)
    repo = Repo(
        root,
        p("infra/security-pack/selection.txt", args.selection),
        p(".github/workflows/pr-ci.yml", args.pr_ci),
        p("scripts/local_gate.sh", args.local_gate),
        p(".github/workflows/security-nightly.yml", args.nightly),
    )
    errors, cited = [], set()
    try:
        doc = load_yaml(claims_path)
    except Exception as exc:  # noqa: BLE001
        return [f"E0 cannot read {claims_path}: {exc}"], 0, repo

    if not isinstance(doc, dict) or not isinstance(doc.get("claims"), list) or not doc["claims"]:
        return ["E0 claims.yaml needs a non-empty `claims:` list"], 0, repo

    for key in doc:
        if key not in ("version", "claims", "limits"):
            errors.append(f"E0 unknown top-level key {key!r} (a typo would silently drop the section)")
    ids = {l.get("id") for l in (doc.get("limits") or []) if isinstance(l, dict)}
    for need in args.require_limits:
        if need not in ids:
            errors.append(f"E5 required limit {need} is missing from `limits:`")

    seen = set()
    all_claim_files = {
        "scripts/check_security_claims.py",
        "scripts/tests/test_security_claims.sh",
        "docs/security/claims.yaml",
        "infra/security-pack/selection.txt",
        "scripts/local_gate.sh",
        ".github/workflows/pr-ci.yml",
        ".github/workflows/security-nightly.yml",
    }
    for idx, claim in enumerate(doc["claims"]):
        cid = claim.get("id") if isinstance(claim, dict) else None
        where = cid or f"claims[{idx}]"
        if not isinstance(claim, dict) or not cid or not isinstance(cid, str):
            errors.append(f"E0 {where}: every claim needs an id")
            continue
        if cid in seen:
            errors.append(f"E0 {cid}: duplicate id")
        seen.add(cid)
        for field in ("claim", "scope"):
            if not isinstance(claim.get(field), str) or len(claim[field].strip()) < 12:
                errors.append(f"E0 {cid}: `{field}` must be a real sentence")
        prio, runs = claim.get("priority"), claim.get("runs")
        if prio not in PRIORITIES:
            errors.append(f"E0 {cid}: priority must be one of {PRIORITIES}, got {prio!r}")
        if runs not in LANE_RANK:
            errors.append(f"E0 {cid}: runs must be one of {sorted(LANE_RANK)}, got {runs!r}")
        proofs = claim.get("proofs")
        if not isinstance(proofs, list) or not [x for x in proofs if isinstance(x, str) and x.strip()]:
            errors.append(f"E1 {cid}: no proof selector (a claim without a test is not published)")
            proofs = []
        claim_paths = []
        for sel in proofs:
            if isinstance(sel, str) and sel.strip():
                fp = selector_file_path(sel)
                if fp:
                    claim_paths.append(fp)
                    all_claim_files.add(fp)
        for sel in proofs:
            if not isinstance(sel, str):
                errors.append(f"E0 {cid}: proof selectors must be strings")
                continue
            err, lane, pair = resolve(repo, sel.strip(), claim_paths=claim_paths)
            if err:
                errors.append(f"E2 {cid}: {sel}: {err}")
                continue
            if pair:
                cited.add(pair)
            if runs in LANE_RANK and LANE_RANK[lane] < LANE_RANK[runs]:
                extra = ""
                if sel.strip().startswith("script:") and runs in ("pr-ci", "nightly"):
                    rel, exp_args = split_script_spec(sel.strip()[len("script:") :])
                    if rel:
                        if runs == "pr-ci":
                            _, wf_reasons = check_workflow_script(
                                repo.pr_ci_jobs,
                                repo.pr_ci_lane_filters,
                                rel,
                                exp_args,
                                sorted(set([rel] + claim_paths)),
                                check_paths=True,
                            )
                        else:
                            _, wf_reasons = check_workflow_script(
                                repo.nightly_jobs,
                                repo.nightly_lane_filters,
                                rel,
                                exp_args,
                                sorted(set([rel] + claim_paths)),
                                check_paths=False,
                            )
                        if wf_reasons:
                            extra = f" ({'; '.join(wf_reasons)})"
                errors.append(f"E3 {cid}: runs: {runs} but {sel} only runs in the {lane} lane{extra}")
        if prio == "P0":
            sab = claim.get("sabotage")
            how = sab.get("how") if isinstance(sab, dict) else None
            ev = sab.get("evidence") if isinstance(sab, dict) else None
            if not isinstance(how, str) or len(how.strip()) < 12:
                errors.append(f"E4 {cid}: P0 claim has no sabotage.how")
            if not isinstance(ev, str) or not ev.strip():
                errors.append(f"E4 {cid}: P0 claim has no sabotage.evidence")
            else:
                ev_fp = selector_file_path(ev)
                if ev_fp:
                    all_claim_files.add(ev_fp)
                err = resolve_evidence(repo, ev.strip(), runs, claim_paths=claim_paths)
                if err:
                    errors.append(f"E4 {cid}: sabotage evidence: {err}")

    for limit in doc.get("limits") or []:
        lid = limit.get("id") if isinstance(limit, dict) else None
        if not lid or not isinstance(limit.get("text"), str) or not isinstance(limit.get("docs"), list) or not limit["docs"]:
            errors.append(f"E0 limits: every entry needs id, text and docs ({limit!r})")
            continue
        if lid in seen:
            errors.append(f"E0 {lid}: duplicate id")
        seen.add(lid)
        for rel in limit["docs"]:
            all_claim_files.add(rel)
            text = repo.read(rel)
            if text is None:
                errors.append(f"E5 {lid}: document {rel} does not exist")
            else:
                err = limit_marker_problem(text, lid)
                if err:
                    errors.append(f"E5 {lid}: {rel} {err}")
    errors.extend(check_self_guard_job_paths(repo, all_claim_files))
    return errors, len(doc["claims"]), repo, cited


def limit_marker_problem(text, lid):
    """The marker must stand in prose (not a code fence) with a real sentence after it."""
    marker = f"<!-- limit:{lid} -->"
    fenced = False
    lines = text.split("\n")
    for i, line in enumerate(lines):
        if line.lstrip().startswith("```"):
            fenced = not fenced
        if marker in line:
            if fenced:
                return f"has the marker <!-- limit:{lid} --> only inside a code block"
            body = " ".join(lines[i:i + 4]).split(marker, 1)[1]
            body = re.sub(r"<[^>]*>|[*_`>#\-]", "", body.split("\n\n")[0]).strip()
            if len(body) < 30:
                return f"has the marker <!-- limit:{lid} --> without a sentence after it"
            return None
    return f"lacks the marker <!-- limit:{lid} -->"


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--root", default=os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
    for opt in ("claims", "selection", "pr-ci", "local-gate", "nightly"):
        ap.add_argument(f"--{opt}", default=None)
    ap.add_argument("--require-limits", default="LIM-1,LIM-2,LIM-3,LIM-4",
                    help="comma-separated limit ids that must exist (default: the four published ones)")
    args = ap.parse_args()
    args.require_limits = [x for x in args.require_limits.split(",") if x]
    result = lint(args)
    errors, n = result[0], result[1]
    if errors:
        for e in errors:
            print(f"[security-claims] {e}", file=sys.stderr)
        print(f"[security-claims] RED: {len(errors)} finding(s) in {n} claim(s)", file=sys.stderr)
        return 1
    repo, cited = result[2], result[3]
    uncited = sorted(repo.selection - cited)
    for pkg, target in uncited:
        print(f"[security-claims] note: selection.txt entry {pkg}/{target} is cited by no claim")
    print(f"[security-claims] green: {n} claims, every one has a proof that resolves and runs where it says")
    return 0


if __name__ == "__main__":
    sys.exit(main())
