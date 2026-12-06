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

# 5. Static contract (#6107): ort-payload verifies sha256 of the library and both licence files
# under `set -e` (with no `set +e` / `set +o errexit` anywhere in the RUN) BEFORE exporting
# anything to `/out/`. Verification statements must be top-level `producer | sha256sum -c`
# statements (no `||`, no trailing pipes, no compound wrappers, no quoted strings); raw stages
# never write `/out/`, and downstream stages only COPY verified `/out/` artifacts from `ort-payload`.
cat >"$SANDBOX/check_ort_verify_order.py" <<'PY'
from dataclasses import dataclass
import re
import sys
from pathlib import Path

REQUIRED_RAW_CHECKS = (
    "/raw/lib/libonnxruntime.so",
    "/raw/licenses/LICENSE",
    "/raw/licenses/ThirdPartyNotices.txt",
)
REQUIRED_EXPORTS = (
    "/out/lib/libonnxruntime.so",
    "/out/licenses/LICENSE",
    "/out/licenses/ThirdPartyNotices.txt",
)
REQUIRED_RUNTIME_COPIES = ("/out/lib/", "/out/licenses/")

REDIR_OPS = frozenset(("<<-", "<<<", "<<", ">>", "<&", ">&", "<>", ">|", "<", ">"))
OP_THREE = ("<<-", "<<<", ";;&")
OP_TWO = ("&&", "||", ";;", ";&", "|&", "<<", ">>", "<&", ">&", "<>", ">|")
OP_ONE = (";", "|", "&", "(", ")", "<", ">")
OUT_PATH_RE = re.compile(r"(^|[\s\"'=])/out(/|[\s;\"']|$)")
HASH_TOKEN_RE = re.compile(
    r"^(?:\$(?:[A-Za-z_][A-Za-z0-9_]*|\{[A-Za-z_][A-Za-z0-9_]*\})|[0-9a-fA-F]{64})$"
)
ASSIGN_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=")
ALLOWED_SHA256SUM_FLAGS = frozenset(("-c", "--check", "--strict", "--status", "-w", "--warn"))


class ParseError(Exception):
    pass


@dataclass(frozen=True)
class Token:
    kind: str  # "WORD" or "OP"
    text: str
    raw: str
    unquoted: bool = True


def parse_logical_lines(text: str) -> list[str]:
    lines: list[str] = []
    buf = ""
    for raw in text.splitlines():
        stripped = raw.strip()
        if not buf and (not stripped or stripped.startswith("#")):
            continue
        if buf and stripped.startswith("#"):
            continue
        if stripped.endswith("\\"):
            buf += stripped[:-1] + " "
        else:
            buf += stripped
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
        m = re.match(r"^FROM\s+(\S+)(?:\s+AS\s+(\S+))?\s*$", line, re.IGNORECASE)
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


def _scan_backtick(src: str, start: int) -> tuple[str, int]:
    i = start + 1
    n = len(src)
    while i < n:
        ch = src[i]
        if ch == "\\" and i + 1 < n:
            i += 2
        elif ch == "`":
            return src[start : i + 1], i + 1
        else:
            i += 1
    raise ParseError("unclosed backtick command substitution")


def _scan_double_quoted(src: str, start: int) -> tuple[str, int]:
    """Scan a double-quoted segment starting at the opening quote; return (unquoted_text, next_idx)."""
    buf: list[str] = []
    i = start + 1
    n = len(src)
    while i < n:
        ch = src[i]
        if ch == '"':
            return "".join(buf), i + 1
        if ch == "\\":
            if i + 1 >= n:
                raise ParseError("dangling backslash inside double quote")
            nxt = src[i + 1]
            if nxt == "\n":
                i += 2
                continue
            if nxt in '$`"\\':
                buf.append(nxt)
            else:
                buf.append("\\")
                buf.append(nxt)
            i += 2
        elif ch == "$" and i + 1 < n and src[i + 1] == "(":
            subst, i = _scan_cmd_subst(src, i)
            buf.append(subst)
        elif ch == "`":
            bt, i = _scan_backtick(src, i)
            buf.append(bt)
        else:
            buf.append(ch)
            i += 1
    raise ParseError("unclosed double quote")


def _scan_cmd_subst(src: str, start: int) -> tuple[str, int]:
    """Scan balanced $(...) starting at '$'; return (raw_slice, next_idx)."""
    i = start + 2
    n = len(src)
    depth = 1
    while i < n and depth > 0:
        ch = src[i]
        if ch == "'":
            end = src.find("'", i + 1)
            if end == -1:
                raise ParseError("unclosed single quote inside $(...)")
            i = end + 1
        elif ch == '"':
            _, i = _scan_double_quoted(src, i)
        elif ch == "`":
            _, i = _scan_backtick(src, i)
        elif ch == "\\":
            if i + 1 >= n:
                raise ParseError("dangling backslash inside $(...)")
            i += 2
        elif ch == "$" and i + 1 < n and src[i + 1] == "(":
            _, i = _scan_cmd_subst(src, i)
        elif ch == "(":
            depth += 1
            i += 1
        elif ch == ")":
            depth -= 1
            i += 1
        else:
            i += 1
    if depth != 0:
        raise ParseError("unclosed $(...) command substitution")
    return src[start:i], i


def lex_shell(body: str) -> list[Token]:
    tokens: list[Token] = []
    i = 0
    n = len(body)
    while i < n:
        ch = body[i]
        if ch in " \t\r":
            i += 1
            continue
        if ch == "#":
            nl = body.find("\n", i)
            if nl == -1:
                break
            i = nl
            continue
        if ch == "\n":
            tokens.append(Token("OP", "\n", "\n"))
            i += 1
            continue
        if body[i : i + 3] in OP_THREE:
            op = body[i : i + 3]
            tokens.append(Token("OP", op, op))
            i += 3
            continue
        if body[i : i + 2] in OP_TWO:
            op = body[i : i + 2]
            tokens.append(Token("OP", op, op))
            i += 2
            continue
        if ch in OP_ONE:
            tokens.append(Token("OP", ch, ch))
            i += 1
            continue

        start = i
        buf: list[str] = []
        unquoted = True
        while i < n:
            c = body[i]
            if c in " \t\r\n;|&()<>":
                break
            if c == "'":
                unquoted = False
                end = body.find("'", i + 1)
                if end == -1:
                    raise ParseError("unclosed single quote")
                buf.append(body[i + 1 : end])
                i = end + 1
            elif c == '"':
                unquoted = False
                seg, i = _scan_double_quoted(body, i)
                buf.append(seg)
            elif c == "\\":
                unquoted = False
                if i + 1 >= n:
                    raise ParseError("dangling backslash")
                if body[i + 1] == "\n":
                    i += 2
                else:
                    buf.append(body[i + 1])
                    i += 2
            elif c == "$" and i + 1 < n and body[i + 1] == "(":
                unquoted = False
                subst, i = _scan_cmd_subst(body, i)
                buf.append(subst)
            elif c == "`":
                unquoted = False
                bt, i = _scan_backtick(body, i)
                buf.append(bt)
            else:
                buf.append(c)
                i += 1
        tokens.append(Token("WORD", "".join(buf), body[start:i], unquoted))
    return tokens


def _check_forbidden_simple_cmd(cmd: str, args: list[str], errors: list[str]) -> None:
    if cmd in ("eval", "alias", "function"):
        errors.append(f"ort-payload RUN must not use {cmd}")
        return
    if cmd in ("builtin", "command"):
        idx = 0
        while idx < len(args) and args[idx].startswith("-") and args[idx] != "--":
            idx += 1
        if idx < len(args) and args[idx] == "--":
            idx += 1
        if idx < len(args):
            _check_forbidden_simple_cmd(args[idx], args[idx + 1 :], errors)
        return
    if cmd != "set":
        return
    idx = 0
    while idx < len(args):
        arg = args[idx]
        if arg in ("--", "-"):
            break
        if re.match(r"^\+[A-Za-z]*e[A-Za-z]*$", arg):
            errors.append(f"ort-payload RUN disables errexit with 'set {arg}'")
        elif arg == "+o":
            if idx + 1 < len(args) and args[idx + 1] == "errexit":
                errors.append("ort-payload RUN disables errexit with 'set +o errexit'")
            idx += 1
        elif arg == "+oerrexit":
            errors.append("ort-payload RUN disables errexit with 'set +oerrexit'")
        elif arg == "-o":
            if idx + 1 < len(args) and args[idx + 1] == "noerrexit":
                errors.append("ort-payload RUN disables errexit with 'set -o noerrexit'")
            idx += 1
        elif arg == "-onoerrexit":
            errors.append("ort-payload RUN disables errexit with 'set -onoerrexit'")
        idx += 1


def parse_top_level_items(
    tokens: list[Token], errors: list[str]
) -> list[tuple[list[Token], str, bool]]:
    """Split shell tokens into top-level list items separated by ';' / '\\n' / '&'.

    Tracks compound nesting (if/while/until/for/case/{ }/( )) and validates balanced
    structure (closed-world: any imbalance raises ParseError). Also inspects every simple
    command at every nesting depth for forbidden `set +e` / `set +o errexit` / `eval`.
    """
    stack: list[str] = []
    in_cmd_pos = True
    expect_for_var = False
    in_for_in_list = False
    expect_redir_target = False
    cur_cmd: str | None = None
    cur_args: list[str] = []
    prev_tok: Token | None = None

    cur_item: list[Token] = []
    cur_has_compound = False
    items: list[tuple[list[Token], str, bool]] = []

    def flush_cmd() -> None:
        nonlocal cur_cmd, cur_args
        if cur_cmd is not None:
            _check_forbidden_simple_cmd(cur_cmd, cur_args, errors)
            cur_cmd = None
            cur_args = []

    for tok in tokens:
        if not stack and tok.kind == "OP" and tok.text in (";", "\n", "&"):
            if expect_redir_target:
                raise ParseError(f"missing redirection target before '{tok.text}'")
            flush_cmd()
            if cur_item:
                items.append((cur_item, tok.text, cur_has_compound))
                cur_item = []
                cur_has_compound = False
            in_cmd_pos = True
            expect_for_var = False
            in_for_in_list = False
            prev_tok = tok
            continue

        cur_item.append(tok)

        if expect_redir_target:
            if tok.kind != "WORD":
                raise ParseError(f"expected redirection target, got '{tok.raw}'")
            expect_redir_target = False
            prev_tok = tok
            continue

        if tok.kind == "OP" and tok.text in REDIR_OPS:
            expect_redir_target = True
            prev_tok = tok
            continue

        if stack and stack[-1] == "case_word":
            if tok.kind != "WORD":
                raise ParseError(f"expected case subject word, got '{tok.raw}'")
            stack[-1] = "case_in"
            prev_tok = tok
            continue

        if stack and stack[-1] == "case_in":
            if tok.kind == "OP" and tok.text == "\n":
                prev_tok = tok
                continue
            if tok.kind == "WORD" and tok.unquoted and tok.text == "in":
                stack[-1] = "case_pat"
                prev_tok = tok
                continue
            raise ParseError(f"expected 'in' in case statement, got '{tok.raw}'")

        if stack and stack[-1] == "case_pat":
            if tok.kind == "OP" and tok.text in ("(", "|", "\n"):
                prev_tok = tok
                continue
            if tok.kind == "OP" and tok.text == ")":
                stack[-1] = "case_body"
                in_cmd_pos = True
                prev_tok = tok
                continue
            if tok.kind == "WORD" and tok.unquoted and tok.text == "esac":
                stack.pop()
                in_cmd_pos = False
                prev_tok = tok
                continue
            if tok.kind == "WORD":
                prev_tok = tok
                continue
            raise ParseError(f"unexpected token in case pattern: '{tok.raw}'")

        if expect_for_var:
            if tok.kind != "WORD":
                raise ParseError(f"expected loop variable after 'for', got '{tok.raw}'")
            expect_for_var = False
            in_for_in_list = True
            prev_tok = tok
            continue

        if in_for_in_list:
            if tok.kind == "OP" and tok.text in (";", "\n"):
                in_for_in_list = False
                in_cmd_pos = True
                prev_tok = tok
                continue
            if tok.kind == "WORD" and tok.unquoted and tok.text == "do":
                in_for_in_list = False
                in_cmd_pos = True
                prev_tok = tok
                continue
            if tok.kind == "WORD":
                prev_tok = tok
                continue
            raise ParseError(f"unexpected token in for header: '{tok.raw}'")

        if tok.kind == "OP":
            flush_cmd()
            if tok.text == "(":
                if prev_tok is not None and prev_tok.kind == "WORD":
                    errors.append("ort-payload RUN must not define shell functions")
                stack.append("subshell")
                cur_has_compound = True
                in_cmd_pos = True
            elif tok.text == ")":
                if not stack or stack[-1] != "subshell":
                    raise ParseError("unmatched ')'")
                stack.pop()
                # Empty `()` after function name places the following body in command position.
                in_cmd_pos = prev_tok is not None and prev_tok.kind == "OP" and prev_tok.text == "("
            elif tok.text in (";;", ";&", ";;&"):
                if not stack or stack[-1] != "case_body":
                    raise ParseError(f"unexpected '{tok.text}' outside case arm")
                stack[-1] = "case_pat"
                in_cmd_pos = False
            elif tok.text in (";", "\n", "&", "&&", "||", "|", "|&"):
                in_cmd_pos = True
            else:
                raise ParseError(f"unexpected operator '{tok.raw}'")
            prev_tok = tok
            continue

        # WORD token
        if in_cmd_pos and tok.unquoted:
            w = tok.text
            if w == "if":
                flush_cmd()
                stack.append("if")
                cur_has_compound = True
                in_cmd_pos = True
            elif w in ("then", "else", "elif"):
                flush_cmd()
                if not stack or stack[-1] != "if":
                    raise ParseError(f"unexpected '{w}' outside if")
                in_cmd_pos = True
            elif w == "fi":
                flush_cmd()
                if not stack or stack[-1] != "if":
                    raise ParseError("unexpected 'fi' outside if")
                stack.pop()
                in_cmd_pos = False
            elif w in ("while", "until"):
                flush_cmd()
                stack.append("loop")
                cur_has_compound = True
                in_cmd_pos = True
            elif w == "for":
                flush_cmd()
                stack.append("loop")
                cur_has_compound = True
                expect_for_var = True
                in_cmd_pos = False
            elif w == "do":
                flush_cmd()
                if not stack or stack[-1] != "loop":
                    raise ParseError("unexpected 'do' outside loop")
                in_cmd_pos = True
            elif w == "done":
                flush_cmd()
                if not stack or stack[-1] != "loop":
                    raise ParseError("unexpected 'done' outside loop")
                stack.pop()
                in_cmd_pos = False
            elif w == "case":
                flush_cmd()
                stack.append("case_word")
                cur_has_compound = True
                in_cmd_pos = False
            elif w == "esac":
                flush_cmd()
                if not stack or stack[-1] not in ("case_pat", "case_body"):
                    raise ParseError("unexpected 'esac' outside case")
                stack.pop()
                in_cmd_pos = False
            elif w == "{":
                flush_cmd()
                stack.append("brace")
                cur_has_compound = True
                in_cmd_pos = True
            elif w == "}":
                flush_cmd()
                if not stack or stack[-1] != "brace":
                    raise ParseError("unexpected '}' outside brace group")
                stack.pop()
                in_cmd_pos = False
            elif w == "!":
                flush_cmd()
                in_cmd_pos = True
            elif ASSIGN_RE.match(w):
                pass
            else:
                cur_cmd = w
                cur_args = []
                in_cmd_pos = False
        elif in_cmd_pos:
            cur_cmd = tok.text
            cur_args = []
            in_cmd_pos = False
        else:
            if cur_cmd is not None:
                cur_args.append(tok.text)
        prev_tok = tok

    if expect_redir_target:
        raise ParseError("dangling redirection operator at end of RUN")
    if stack:
        raise ParseError(f"unclosed compound shell construct(s): {stack}")
    flush_cmd()
    if cur_item:
        items.append((cur_item, "", cur_has_compound))
    return items


def _split_on_op(tokens: list[Token], op_text: str) -> list[list[Token]]:
    parts: list[list[Token]] = []
    cur: list[Token] = []
    for tok in tokens:
        if tok.kind == "OP" and tok.text == op_text:
            parts.append(cur)
            cur = []
        else:
            cur.append(tok)
    parts.append(cur)
    return parts


def _tokens_touch_out(tokens: list[Token]) -> bool:
    for tok in tokens:
        if tok.kind == "WORD" and (
            OUT_PATH_RE.search(tok.text) or OUT_PATH_RE.search(tok.raw)
        ):
            return True
    return False


def _is_set_errexit_stmt(pipeline: list[Token]) -> bool:
    """True iff pipeline is a single non-piped, non-negated top-level `set` enabling errexit."""
    if not pipeline or any(t.kind == "OP" for t in pipeline):
        return False
    first = pipeline[0]
    if not (first.kind == "WORD" and first.unquoted and first.text == "set"):
        return False
    args = [t.text for t in pipeline[1:]]
    idx = 0
    while idx < len(args):
        arg = args[idx]
        if arg in ("--", "-"):
            break
        if re.match(r"^-[A-Za-z]*e[A-Za-z]*$", arg):
            return True
        if arg == "-o" and idx + 1 < len(args) and args[idx + 1] == "errexit":
            return True
        if arg == "-oerrexit":
            return True
        idx += 1
    return False


def _match_producer_raw_file(stage: list[Token]) -> str | None:
    """Closed-world check for the hash+path emitter command (first word of statement)."""
    if not stage or any(t.kind != "WORD" for t in stage):
        return None
    cmd_tok = stage[0]
    if not cmd_tok.unquoted or cmd_tok.text not in ("echo", "printf"):
        return None
    args = [t.text for t in stage[1:]]
    if not args:
        return None

    if cmd_tok.text == "echo":
        if args[0].startswith("-"):
            return None
        payload = " ".join(args)
        for raw_file in REQUIRED_RAW_CHECKS:
            m = re.match(
                r"^(\S+)\s+(?:\*)?" + re.escape(raw_file) + r"$",
                payload,
            )
            if m and HASH_TOKEN_RE.match(m.group(1)):
                return raw_file
        return None

    # printf
    fmt = args[0]
    if len(args) == 3 and re.match(r"^%s\s+(?:\*)?%s(?:\\n)?$", fmt):
        if HASH_TOKEN_RE.match(args[1]) and args[2] in REQUIRED_RAW_CHECKS:
            return args[2]
    if len(args) == 2:
        for raw_file in REQUIRED_RAW_CHECKS:
            if (
                re.match(r"^%s\s+(?:\*)?" + re.escape(raw_file) + r"(?:\\n)?$", fmt)
                and HASH_TOKEN_RE.match(args[1])
            ):
                return raw_file
    return None


def _is_valid_sha256sum_check_stage(stage: list[Token]) -> bool:
    """Closed-world check that the final pipeline stage is strictly `sha256sum -c` on stdin."""
    if not stage or any(t.kind != "WORD" for t in stage):
        return False
    cmd_tok = stage[0]
    if not (cmd_tok.unquoted and cmd_tok.text == "sha256sum"):
        return False
    args = [t.text for t in stage[1:]]
    if not args:
        return False
    has_check_flag = False
    for idx, arg in enumerate(args):
        if arg == "-":
            if idx != len(args) - 1:
                return False
            continue
        if arg not in ALLOWED_SHA256SUM_FLAGS:
            return False
        if arg in ("-c", "--check"):
            has_check_flag = True
    return has_check_flag


def _match_verify_pipeline(pipeline: list[Token]) -> str | None:
    """Return the verified raw_file path iff pipeline is strictly `producer | sha256sum -c`."""
    if not pipeline:
        return None
    if pipeline[0].kind == "WORD" and pipeline[0].unquoted and pipeline[0].text == "!":
        return None
    if any(t.kind == "OP" and t.text == "|&" for t in pipeline):
        return None
    stages = _split_on_op(pipeline, "|")
    if len(stages) != 2:
        return None
    raw_file = _match_producer_raw_file(stages[0])
    if raw_file is None:
        return None
    if not _is_valid_sha256sum_check_stage(stages[1]):
        return None
    return raw_file


def _match_export_paths(pipeline: list[Token]) -> list[str]:
    """Return any REQUIRED_EXPORTS targets written by a top-level install/cp/mv statement."""
    if not pipeline or any(t.kind == "OP" for t in pipeline):
        return []
    cmd_tok = pipeline[0]
    if not (cmd_tok.unquoted and cmd_tok.text in ("install", "cp", "mv")):
        return []
    arg_texts = {t.text for t in pipeline[1:]}
    return [p for p in REQUIRED_EXPORTS if p in arg_texts]


def check_dockerfile(path: Path) -> list[str]:
    errors: list[str] = []
    stages = parse_stages(parse_logical_lines(path.read_text(encoding="utf-8")))
    by_name = {name: (src, body) for name, src, body in stages}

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

    # Raw stages must never pre-populate /out/.
    for raw_stage in ("ort-raw-own-image", "ort-raw-upstream"):
        for line in by_name[raw_stage][1]:
            if OUT_PATH_RE.search(line):
                errors.append(f"{raw_stage} must not write or reference /out: {line}")

    # Inspect ort-payload: all three sha256sum -c checks must be top-level, unguarded,
    # final-in-pipeline statements under `set -e` (with no `set +e` / `set +o errexit`
    # anywhere in the RUN), strictly preceding every /out/ reference and export.
    verified_runs = 0
    for line in payload_body:
        touches_out = bool(OUT_PATH_RE.search(line))
        if not re.match(r"^RUN\s+", line, re.IGNORECASE):
            if touches_out:
                errors.append(f"ort-payload non-RUN instruction touches /out: {line}")
            continue

        body = re.sub(r"^RUN\s+", "", line, flags=re.IGNORECASE)
        run_errors: list[str] = []
        try:
            tokens = lex_shell(body)
            items = parse_top_level_items(tokens, run_errors)
        except ParseError as exc:
            errors.append(f"ort-payload RUN failed closed-world shell parse: {exc}")
            continue

        errors.extend(run_errors)

        set_e_pos: tuple[int, int] | None = None
        check_positions: dict[str, tuple[int, int]] = {}
        out_positions: list[tuple[int, int]] = []
        export_positions: dict[str, tuple[int, int]] = {}

        for list_idx, (item_tokens, terminator, has_compound) in enumerate(items):
            if has_compound:
                if _tokens_touch_out(item_tokens):
                    out_positions.append((list_idx, 0))
                continue

            has_or_op = any(t.kind == "OP" and t.text == "||" for t in item_tokens)
            is_bg = terminator == "&"
            has_negation = (
                bool(item_tokens)
                and item_tokens[0].kind == "WORD"
                and item_tokens[0].unquoted
                and item_tokens[0].text == "!"
            )

            if has_or_op or is_bg or has_negation:
                if _tokens_touch_out(item_tokens):
                    out_positions.append((list_idx, 0))
                continue

            and_parts = _split_on_op(item_tokens, "&&")
            if any(not part for part in and_parts):
                errors.append("ort-payload RUN has empty && operand")
                continue

            for sub_idx, pipeline in enumerate(and_parts):
                pos = (list_idx, sub_idx)
                if _tokens_touch_out(pipeline):
                    out_positions.append(pos)
                if _is_set_errexit_stmt(pipeline) and set_e_pos is None:
                    set_e_pos = pos
                verified_file = _match_verify_pipeline(pipeline)
                if verified_file is not None and verified_file not in check_positions:
                    check_positions[verified_file] = pos
                for exp_path in _match_export_paths(pipeline):
                    if exp_path not in export_positions:
                        export_positions[exp_path] = pos

        if not check_positions:
            if touches_out:
                errors.append(
                    f"ort-payload RUN touches /out without valid top-level sha256sum -c: {line}"
                )
            continue

        verified_runs += 1
        missing_checks = [f for f in REQUIRED_RAW_CHECKS if f not in check_positions]
        if missing_checks:
            errors.append(
                f"ort-payload RUN missing valid top-level sha256sum -c for: {missing_checks}"
            )

        first_check_pos = min(check_positions.values())
        last_check_pos = max(check_positions.values())
        if set_e_pos is None or set_e_pos >= first_check_pos:
            errors.append(
                "ort-payload RUN must enable top-level `set -e` before sha256sum -c checks"
            )

        if not out_positions:
            errors.append("ort-payload RUN verifies hashes but never exports to /out")
        else:
            first_out_pos = min(out_positions)
            if first_out_pos <= last_check_pos:
                errors.append(
                    "ort-payload exports to /out before all three sha256sum -c checks complete"
                )

        for export_path in REQUIRED_EXPORTS:
            exp_pos = export_positions.get(export_path)
            if exp_pos is None:
                errors.append(f"ort-payload RUN missing top-level export to {export_path}")
            elif exp_pos <= last_check_pos:
                errors.append(
                    f"ort-payload exports {export_path} before sha256sum -c completes"
                )

    if verified_runs != 1:
        errors.append(f"expected exactly 1 hash-verifying RUN in ort-payload, found {verified_runs}")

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

REAL_DF="$REPO_ROOT/server-rust/Dockerfile"
assert_verify_before_export "$REAL_DF" \
  || fail "real Dockerfile violated ort-payload verify-before-export contract"
pass "real Dockerfile: ort-payload verifies all 3 sha256 under set -e before exporting /out"

# Padded copy must still pass (proves content-based check, not hardcoded line numbers).
{ printf '# pad\n# pad\n# pad\n'; cat "$REAL_DF"; } >"$SANDBOX/Dockerfile.padded"
assert_verify_before_export "$SANDBOX/Dockerfile.padded" \
  || fail "padded Dockerfile copy must still pass verify-before-export"
pass "padded Dockerfile copy -> GREEN (no line-number pinning)"

# Benign formatting copy (spaces, tabs, extra line continuations, && join) must still pass.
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
    '\t\t-c\t&& \\\n'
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
if assert_verify_before_export "$SANDBOX/Dockerfile.export-before-verify" 2>/dev/null; then
  fail "sabotage (export before sha256sum -c) passed — check is not load-bearing"
fi
pass "sabotage (export before sha256sum -c) -> RED"

# Sabotage 2 (RED): drop sha256sum -c for libonnxruntime.so inside ort-payload.
python3 -I - "$REAL_DF" "$SANDBOX/Dockerfile.missing-check" <<'PY'
import sys
from pathlib import Path
src = Path(sys.argv[1]).read_text(encoding="utf-8")
check_line = '    echo "${lib_sha}  /raw/lib/libonnxruntime.so" | sha256sum -c; \\\n'
assert check_line in src, "sabotage anchor missing"
Path(sys.argv[2]).write_text(src.replace(check_line, "", 1), encoding="utf-8")
PY
if assert_verify_before_export "$SANDBOX/Dockerfile.missing-check" 2>/dev/null; then
  fail "sabotage (drop libonnxruntime.so sha256sum -c) passed — check is not load-bearing"
fi
pass "sabotage (drop libonnxruntime.so sha256sum -c) -> RED"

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
if assert_verify_before_export "$SANDBOX/Dockerfile.drop-set-e" 2>/dev/null; then
  fail "sabotage (drop set -e in ort-payload) passed — check is not load-bearing"
fi
pass "sabotage (drop set -e in ort-payload) -> RED"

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
if assert_verify_before_export "$SANDBOX/Dockerfile.copy-raw" 2>/dev/null; then
  fail "sabotage (COPY /raw/lib/ from ort-payload) passed — check is not load-bearing"
fi
pass "sabotage (COPY /raw/lib/ from ort-payload) -> RED"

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
if assert_verify_before_export "$SANDBOX/Dockerfile.raw-writes-out" 2>/dev/null; then
  fail "sabotage (ort-raw-own-image writes /out/) passed — check is not load-bearing"
fi
pass "sabotage (ort-raw-own-image writes /out/) -> RED"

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
if assert_verify_before_export "$SANDBOX/Dockerfile.or-true" 2>/dev/null; then
  fail "sabotage (sha256sum -c || true) passed — check is not load-bearing"
fi
pass "sabotage (sha256sum -c || true) -> RED"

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
if assert_verify_before_export "$SANDBOX/Dockerfile.or-colon" 2>/dev/null; then
  fail "sabotage (sha256sum -c || :) passed — check is not load-bearing"
fi
pass "sabotage (sha256sum -c || :) -> RED"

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
if assert_verify_before_export "$SANDBOX/Dockerfile.and-or-true" 2>/dev/null; then
  fail "sabotage (sha256sum -c && true || true) passed — check is not load-bearing"
fi
pass "sabotage (sha256sum -c && true || true) -> RED"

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
if assert_verify_before_export "$SANDBOX/Dockerfile.pipe-true" 2>/dev/null; then
  fail "sabotage (sha256sum -c | true) passed — check is not load-bearing"
fi
pass "sabotage (sha256sum -c | true) -> RED"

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
if assert_verify_before_export "$SANDBOX/Dockerfile.set-plus-e" 2>/dev/null; then
  fail "sabotage (set +e in ort-payload) passed — check is not load-bearing"
fi
pass "sabotage (set +e in ort-payload) -> RED"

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
if assert_verify_before_export "$SANDBOX/Dockerfile.set-plus-o-errexit" 2>/dev/null; then
  fail "sabotage (set +o errexit in ort-payload) passed — check is not load-bearing"
fi
pass "sabotage (set +o errexit in ort-payload) -> RED"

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
if assert_verify_before_export "$SANDBOX/Dockerfile.if-false" 2>/dev/null; then
  fail "sabotage (if false; then sha256sum -c; fi) passed — check is not load-bearing"
fi
pass "sabotage (if false; then sha256sum -c; fi) -> RED"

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
if assert_verify_before_export "$SANDBOX/Dockerfile.grouped" 2>/dev/null; then
  fail "sabotage (grouped { sha256sum -c; }) passed — check is not load-bearing"
fi
pass "sabotage (grouped { sha256sum -c; }) -> RED"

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
if assert_verify_before_export "$SANDBOX/Dockerfile.subshell" 2>/dev/null; then
  fail "sabotage (subshell ( sha256sum -c )) passed — check is not load-bearing"
fi
pass "sabotage (subshell ( sha256sum -c )) -> RED"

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
if assert_verify_before_export "$SANDBOX/Dockerfile.while-false" 2>/dev/null; then
  fail "sabotage (while false; do sha256sum -c; done) passed — check is not load-bearing"
fi
pass "sabotage (while false; do sha256sum -c; done) -> RED"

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
if assert_verify_before_export "$SANDBOX/Dockerfile.quoted-string" 2>/dev/null; then
  fail "sabotage (quoted string containing sha256sum -c) passed — check is not load-bearing"
fi
pass "sabotage (quoted string containing sha256sum -c) -> RED"

echo "[ort-own-image-test] $CASES cases passed"
