#!/usr/bin/env bash
# Proofs for scripts/check_ort_own_image.sh (#6012). No external network: a stub registry on a
# loopback port serves one digest; RED cases are the registry no longer having it, and a tag pin.
set -euo pipefail

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH='' cd -- "$SCRIPT_DIR/../.." && pwd)"
CHECK="$REPO_ROOT/scripts/check_ort_own_image.sh"
SANDBOX="$(mktemp -d "${TMPDIR:-/tmp}/momo-ort-own-image-test.XXXXXX")"
STUB_PID=""
cleanup() {
  [ -z "$STUB_PID" ] || kill "$STUB_PID" 2>/dev/null || true
  rm -r "$SANDBOX"
}
trap cleanup EXIT INT TERM

CASES=0
fail() { echo "[ort-own-image-test] FAIL: $*" >&2; exit 1; }
pass() { CASES=$((CASES + 1)); echo "[ort-own-image-test] ok: $*"; }

GOOD="sha256:$(printf 'a%.0s' $(seq 64))"
GONE="sha256:$(printf 'b%.0s' $(seq 64))"

cat >"$SANDBOX/stub.py" <<'PY'
import http.server, json, sys
SERVED = sys.argv[1]
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def _go(self, body):
        if self.path.startswith("/token?"):
            data = json.dumps({"token": "t"}).encode()
            self.send_response(200); self.send_header("Content-Length", str(len(data))); self.end_headers()
            if body: self.wfile.write(data)
        elif self.path.endswith("/manifests/" + SERVED) and self.headers.get("Authorization") == "Bearer t":
            self.send_response(200); self.send_header("Content-Length", "0"); self.end_headers()
        else:
            self.send_response(404); self.send_header("Content-Length", "0"); self.end_headers()
    def do_GET(self): self._go(True)
    def do_HEAD(self): self._go(False)
s = http.server.HTTPServer(("127.0.0.1", 0), H)
print(s.server_address[1], flush=True)
s.serve_forever()
PY
python3 -I "$SANDBOX/stub.py" "$GOOD" >"$SANDBOX/port" &
STUB_PID=$!
for _ in $(seq 50); do [ -s "$SANDBOX/port" ] && break; sleep 0.1; done
PORT="$(cat "$SANDBOX/port")"
[ -n "$PORT" ] || fail "stub registry did not start"
REG="http://127.0.0.1:$PORT"

df_with() { printf 'ARG ORT_OWN_IMAGE=%s\n' "$1" >"$SANDBOX/Dockerfile"; echo "$SANDBOX/Dockerfile"; }

# 1. the pinned digest is served -> exit 0
bash "$CHECK" --dockerfile "$(df_with "ghcr.io/example/oort@$GOOD")" --registry "$REG" >/dev/null \
  || fail "a readable digest must pass"
pass "digest readable on the registry -> 0"

# 2. RED: the registry no longer has the pinned digest (deleted) -> nonzero
if bash "$CHECK" --dockerfile "$(df_with "ghcr.io/example/oort@$GONE")" --registry "$REG" >/dev/null 2>&1; then
  fail "a deleted digest must fail"
fi
pass "digest gone from the registry -> nonzero"

# 3. RED: pinned by tag instead of digest -> nonzero before any network call
if bash "$CHECK" --dockerfile "$(df_with "ghcr.io/example/oort:v0.1.46")" --registry "$REG" >/dev/null 2>&1; then
  fail "a tag pin must fail"
fi
pass "tag pin -> nonzero"

# 4. the real Dockerfile's pin parses as a digest, and the build default stays a declared source
ref="$(bash "$CHECK" --parse-only)"
printf '%s\n' "$ref" | grep -Eq '@sha256:[0-9a-f]{64}$' || fail "real Dockerfile pin is not a digest: $ref"
grep -Eq '^ARG ORT_SOURCE=(own-image|upstream)$' "$REPO_ROOT/server-rust/Dockerfile" \
  || fail "Dockerfile must declare ORT_SOURCE with a default of own-image or upstream"
pass "real Dockerfile: digest pin + ORT_SOURCE default declared"

# 5. Static contract (#6107): allowlist-only verifier for `ort-payload`.
# Every non-RUN instruction in `ort-payload` must be an allowlisted `ARG` (with the 4 sha256 ARGs
# pinned to 64 hex chars), and `ort-payload` must contain exactly one `RUN` whose folded statements
# (split strictly on top-level `;` / newline, keeping `case ... esac` intact) ALL match one of the
# anchored allowlist regexes derived from `server-rust/Dockerfile`. Any unknown statement, operator
# (`&&`, `||`, `&`, `!`, extra `|`, subshells, braces, loops, functions, `eval`/`trap`/`exec`/
# `alias`, `PATH=`/`export PATH`, command-position `$`, backticks, hash reassignments) fails RED
# with the exact offending statement and reason.
cat >"$SANDBOX/check_ort_verify_order.py" <<'PY'
import re
import sys
from pathlib import Path

REQUIRED_HASH_ARGS = (
    "ORT_LIB_SHA256_X64",
    "ORT_LIB_SHA256_AARCH64",
    "ORT_LICENSE_SHA256",
    "ORT_NOTICES_SHA256",
)
REQUIRED_RUNTIME_COPIES = ("/out/lib/", "/out/licenses/")

OUT_PATH_RE = re.compile(r"(^|[\s\"'=:,>.])/out(/|[\s;\"',)]|$)")
RAW_OUT_PATH_RE = re.compile(r"(^|[\s\"'=:,>.])/?out(/|[\s;\"',)]|$)")

# Allowlisted non-RUN instructions inside `ort-payload` (server-rust/Dockerfile:174-181).
ARG_INHERIT_RE = re.compile(r"^(?i:ARG)[ \t]+(ORT_SOURCE|ORT_OWN_IMAGE)$")
ARG_SHA256_RE = re.compile(
    r"^(?i:ARG)[ \t]+(ORT_LIB_SHA256_X64|ORT_LIB_SHA256_AARCH64|ORT_LICENSE_SHA256|ORT_NOTICES_SHA256)=[0-9a-f]{64}$"
)

# Allowlisted statement patterns for `ort-payload` RUN (server-rust/Dockerfile:182-198).
# Each pattern is anchored (^...$), pins exact variable names/paths, and forbids `&&`, `||`,
# `&`, `!`, redirections (other than `>&2` inside the arch `*)` arm), extra pipes, and expansions.
_SET_OPT = r"(?:-[eux]+|-o[ \t]+(?:errexit|nounset|xtrace))"
_SET_E_OPT = r"(?:-[eux]*e[eux]*|-o[ \t]+errexit)"
_SHA256SUM_EXTRA_FLAG = r"(?:--strict|--status|-w|--warn)"
_SHA256SUM_CHECK = (
    r"sha256sum"
    rf"(?:[ \t]+{_SHA256SUM_EXTRA_FLAG})*"
    r"[ \t]+(?:-c|--check)"
    rf"(?:[ \t]+{_SHA256SUM_EXTRA_FLAG})*"
    r"(?:[ \t]+-)?"
)

ALLOWLIST_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    # Dockerfile:182 — enable errexit (exact once, must be statement #0)
    (
        "set_errexit",
        re.compile(rf"^set(?:[ \t]+{_SET_OPT})*[ \t]+{_SET_E_OPT}(?:[ \t]+{_SET_OPT})*$"),
    ),
    # Dockerfile:183-187 — select pinned arch hash from ARG only (exact once, before verify_lib)
    (
        "arch_case",
        re.compile(
            r'^case[ \t]+"\$\(uname[ \t]+-m\)"[ \t]+in[ \t\n]+'
            r'x86_64\)[ \t]+lib_sha="\$\{ORT_LIB_SHA256_X64\}"[ \t]*;;[ \t\n]+'
            r'aarch64\)[ \t]+lib_sha="\$\{ORT_LIB_SHA256_AARCH64\}"[ \t]*;;[ \t\n]+'
            r'\*\)[ \t]+echo[ \t]+"no pinned ONNX Runtime for \$\(uname[ \t]+-m\)"[ \t]+>&2[ \t]*;[ \t]*exit[ \t]+1[ \t]*;;[ \t\n]+'
            r"esac$"
        ),
    ),
    # Dockerfile:188 — verify libonnxruntime.so against lib_sha
    (
        "verify_lib",
        re.compile(
            rf'^echo[ \t]+"\$\{{lib_sha\}}  /raw/lib/libonnxruntime\.so"[ \t]*\|[ \t]*{_SHA256SUM_CHECK}$'
        ),
    ),
    # Dockerfile:189 — verify LICENSE against ORT_LICENSE_SHA256
    (
        "verify_license",
        re.compile(
            rf'^echo[ \t]+"\$\{{ORT_LICENSE_SHA256\}}  /raw/licenses/LICENSE"[ \t]*\|[ \t]*{_SHA256SUM_CHECK}$'
        ),
    ),
    # Dockerfile:190 — verify ThirdPartyNotices.txt against ORT_NOTICES_SHA256
    (
        "verify_notices",
        re.compile(
            rf'^echo[ \t]+"\$\{{ORT_NOTICES_SHA256\}}  /raw/licenses/ThirdPartyNotices\.txt"[ \t]*\|[ \t]*{_SHA256SUM_CHECK}$'
        ),
    ),
    # Dockerfile:191 — export verified libonnxruntime.so to /out/
    (
        "export_lib",
        re.compile(
            r"^install[ \t]+-Dm755[ \t]+/raw/lib/libonnxruntime\.so[ \t]+/out/lib/libonnxruntime\.so$"
        ),
    ),
    # Dockerfile:192 — export verified LICENSE to /out/
    (
        "export_license",
        re.compile(
            r"^install[ \t]+-Dm644[ \t]+/raw/licenses/LICENSE[ \t]+/out/licenses/LICENSE$"
        ),
    ),
    # Dockerfile:193 — export verified ThirdPartyNotices.txt to /out/
    (
        "export_notices",
        re.compile(
            r"^install[ \t]+-Dm644[ \t]+/raw/licenses/ThirdPartyNotices\.txt[ \t]+/out/licenses/ThirdPartyNotices\.txt$"
        ),
    ),
    # Dockerfile:194-197 — log chosen ORT source
    (
        "log_source_case",
        re.compile(
            r'^case[ \t]+"\$\{ORT_SOURCE\}"[ \t]+in[ \t\n]+'
            r'upstream\)[ \t]+echo[ \t]+"ort-payload: source=upstream"[ \t]*;;[ \t\n]+'
            r'\*\)[ \t]+echo[ \t]+"ort-payload: source=\$\{ORT_SOURCE\}@\$\{ORT_OWN_IMAGE##\*@\}"[ \t]*;;[ \t\n]+'
            r"esac$"
        ),
    ),
    # Dockerfile:198 — list verified /out contents
    (
        "list_out",
        re.compile(r"^ls[ \t]+-lR[ \t]+/out$"),
    ),
)

VERIFY_RULES = ("verify_lib", "verify_license", "verify_notices")
EXPORT_RULES = ("export_lib", "export_license", "export_notices")

# Allowlisted instructions for the raw stages inherited via `FROM ort-raw-${ORT_SOURCE}`
# (`server-rust/Dockerfile:144-171`). Disallows `SHELL`, `ONBUILD`, `ENV`, and any
# unregistered directive; raw-stage `RUN` bodies additionally reject `/out` paths
# (literal, quote-split, or expansion-assembled) and unauthorized `sha256sum` usage.
RAW_OWN_ARG_RE = re.compile(r"^(?i:ARG)[ \t]+ORT_OWN_IMAGE$")
RAW_OWN_COPY_RE = re.compile(
    r"^(?i:COPY)[ \t]+"
    r"(?:--(?:chown|chmod|link)=\S+[ \t]+)*"
    r"--from=ort-own-image[ \t]+"
    r"(?:--(?:chown|chmod|link)=\S+[ \t]+)*"
    r"\S+[ \t]+(?!/raw/.*\.\.)/raw/\S*$"
)
RAW_UPSTREAM_ARG_RE = re.compile(
    r"^(?i:ARG)[ \t]+(?:ORT_VERSION=[0-9A-Za-z._-]+|ORT_SHA256_(?:X64|AARCH64)=[0-9a-f]{64})$"
)
RAW_UPSTREAM_WORKDIR_RE = re.compile(r"^(?i:WORKDIR)[ \t]+/ort$")
RAW_UPSTREAM_TGZ_VERIFY_RE = re.compile(
    rf'echo[ \t]+"\$\{{sha\}}  ort\.tgz"[ \t]*\|[ \t]*{_SHA256SUM_CHECK}'
)
RAW_UPSTREAM_ALLOWED_EXPANSION_PATH_RE = re.compile(
    r"^lib/libonnxruntime\.so\.\$\{ORT_VERSION\}$"
)
RAW_OUT_EXPANSION_SUFFIX_RE = re.compile(
    r"(?:\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*|\$\([^)]+\)|`[^`]+`)(?:out|ut|t)(?:[\"'/]|$)"
)


class ParseError(Exception):
    pass


def parse_logical_lines(text: str) -> list[str]:
    """Fold Dockerfile line continuations the same way BuildKit/Docker does:
    join without injecting a space at `\\`, preserving leading whitespace on
    continuation lines and skipping blank/comment lines."""
    lines: list[str] = []
    buf = ""
    for raw in text.splitlines():
        stripped = raw.strip()
        if not stripped or stripped.startswith("#"):
            continue
        rtrimmed = raw.rstrip(" \t")
        if rtrimmed.endswith("\\"):
            piece = rtrimmed[:-1]
            if not buf:
                piece = piece.lstrip(" \t")
            buf += piece
        else:
            piece = raw if buf else raw.lstrip(" \t")
            buf += piece
            lines.append(buf.strip())
            buf = ""
    if buf.strip():
        lines.append(buf.strip())
    return lines


def parse_stages(logical_lines: list[str]) -> list[tuple[str, str, list[str]]]:
    stages: list[tuple[str, str, list[str]]] = []
    cur_name = "<preamble>"
    cur_from = ""
    cur_body: list[str] = []
    for line in logical_lines:
        m = re.match(
            r"^FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?\s*$",
            line,
            re.IGNORECASE,
        )
        if m:
            if stages or cur_body:
                stages.append((cur_name, cur_from, cur_body))
            cur_from = m.group(1)
            cur_name = m.group(2) or f"<unnamed-{len(stages)}>"
            cur_body = []
        else:
            cur_body.append(line)
    if cur_from or cur_body:
        stages.append((cur_name, cur_from, cur_body))
    return stages


def split_statements(body: str) -> list[str]:
    """Split a folded RUN body strictly on top-level ';' and '\\n'.

    Preserves single/double-quoted text and `case ... esac` blocks intact.
    Rejects unclosed quotes, dangling backslashes, unbalanced `case`/`esac`,
    stray `;;` outside `case`, and empty statements before `;`.
    """
    stmts: list[str] = []
    buf: list[str] = []
    i = 0
    n = len(body)
    in_single = False
    in_double = False
    case_depth = 0

    def boundary_before(pos: int) -> bool:
        return pos == 0 or body[pos - 1] in " \t\r\n;"

    def boundary_after(pos: int) -> bool:
        return pos >= n or body[pos] in " \t\r\n;"

    while i < n:
        ch = body[i]

        if in_single:
            buf.append(ch)
            if ch == "'":
                in_single = False
            i += 1
            continue

        if in_double:
            if ch == "\\":
                if i + 1 >= n:
                    raise ParseError("dangling backslash inside double quote")
                buf.append(body[i : i + 2])
                i += 2
                continue
            buf.append(ch)
            if ch == '"':
                in_double = False
            i += 1
            continue

        if ch == "\\":
            if i + 1 >= n:
                raise ParseError("dangling backslash in RUN body")
            buf.append(body[i : i + 2])
            i += 2
            continue

        if ch == "'":
            in_single = True
            buf.append(ch)
            i += 1
            continue

        if ch == '"':
            in_double = True
            buf.append(ch)
            i += 1
            continue

        if body.startswith("case", i) and boundary_before(i) and boundary_after(i + 4):
            case_depth += 1
            buf.append("case")
            i += 4
            continue

        if body.startswith("esac", i) and boundary_before(i) and boundary_after(i + 4):
            if case_depth == 0:
                raise ParseError("unexpected 'esac' outside case block")
            case_depth -= 1
            buf.append("esac")
            i += 4
            continue

        if case_depth == 0 and ch in (";", "\n"):
            if ch == ";" and i + 1 < n and body[i + 1] == ";":
                raise ParseError("unexpected ';;' outside case block")
            stmt = "".join(buf).strip()
            buf = []
            if ch == ";" and not stmt:
                raise ParseError("empty statement before ';'")
            if stmt:
                stmts.append(stmt)
            i += 1
            continue

        buf.append(ch)
        i += 1

    if in_single:
        raise ParseError("unclosed single quote")
    if in_double:
        raise ParseError("unclosed double quote")
    if case_depth != 0:
        raise ParseError(f"unclosed 'case' block (depth={case_depth})")

    tail = "".join(buf).strip()
    if tail:
        stmts.append(tail)
    return stmts


def match_allowlisted_statement(stmt: str) -> str | None:
    """Return the matched allowlist rule name, or None if `stmt` is not allowlisted."""
    for rule_name, pattern in ALLOWLIST_PATTERNS:
        if pattern.match(stmt):
            return rule_name
    return None


def _diagnose_unmatched_statement(stmt: str) -> str:
    """Human-readable hint for why an already-rejected statement did not match the allowlist."""
    if "&&" in stmt:
        return "contains disallowed '&&' list operator (only ';' / newline allowed)"
    if "||" in stmt:
        return "contains disallowed '||' operator"
    if "`" in stmt:
        return "contains disallowed backtick expansion"
    if re.search(r"(?:^|[ \t])(?:export[ \t]+)?PATH=", stmt):
        return "modifies PATH"
    if re.match(r"^[A-Za-z_][A-Za-z0-9_]*[ \t]*\(\)", stmt) or re.match(
        r"^function[ \t]+", stmt
    ):
        return "defines a shell function"
    if re.match(r"^![ \t]*", stmt):
        return "uses disallowed '!' negation"
    if stmt[:1] in ("(", "{", ")", "}"):
        return "uses disallowed subshell or grouping construct"
    if re.match(
        r"^(?:if|while|for|until|eval|trap|exec|alias)\b",
        stmt,
    ):
        return "uses disallowed shell keyword/builtin"
    if re.match(r"^[A-Za-z_][A-Za-z0-9_]*=", stmt):
        return "disallowed variable assignment outside arch case"
    if re.match(r"^[^ \t]*\$", stmt):
        return "uses variable/command expansion in command position"
    if re.match(r"^set\b", stmt):
        return "disallowed 'set' form (only single leading errexit-enabling 'set' is allowed)"
    if re.search(r"(?<!>)&(?!2\b)", stmt):
        return "contains disallowed '&' operator"
    if "|" in stmt:
        return "disallowed pipeline (only the 3 exact 'echo ... | sha256sum -c' checks are allowed)"
    return "does not match any allowlisted ort-payload RUN statement form"


def _shell_words(text: str) -> list[str]:
    """Split a raw-stage shell snippet into coarse words, preserving quotes and $(...)/`...`."""
    words: list[str] = []
    buf: list[str] = []
    i = 0
    n = len(text)
    in_single = False
    in_double = False
    in_backtick = False
    subst_depth = 0
    while i < n:
        ch = text[i]
        if in_single:
            buf.append(ch)
            if ch == "'":
                in_single = False
            i += 1
            continue
        if ch == "\\" and i + 1 < n:
            buf.append(text[i : i + 2])
            i += 2
            continue
        if in_double:
            buf.append(ch)
            if ch == '"':
                in_double = False
            i += 1
            continue
        if in_backtick:
            buf.append(ch)
            if ch == "`":
                in_backtick = False
            i += 1
            continue
        if ch == "'":
            in_single = True
            buf.append(ch)
            i += 1
            continue
        if ch == '"':
            in_double = True
            buf.append(ch)
            i += 1
            continue
        if ch == "`":
            in_backtick = True
            buf.append(ch)
            i += 1
            continue
        if ch == "$" and i + 1 < n and text[i + 1] == "(":
            subst_depth += 1
            buf.append("$(")
            i += 2
            continue
        if subst_depth > 0:
            buf.append(ch)
            if ch == "(":
                subst_depth += 1
            elif ch == ")":
                subst_depth -= 1
            i += 1
            continue
        if ch in " \t\r\n;|&":
            if buf:
                words.append("".join(buf))
                buf = []
            i += 1
            continue
        buf.append(ch)
        i += 1
    if buf:
        words.append("".join(buf))
    return words


def _strip_shell_quotes(text: str) -> str:
    """Remove shell quotes and backslash escapes to catch split literals like sha256""sum or /o""ut."""
    out: list[str] = []
    i = 0
    n = len(text)
    in_single = False
    while i < n:
        ch = text[i]
        if in_single:
            if ch == "'":
                in_single = False
            else:
                out.append(ch)
            i += 1
            continue
        if ch == "'":
            in_single = True
            i += 1
            continue
        if ch == '"':
            i += 1
            continue
        if ch == "\\" and i + 1 < n:
            out.append(text[i + 1])
            i += 2
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def _check_raw_run(stage_name: str, run_body: str, errors: list[str]) -> None:
    if RAW_OUT_PATH_RE.search(run_body) or RAW_OUT_PATH_RE.search(
        _strip_shell_quotes(run_body)
    ):
        errors.append(f"{stage_name} RUN must not write or reference /out: {run_body!r}")

    sha_scan_body = run_body
    if stage_name == "ort-raw-upstream":
        sha_scan_body = RAW_UPSTREAM_TGZ_VERIFY_RE.sub("", sha_scan_body, count=1)
    if re.search(r"\bsha256sum\b", sha_scan_body) or re.search(
        r"\bsha256sum\b", _strip_shell_quotes(sha_scan_body)
    ):
        errors.append(
            f"{stage_name} RUN must not reference or tamper with sha256sum: {run_body!r}"
        )

    for word in _shell_words(run_body):
        unquoted = word.strip("\"'")
        if unquoted.startswith("https://"):
            continue
        if stage_name == "ort-raw-upstream" and RAW_UPSTREAM_ALLOWED_EXPANSION_PATH_RE.match(
            unquoted
        ):
            continue
        if "$" not in word and "`" not in word:
            continue
        if RAW_OUT_EXPANSION_SUFFIX_RE.search(word) or RAW_OUT_EXPANSION_SUFFIX_RE.search(
            _strip_shell_quotes(word)
        ):
            errors.append(
                f"{stage_name} RUN must not assemble /out path via expansion: {word!r}"
            )
            break
        if "/" in unquoted:
            errors.append(
                f"{stage_name} RUN must not use expansion in path argument: {word!r}"
            )
            break


def check_raw_stage(
    stage_name: str, src: str, body: list[str], errors: list[str]
) -> None:
    if src != "${RUNTIME_IMAGE}":
        errors.append(
            f"{stage_name} must start FROM ${{RUNTIME_IMAGE}}, got FROM {src}"
        )
    for line in body:
        if re.match(r"^RUN[ \t]+", line, re.IGNORECASE):
            run_body = re.sub(r"^RUN[ \t]+", "", line, flags=re.IGNORECASE)
            _check_raw_run(stage_name, run_body, errors)
            continue
        if stage_name == "ort-raw-own-image":
            if RAW_OWN_ARG_RE.match(line) or RAW_OWN_COPY_RE.match(line):
                continue
        elif stage_name == "ort-raw-upstream":
            if RAW_UPSTREAM_ARG_RE.match(line) or RAW_UPSTREAM_WORKDIR_RE.match(line):
                continue
        m_kw = re.match(r"^([A-Za-z]+)", line)
        kw = m_kw.group(1).upper() if m_kw else "<unknown>"
        if kw in ("SHELL", "ONBUILD", "ENV"):
            errors.append(
                f"{stage_name} instruction rejected (disallowed {kw} instruction; not in raw-stage allowlist): {line!r}"
            )
        elif OUT_PATH_RE.search(line):
            errors.append(f"{stage_name} must not write or reference /out: {line!r}")
        else:
            errors.append(
                f"{stage_name} instruction rejected (not in raw-stage allowlist): {line!r}"
            )


def check_dockerfile(path: Path) -> list[str]:
    errors: list[str] = []
    stages = parse_stages(parse_logical_lines(path.read_text(encoding="utf-8")))
    by_name: dict[str, tuple[str, list[str]]] = {}
    for name, src, body in stages:
        if name in by_name:
            errors.append(f"duplicate stage name: {name}")
        by_name[name] = (src, body)

    for required_stage in ("ort-raw-own-image", "ort-raw-upstream", "ort-payload"):
        if required_stage not in by_name:
            errors.append(f"missing required stage: {required_stage}")
    if errors:
        return errors

    payload_from, payload_body = by_name["ort-payload"]
    if payload_from != "ort-raw-${ORT_SOURCE}":
        errors.append(
            f"ort-payload must start FROM ort-raw-${{ORT_SOURCE}}, got FROM {payload_from}"
        )

    # Raw stages inherited via `FROM ort-raw-${ORT_SOURCE}`: allowlisted instructions only
    # (forbids SHELL, ONBUILD, ENV, unregistered directives, /out references, and sha256sum tampering).
    for raw_stage in ("ort-raw-own-image", "ort-raw-upstream"):
        raw_from, raw_body = by_name[raw_stage]
        check_raw_stage(raw_stage, raw_from, raw_body, errors)

    # Inspect ort-payload: only allowlisted ARG declarations and exactly one allowlisted RUN.
    seen_hash_args: dict[str, int] = {}
    run_bodies: list[str] = []
    for line in payload_body:
        if re.match(r"^RUN[ \t]+", line, re.IGNORECASE):
            run_bodies.append(re.sub(r"^RUN[ \t]+", "", line, flags=re.IGNORECASE))
            continue
        if ARG_INHERIT_RE.match(line):
            continue
        m_hash = ARG_SHA256_RE.match(line)
        if m_hash:
            arg_name = m_hash.group(1)
            seen_hash_args[arg_name] = seen_hash_args.get(arg_name, 0) + 1
            continue
        errors.append(f"ort-payload non-RUN instruction rejected (not in allowlist): {line!r}")

    for arg_name in REQUIRED_HASH_ARGS:
        count = seen_hash_args.get(arg_name, 0)
        if count != 1:
            errors.append(
                f"ort-payload must declare pinned 64-hex ARG {arg_name} exactly once (found {count})"
            )

    if len(run_bodies) != 1:
        errors.append(
            f"ort-payload must contain exactly 1 RUN instruction, found {len(run_bodies)}"
        )
    else:
        try:
            stmts = split_statements(run_bodies[0])
        except ParseError as exc:
            errors.append(f"ort-payload RUN failed closed-world statement split: {exc}")
            stmts = []

        if not stmts and not errors:
            errors.append("ort-payload RUN has no statements")

        positions: dict[str, list[int]] = {}
        out_indices: list[int] = []

        for idx, stmt in enumerate(stmts):
            rule = match_allowlisted_statement(stmt)
            if rule is None:
                reason = _diagnose_unmatched_statement(stmt)
                errors.append(f"ort-payload RUN statement #{idx} rejected ({reason}): {stmt!r}")
                continue
            positions.setdefault(rule, []).append(idx)
            if OUT_PATH_RE.search(stmt):
                out_indices.append(idx)

        # Multiplicity & ordering invariants over matched allowlist statements.
        set_pos = positions.get("set_errexit", [])
        if set_pos != [0]:
            errors.append(
                f"ort-payload RUN must have 'set_errexit' exactly once at statement #0 (found at {set_pos})"
            )

        arch_pos = positions.get("arch_case", [])
        if len(arch_pos) != 1:
            errors.append(
                f"ort-payload RUN must have 'arch_case' exactly once (found {len(arch_pos)})"
            )

        for vrule in VERIFY_RULES:
            vpos = positions.get(vrule, [])
            if len(vpos) != 1:
                errors.append(
                    f"ort-payload RUN must have '{vrule}' exactly once (found {len(vpos)})"
                )

        for erule in EXPORT_RULES:
            epos = positions.get(erule, [])
            if len(epos) != 1:
                errors.append(
                    f"ort-payload RUN must have '{erule}' exactly once (found {len(epos)})"
                )

        for opt_rule in ("log_source_case", "list_out"):
            opos = positions.get(opt_rule, [])
            if len(opos) > 1:
                errors.append(
                    f"ort-payload RUN may have '{opt_rule}' at most once (found {len(opos)})"
                )

        if len(arch_pos) == 1 and len(positions.get("verify_lib", [])) == 1:
            if arch_pos[0] >= positions["verify_lib"][0]:
                errors.append(
                    "ort-payload RUN must assign lib_sha in 'arch_case' before 'verify_lib'"
                )

        if all(len(positions.get(r, [])) == 1 for r in VERIFY_RULES):
            last_verify_idx = max(positions[r][0] for r in VERIFY_RULES)
            if set_pos and set_pos[0] >= min(positions[r][0] for r in VERIFY_RULES):
                errors.append(
                    "ort-payload RUN must enable 'set -e' before all three sha256sum -c checks"
                )
            for erule in EXPORT_RULES:
                epos = positions.get(erule, [])
                if len(epos) == 1 and epos[0] <= last_verify_idx:
                    errors.append(
                        f"ort-payload RUN runs '{erule}' before all three sha256sum -c checks complete"
                    )
            if not out_indices:
                errors.append("ort-payload RUN verifies hashes but never exports to /out")
            elif min(out_indices) <= last_verify_idx:
                errors.append(
                    "ort-payload RUN touches /out before all three sha256sum -c checks complete"
                )

    # Downstream COPY --from checks: never copy from raw stages or /raw/ inside ort-payload.
    runtime_copied_paths: set[str] = set()
    for stage_name, _src, body in stages:
        for line in body:
            m = re.match(r"^COPY\s+(.*)$", line, re.IGNORECASE)
            if not m:
                continue
            rest = m.group(1)
            fm = re.search(r"--from=(\S+)", rest)
            if not fm:
                continue
            from_stage = fm.group(1)
            tokens = [t for t in rest.split() if not t.startswith("--")]
            if len(tokens) < 2:
                continue
            src_paths, dst_path = tokens[:-1], tokens[-1]
            if from_stage == "ort-own-image":
                if stage_name != "ort-raw-own-image" or not dst_path.startswith("/raw/"):
                    errors.append(
                        f"stage {stage_name} copies directly from ort-own-image outside /raw/: {line}"
                    )
            elif from_stage in ("ort-raw-own-image", "ort-raw-upstream"):
                errors.append(
                    f"stage {stage_name} copies directly from unverified stage {from_stage}: {line}"
                )
            elif from_stage == "ort-payload":
                for sp in src_paths:
                    if not sp.startswith("/out/"):
                        errors.append(
                            f"stage {stage_name} copies unverified path '{sp}' from ort-payload: {line}"
                        )
                    runtime_copied_paths.add(sp)

    for req_cp in REQUIRED_RUNTIME_COPIES:
        if req_cp not in runtime_copied_paths:
            errors.append(f"missing downstream COPY --from=ort-payload {req_cp}")

    return errors


errs = check_dockerfile(Path(sys.argv[1]))
if errs:
    for e in errs:
        print(f"[ort-verify-order] {e}", file=sys.stderr)
    sys.exit(1)
PY

assert_verify_before_export() {
  python3 -I "$SANDBOX/check_ort_verify_order.py" "$1"
}

assert_red() {
  local df="$1"
  local label="$2"
  local expected_re="$3"
  local err_file="$SANDBOX/last.stderr"
  if assert_verify_before_export "$df" 2>"$err_file"; then
    fail "sabotage ($label) passed — check is not load-bearing"
  fi
  if ! grep -Eq "$expected_re" "$err_file"; then
    echo "[ort-own-image-test] unexpected stderr for sabotage ($label):" >&2
    cat "$err_file" >&2
    fail "sabotage ($label) failed for unexpected reason (expected /$expected_re/)"
  fi
  pass "sabotage ($label) -> RED"
}

REAL_DF="$REPO_ROOT/server-rust/Dockerfile"
assert_verify_before_export "$REAL_DF" \
  || fail "real Dockerfile violated ort-payload verify-before-export contract"
pass "real Dockerfile: ort-payload verifies all 3 sha256 under set -e before exporting /out"

# Padded copy must still pass (proves content-based check, not hardcoded line numbers).
{ printf '# pad\n# pad\n# pad\n'; cat "$REAL_DF"; } >"$SANDBOX/Dockerfile.padded"
assert_verify_before_export "$SANDBOX/Dockerfile.padded" \
  || fail "padded Dockerfile copy must still pass verify-before-export"
pass "padded Dockerfile copy -> GREEN (no line-number pinning)"

# Benign formatting copy (spaces, tabs, extra line continuations ONLY — no && join) must pass.
python3 -I - "$REAL_DF" "$SANDBOX/Dockerfile.reformatted" <<'PY'
import sys
from pathlib import Path
src = Path(sys.argv[1]).read_text(encoding="utf-8")
old_block = (
    '    echo "${lib_sha}  /raw/lib/libonnxruntime.so" | sha256sum -c; \\\n'
    '    echo "${ORT_LICENSE_SHA256}  /raw/licenses/LICENSE" | sha256sum -c; \\\n'
    '    echo "${ORT_NOTICES_SHA256}  /raw/licenses/ThirdPartyNotices.txt" | sha256sum -c; \\'
)
new_block = (
    '\techo\t"${lib_sha}  /raw/lib/libonnxruntime.so" \\\n'
    '\t\t|\tsha256sum \\\n'
    '\t\t-c\t; \\\n'
    '    echo   "${ORT_LICENSE_SHA256}  /raw/licenses/LICENSE"   |   sha256sum   -c ; \\\n'
    '    echo "${ORT_NOTICES_SHA256}  /raw/licenses/ThirdPartyNotices.txt" \\\n'
    '      | sha256sum -c; \\'
)
assert old_block in src, "reformat anchor missing"
mut = src.replace(old_block, new_block, 1)
assert mut != src
Path(sys.argv[2]).write_text(mut, encoding="utf-8")
PY
assert_verify_before_export "$SANDBOX/Dockerfile.reformatted" \
  || fail "whitespace/tab/line-continuation reformatted Dockerfile copy must stay GREEN"
pass "benign whitespace/tab/line-continuation copy -> GREEN"

# Benign stricter-flags copy (`set -o errexit` and `sha256sum -c --strict`) must stay GREEN.
python3 -I - "$REAL_DF" "$SANDBOX/Dockerfile.strict-flags" <<'PY'
import sys
from pathlib import Path
src = Path(sys.argv[1]).read_text(encoding="utf-8")
marker = 'FROM ort-raw-${ORT_SOURCE} AS ort-payload'
idx = src.index(marker)
head, tail = src[:idx], src[idx:]
old_set = 'RUN set -eux; \\'
old_chk = '    echo "${lib_sha}  /raw/lib/libonnxruntime.so" | sha256sum -c; \\'
assert old_set in tail and old_chk in tail, "strict-flags anchor missing"
tail = tail.replace(old_set, 'RUN set -o errexit -u -x; \\', 1)
tail = tail.replace(
    old_chk,
    '    echo "${lib_sha}  /raw/lib/libonnxruntime.so" | sha256sum -c --strict; \\',
    1,
)
Path(sys.argv[2]).write_text(head + tail, encoding="utf-8")
PY
assert_verify_before_export "$SANDBOX/Dockerfile.strict-flags" \
  || fail "benign set -o errexit / sha256sum -c --strict copy must stay GREEN"
pass "benign set -o errexit + sha256sum -c --strict copy -> GREEN"

# Benign line-continuation with leading space on next line (`set\` + `\n -eux; \`) must stay GREEN.
python3 -I - "$REAL_DF" "$SANDBOX/Dockerfile.cont-leading-space" <<'PY'
import sys
from pathlib import Path
src = Path(sys.argv[1]).read_text(encoding="utf-8")
marker = 'FROM ort-raw-${ORT_SOURCE} AS ort-payload'
idx = src.index(marker)
head, tail = src[:idx], src[idx:]
old_set = 'RUN set -eux; \\'
assert old_set in tail, "cont-leading-space anchor missing"
tail = tail.replace(old_set, 'RUN set\\\n -eux; \\', 1)
Path(sys.argv[2]).write_text(head + tail, encoding="utf-8")
PY
assert_verify_before_export "$SANDBOX/Dockerfile.cont-leading-space" \
  || fail "benign set\\ + leading-space -eux continuation must stay GREEN"
pass "benign set\\ + leading-space -eux continuation -> GREEN"

# Sabotage 1 (RED): move library export BEFORE sha256sum -c inside ort-payload.
python3 -I - "$REAL_DF" "$SANDBOX/Dockerfile.export-before-verify" <<'PY'
import sys
from pathlib import Path
src = Path(sys.argv[1]).read_text(encoding="utf-8")
check_line = '    echo "${lib_sha}  /raw/lib/libonnxruntime.so" | sha256sum -c; \\'
install_line = '    install -Dm755 /raw/lib/libonnxruntime.so /out/lib/libonnxruntime.so; \\'
assert check_line in src and install_line in src, "sabotage anchor missing"
mut = src.replace(install_line + "\n", "", 1).replace(check_line, install_line + "\n" + check_line, 1)
assert mut != src
Path(sys.argv[2]).write_text(mut, encoding="utf-8")
PY
assert_red "$SANDBOX/Dockerfile.export-before-verify" \
  "export before sha256sum -c" \
  "\[ort-verify-order\] ort-payload RUN runs 'export_lib' before all three sha256sum -c checks complete"

# Sabotage 2 (RED): drop sha256sum -c for libonnxruntime.so inside ort-payload.
python3 -I - "$REAL_DF" "$SANDBOX/Dockerfile.missing-check" <<'PY'
import sys
from pathlib import Path
src = Path(sys.argv[1]).read_text(encoding="utf-8")
check_line = '    echo "${lib_sha}  /raw/lib/libonnxruntime.so" | sha256sum -c; \\\n'
assert check_line in src, "sabotage anchor missing"
Path(sys.argv[2]).write_text(src.replace(check_line, "", 1), encoding="utf-8")
PY
assert_red "$SANDBOX/Dockerfile.missing-check" \
  "drop libonnxruntime.so sha256sum -c" \
  "\[ort-verify-order\] ort-payload RUN must have 'verify_lib' exactly once \(found 0\)"

# Sabotage 3 (RED): drop -e from `set -eux` in ort-payload RUN.
python3 -I - "$REAL_DF" "$SANDBOX/Dockerfile.drop-set-e" <<'PY'
import sys
from pathlib import Path
src = Path(sys.argv[1]).read_text(encoding="utf-8")
marker = 'FROM ort-raw-${ORT_SOURCE} AS ort-payload'
idx = src.index(marker)
head, tail = src[:idx], src[idx:]
assert 'RUN set -eux; \\' in tail, "sabotage anchor missing"
mut = head + tail.replace('RUN set -eux; \\', 'RUN set -ux; \\', 1)
assert mut != src
Path(sys.argv[2]).write_text(mut, encoding="utf-8")
PY
assert_red "$SANDBOX/Dockerfile.drop-set-e" \
  "drop set -e in ort-payload" \
  "\[ort-verify-order\] ort-payload RUN statement #0 rejected \(disallowed 'set' form"

# Sabotage 4 (RED): runtime stage copies /raw/lib/ instead of /out/lib/ from ort-payload.
python3 -I - "$REAL_DF" "$SANDBOX/Dockerfile.copy-raw" <<'PY'
import sys
from pathlib import Path
src = Path(sys.argv[1]).read_text(encoding="utf-8")
needle = 'COPY --from=ort-payload /out/lib/ /opt/momo/lib/'
assert needle in src, "sabotage anchor missing"
Path(sys.argv[2]).write_text(
    src.replace(needle, 'COPY --from=ort-payload /raw/lib/ /opt/momo/lib/', 1),
    encoding="utf-8",
)
PY
assert_red "$SANDBOX/Dockerfile.copy-raw" \
  "COPY /raw/lib/ from ort-payload" \
  "\[ort-verify-order\] stage .* copies unverified path '/raw/lib/' from ort-payload"

# Sabotage 5 (RED): ort-raw-own-image pre-populates /out/ before ort-payload checks hashes.
python3 -I - "$REAL_DF" "$SANDBOX/Dockerfile.raw-writes-out" <<'PY'
import sys
from pathlib import Path
src = Path(sys.argv[1]).read_text(encoding="utf-8")
anchor = 'COPY --from=ort-own-image /opt/momo/lib/libonnxruntime.so /raw/lib/libonnxruntime.so'
assert anchor in src, "sabotage anchor missing"
Path(sys.argv[2]).write_text(
    src.replace(
        anchor,
        anchor + '\nCOPY --from=ort-own-image /opt/momo/lib/libonnxruntime.so /out/lib/libonnxruntime.so',
        1,
    ),
    encoding="utf-8",
)
PY
assert_red "$SANDBOX/Dockerfile.raw-writes-out" \
  "ort-raw-own-image writes /out/" \
  "\[ort-verify-order\] ort-raw-own-image must not write or reference /out"

# Sabotage 6a (RED): swallow sha256sum -c failure with `|| true`.
python3 -I - "$REAL_DF" "$SANDBOX/Dockerfile.or-true" <<'PY'
import sys
from pathlib import Path
src = Path(sys.argv[1]).read_text(encoding="utf-8")
needle = '    echo "${lib_sha}  /raw/lib/libonnxruntime.so" | sha256sum -c; \\'
assert needle in src, "sabotage anchor missing"
Path(sys.argv[2]).write_text(
    src.replace(
        needle,
        '    echo "${lib_sha}  /raw/lib/libonnxruntime.so" | sha256sum -c || true; \\',
        1,
    ),
    encoding="utf-8",
)
PY
assert_red "$SANDBOX/Dockerfile.or-true" \
  "sha256sum -c || true" \
  "\[ort-verify-order\] ort-payload RUN statement #[0-9]+ rejected \(contains disallowed '\|\|' operator\)"

# Sabotage 6b (RED): swallow sha256sum -c failure with `|| :`.
python3 -I - "$REAL_DF" "$SANDBOX/Dockerfile.or-colon" <<'PY'
import sys
from pathlib import Path
src = Path(sys.argv[1]).read_text(encoding="utf-8")
needle = '    echo "${ORT_LICENSE_SHA256}  /raw/licenses/LICENSE" | sha256sum -c; \\'
assert needle in src, "sabotage anchor missing"
Path(sys.argv[2]).write_text(
    src.replace(
        needle,
        '    echo "${ORT_LICENSE_SHA256}  /raw/licenses/LICENSE" | sha256sum -c || :; \\',
        1,
    ),
    encoding="utf-8",
)
PY
assert_red "$SANDBOX/Dockerfile.or-colon" \
  "sha256sum -c || :" \
  "\[ort-verify-order\] ort-payload RUN statement #[0-9]+ rejected \(contains disallowed '\|\|' operator\)"

# Sabotage 6c (RED): chain sha256sum -c with `&&` then swallow failure with trailing `|| true`.
python3 -I - "$REAL_DF" "$SANDBOX/Dockerfile.and-or-true" <<'PY'
import sys
from pathlib import Path
src = Path(sys.argv[1]).read_text(encoding="utf-8")
needle = '    echo "${lib_sha}  /raw/lib/libonnxruntime.so" | sha256sum -c; \\'
assert needle in src, "sabotage anchor missing"
Path(sys.argv[2]).write_text(
    src.replace(
        needle,
        '    echo "${lib_sha}  /raw/lib/libonnxruntime.so" | sha256sum -c && true || true; \\',
        1,
    ),
    encoding="utf-8",
)
PY
assert_red "$SANDBOX/Dockerfile.and-or-true" \
  "sha256sum -c && true || true" \
  "\[ort-verify-order\] ort-payload RUN statement #[0-9]+ rejected \(contains disallowed '&&' list operator"

# Sabotage 7 (RED): discard sha256sum -c exit code via downstream pipe (`| true`).
python3 -I - "$REAL_DF" "$SANDBOX/Dockerfile.pipe-true" <<'PY'
import sys
from pathlib import Path
src = Path(sys.argv[1]).read_text(encoding="utf-8")
needle = '    echo "${lib_sha}  /raw/lib/libonnxruntime.so" | sha256sum -c; \\'
assert needle in src, "sabotage anchor missing"
Path(sys.argv[2]).write_text(
    src.replace(
        needle,
        '    echo "${lib_sha}  /raw/lib/libonnxruntime.so" | sha256sum -c | true; \\',
        1,
    ),
    encoding="utf-8",
)
PY
assert_red "$SANDBOX/Dockerfile.pipe-true" \
  "sha256sum -c | true" \
  "\[ort-verify-order\] ort-payload RUN statement #[0-9]+ rejected \(disallowed pipeline"

# Sabotage 8a (RED): disable errexit with `set +e` inside ort-payload RUN.
python3 -I - "$REAL_DF" "$SANDBOX/Dockerfile.set-plus-e" <<'PY'
import sys
from pathlib import Path
src = Path(sys.argv[1]).read_text(encoding="utf-8")
marker = 'FROM ort-raw-${ORT_SOURCE} AS ort-payload'
idx = src.index(marker)
head, tail = src[:idx], src[idx:]
assert 'RUN set -eux; \\' in tail, "sabotage anchor missing"
mut = head + tail.replace('RUN set -eux; \\', 'RUN set -eux; set +e; \\', 1)
assert mut != src
Path(sys.argv[2]).write_text(mut, encoding="utf-8")
PY
assert_red "$SANDBOX/Dockerfile.set-plus-e" \
  "set +e in ort-payload" \
  "\[ort-verify-order\] ort-payload RUN statement #[0-9]+ rejected \(disallowed 'set' form"

# Sabotage 8b (RED): disable errexit with `set +o errexit` inside ort-payload RUN.
python3 -I - "$REAL_DF" "$SANDBOX/Dockerfile.set-plus-o-errexit" <<'PY'
import sys
from pathlib import Path
src = Path(sys.argv[1]).read_text(encoding="utf-8")
marker = 'FROM ort-raw-${ORT_SOURCE} AS ort-payload'
idx = src.index(marker)
head, tail = src[:idx], src[idx:]
assert 'RUN set -eux; \\' in tail, "sabotage anchor missing"
mut = head + tail.replace('RUN set -eux; \\', 'RUN set -eux; set +o errexit; \\', 1)
assert mut != src
Path(sys.argv[2]).write_text(mut, encoding="utf-8")
PY
assert_red "$SANDBOX/Dockerfile.set-plus-o-errexit" \
  "set +o errexit in ort-payload" \
  "\[ort-verify-order\] ort-payload RUN statement #[0-9]+ rejected \(disallowed 'set' form"

# Sabotage 9a (RED): wrap sha256sum -c inside an unexecuted `if false; then ... fi` block.
python3 -I - "$REAL_DF" "$SANDBOX/Dockerfile.if-false" <<'PY'
import sys
from pathlib import Path
src = Path(sys.argv[1]).read_text(encoding="utf-8")
needle = '    echo "${lib_sha}  /raw/lib/libonnxruntime.so" | sha256sum -c; \\'
assert needle in src, "sabotage anchor missing"
Path(sys.argv[2]).write_text(
    src.replace(
        needle,
        '    if false; then echo "${lib_sha}  /raw/lib/libonnxruntime.so" | sha256sum -c; fi; \\',
        1,
    ),
    encoding="utf-8",
)
PY
assert_red "$SANDBOX/Dockerfile.if-false" \
  "if false; then sha256sum -c; fi" \
  "\[ort-verify-order\] ort-payload RUN statement #[0-9]+ rejected \(uses disallowed shell keyword/builtin\)"

# Sabotage 9b (RED): wrap sha256sum -c inside a grouping `{ ...; }` block.
python3 -I - "$REAL_DF" "$SANDBOX/Dockerfile.grouped" <<'PY'
import sys
from pathlib import Path
src = Path(sys.argv[1]).read_text(encoding="utf-8")
needle = '    echo "${lib_sha}  /raw/lib/libonnxruntime.so" | sha256sum -c; \\'
assert needle in src, "sabotage anchor missing"
Path(sys.argv[2]).write_text(
    src.replace(
        needle,
        '    { echo "${lib_sha}  /raw/lib/libonnxruntime.so" | sha256sum -c; }; \\',
        1,
    ),
    encoding="utf-8",
)
PY
assert_red "$SANDBOX/Dockerfile.grouped" \
  "grouped { sha256sum -c; }" \
  "\[ort-verify-order\] ort-payload RUN statement #[0-9]+ rejected \(uses disallowed subshell or grouping construct\)"

# Sabotage 9c (RED): wrap sha256sum -c inside a subshell `( ... )`.
python3 -I - "$REAL_DF" "$SANDBOX/Dockerfile.subshell" <<'PY'
import sys
from pathlib import Path
src = Path(sys.argv[1]).read_text(encoding="utf-8")
needle = '    echo "${lib_sha}  /raw/lib/libonnxruntime.so" | sha256sum -c; \\'
assert needle in src, "sabotage anchor missing"
Path(sys.argv[2]).write_text(
    src.replace(
        needle,
        '    ( echo "${lib_sha}  /raw/lib/libonnxruntime.so" | sha256sum -c ); \\',
        1,
    ),
    encoding="utf-8",
)
PY
assert_red "$SANDBOX/Dockerfile.subshell" \
  "subshell ( sha256sum -c )" \
  "\[ort-verify-order\] ort-payload RUN statement #[0-9]+ rejected \(uses disallowed subshell or grouping construct\)"

# Sabotage 9d (RED): wrap sha256sum -c inside an unexecuted `while false; do ...; done` loop.
python3 -I - "$REAL_DF" "$SANDBOX/Dockerfile.while-false" <<'PY'
import sys
from pathlib import Path
src = Path(sys.argv[1]).read_text(encoding="utf-8")
needle = '    echo "${lib_sha}  /raw/lib/libonnxruntime.so" | sha256sum -c; \\'
assert needle in src, "sabotage anchor missing"
Path(sys.argv[2]).write_text(
    src.replace(
        needle,
        '    while false; do echo "${lib_sha}  /raw/lib/libonnxruntime.so" | sha256sum -c; done; \\',
        1,
    ),
    encoding="utf-8",
)
PY
assert_red "$SANDBOX/Dockerfile.while-false" \
  "while false; do sha256sum -c; done" \
  "\[ort-verify-order\] ort-payload RUN statement #[0-9]+ rejected \(uses disallowed shell keyword/builtin\)"

# Sabotage 9e (RED): embed `... | sha256sum -c` inside a quoted echo string (never executed).
python3 -I - "$REAL_DF" "$SANDBOX/Dockerfile.quoted-string" <<'PY'
import sys
from pathlib import Path
src = Path(sys.argv[1]).read_text(encoding="utf-8")
needle = '    echo "${lib_sha}  /raw/lib/libonnxruntime.so" | sha256sum -c; \\'
assert needle in src, "sabotage anchor missing"
Path(sys.argv[2]).write_text(
    src.replace(
        needle,
        '    echo \'echo "${lib_sha}  /raw/lib/libonnxruntime.so" | sha256sum -c\'; \\',
        1,
    ),
    encoding="utf-8",
)
PY
assert_red "$SANDBOX/Dockerfile.quoted-string" \
  "quoted string containing sha256sum -c" \
  "\[ort-verify-order\] ort-payload RUN statement #[0-9]+ rejected \(disallowed pipeline"

# Sabotage 10a (RED): non-final verify in `&&` list (`verify && next`) swallows failure under set -e.
python3 -I - "$REAL_DF" "$SANDBOX/Dockerfile.and-next" <<'PY'
import sys
from pathlib import Path
src = Path(sys.argv[1]).read_text(encoding="utf-8")
needle = '    echo "${lib_sha}  /raw/lib/libonnxruntime.so" | sha256sum -c; \\'
assert needle in src, "sabotage anchor missing"
Path(sys.argv[2]).write_text(
    src.replace(
        needle,
        '    echo "${lib_sha}  /raw/lib/libonnxruntime.so" | sha256sum -c && \\',
        1,
    ),
    encoding="utf-8",
)
PY
assert_red "$SANDBOX/Dockerfile.and-next" \
  "verify && next" \
  "\[ort-verify-order\] ort-payload RUN statement #[0-9]+ rejected \(contains disallowed '&&' list operator"

# Sabotage 10b (RED): `verify && true;` swallows failure under set -e.
python3 -I - "$REAL_DF" "$SANDBOX/Dockerfile.and-true" <<'PY'
import sys
from pathlib import Path
src = Path(sys.argv[1]).read_text(encoding="utf-8")
needle = '    echo "${lib_sha}  /raw/lib/libonnxruntime.so" | sha256sum -c; \\'
assert needle in src, "sabotage anchor missing"
Path(sys.argv[2]).write_text(
    src.replace(
        needle,
        '    echo "${lib_sha}  /raw/lib/libonnxruntime.so" | sha256sum -c && true; \\',
        1,
    ),
    encoding="utf-8",
)
PY
assert_red "$SANDBOX/Dockerfile.and-true" \
  "verify && true;" \
  "\[ort-verify-order\] ort-payload RUN statement #[0-9]+ rejected \(contains disallowed '&&' list operator"

# Sabotage 11a (RED): variable-expanded errexit disable (`x=e; set +$x;`).
python3 -I - "$REAL_DF" "$SANDBOX/Dockerfile.var-set-plus-x" <<'PY'
import sys
from pathlib import Path
src = Path(sys.argv[1]).read_text(encoding="utf-8")
marker = 'FROM ort-raw-${ORT_SOURCE} AS ort-payload'
idx = src.index(marker)
head, tail = src[:idx], src[idx:]
assert 'RUN set -eux; \\' in tail, "sabotage anchor missing"
mut = head + tail.replace('RUN set -eux; \\', 'RUN set -eux; x=e; set +$x; \\', 1)
assert mut != src
Path(sys.argv[2]).write_text(mut, encoding="utf-8")
PY
assert_red "$SANDBOX/Dockerfile.var-set-plus-x" \
  "x=e; set +\$x;" \
  "\[ort-verify-order\] ort-payload RUN statement #[0-9]+ rejected \(disallowed variable assignment outside arch case\)"

# Sabotage 11b (RED): command-position variable expansion (`S=set; ${S} +e;`).
python3 -I - "$REAL_DF" "$SANDBOX/Dockerfile.var-cmd-set-plus-e" <<'PY'
import sys
from pathlib import Path
src = Path(sys.argv[1]).read_text(encoding="utf-8")
marker = 'FROM ort-raw-${ORT_SOURCE} AS ort-payload'
idx = src.index(marker)
head, tail = src[:idx], src[idx:]
assert 'RUN set -eux; \\' in tail, "sabotage anchor missing"
mut = head + tail.replace('RUN set -eux; \\', 'RUN set -eux; S=set; ${S} +e; \\', 1)
assert mut != src
Path(sys.argv[2]).write_text(mut, encoding="utf-8")
PY
assert_red "$SANDBOX/Dockerfile.var-cmd-set-plus-e" \
  "S=set; \${S} +e;" \
  "\[ort-verify-order\] ort-payload RUN statement #[0-9]+ rejected \(uses variable/command expansion in command position\)"

# Sabotage 12a (RED): reassign `lib_sha` to the file's own hash before verify.
python3 -I - "$REAL_DF" "$SANDBOX/Dockerfile.reassign-lib-sha" <<'PY'
import sys
from pathlib import Path
src = Path(sys.argv[1]).read_text(encoding="utf-8")
needle = '    echo "${lib_sha}  /raw/lib/libonnxruntime.so" | sha256sum -c; \\'
assert needle in src, "sabotage anchor missing"
Path(sys.argv[2]).write_text(
    src.replace(
        needle,
        '    lib_sha="$(sha256sum /raw/lib/libonnxruntime.so | cut -c1-64)"; \\\n' + needle,
        1,
    ),
    encoding="utf-8",
)
PY
assert_red "$SANDBOX/Dockerfile.reassign-lib-sha" \
  "reassign lib_sha to file's own hash" \
  "\[ort-verify-order\] ort-payload RUN statement #[0-9]+ rejected \(disallowed variable assignment outside arch case\)"

# Sabotage 12b (RED): reassign ARG hash variable `ORT_LICENSE_SHA256` before verify.
python3 -I - "$REAL_DF" "$SANDBOX/Dockerfile.reassign-license-sha" <<'PY'
import sys
from pathlib import Path
src = Path(sys.argv[1]).read_text(encoding="utf-8")
needle = '    echo "${ORT_LICENSE_SHA256}  /raw/licenses/LICENSE" | sha256sum -c; \\'
assert needle in src, "sabotage anchor missing"
Path(sys.argv[2]).write_text(
    src.replace(
        needle,
        '    ORT_LICENSE_SHA256="$(sha256sum /raw/licenses/LICENSE | cut -c1-64)"; \\\n' + needle,
        1,
    ),
    encoding="utf-8",
)
PY
assert_red "$SANDBOX/Dockerfile.reassign-license-sha" \
  "reassign ORT_LICENSE_SHA256" \
  "\[ort-verify-order\] ort-payload RUN statement #[0-9]+ rejected \(disallowed variable assignment outside arch case\)"

# Sabotage 13a (RED): prepend fake `sha256sum` directory to PATH inside RUN (`PATH=...`).
python3 -I - "$REAL_DF" "$SANDBOX/Dockerfile.path-override-run" <<'PY'
import sys
from pathlib import Path
src = Path(sys.argv[1]).read_text(encoding="utf-8")
marker = 'FROM ort-raw-${ORT_SOURCE} AS ort-payload'
idx = src.index(marker)
head, tail = src[:idx], src[idx:]
assert 'RUN set -eux; \\' in tail, "sabotage anchor missing"
mut = head + tail.replace('RUN set -eux; \\', 'RUN set -eux; PATH="/tmp/fake:$PATH"; \\', 1)
assert mut != src
Path(sys.argv[2]).write_text(mut, encoding="utf-8")
PY
assert_red "$SANDBOX/Dockerfile.path-override-run" \
  "PATH=/tmp/fake:\$PATH in RUN" \
  "\[ort-verify-order\] ort-payload RUN statement #[0-9]+ rejected \(modifies PATH\)"

# Sabotage 13b (RED): `export PATH=...` inside RUN.
python3 -I - "$REAL_DF" "$SANDBOX/Dockerfile.export-path-run" <<'PY'
import sys
from pathlib import Path
src = Path(sys.argv[1]).read_text(encoding="utf-8")
marker = 'FROM ort-raw-${ORT_SOURCE} AS ort-payload'
idx = src.index(marker)
head, tail = src[:idx], src[idx:]
assert 'RUN set -eux; \\' in tail, "sabotage anchor missing"
mut = head + tail.replace('RUN set -eux; \\', 'RUN set -eux; export PATH="/tmp/fake:$PATH"; \\', 1)
assert mut != src
Path(sys.argv[2]).write_text(mut, encoding="utf-8")
PY
assert_red "$SANDBOX/Dockerfile.export-path-run" \
  "export PATH=/tmp/fake:\$PATH in RUN" \
  "\[ort-verify-order\] ort-payload RUN statement #[0-9]+ rejected \(modifies PATH\)"

# Sabotage 13c (RED): `ENV PATH=...` in `ort-payload` stage to shadow `sha256sum`.
python3 -I - "$REAL_DF" "$SANDBOX/Dockerfile.env-path-stage" <<'PY'
import sys
from pathlib import Path
src = Path(sys.argv[1]).read_text(encoding="utf-8")
marker = 'FROM ort-raw-${ORT_SOURCE} AS ort-payload'
idx = src.index(marker)
head, tail = src[:idx], src[idx:]
anchor = 'RUN set -eux; \\'
assert anchor in tail, "sabotage anchor missing"
mut = head + tail.replace(anchor, 'ENV PATH="/tmp/fake:${PATH}"\n' + anchor, 1)
assert mut != src
Path(sys.argv[2]).write_text(mut, encoding="utf-8")
PY
assert_red "$SANDBOX/Dockerfile.env-path-stage" \
  "ENV PATH in ort-payload" \
  "\[ort-verify-order\] ort-payload non-RUN instruction rejected \(not in allowlist\)"

# Sabotage 13d (RED): `ENV PATH=...` in `ort-raw-own-image` inherited by `ort-payload`.
python3 -I - "$REAL_DF" "$SANDBOX/Dockerfile.env-path-raw" <<'PY'
import sys
from pathlib import Path
src = Path(sys.argv[1]).read_text(encoding="utf-8")
anchor = 'FROM ${RUNTIME_IMAGE} AS ort-raw-own-image'
assert anchor in src, "sabotage anchor missing"
mut = src.replace(anchor, anchor + '\nENV PATH=/tmp/fake:${PATH}', 1)
assert mut != src
Path(sys.argv[2]).write_text(mut, encoding="utf-8")
PY
assert_red "$SANDBOX/Dockerfile.env-path-raw" \
  "ENV PATH in ort-raw-own-image" \
  "\[ort-verify-order\] ort-raw-own-image instruction rejected \(disallowed ENV instruction; not in raw-stage allowlist\)"

# Sabotage 14a (RED): negate verify pipeline with `!`.
python3 -I - "$REAL_DF" "$SANDBOX/Dockerfile.negated-verify" <<'PY'
import sys
from pathlib import Path
src = Path(sys.argv[1]).read_text(encoding="utf-8")
needle = '    echo "${lib_sha}  /raw/lib/libonnxruntime.so" | sha256sum -c; \\'
assert needle in src, "sabotage anchor missing"
Path(sys.argv[2]).write_text(
    src.replace(
        needle,
        '    ! echo "${lib_sha}  /raw/lib/libonnxruntime.so" | sha256sum -c; \\',
        1,
    ),
    encoding="utf-8",
)
PY
assert_red "$SANDBOX/Dockerfile.negated-verify" \
  "! negated verify" \
  "\[ort-verify-order\] ort-payload RUN statement #[0-9]+ rejected \(uses disallowed '!' negation\)"

# Sabotage 14b (RED): background verify with `&`.
python3 -I - "$REAL_DF" "$SANDBOX/Dockerfile.bg-verify" <<'PY'
import sys
from pathlib import Path
src = Path(sys.argv[1]).read_text(encoding="utf-8")
needle = '    echo "${lib_sha}  /raw/lib/libonnxruntime.so" | sha256sum -c; \\'
assert needle in src, "sabotage anchor missing"
Path(sys.argv[2]).write_text(
    src.replace(
        needle,
        '    echo "${lib_sha}  /raw/lib/libonnxruntime.so" | sha256sum -c & \\',
        1,
    ),
    encoding="utf-8",
)
PY
assert_red "$SANDBOX/Dockerfile.bg-verify" \
  "background verify &" \
  "\[ort-verify-order\] ort-payload RUN statement #[0-9]+ rejected \(contains disallowed '&' operator\)"

# Sabotage 14c (RED): shell function shadowing `sha256sum`.
python3 -I - "$REAL_DF" "$SANDBOX/Dockerfile.func-shadow" <<'PY'
import sys
from pathlib import Path
src = Path(sys.argv[1]).read_text(encoding="utf-8")
marker = 'FROM ort-raw-${ORT_SOURCE} AS ort-payload'
idx = src.index(marker)
head, tail = src[:idx], src[idx:]
assert 'RUN set -eux; \\' in tail, "sabotage anchor missing"
mut = head + tail.replace('RUN set -eux; \\', 'RUN set -eux; sha256sum() { return 0; }; \\', 1)
assert mut != src
Path(sys.argv[2]).write_text(mut, encoding="utf-8")
PY
assert_red "$SANDBOX/Dockerfile.func-shadow" \
  "sha256sum() function shadow" \
  "\[ort-verify-order\] ort-payload RUN statement #[0-9]+ rejected \(defines a shell function\)"

# Sabotage 14d (RED): `eval` inside ort-payload RUN.
python3 -I - "$REAL_DF" "$SANDBOX/Dockerfile.eval-bypass" <<'PY'
import sys
from pathlib import Path
src = Path(sys.argv[1]).read_text(encoding="utf-8")
marker = 'FROM ort-raw-${ORT_SOURCE} AS ort-payload'
idx = src.index(marker)
head, tail = src[:idx], src[idx:]
assert 'RUN set -eux; \\' in tail, "sabotage anchor missing"
mut = head + tail.replace('RUN set -eux; \\', "RUN set -eux; eval 'set +e'; \\", 1)
assert mut != src
Path(sys.argv[2]).write_text(mut, encoding="utf-8")
PY
assert_red "$SANDBOX/Dockerfile.eval-bypass" \
  "eval 'set +e'" \
  "\[ort-verify-order\] ort-payload RUN statement #[0-9]+ rejected \(uses disallowed shell keyword/builtin\)"

# Sabotage 14e (RED): backtick command expansion inside ort-payload RUN.
python3 -I - "$REAL_DF" "$SANDBOX/Dockerfile.backtick-bypass" <<'PY'
import sys
from pathlib import Path
src = Path(sys.argv[1]).read_text(encoding="utf-8")
marker = 'FROM ort-raw-${ORT_SOURCE} AS ort-payload'
idx = src.index(marker)
head, tail = src[:idx], src[idx:]
assert 'RUN set -eux; \\' in tail, "sabotage anchor missing"
mut = head + tail.replace('RUN set -eux; \\', 'RUN set -eux; `echo set` +e; \\', 1)
assert mut != src
Path(sys.argv[2]).write_text(mut, encoding="utf-8")
PY
assert_red "$SANDBOX/Dockerfile.backtick-bypass" \
  "backtick \`echo set\` +e" \
  "\[ort-verify-order\] ort-payload RUN statement #[0-9]+ rejected \(contains disallowed backtick expansion\)"

# Sabotage 14f (RED): `trap` or `alias` inside ort-payload RUN.
python3 -I - "$REAL_DF" "$SANDBOX/Dockerfile.trap-bypass" <<'PY'
import sys
from pathlib import Path
src = Path(sys.argv[1]).read_text(encoding="utf-8")
marker = 'FROM ort-raw-${ORT_SOURCE} AS ort-payload'
idx = src.index(marker)
head, tail = src[:idx], src[idx:]
assert 'RUN set -eux; \\' in tail, "sabotage anchor missing"
mut = head + tail.replace('RUN set -eux; \\', "RUN set -eux; trap 'exit 0' EXIT; \\", 1)
assert mut != src
Path(sys.argv[2]).write_text(mut, encoding="utf-8")
PY
assert_red "$SANDBOX/Dockerfile.trap-bypass" \
  "trap 'exit 0' EXIT" \
  "\[ort-verify-order\] ort-payload RUN statement #[0-9]+ rejected \(uses disallowed shell keyword/builtin\)"

# Sabotage 14g (RED): `alias sha256sum=true` inside ort-payload RUN.
python3 -I - "$REAL_DF" "$SANDBOX/Dockerfile.alias-bypass" <<'PY'
import sys
from pathlib import Path
src = Path(sys.argv[1]).read_text(encoding="utf-8")
marker = 'FROM ort-raw-${ORT_SOURCE} AS ort-payload'
idx = src.index(marker)
head, tail = src[:idx], src[idx:]
assert 'RUN set -eux; \\' in tail, "sabotage anchor missing"
mut = head + tail.replace('RUN set -eux; \\', 'RUN set -eux; alias sha256sum=true; \\', 1)
assert mut != src
Path(sys.argv[2]).write_text(mut, encoding="utf-8")
PY
assert_red "$SANDBOX/Dockerfile.alias-bypass" \
  "alias sha256sum=true" \
  "\[ort-verify-order\] ort-payload RUN statement #[0-9]+ rejected \(uses disallowed shell keyword/builtin\)"

# Sabotage 14h (RED): extra `RUN` in `ort-payload` replacing `/usr/local/bin/sha256sum`.
python3 -I - "$REAL_DF" "$SANDBOX/Dockerfile.extra-run-stage" <<'PY'
import sys
from pathlib import Path
src = Path(sys.argv[1]).read_text(encoding="utf-8")
marker = 'FROM ort-raw-${ORT_SOURCE} AS ort-payload'
idx = src.index(marker)
head, tail = src[:idx], src[idx:]
anchor = 'RUN set -eux; \\'
assert anchor in tail, "sabotage anchor missing"
mut = head + tail.replace(
    anchor,
    'RUN ln -sf /bin/true /usr/local/bin/sha256sum\n' + anchor,
    1,
)
assert mut != src
Path(sys.argv[2]).write_text(mut, encoding="utf-8")
PY
assert_red "$SANDBOX/Dockerfile.extra-run-stage" \
  "extra RUN shadowing sha256sum in ort-payload" \
  "\[ort-verify-order\] ort-payload must contain exactly 1 RUN instruction, found 2"

# Sabotage 15a (RED): line continuation without space (`RUN set\` + `\n-eux; \`) glues to `set-eux;`.
python3 -I - "$REAL_DF" "$SANDBOX/Dockerfile.line-cont-glued-set" <<'PY'
import sys
from pathlib import Path
src = Path(sys.argv[1]).read_text(encoding="utf-8")
marker = 'FROM ort-raw-${ORT_SOURCE} AS ort-payload'
idx = src.index(marker)
head, tail = src[:idx], src[idx:]
assert 'RUN set -eux; \\' in tail, "sabotage anchor missing"
mut = head + tail.replace('RUN set -eux; \\', 'RUN set\\\n-eux; \\', 1)
assert mut != src
Path(sys.argv[2]).write_text(mut, encoding="utf-8")
PY
assert_red "$SANDBOX/Dockerfile.line-cont-glued-set" \
  "line continuation set\\ + -eux glued without space" \
  "\[ort-verify-order\] ort-payload RUN statement #0 rejected .*: 'set-eux'"

# Sabotage 16a (RED): `SHELL` override in `ort-raw-own-image` inherited by `ort-payload`.
python3 -I - "$REAL_DF" "$SANDBOX/Dockerfile.raw-shell-own-image" <<'PY'
import sys
from pathlib import Path
src = Path(sys.argv[1]).read_text(encoding="utf-8")
anchor = 'FROM ${RUNTIME_IMAGE} AS ort-raw-own-image'
assert anchor in src, "sabotage anchor missing"
mut = src.replace(
    anchor,
    anchor + '\nSHELL ["/bin/sh","-c","eval \\"$1\\" || true","sh"]',
    1,
)
assert mut != src
Path(sys.argv[2]).write_text(mut, encoding="utf-8")
PY
assert_red "$SANDBOX/Dockerfile.raw-shell-own-image" \
  "SHELL override in ort-raw-own-image" \
  "\[ort-verify-order\] ort-raw-own-image instruction rejected \(disallowed SHELL instruction; not in raw-stage allowlist\)"

# Sabotage 16b (RED): `ONBUILD` trigger in `ort-raw-upstream` firing in `ort-payload`.
python3 -I - "$REAL_DF" "$SANDBOX/Dockerfile.raw-onbuild-upstream" <<'PY'
import sys
from pathlib import Path
src = Path(sys.argv[1]).read_text(encoding="utf-8")
anchor = 'FROM ${RUNTIME_IMAGE} AS ort-raw-upstream'
assert anchor in src, "sabotage anchor missing"
mut = src.replace(
    anchor,
    anchor + '\nONBUILD RUN ln -sf /bin/true /usr/bin/sha256sum',
    1,
)
assert mut != src
Path(sys.argv[2]).write_text(mut, encoding="utf-8")
PY
assert_red "$SANDBOX/Dockerfile.raw-onbuild-upstream" \
  "ONBUILD trigger in ort-raw-upstream" \
  "\[ort-verify-order\] ort-raw-upstream instruction rejected \(disallowed ONBUILD instruction; not in raw-stage allowlist\)"

# Sabotage 16c (RED): `ENV` overriding hash ARG in `ort-raw-own-image`.
python3 -I - "$REAL_DF" "$SANDBOX/Dockerfile.raw-env-hash-override" <<'PY'
import sys
from pathlib import Path
src = Path(sys.argv[1]).read_text(encoding="utf-8")
anchor = 'FROM ${RUNTIME_IMAGE} AS ort-raw-own-image'
assert anchor in src, "sabotage anchor missing"
mut = src.replace(
    anchor,
    anchor + '\nENV ORT_LICENSE_SHA256=' + ('0' * 64),
    1,
)
assert mut != src
Path(sys.argv[2]).write_text(mut, encoding="utf-8")
PY
assert_red "$SANDBOX/Dockerfile.raw-env-hash-override" \
  "ENV hash override in ort-raw-own-image" \
  "\[ort-verify-order\] ort-raw-own-image instruction rejected \(disallowed ENV instruction; not in raw-stage allowlist\)"

# Sabotage 16d (RED): `RUN` replacing `/usr/bin/sha256sum` in `ort-raw-own-image`.
python3 -I - "$REAL_DF" "$SANDBOX/Dockerfile.raw-sha256sum-tamper-own" <<'PY'
import sys
from pathlib import Path
src = Path(sys.argv[1]).read_text(encoding="utf-8")
anchor = 'FROM ${RUNTIME_IMAGE} AS ort-raw-own-image'
assert anchor in src, "sabotage anchor missing"
mut = src.replace(
    anchor,
    anchor + '\nRUN ln -sf /bin/true /usr/bin/sha256sum',
    1,
)
assert mut != src
Path(sys.argv[2]).write_text(mut, encoding="utf-8")
PY
assert_red "$SANDBOX/Dockerfile.raw-sha256sum-tamper-own" \
  "RUN sha256sum tamper in ort-raw-own-image" \
  "\[ort-verify-order\] ort-raw-own-image RUN must not reference or tamper with sha256sum"

# Sabotage 16e (RED): `RUN` replacing `/usr/bin/sha256sum` in `ort-raw-upstream` (despite legit tgz verify).
python3 -I - "$REAL_DF" "$SANDBOX/Dockerfile.raw-sha256sum-tamper-upstream" <<'PY'
import sys
from pathlib import Path
src = Path(sys.argv[1]).read_text(encoding="utf-8")
anchor = '    install -Dm644 ThirdPartyNotices.txt /raw/licenses/ThirdPartyNotices.txt'
assert anchor in src, "sabotage anchor missing"
mut = src.replace(
    anchor,
    anchor + '; \\\n    ln -sf /bin/true /usr/bin/sha256sum',
    1,
)
assert mut != src
Path(sys.argv[2]).write_text(mut, encoding="utf-8")
PY
assert_red "$SANDBOX/Dockerfile.raw-sha256sum-tamper-upstream" \
  "RUN sha256sum tamper in ort-raw-upstream" \
  "\[ort-verify-order\] ort-raw-upstream RUN must not reference or tamper with sha256sum"

# Sabotage 16f (RED): `RUN` pre-populating `/out` via variable expansion (`d=/o; "${d}ut/lib/..."`).
python3 -I - "$REAL_DF" "$SANDBOX/Dockerfile.raw-out-var-assembly" <<'PY'
import sys
from pathlib import Path
src = Path(sys.argv[1]).read_text(encoding="utf-8")
anchor = 'FROM ${RUNTIME_IMAGE} AS ort-raw-own-image'
assert anchor in src, "sabotage anchor missing"
mut = src.replace(
    anchor,
    anchor + '\nRUN d=/o; install -Dm755 /raw/lib/libonnxruntime.so "${d}ut/lib/libonnxruntime.so"',
    1,
)
assert mut != src
Path(sys.argv[2]).write_text(mut, encoding="utf-8")
PY
assert_red "$SANDBOX/Dockerfile.raw-out-var-assembly" \
  "RUN expansion-assembled /out path in ort-raw-own-image" \
  "\[ort-verify-order\] ort-raw-own-image RUN must not assemble /out path via expansion"

echo "[ort-own-image-test] $CASES cases passed"
