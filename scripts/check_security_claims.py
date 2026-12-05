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


def _split_shell_commands(script_text):
    """Split a shell snippet into simple command strings (respecting quotes and \\ continuations)."""
    # Join backslash-newline line continuations.
    joined = re.sub(r"\\\r?\n", " ", script_text)
    commands = []
    for raw_line in joined.split("\n"):
        stripped = raw_line.lstrip()
        if not stripped or stripped.startswith("#"):
            continue
        # Split on unquoted ; && || |
        buf, quote, i, n = [], None, 0, len(stripped)
        while i < n:
            ch = stripped[i]
            if quote:
                buf.append(ch)
                if ch == "\\" and quote == '"' and i + 1 < n:
                    buf.append(stripped[i + 1])
                    i += 2
                    continue
                if ch == quote:
                    quote = None
                i += 1
                continue
            if ch in ("'", '"'):
                quote = ch
                buf.append(ch)
                i += 1
                continue
            if ch == "#" and (i == 0 or stripped[i - 1] in " \t"):
                break
            if stripped.startswith("&&", i) or stripped.startswith("||", i):
                seg = "".join(buf).strip()
                if seg:
                    commands.append(seg)
                buf = []
                i += 2
                continue
            if ch in (";", "|"):
                seg = "".join(buf).strip()
                if seg:
                    commands.append(seg)
                buf = []
                i += 1
                continue
            buf.append(ch)
            i += 1
        seg = "".join(buf).strip()
        if seg:
            commands.append(seg)
    return commands


def _extract_command_invocation(cmd):
    """Parse one simple shell command into (normalized_script_path, args) or None."""
    try:
        tokens = shlex.split(cmd, comments=True)
    except ValueError:
        return None
    if not tokens:
        return None
    i = 0
    # Strip leading shell keywords like `then`, `do`, `else`, `if`, `!`
    while i < len(tokens) and tokens[i] in ("if", "then", "else", "elif", "do", "!"):
        i += 1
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


def parse_workflow(text):
    """Parse a GitHub Actions workflow without PyYAML.

    Returns (jobs, lane_filters) where:
      jobs: list of {name, job_if, continue_on_error, steps: [{step_if, continue_on_error, invocations}]}
      lane_filters: dict[lane_name, list[regex_str]] extracted from the `changes` job
    """
    lines = text.split("\n")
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
        steps = []
        in_steps = False
        i, n = 0, len(jlines)
        while i < n:
            ln = jlines[i]
            if not in_steps:
                m_if = re.match(r"^    if:\s*(.+)$", ln)
                if m_if:
                    job_if = _strip_yaml_scalar(m_if.group(1))
                elif re.match(r"^    continue-on-error:\s*true\b", ln):
                    job_coe = True
                elif re.match(r"^    steps:\s*(?:#.*)?$", ln):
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
                run_text = None
                si, sn = 0, len(step_lines)
                while si < sn:
                    sl = step_lines[si]
                    ms_if = re.match(r"^        if:\s*(.+)$", sl)
                    if ms_if:
                        step_if = _strip_yaml_scalar(ms_if.group(1))
                        si += 1
                        continue
                    if re.match(r"^        continue-on-error:\s*true\b", sl):
                        step_coe = True
                        si += 1
                        continue
                    ms_run = re.match(r"^        run:\s*(.*)$", sl)
                    if ms_run:
                        rest = ms_run.group(1).strip()
                        if rest in ("|", "|-", "|+", ">", ">-", ">+") or re.match(r"^[|>][+-]?\s*(?:#.*)?$", rest):
                            block = []
                            si += 1
                            block_indent = None
                            while si < sn:
                                bl = step_lines[si]
                                if bl.strip() == "":
                                    block.append("")
                                    si += 1
                                    continue
                                ind = len(bl) - len(bl.lstrip(" "))
                                if ind <= 8:
                                    break
                                if block_indent is None:
                                    block_indent = ind
                                block.append(bl[min(ind, block_indent) :])
                                si += 1
                            run_text = "\n".join(block)
                            continue
                        run_text = _strip_yaml_scalar(rest)
                        si += 1
                        continue
                    si += 1
                if jname == "changes" and run_text:
                    # Extract `lane_hit '<regex>' && <lane>=true` (supporting `\` continuations)
                    joined_run = re.sub(r"\\\r?\n", " ", run_text)
                    for lm in _LANE_HIT_RE.finditer(joined_run):
                        pat = lm.group(1) or lm.group(2)
                        lane = lm.group(3)
                        lane_filters.setdefault(lane, []).append(pat)
                invocations = []
                if jname != "changes" and run_text:
                    for cmd in _split_shell_commands(run_text):
                        inv = _extract_command_invocation(cmd)
                        if inv is not None:
                            invocations.append(inv)
                steps.append(
                    {
                        "step_if": step_if,
                        "continue_on_error": step_coe,
                        "invocations": invocations,
                    }
                )
                continue
            i += 1
        jobs.append(
            {
                "name": jname,
                "job_if": job_if,
                "continue_on_error": job_coe,
                "steps": steps,
            }
        )
    return jobs, lane_filters


def parse_local_gate_invocations(text):
    """Extract (script_rel, args) invocations from local_gate.sh (add_cmd* strings and executable lines).

    Metadata-only sections (path-routing rules in `docs_pr_step_rule`, `auto_classify_path`,
    `auto_classify_script`, multi-line bash array literals like `DOCS_STEP_PATTERNS=( ... )`,
    and `add_note*` prose) are ignored so a path rule can never masquerade as a script execution.
    """
    invocations = []
    add_re = re.compile(r'^\s*add_cmd(?:_once)?\s+"[^"]+"\s+(.*)$')
    skip_fn_re = re.compile(r"^\s*(?:docs_pr_step_rule|auto_classify_path|auto_classify_script)\s*\(\)\s*\{")
    array_start_re = re.compile(r"^\s*(?:local\s+)?[A-Za-z_][A-Za-z0-9_]*=\(\s*(?:#.*)?$")
    in_skip_fn = False
    in_array = False
    for raw_line in re.sub(r"\\\r?\n", " ", text).split("\n"):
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
                for cmd in _split_shell_commands(cmd_str):
                    inv = _extract_command_invocation(cmd)
                    if inv is not None:
                        invocations.append(inv)
            continue
        for cmd in _split_shell_commands(stripped):
            inv = _extract_command_invocation(cmd)
            if inv is not None:
                invocations.append(inv)
    return invocations


def _normalize_expr(expr):
    s = (expr or "").strip()
    if s.startswith("${{") and s.endswith("}}"):
        s = s[3:-2].strip()
    return s


def _check_condition_covers(cond, lane_filters, required_paths):
    """Verify a job/step `if:` condition covers every path in required_paths.

    Returns (ok, reason_or_None).
    """
    norm = _normalize_expr(cond)
    if not norm or norm in ("always()", "true", "success()"):
        return True, None
    if norm == "false":
        return False, "condition is `if: false`"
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
    """Check whether a workflow invokes `rel` with exact `expected_args` and path coverage.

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
                    soft_failures.append(f"job {jname!r} uses continue-on-error: true")
                    continue
                if inv_args != expected_args:
                    arg_mismatches.append(
                        f"job {jname!r} invokes {rel} with args {inv_args!r}, expected {expected_args!r}"
                    )
                    continue
                if check_paths:
                    ok_job, r_job = _check_condition_covers(job["job_if"], lane_filters, required_paths)
                    if not ok_job:
                        path_failures.append(f"job {jname!r} ({r_job})")
                        continue
                    ok_step, r_step = _check_condition_covers(step["step_if"], lane_filters, required_paths)
                    if not ok_step:
                        path_failures.append(f"job {jname!r} step ({r_step})")
                        continue
                return True, []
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
    if runs in LANE_RANK and LANE_RANK[lane] < LANE_RANK[runs]:
        return f"{ev} only runs in the {lane} lane but the claim promises {runs}"
    return None


def check_self_guard_job_paths(repo, all_claim_files):
    """If pr-ci.yml runs the security-claims guard in a path-filtered job,
    verify its path filter covers every file the guard inspects (nightly workflow,
    claims.yaml, limits docs, selection.txt, local_gate.sh, and all proof/evidence files)."""
    guard_scripts = {"scripts/tests/test_security_claims.sh", "scripts/check_security_claims.py"}
    errors = []
    for job in repo.pr_ci_jobs:
        invokes_guard = any(
            inv_rel in guard_scripts
            for step in job["steps"]
            for inv_rel, _ in step["invocations"]
        )
        if not invokes_guard:
            continue
        if not job["job_if"]:
            continue
        ok, reason = _check_condition_covers(job["job_if"], repo.pr_ci_lane_filters, sorted(all_claim_files))
        if not ok:
            errors.append(f"E3 pr-ci job {job['name']!r} (security-claims guard): {reason}")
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
                if sel.strip().startswith("script:") and runs == "pr-ci":
                    rel, exp_args = split_script_spec(sel.strip()[len("script:") :])
                    if rel:
                        _, pr_reasons = check_workflow_script(
                            repo.pr_ci_jobs,
                            repo.pr_ci_lane_filters,
                            rel,
                            exp_args,
                            sorted(set([rel] + claim_paths)),
                            check_paths=True,
                        )
                        if pr_reasons:
                            extra = f" ({'; '.join(pr_reasons)})"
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
