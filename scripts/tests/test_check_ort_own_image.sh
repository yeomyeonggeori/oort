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
# under `set -e` BEFORE exporting anything to `/out/`, raw stages never write `/out/`, and
# downstream stages only COPY verified `/out/` artifacts from `ort-payload` (never `/raw/`).
cat >"$SANDBOX/check_ort_verify_order.py" <<'PY'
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
            if re.search(r"(^|[\s\"'])/out(/|[\s;\"']|$)", line):
                errors.append(f"{raw_stage} must not write or reference /out: {line}")

    # Inspect ort-payload: all three sha256sum -c checks must precede every /out/ export,
    # inside a RUN with `set -e` enabled; no other instruction in ort-payload may touch /out/.
    verified_runs = 0
    for line in payload_body:
        touches_out = bool(re.search(r"(^|[\s\"'])/out(/|[\s;\"']|$)", line))
        if not re.match(r"^RUN\s+", line, re.IGNORECASE):
            if touches_out:
                errors.append(f"ort-payload non-RUN instruction touches /out: {line}")
            continue

        body = re.sub(r"^RUN\s+", "", line, flags=re.IGNORECASE)
        check_spans: dict[str, tuple[int, int]] = {}
        for raw_file in REQUIRED_RAW_CHECKS:
            pat = re.compile(
                re.escape(raw_file) + r"[^;\n&|]*\|\s*sha256sum\s+-c\b"
            )
            m = pat.search(body)
            if m:
                check_spans[raw_file] = (m.start(), m.end())

        if not check_spans:
            if touches_out:
                errors.append(f"ort-payload RUN touches /out without sha256sum -c: {line}")
            continue

        verified_runs += 1
        missing_checks = [f for f in REQUIRED_RAW_CHECKS if f not in check_spans]
        if missing_checks:
            errors.append(f"ort-payload RUN missing sha256sum -c for: {missing_checks}")

        # Must enable errexit (`set -e`, `set -eu`, `set -eux`, `set -o errexit`) before checks.
        set_e = re.search(r"\bset\s+(?:-[A-Za-z]*e[A-Za-z]*|-o\s+errexit)\b", body)
        first_check_start = min(s for s, _ in check_spans.values())
        last_check_end = max(e for _, e in check_spans.values())
        if not set_e or set_e.start() > first_check_start:
            errors.append("ort-payload RUN must enable `set -e` before sha256sum -c checks")

        # Every /out/ reference (export) must appear strictly AFTER all sha256sum -c checks.
        out_matches = list(re.finditer(r"(^|[\s\"'])/out(/|[\s;\"']|$)", body))
        if not out_matches:
            errors.append("ort-payload RUN verifies hashes but never exports to /out")
        else:
            first_out_pos = out_matches[0].start()
            if first_out_pos <= last_check_end:
                errors.append(
                    "ort-payload exports to /out before all three sha256sum -c checks complete"
                )

        for export_path in REQUIRED_EXPORTS:
            exp_m = re.search(
                r"\b(?:install|cp|mv)\b[^;\n&|]*" + re.escape(export_path) + r"(?:[\s;\"']|$)",
                body,
            )
            if not exp_m:
                errors.append(f"ort-payload RUN missing export to {export_path}")
            elif exp_m.start() <= last_check_end:
                errors.append(f"ort-payload exports {export_path} before sha256sum -c completes")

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

echo "[ort-own-image-test] $CASES cases passed"
