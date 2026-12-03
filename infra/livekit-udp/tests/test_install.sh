#!/usr/bin/env bash
# #2799 — contract for infra/livekit-udp/install.sh (ADR-0122 addendum
# 2026-11-30, implementation slot 1 ①-⑫ as far as a static/dry-run check can
# carry them). Runs the real installer in --dry-run against a throwaway root
# and reads what it would do: firewall commands, rendered livekit.yaml,
# caddy.yaml, docker-compose.yml, the key file and everything it printed.
#
#   infra/livekit-udp/tests/test_install.sh              # contract (green)
#   infra/livekit-udp/tests/test_install.sh --prove-red  # + each mutant must go red
#
# The runtime half (two browsers over UDP, TCP 7881 fallback, rotation, TURN
# refusing inward peers) needs Docker and browsers; its evidence lives in the
# PR body, not here.
#
# The mutant anchors below are installer source text, so they stay unexpanded.
# shellcheck disable=SC2016
set -euo pipefail

ROOT="$(CDPATH='' cd -- "$(dirname -- "$0")/../../.." && pwd)"
INSTALL="$ROOT/infra/livekit-udp/install.sh"
COMPOSE="$ROOT/infra/rust/docker-compose.rust.yml"
BUNDLE_DIR="$ROOT/infra/livekit-udp"

fail() { printf '[livekit-udp] FAIL %s\n' "$*" >&2; exit 1; }
pass() { printf '[livekit-udp] PASS %s\n' "$*"; }

PROVE_RED=0
case "${1:-}" in
  "") ;;
  --prove-red) PROVE_RED=1 ;;
  *) fail "unknown argument: $1" ;;
esac

[ -f "$INSTALL" ] || fail "missing $INSTALL"
[ -x "$INSTALL" ] || fail "$INSTALL is not executable"
[ -f "$COMPOSE" ] || fail "missing $COMPOSE"
command -v python3 >/dev/null 2>&1 || fail "python3 required"

TMP="$(mktemp -d "${TMPDIR:-/tmp}/oort-livekit-udp.XXXXXX")"
# Remove only the directory mktemp made (never an empty value or /).
rm_tmp() { case "$TMP" in "${TMPDIR:-/tmp}"/oort-livekit-udp.*) rm -r -- "$TMP" ;; esac; }
trap rm_tmp EXIT INT TERM

bash -n "$INSTALL" || fail "bash -n install.sh"
pass "bash -n install.sh"
if command -v shellcheck >/dev/null 2>&1; then
  shellcheck "$INSTALL" || fail "shellcheck install.sh"
  pass "shellcheck install.sh"
else
  printf '[livekit-udp] note: shellcheck not installed — lint step not run here\n'
fi

# contract INSTALLER -> exit 0 when every rule holds; prints each broken rule.
contract() {
  local installer="$1" work
  work="$(mktemp -d "$TMP/run.XXXXXX")"
  python3 - "$installer" "$work" "$COMPOSE" "$BUNDLE_DIR" <<'PY'
import base64, hashlib, hmac, json, os, re, shutil, stat, subprocess, sys, threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

installer, work, compose_path, bundle_dir = sys.argv[1:5]
fails = []
def fail(msg):
    fails.append(msg)

SIGNAL, TURN, ADMIN, NODE = "livekit.example.com", "turn.livekit.example.com", "198.51.100.7/32", "203.0.113.10"
ARGS = ["--signal-domain", SIGNAL, "--turn-domain", TURN, "--admin-cidr", ADMIN, "--node-ip", NODE]

def run(root, *extra, args=ARGS, session=None, terminal=False, setup="", env=None):
    clean = {k: v for k, v in os.environ.items()
             if k not in ("SSH_CLIENT", "SSH_CONNECTION", "SSH_TTY", "SUDO_TTY", "BASH_ENV")}
    clean.update({"SSH_CONNECTION": "198.51.100.7 51822 203.0.113.10 22"} if session is None else session)
    clean.update(env or {})
    flags = ["--dry-run", "--root", root, *args, *extra]
    cmd = ["bash", installer, *flags]
    if terminal or setup:
        predicate = "true" if terminal else "stdout_is_terminal"
        cmd = ["bash", "-c", 'file=$1; shift; source "$file" "$@"; ' + setup + "\nmain " + predicate, "fixture", installer, *flags]
    p = subprocess.run(cmd, env=clean, capture_output=True, text=True, stdin=subprocess.DEVNULL)
    return p.returncode, p.stdout + p.stderr

def read(path):
    with open(path, encoding="utf-8") as fh:
        return fh.read()

def sha(path):
    with open(path, "rb") as fh:
        return hashlib.sha256(fh.read()).hexdigest()

def done():
    for f in fails:
        print("  - " + f)
    sys.exit(1 if fails else 0)

r1 = os.path.join(work, "r1")
rc, out1 = run(r1)
if rc != 0:
    fail("dry-run install exited %d: %s" % (rc, out1[-300:]))
    done()
opt = os.path.join(r1, "opt/oort-livekit")
secret_dir = os.path.join(r1, "etc/oort-livekit")
keys_path = os.path.join(secret_dir, "keys.yaml")
lk, caddy, comp = (read(os.path.join(opt, n)) for n in ("livekit.yaml", "caddy.yaml", "docker-compose.yml"))
log1 = read(os.path.join(r1, "dry-run.log"))
key_lines = read(keys_path).splitlines()
key, _, secret = key_lines[0].partition(": ")

# --- ① closed port list (D-H12) and its order -------------------------------
ufw = [l for l in log1.splitlines() if l.startswith("ufw ")]
allows = [l[len("ufw allow "):] for l in ufw if l.startswith("ufw allow ")]
want_allows = ["from 198.51.100.7 to any port 22 proto tcp", "80/tcp", "443/tcp", "7881/tcp", "3478/udp", "50000:50199/udp"]
if sorted(allows) != sorted(want_allows):
    fail("firewall allows %r, D-H12 closed list is %r" % (allows, want_allows))
other = [l for l in ufw if not l.startswith("ufw allow ") and l not in
         ("ufw default deny incoming", "ufw default allow outgoing", "ufw --force enable")]
if other:
    fail("unexpected firewall commands: %r" % other)
for need in ("ufw default deny incoming", "ufw --force enable"):
    if need not in ufw:
        fail("firewall plan lacks %r" % need)
if any("reset" in cmd or "disable" in cmd for cmd in ufw):
    fail("firewall was disabled or reset")
ssh_rule = "ufw allow from 198.51.100.7 to any port 22 proto tcp"
if ssh_rule in ufw and "ufw --force enable" in ufw and ufw.index(ssh_rule) > ufw.index("ufw --force enable"):
    fail("SSH rule must come before ufw enable (lockout)")

def scalar(text, indent, name):
    m = re.search(r"^%s%s: (\S+)$" % (" " * indent, re.escape(name)), text, re.M)
    return m.group(1) if m else None

for (ind, name, want) in ((0, "port", "7880"), (2, "tcp_port", "7881"), (2, "udp_port", "3478"),
                          (2, "tls_port", "5349"), (2, "external_tls", "true"), (2, "enabled", "true"),
                          (2, "domain", TURN), (2, "node_ip", NODE), (2, "use_external_ip", "false")):
    if scalar(lk, ind, name) != want:
        fail("livekit.yaml %s is %r, want %r" % (name, scalar(lk, ind, name), want))

# --- ⑥ the UDP range is one value: firewall == livekit.yaml == D-H12 ---------
lo, hi = scalar(lk, 2, "port_range_start"), scalar(lk, 2, "port_range_end")
fw = [a for a in allows if a.endswith("/udp") and ":" in a]
if (lo, hi) != ("50000", "50199"):
    fail("livekit.yaml UDP range %s-%s, D-H12 is 50000-50199" % (lo, hi))
if fw != ["%s:%s/udp" % (lo, hi)]:
    fail("firewall UDP range %r does not match livekit.yaml %s-%s" % (fw, lo, hi))

# --- ② 7880 on loopback only, reached through Caddy -------------------------
m = re.search(r"^bind_addresses:\n((?:  - .*\n)+)", lk, re.M)
binds = re.findall(r"  - (\S+)", m.group(1)) if m else []
if binds != ["127.0.0.1"]:
    fail("livekit.yaml bind_addresses %r, must be exactly ['127.0.0.1']" % binds)
if any(re.search(r"\b(7880|5349)\b", l) for l in ufw):
    fail("firewall opens 7880 or the inner TURN port 5349")
if re.findall(r'listen: \[(.*)\]', caddy) != ['":443"']:
    fail("caddy must listen on :443 only, got %r" % re.findall(r'listen: \[(.*)\]', caddy))
dials = re.findall(r'dial: \["([^"]+)"\]', caddy)
if sorted(dials) != ["127.0.0.1:5349", "127.0.0.1:7880"]:
    fail("caddy upstreams %r, want loopback 5349 (TURN) and 7880 (signal)" % dials)
routes = re.findall(r'sni:\n\s+- "([^"]+)"\n\s+handle:(.*?)dial: \["([^"]+)"\]', caddy, re.S)
route_map = {sni: dial for sni, _, dial in routes}
if route_map != {TURN: "127.0.0.1:5349", SIGNAL: "127.0.0.1:7880"}:
    fail("caddy SNI routing %r is not turn->5349, signal->7880" % route_map)

# --- ③ the two names must differ --------------------------------------------
for a, b in ((SIGNAL, SIGNAL), ("LiveKit.Example.com.", SIGNAL)):
    rs = os.path.join(work, "same")
    rc, out = run(rs, args=["--signal-domain", a, "--turn-domain", b, "--admin-cidr", ADMIN, "--node-ip", NODE])
    if rc != 3:
        fail("signal %r == turn %r must stop with exit 3, got %d" % (a, b, rc))
    if os.path.exists(os.path.join(rs, "etc/oort-livekit/keys.yaml")):
        fail("a refused run (same names) still created a key file")

# --- ④ key pair made here, 0600, printed once and only on request -----------
if len(key_lines) != 1 or not re.fullmatch(r"API[A-Za-z0-9]{12}", key) or not re.fullmatch(r"[A-Za-z0-9]{48}", secret):
    fail("key file must hold one generated pair (API key + 48-char secret)")
if stat.S_IMODE(os.stat(keys_path).st_mode) != 0o600:
    fail("key file mode %o, want 600" % stat.S_IMODE(os.stat(keys_path).st_mode))
if stat.S_IMODE(os.stat(secret_dir).st_mode) != 0o700:
    fail("key dir mode %o, want 700" % stat.S_IMODE(os.stat(secret_dir).st_mode))
if secret and secret in out1:
    fail("install output (not a terminal) printed the secret")
for dirpath, _, files in os.walk(r1):
    for f in files:
        p = os.path.join(dirpath, f)
        if p != keys_path and secret and secret.encode() in open(p, "rb").read():
            fail("secret leaked into %s" % os.path.relpath(p, r1))
rc, outp = run(r1, "--print-credentials", args=[])
if rc != 0:
    fail("--print-credentials exited %d" % rc)
if secret in outp or key in outp or len(outp.splitlines()) != 1 or "--print-credentials" not in outp:
    fail("piped --print-credentials must show only one terminal hint and zero credentials")
rc, outp = run(r1, "--print-credentials", args=[], terminal=True)
if rc != 0 or outp.count(secret) != 1 or outp.count(key) != 1:
    fail("terminal --print-credentials must print the pair exactly once")
for line in ("MOMO_LIVEKIT_URL=wss://%s" % SIGNAL, "MOMO_LIVEKIT_API_KEY=%s" % key, "MOMO_LIVEKIT_API_SECRET=%s" % secret):
    if line not in outp.splitlines():
        fail("--print-credentials lacks the line %s" % line.split("=")[0])
if re.search(r"(?<![a-z])ws://", outp):
    fail("printed a plaintext ws:// address")
if "keys.yaml" not in comp or "LIVEKIT_KEYS" in comp or "environment:" in comp:
    fail("compose must mount the key file and carry no key material in the environment")
if not re.search(r"^key_file: /etc/livekit/keys.yaml$", lk, re.M) or re.search(r"^keys:", lk, re.M):
    fail("livekit.yaml must read keys from key_file, never inline")
if not re.search(r"/etc/oort-livekit/keys.yaml:/etc/livekit/keys.yaml:ro$", comp, re.M):
    fail("key file must be mounted read-only")

# --- ⑤ no oort (team server) secret names in the bundle ---------------------
compose_text = read(compose_path)
team_names = set(re.findall(r"\$\{([A-Z][A-Z0-9_]*):\?", compose_text)) | {"DATABASE_URL"}
team_names = {n for n in team_names if not n.startswith("MOMO_LIVEKIT_")}
scan = {"install.sh": read(installer), "livekit.yaml": lk, "caddy.yaml": caddy,
        "docker-compose.yml": comp, "settings.conf": read(os.path.join(opt, "settings.conf"))}
for name, text in scan.items():
    hit = sorted(n for n in team_names if re.search(r"\b%s\b" % re.escape(n), text))
    if hit:
        fail("%s names team-server secrets %r (D-H11 invariant 2)" % (name, hit))
if len(team_names) < 5:
    fail("could not read the team server's required names from %s" % compose_path)

# --- ⑦ room cap -------------------------------------------------------------
if not re.search(r"^room:\n  max_participants: 15$", lk, re.M):
    fail("livekit.yaml room.max_participants must be 15 (D-H14)")

# --- ⑧ same LiveKit image as the compose huddle profile ---------------------
m = re.search(r"^  livekit:\n    image: (\S+)$", compose_text, re.M)
canon = m.group(1) if m else None
rendered = re.findall(r"^    image: (\S+)$", comp, re.M)
if not canon or canon not in rendered:
    fail("rendered LiveKit image %r != compose huddle profile %r" % (rendered, canon))
if not any(re.fullmatch(r"livekit/caddyl4:v[0-9.]+@sha256:[0-9a-f]{64}", i) for i in rendered):
    fail("caddy image must be pinned by digest, got %r" % rendered)
if comp.count("network_mode: host") != 2:
    fail("both services must use host networking (published Docker ports bypass ufw)")

# --- ⑪ TURN never relays inward ---------------------------------------------
if re.search(r"^\s*allow_restricted_peer_cidrs:", lk, re.M):
    fail("livekit.yaml sets allow_restricted_peer_cidrs (opens TURN relays to private/loopback)")
m = re.search(r"^  deny_peer_cidrs:\n((?:    - .*\n)+)", lk, re.M)
denied = re.findall(r"    - (\S+)", m.group(1)) if m else []
if "100.64.0.0/10" not in denied:
    fail("deny_peer_cidrs must keep 100.64.0.0/10 (got %r)" % denied)

# --- ⑫ no first-boot (user-data) sample in the bundle ------------------------
for f in os.listdir(bundle_dir):
    if re.search(r"user-?data|cloud-?init", f, re.I):
        fail("bundle ships %s; secrets must be made on the machine, not in user-data (D-H13)" % f)

# --- re-run keeps the key pair and does not restart LiveKit -----------------
before = sha(keys_path)
log_len = len(log1)
rc, out2 = run(r1)
if rc != 0:
    fail("second run exited %d" % rc)
if sha(keys_path) != before:
    fail("re-running the installer replaced the key pair (calls would drop, team server desyncs)")
log2 = read(os.path.join(r1, "dry-run.log"))[log_len:]
if "restart" in log2:
    fail("re-run with the same settings restarts a service: %r" % [l for l in log2.splitlines() if "restart" in l])
if secret in out2:
    fail("second run printed the secret")

if any(l.startswith("ufw ") for l in log2.splitlines()):
    fail("identical firewall rules must cause zero UFW changes")

# Seed an active provider ruleset in the format of LC_ALL=C ufw show added.
fw_state = Path(r1, "ufw-added.txt")
fw_state.write_text("Added user rules (see 'ufw status' for running firewall):\n"
                    + "\n".join(l for l in ufw
                                if l.startswith("ufw allow ") and l != "ufw allow 443/tcp")
                    + "\nufw allow 22/tcp comment 'provider ssh'\n")
rc, out = run(r1)
changes = [l.removeprefix("[dry-run] ") for l in out.splitlines() if l.startswith("[dry-run] ufw ")]
if rc or changes != ["ufw allow 443/tcp", "ufw delete allow 22/tcp"]:
    fail("active firewall drift must only add the missing rule and remove the stale grant")

# Bracket both address families, nonstandard server port, missing data and console override.
v6_args = [*ARGS, "--admin-cidr", "2001:db8:1::/64", "--ssh-port", "2222"]
for desc, sess, args, accepted in (
    ("outside IPv4", {"SSH_CLIENT": "192.0.2.8 50022 22"}, ARGS, False),
    ("IPv6 outside IPv4", {"SSH_CONNECTION": "2001:db8::8 51000 2001:db8::1 22"}, ARGS, False),
    ("inside IPv6", {"SSH_CONNECTION": "2001:db8:1::8 51000 2001:db8::1 2222"}, v6_args, True),
    ("outside IPv6", {"SSH_CLIENT": "2001:db8:2::8 51000 2222"}, v6_args, False),
    ("server port mismatch", {"SSH_CLIENT": "198.51.100.7 22 2222"}, ARGS, False),
    ("incomplete session", {"SSH_CONNECTION": "198.51.100.7 22"}, ARGS, False),
    ("unknown session", {}, ARGS, False),
    ("remote with console flag", {"SSH_TTY": "/dev/pts/0"}, [*ARGS, "--console"], False),
    ("console", {"SUDO_TTY": "/dev/tty1"}, [*ARGS, "--console"], True),
):
    rc, out = run(os.path.join(work, "ssh-" + desc), args=args, session=sess)
    if rc != (0 if accepted else 4) or (not accepted and "[dry-run] ufw " in out):
        fail("SSH preflight: %s (exit %s; expected %s)" % (desc, rc, 0 if accepted else 4))

# --- rotation: add keeps old, drop removes it, last pair is kept ------------
rc, add_out = run(r1, "--add-key", args=[])
lines = read(keys_path).splitlines()
if rc != 0 or len(lines) != 2 or lines[1] != key_lines[0] or lines[0].split(":")[0] == key:
    fail("--add-key must put a new pair in front and keep the old one")
    done()
if any(value in add_out for line in lines for value in line.split(": ")):
    fail("piped key rotation disclosed a credential")

# Interrupt the real atomic key-file replacement, then retry through both CLI modes.
bin_dir = Path(work, "interrupt-bin")
bin_dir.mkdir()
mv = bin_dir / "mv"
mv.write_text('#!/bin/bash\n' + shutil.which("mv") + ' "$@" || exit $?\n'
              + '[[ "${!#}" != */keys.yaml ]] || exit 79\n')
mv.chmod(0o755)
class Validator(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path != "/rtc/validate":
            self.send_error(404)
            return
        token = self.headers["Authorization"].removeprefix("Bearer ").encode()
        header, payload, sig = token.split(b".")
        claims = json.loads(base64.urlsafe_b64decode(payload + b"==="))
        issuer = claims["iss"]
        pair = self.server.active_keys.get(issuer)
        status, body = 401, "invalid API key: " + issuer
        if pair:
            signed = hmac.new(pair.encode(), header + b"." + payload, hashlib.sha256).digest()
            if hmac.compare_digest(signed, base64.urlsafe_b64decode(sig + b"===")) and claims["video"]["roomJoin"]:
                status, body = 200, "success"
            else:
                body = "invalid token"
        self.server.requests.append((issuer, status))
        self.send_response(status)
        self.end_headers()
        self.wfile.write(body.encode())

    def log_message(self, *args):
        pass  # keep fixture credentials out of test logs

server = HTTPServer(("127.0.0.1", 0), Validator)
thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
thread.start()
probe = 'verify_revocation() { probe_revocation "$1" %d; }' % server.server_port
remaining = lines[0].split(": ")[0]
for mode in ("drop", "install"):
    root = Path(work, "resume-" + mode)
    shutil.copytree(r1, root)
    keyfile = root / "etc/oort-livekit/keys.yaml"
    marker = keyfile.with_name("drop.pending")
    rc, _ = run(root, "--drop-key", key, args=[], env={"PATH": str(bin_dir) + ":" + os.environ["PATH"]})
    if rc != 79 or keyfile.read_text().splitlines() != lines[:1]:
        fail("revocation interruption did not reach the key-file replacement")
    if not marker.exists() or marker.read_text().splitlines() != [key] or stat.S_IMODE(marker.stat().st_mode) != 0o600:
        fail("interrupted revocation lacks its 0600 identifier-only marker")
    retry_args = ["--drop-key", key] if mode == "drop" else ARGS
    server.active_keys = dict(line.split(": ") for line in lines)
    server.requests = []
    rc, _ = run(root, args=retry_args, setup=probe)
    if rc == 0 or not marker.exists() or server.requests != [(remaining, 200), (key, 401)]:
        fail("a generic signature 401 while the old key is loaded must keep revocation pending")
    server.requests = []
    del server.active_keys[key]
    rc, out = run(root, args=retry_args, setup=probe)
    if server.requests != [(remaining, 200), (key, 401)]:
        fail("revocation retry must verify the remaining and retired keys")
    if rc or marker.exists() or "livekit" not in out or "restart livekit" not in out:
        fail("interrupted revocation did not finish via " + mode)
    if key in out:
        fail("revocation retry printed the retired key identifier")

server.shutdown()
server.server_close()
thread.join()

rc, drop_out = run(r1, "--drop-key", key, args=[])
if key in drop_out:
    fail("key removal printed the retired key identifier")
after = read(keys_path).splitlines()
if rc != 0 or after != lines[:1]:
    fail("--drop-key OLD must leave only the new pair")
rc, _ = run(r1, "--drop-key", after[0].split(":")[0], args=[])
if rc == 0 or read(keys_path).splitlines() != after:
    fail("--drop-key must refuse to remove the last pair")

# --- inputs that would open the server or hide it ----------------------------
for bad, why in ((["--admin-cidr", "0.0.0.0/0"], "SSH from everyone"),
                 (["--node-ip", "10.0.0.5"], "a private node IP"),
                 (["--node-ip", "169.254.169.254"], "a link-local node IP")):
    args = list(ARGS)
    i = args.index(bad[0])
    args[i + 1] = bad[1]
    rc, _ = run(os.path.join(work, "bad"), args=args)
    if rc == 0:
        fail("installer accepted %s" % why)

done()
PY
}

contract "$INSTALL" || fail "contract broken (see lines above)"
pass "contract: ports ①, loopback 7880 ②, two names ③, keys/print ④, no team secrets ⑤, one UDP range ⑥, room cap ⑦, image pin ⑧, TURN inward ⑪, no user-data ⑫, re-run keeps keys, rotation"

[ "$PROVE_RED" -eq 1 ] || exit 0

# mutate NAME OLD NEW: copy the installer with exactly one edit and require red.
MUTANTS=0
mutate() {
  local name="$1" old="$2" new="$3" copy="$TMP/install.$1.sh"
  python3 - "$INSTALL" "$copy" "$old" "$new" <<'PY' || fail "mutant $name: anchor not found"
import sys
src, dst, old, new = sys.argv[1:5]
text = open(src, encoding="utf-8").read()
if old not in text:
    sys.exit(1)
open(dst, "w", encoding="utf-8").write(text.replace(old, new))
PY
  if contract "$copy" >"$TMP/$name.out" 2>&1; then
    cat "$TMP/$name.out" >&2
    fail "mutant $name stayed green"
  fi
  grep -Fq -- "${4:-  - }" "$TMP/$name.out" || fail "mutant $name missed the expected contract failure"
  MUTANTS=$((MUTANTS + 1))
  pass "RED mutant $name: $(grep -m1 '^  - ' "$TMP/$name.out" | cut -c1-140)"
}

mutate extra-port '("80/tcp", "443/tcp", *sys.argv[5:])' '("80/tcp", "443/tcp", "7880/tcp", *sys.argv[5:])'
mutate bind-all $'bind_addresses:\n  - 127.0.0.1' $'bind_addresses:\n  - 0.0.0.0'
mutate same-domain-check 'if [ "$SIGNAL_DOMAIN" = "$TURN_DOMAIN" ]; then' 'if false; then'
mutate udp-range-drift '  port_range_end: ${UDP_PORT_END}' '  port_range_end: 50100'
mutate room-cap $'room:\n  max_participants: ${MAX_PARTICIPANTS}\n' ''
mutate image-drift 'LIVEKIT_IMAGE="livekit/livekit-server:v1.13.3"' 'LIVEKIT_IMAGE="livekit/livekit-server:v1.13.4"'
mutate key-reuse 'if [ -s "$P_KEYS" ]; then' 'if false; then'
mutate print-to-pipe 'stdout_is_terminal() { [ -t 1 ]; }' 'stdout_is_terminal() { return 0; }'
mutate plaintext-url "printf 'MOMO_LIVEKIT_URL=wss://%s" "printf 'MOMO_LIVEKIT_URL=ws://%s"
mutate turn-inward '  external_tls: true' $'  external_tls: true\n  allow_restricted_peer_cidrs:\n    - 0.0.0.0/0'
mutate team-secret 'SSH_PORT=${SSH_PORT}' $'SSH_PORT=${SSH_PORT}\nDATABASE_URL='
mutate key-mode 'chmod 600' 'chmod 644'
mutate explicit-print-leak 'print) do_print "$1"' 'print) do_print true' 'piped --print-credentials'
mutate reset-active 'for rule in wanted:' $'if active:\n    apply("--force", "reset")\nfor rule in wanted:' 'identical firewall rules'
mutate omit-ssh-port 'if port != int(sys.argv[2]):' 'if False:' 'server port mismatch'
mutate clear-pending-early '  verify_revocation "$retired"' $'  rm -- "$P_PENDING"\n  verify_revocation "$retired"' 'must keep revocation pending'
pass "prove-red: $MUTANTS mutants, each caught"
