#!/usr/bin/env bash
# oort huddle media server — one-line installer for a UDP-capable host.
#
# ADR-0122 addendum 2026-11-30 (D-H10..D-H17) · issue #2799.
# Puts LiveKit (with its built-in TURN) on an operator-owned Ubuntu LTS server,
# behind a layer-4 Caddy that terminates TLS on 443 for two DIFFERENT names:
#   signal domain  -> LiveKit HTTPS/WSS (loopback :7880)
#   TURN domain    -> LiveKit TURN/TLS  (:5349 plain behind Caddy, external_tls)
# The team server (api + notifier) stays where it is and only receives three
# values — MOMO_LIVEKIT_URL / MOMO_LIVEKIT_API_KEY / MOMO_LIVEKIT_API_SECRET.
#
# What this script holds on purpose:
#   * the key pair is generated ON this machine into a 0600 key file; it is
#     never written to argv, the environment, a log, or a compose file
#   * a re-run never replaces an existing key pair (that would cut every call
#     and desync the team server); rotation is the explicit --add-key/--drop-key
#   * the firewall is the closed list of D-H12, nothing else; 7880 stays on
#     loopback and is never opened
#   * the secret is printed only to a terminal, including with --print-credentials,
#     so running this under cloud-init or a pipe never lands it in a log
#
# Usage (on the server, as root over SSH — the SSH session is checked before the firewall changes;
# with sudo, keep it: `sudo --preserve-env=SSH_CONNECTION bash install.sh …`):
#   bash install.sh --signal-domain livekit.example.com \
#     --turn-domain turn.livekit.example.com --admin-cidr 198.51.100.7/32
#   sudo bash install.sh --print-credentials
#   sudo bash install.sh --add-key            # rotation step 1 (D-H13)
#   sudo bash install.sh --drop-key API_KEY   # rotation step 3
# Rendering check (no root, no network, nothing written outside DIR):
#   bash install.sh --dry-run --root DIR --signal-domain ... --turn-domain ... \
#     --admin-cidr ... --node-ip ...
set -euo pipefail

# --- pinned values: one place each -----------------------------------------
# Must equal the huddle profile image in infra/rust/docker-compose.rust.yml
# (infra/livekit-udp/tests/test_install.sh fails when the two drift).
LIVEKIT_IMAGE="livekit/livekit-server:v1.13.3"
# LiveKit's own Caddy build with the layer4 module (Apache-2.0), pinned by digest.
CADDY_IMAGE="livekit/caddyl4:v2.11.3@sha256:9dd090159a6042a907dbff0ce9dda27a21d2a559dc7b03b60a8e6b1b60b8348e"
API_PORT=7880            # loopback only; reached through 443
RTC_TCP_PORT=7881        # ICE-TCP for networks that drop UDP
TURN_UDP_PORT=3478
TURN_TLS_INNER_PORT=5349 # plain TCP behind Caddy (external_tls); the firewall keeps it closed
UDP_PORT_START=50000     # one value feeds both the firewall and livekit.yaml
UDP_PORT_END=50199
MAX_PARTICIPANTS=15      # ADR-0122 D3 N<=15
LIVEKIT_MEM_LIMIT="1g"
COMPOSE_PROJECT="oort-livekit"

usage() {
  cat <<'USAGE'
install.sh — oort huddle media server (LiveKit + built-in TURN) on Ubuntu LTS

Install / re-apply (as root over SSH; with sudo use `sudo --preserve-env=SSH_CONNECTION bash install.sh …`
so the SSH session can be checked — otherwise it stops with exit 4 before touching the firewall):
  bash install.sh --signal-domain NAME --turn-domain NAME --admin-cidr CIDR
                       [--ssh-port N] [--node-ip IPV4] [--console]
Credentials and rotation (after install):
  sudo bash install.sh --print-credentials
  sudo bash install.sh --add-key
  sudo bash install.sh --drop-key API_KEY
Rendering check without touching the machine:
  bash install.sh --dry-run --root DIR ... (same flags; --node-ip required)

--signal-domain  name the clients and the team server use (wss://NAME)
--turn-domain    a DIFFERENT name for TURN/TLS on 443; both must point here
--admin-cidr     the only IPv4 or IPv6 source allowed to reach SSH (e.g. 198.51.100.7/32)
--ssh-port       SSH port kept open for --admin-cidr (default 22)
--console        permit installation from the local system or serial console
--node-ip        public IPv4 LiveKit advertises (default: the source address of
                 the default route; a private address is refused)
USAGE
}

die() {
  printf '[oort-livekit] error: %s\n' "$1" >&2
  exit "${2:-1}"
}
note() { printf '[oort-livekit] %s\n' "$*"; }

MODE="install"
DRY_RUN=0
CONSOLE=0
ROOT=""
SIGNAL_DOMAIN=""
TURN_DOMAIN=""
ADMIN_CIDR=""
SSH_PORT="22"
NODE_IP=""
DROP_KEY=""

need_value() { [ "$#" -ge 2 ] && [ -n "$2" ] || die "$1 needs a value" 2; }

while [ "$#" -gt 0 ]; do
  case "$1" in
    --signal-domain) need_value "$@"; SIGNAL_DOMAIN="$2"; shift 2 ;;
    --turn-domain) need_value "$@"; TURN_DOMAIN="$2"; shift 2 ;;
    --admin-cidr) need_value "$@"; ADMIN_CIDR="$2"; shift 2 ;;
    --ssh-port) need_value "$@"; SSH_PORT="$2"; shift 2 ;;
    --node-ip) need_value "$@"; NODE_IP="$2"; shift 2 ;;
    --root) need_value "$@"; ROOT="$2"; shift 2 ;;
    --console) CONSOLE=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    --print-credentials) MODE="print"; shift ;;
    --add-key) MODE="add-key"; shift ;;
    --drop-key) need_value "$@"; MODE="drop-key"; DROP_KEY="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; die "unknown argument: $1" 2 ;;
  esac
done

if [ -n "$ROOT" ] && [ "$DRY_RUN" -ne 1 ]; then
  die "--root is only for --dry-run" 2
fi
if [ "$DRY_RUN" -eq 1 ]; then
  [ -n "$ROOT" ] || die "--dry-run needs --root DIR" 2
  mkdir -p "$ROOT"
  ROOT="$(cd "$ROOT" && pwd -P)"
  [ "$ROOT" != / ] || die "--dry-run needs an isolated root" 2
fi

INSTALL_DIR="/opt/oort-livekit"
SECRET_DIR="/etc/oort-livekit"
KEYS_FILE="$SECRET_DIR/keys.yaml"
P_INSTALL="$ROOT$INSTALL_DIR"
P_SECRET_DIR="$ROOT$SECRET_DIR"
P_KEYS="$ROOT$KEYS_FILE"
P_PENDING="$P_SECRET_DIR/drop.pending"
P_SETTINGS="$P_INSTALL/settings.conf"
DRY_LOG="$ROOT/dry-run.log"

# Every side effect on the machine goes through run(). Never hand it a secret.
run() {
  if [ "$DRY_RUN" -eq 1 ]; then
    printf '%s\n' "$*" >>"$DRY_LOG"
    printf '[dry-run] %s\n' "$*"
  else
    "$@"
  fi
}

# --- validation -------------------------------------------------------------
DOMAIN_RE='^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$'
norm_domain() {
  local d
  d="$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')"
  printf '%s' "${d%.}"
}

ipv4_ok() {
  local ip="$1" o
  [[ "$ip" =~ ^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$ ]] || return 1
  for o in "${BASH_REMATCH[@]:1}"; do
    [ "$((10#$o))" -le 255 ] || return 1
  done
}

# Loopback, RFC 1918, link-local, CGNAT, unspecified, multicast: LiveKit would
# advertise an address the internet cannot reach and calls fail silently (#1856).
ipv4_is_public() {
  local a b
  IFS=. read -r a b _ _ <<<"$1"
  case "$a" in
    0|10|127) return 1 ;;
    100) [ "$b" -ge 64 ] && [ "$b" -le 127 ] && return 1 ;;
    169) [ "$b" -eq 254 ] && return 1 ;;
    172) [ "$b" -ge 16 ] && [ "$b" -le 31 ] && return 1 ;;
    192) [ "$b" -eq 168 ] && return 1 ;;
  esac
  [ "$a" -lt 224 ]
}

validate_install_args() {
  [ -n "$SIGNAL_DOMAIN" ] || die "--signal-domain is required" 2
  [ -n "$TURN_DOMAIN" ] || die "--turn-domain is required" 2
  [ -n "$ADMIN_CIDR" ] || die "--admin-cidr is required (the only address allowed to SSH in)" 2
  SIGNAL_DOMAIN="$(norm_domain "$SIGNAL_DOMAIN")"
  TURN_DOMAIN="$(norm_domain "$TURN_DOMAIN")"
  [[ "$SIGNAL_DOMAIN" =~ $DOMAIN_RE ]] || die "--signal-domain is not a domain name: $SIGNAL_DOMAIN" 2
  [[ "$TURN_DOMAIN" =~ $DOMAIN_RE ]] || die "--turn-domain is not a domain name: $TURN_DOMAIN" 2
  # D-H12: 443 is shared by signal and TURN/TLS and split by name, and the web
  # client rewrites a TURN/TLS host equal to the signal host to port 8443.
  if [ "$SIGNAL_DOMAIN" = "$TURN_DOMAIN" ]; then
    die "--signal-domain and --turn-domain must be different names (ADR-0122 D-H12)" 3
  fi
  [[ "$SSH_PORT" =~ ^[0-9]{1,5}$ ]] && [ "$SSH_PORT" -ge 1 ] && [ "$SSH_PORT" -le 65535 ] ||
    die "--ssh-port must be 1..65535" 2
  SSH_PORT="$((10#$SSH_PORT))"
  case "$SSH_PORT" in
    80|443|"$API_PORT"|"$RTC_TCP_PORT"|"$TURN_TLS_INNER_PORT") die "--ssh-port $SSH_PORT collides with a media server port" 2 ;;
  esac
}

detect_node_ip() {
  ip -4 route get 1.1.1.1 2>/dev/null | awk '{for (i = 1; i < NF; i++) if ($i == "src") { print $(i + 1); exit }}'
}

validate_node_ip() {
  if [ -z "$NODE_IP" ]; then
    [ "$DRY_RUN" -eq 0 ] || die "--dry-run needs --node-ip" 2
    NODE_IP="$(detect_node_ip || true)"
    [ -n "$NODE_IP" ] || die "could not detect this server's IPv4 address; pass --node-ip" 2
  fi
  ipv4_ok "$NODE_IP" || die "--node-ip must be an IPv4 address: $NODE_IP" 2
  ipv4_is_public "$NODE_IP" ||
    die "node IP $NODE_IP is not a public address; pass the server's public IPv4 with --node-ip" 2
}

require_root() {
  [ "$(id -u)" -eq 0 ] || die "run as root (sudo bash install.sh ...)" 1
}

require_ubuntu() {
  [ -r /etc/os-release ] || die "cannot read /etc/os-release; this installer targets Ubuntu LTS" 1
  local id ver
  id="$(sed -n 's/^ID=//p' /etc/os-release | tr -d '"')"
  ver="$(sed -n 's/^VERSION_ID=//p' /etc/os-release | tr -d '"')"
  [ "$id" = "ubuntu" ] || die "this installer targets Ubuntu LTS (found ID=$id)" 1
  case "$ver" in
    22.04|24.04|26.04) ;;
    *) die "this installer targets Ubuntu 22.04/24.04/26.04 LTS (found $ver)" 1 ;;
  esac
}

# Refuse to enable a firewall that would lock out the SSH session running us.
guard_ssh_lockout() {
  ADMIN_CIDR="$(python3 - "$ADMIN_CIDR" <<'PY'
import ipaddress, sys
try:
    net = ipaddress.ip_network(sys.argv[1], strict=False)
    if net.prefixlen < (8 if net.version == 4 else 32):
        raise ValueError
except ValueError:
    sys.exit("expected an IPv4 /8../32 or IPv6 /32../128 admin network")
print(net)
PY
  )" || die "invalid --admin-cidr" 2
  if [ -z "${SSH_CONNECTION:-}${SSH_CLIENT:-}" ]; then
    local device="${SUDO_TTY:-}"
    if [ "$CONSOLE" -eq 1 ] && [ -z "${SSH_TTY:-}" ]; then
      [ -n "$device" ] || device="$(tty 2>/dev/null || true)"
      [[ "$device" =~ ^/dev/(console|tty[0-9]+|ttyS[0-9]+|ttyAMA[0-9]+|hvc[0-9]+)$ ]] && return 0
    fi
    die "cannot verify SSH address and server port; preserve SSH_CONNECTION with sudo, or use --console at the local console" 4
  fi
  python3 - "$ADMIN_CIDR" "$SSH_PORT" <<'PY' || exit 4
import ipaddress, os, sys
network = ipaddress.ip_network(sys.argv[1])
for name, size in (("SSH_CONNECTION", 4), ("SSH_CLIENT", 3)):
    if name not in os.environ:
        continue
    fields = os.environ[name].split()
    try:
        if len(fields) != size:
            raise ValueError
        client = ipaddress.ip_address(fields[0])
        if not 0 < int(fields[1]) <= 65535:
            raise ValueError
        if size == 4:
            ipaddress.ip_address(fields[2])
        port = int(fields[-1])
    except ValueError:
        sys.exit("cannot verify SSH address and server port in " + name)
    if client not in network:
        sys.exit("SSH client is outside --admin-cidr; firewall unchanged")
    if port != int(sys.argv[2]):
        sys.exit("SSH server port differs from --ssh-port; firewall unchanged")
PY
}

# --- keys -------------------------------------------------------------------
rand_alnum() {
  local n="$1" raw=""
  while [ "${#raw}" -lt "$n" ]; do
    raw="$raw$(head -c 256 /dev/urandom | LC_ALL=C tr -dc 'A-Za-z0-9')"
  done
  printf '%s' "${raw:0:$n}"
}

ensure_secret_dir() {
  if [ "$DRY_RUN" -eq 1 ]; then
    mkdir -p "$P_SECRET_DIR"
  else
    install -d -m 700 -o root -g root "$P_SECRET_DIR"
  fi
  chmod 700 "$P_SECRET_DIR"
}

# Writes a NEW pair as the first line; with "keep", the existing pairs follow.
# The secret only ever passes through printf (a builtin) into a 0600 file.
write_new_pair() {
  local keep="$1" key secret tmp
  key="API$(rand_alnum 12)"
  secret="$(rand_alnum 48)"
  tmp="$P_SECRET_DIR/.keys.yaml.$$"
  (
    umask 077
    {
      printf '%s: %s\n' "$key" "$secret"
      if [ "$keep" = "keep" ]; then cat "$P_KEYS"; fi
    } >"$tmp"
  )
  chmod 600 "$tmp"
  mv -f "$tmp" "$P_KEYS"
}

first_key() { sed -n '1s/:.*$//p' "$P_KEYS"; }
first_secret() { sed -n '1s/^[^:]*: //p' "$P_KEYS"; }

# --- rendering --------------------------------------------------------------
render_livekit_yaml() {
  cat <<EOF
# Rendered by infra/livekit-udp/install.sh (#2799). Re-run the installer to change it.
port: ${API_PORT}
# The API/signal port is never public: Caddy reaches it on loopback (D-H12).
bind_addresses:
  - 127.0.0.1
# Key pairs live in a 0600 file, not in this file, argv or the environment.
key_file: /etc/livekit/keys.yaml
rtc:
  tcp_port: ${RTC_TCP_PORT}
  port_range_start: ${UDP_PORT_START}
  port_range_end: ${UDP_PORT_END}
  use_external_ip: false
  node_ip: ${NODE_IP}
room:
  max_participants: ${MAX_PARTICIPANTS}
turn:
  enabled: true
  domain: ${TURN_DOMAIN}
  udp_port: ${TURN_UDP_PORT}
  tls_port: ${TURN_TLS_INNER_PORT}
  external_tls: true
  # TURN never relays inward (ADR-0122 D-H11 invariant 11). LiveKit already
  # refuses loopback, RFC 1918, link-local (incl. 169.254.169.254) and
  # multicast peers; never add allow_restricted_peer_cidrs. These two ranges
  # are not in that default but are inward-facing on some hosts.
  deny_peer_cidrs:
    - 0.0.0.0/8
    - 100.64.0.0/10
logging:
  level: info
EOF
}

render_caddy_yaml() {
  cat <<EOF
# Rendered by infra/livekit-udp/install.sh (#2799). Shape follows LiveKit's VM
# generator (github.com/livekit/deploy generate/templates/caddy.go, Apache-2.0).
logging:
  logs:
    default:
      level: INFO
storage:
  module: file_system
  root: /data
apps:
  tls:
    certificates:
      automate:
        - ${SIGNAL_DOMAIN}
        - ${TURN_DOMAIN}
  layer4:
    servers:
      main:
        listen: [":443"]
        routes:
          - match:
              - tls:
                  sni:
                    - "${TURN_DOMAIN}"
            handle:
              - handler: tls
              - handler: proxy
                upstreams:
                  - dial: ["127.0.0.1:${TURN_TLS_INNER_PORT}"]
          - match:
              - tls:
                  sni:
                    - "${SIGNAL_DOMAIN}"
            handle:
              - handler: tls
                connection_policies:
                  - alpn: ["http/1.1"]
              - handler: proxy
                upstreams:
                  - dial: ["127.0.0.1:${API_PORT}"]
EOF
}

render_compose_yaml() {
  cat <<EOF
# Rendered by infra/livekit-udp/install.sh (#2799). Host networking: ports
# published by Docker bypass ufw; host networking keeps the firewall in charge.
name: ${COMPOSE_PROJECT}
services:
  caddy:
    image: ${CADDY_IMAGE}
    command: run --config /etc/caddy.yaml --adapter yaml
    restart: unless-stopped
    network_mode: host
    volumes:
      - ${INSTALL_DIR}/caddy.yaml:/etc/caddy.yaml:ro
      - ${INSTALL_DIR}/caddy_data:/data
  livekit:
    image: ${LIVEKIT_IMAGE}
    command: --config /etc/livekit.yaml
    restart: unless-stopped
    network_mode: host
    mem_limit: ${LIVEKIT_MEM_LIMIT}
    volumes:
      - ${INSTALL_DIR}/livekit.yaml:/etc/livekit.yaml:ro
      - ${KEYS_FILE}:/etc/livekit/keys.yaml:ro
EOF
}

render_settings() {
  cat <<EOF
# Non-secret install settings (read by --print-credentials). #2799
SIGNAL_DOMAIN=${SIGNAL_DOMAIN}
TURN_DOMAIN=${TURN_DOMAIN}
NODE_IP=${NODE_IP}
ADMIN_CIDR=${ADMIN_CIDR}
SSH_PORT=${SSH_PORT}
EOF
}

# install_rendered NAME FUNCTION DEST: replaces DEST only when the content
# moved, and records CHANGED_<NAME>=1 when an existing file was replaced.
# compose/settings are written through printf -v too; `up -d` itself picks up
# a changed compose file, and settings.conf is read by no container.
CHANGED_livekit=0
CHANGED_caddy=0
# shellcheck disable=SC2034
CHANGED_compose=0
# shellcheck disable=SC2034
CHANGED_settings=0
install_rendered() {
  local name="$1" fn="$2" dest="$3" tmp
  tmp="$dest.new.$$"
  "$fn" >"$tmp"
  chmod 644 "$tmp"
  if [ -f "$dest" ] && cmp -s "$tmp" "$dest"; then
    rm -f "$tmp"
    return 0
  fi
  if [ -f "$dest" ]; then
    printf -v "CHANGED_$name" '%s' 1
  fi
  mv -f "$tmp" "$dest"
}

# --- firewall (D-H12 closed list) ------------------------------------------
apply_firewall() {
  if [[ "$ADMIN_CIDR" == *:* ]] && [ "$DRY_RUN" -eq 0 ]; then
    grep -Eq '^IPV6=yes$' /etc/default/ufw || die "UFW IPv6 is disabled; cannot preserve SSH access" 4
  fi
  LC_ALL=C python3 - "$DRY_RUN" "$ROOT" "$ADMIN_CIDR" "$SSH_PORT" \
    "$RTC_TCP_PORT/tcp" "$TURN_UDP_PORT/udp" "$UDP_PORT_START:$UDP_PORT_END/udp" <<'PY'
import ipaddress, re, shlex, subprocess, sys
from pathlib import Path

dry = sys.argv[1] == "1"
root = Path(sys.argv[2])
network = ipaddress.ip_network(sys.argv[3])
source = str(network.network_address if network.num_addresses == 1 else network)
wanted = [("allow", "from", source, "to", "any", "port", sys.argv[4], "proto", "tcp")]
wanted += [("allow", port) for port in ("80/tcp", "443/tcp", *sys.argv[5:])]

def inspect(args, fixture, initial):
    if dry:
        path = root / fixture
        return path.read_text() if path.exists() else initial
    return subprocess.check_output(["ufw", *args], text=True)

def apply(*args):
    if dry:
        cmd = shlex.join(["ufw", *args])
        with (root / "dry-run.log").open("a") as log:
            print(cmd, file=log)
        print("[dry-run]", cmd)
    else:
        subprocess.run(["ufw", *args], check=True)

header = "Added user rules (see 'ufw status' for running firewall):"
added = inspect(["show", "added"], "ufw-added.txt", header + "\n(None)").splitlines()
if not added or added[0] != header:
    sys.exit("cannot read existing UFW rules")
existing = []
for line in added[1:]:
    if not line.strip() or line == "(None)":
        continue
    fields = shlex.split(line)
    if len(fields) < 3 or fields[0] != "ufw" or fields[1] not in ("allow", "deny", "reject", "limit", "route"):
        sys.exit("unrecognized UFW rule")
    rule = fields[1:]
    if "comment" in rule:
        rule = rule[:rule.index("comment")]
    if rule[:3] == ["allow", "from", str(network)]:
        rule[2] = source
    existing.append(tuple(rule))

status = inspect(["status", "verbose"], "ufw-status.txt", "Status: inactive")
active = "Status: active" in status.splitlines()
defaults = re.search(r"^Default: (\w+) \(incoming\), (\w+) \(outgoing\)", status, re.M)
if (active and not defaults) or (not active and "Status: inactive" not in status.splitlines()):
    sys.exit("cannot determine UFW state and defaults")
# Install the verified SSH grant before tightening defaults or retiring any rule.
for rule in wanted:
    if rule not in existing:
        apply(*rule)
if not active or defaults[1] != "deny":
    apply("default", "deny", "incoming")
if not active or defaults[2] != "allow":
    apply("default", "allow", "outgoing")
for rule in existing:
    if rule not in wanted:
        if rule[0] == "route":
            apply("route", "delete", *rule[1:])
        else:
            apply("delete", *rule)
if not active:
    apply("--force", "enable")
if dry:
    (root / "ufw-added.txt").write_text(header + "\n" + "".join(shlex.join(["ufw", *r]) + "\n" for r in wanted))
    (root / "ufw-status.txt").write_text("Status: active\nDefault: deny (incoming), allow (outgoing)\n")
PY
}

compose() {
  run docker compose -p "$COMPOSE_PROJECT" -f "$INSTALL_DIR/docker-compose.yml" "$@"
}

wait_healthy() {
  [ "$DRY_RUN" -eq 0 ] || return 0
  local _
  for _ in $(seq 1 45); do
    if curl -fsS -o /dev/null "http://127.0.0.1:$API_PORT/"; then
      return 0
    fi
    sleep 2
  done
  die "LiveKit did not answer on 127.0.0.1:$API_PORT; see: docker compose -p $COMPOSE_PROJECT logs livekit" 5
}

warn_dns() {
  [ "$DRY_RUN" -eq 0 ] || return 0
  local d got
  for d in "$SIGNAL_DOMAIN" "$TURN_DOMAIN"; do
    # getent exits non-zero for a name that does not resolve yet — the very
    # case this warning is for — so it must not end the script under set -e.
    got="$(getent ahostsv4 "$d" 2>/dev/null | awk 'NR == 1 { print $1 }' || true)"
    if [ "$got" != "$NODE_IP" ]; then
      note "WARN: $d resolves to '${got:-nothing}', not $NODE_IP — certificates cannot be issued until both A records point here"
    fi
  done
}

warn_sshd() {
  [ "$DRY_RUN" -eq 0 ] || return 0
  command -v sshd >/dev/null 2>&1 || return 0
  local t
  t="$(sshd -T 2>/dev/null || true)"
  grep -qi '^passwordauthentication no' <<<"$t" ||
    note "WARN: SSH password login is on — turn it off (infra/livekit-udp/README.md)"
  grep -qi '^permitrootlogin no' <<<"$t" ||
    note "WARN: SSH root login is on — turn it off once your own key user works (README)"
}

print_credentials() {
  if ! "$1"; then
    note "to view credentials, run sudo bash install.sh --print-credentials in an SSH terminal"
    return 0
  fi
  local signal key secret
  signal="$(sed -n 's/^SIGNAL_DOMAIN=//p' "$P_SETTINGS")"
  key="$(first_key)"
  secret="$(first_secret)"
  [ -n "$signal" ] && [ -n "$key" ] && [ -n "$secret" ] ||
    die "install settings or key file are missing; run the installer first" 1
  printf '\nPut these three values on the team server (api AND notifier, as sealed variables):\n'
  printf 'MOMO_LIVEKIT_URL=wss://%s\n' "$signal"
  printf 'MOMO_LIVEKIT_API_KEY=%s\n' "$key"
  printf 'MOMO_LIVEKIT_API_SECRET=%s\n' "$secret"
}

stdout_is_terminal() { [ -t 1 ]; }

# --- modes ------------------------------------------------------------------
do_install() {
  validate_install_args
  if [ "$DRY_RUN" -eq 0 ]; then
    require_root
    require_ubuntu
  fi
  if [ -f "$P_PENDING" ]; then resume_drop; fi
  validate_node_ip

  if [ "$DRY_RUN" -eq 0 ]; then
    # A fresh VM's first-boot upgrades can hold the dpkg lock for minutes.
    run apt-get -o DPkg::Lock::Timeout=300 update
    if ! command -v python3 >/dev/null 2>&1; then
      run env DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=300 install -y python3
    fi
  fi
  guard_ssh_lockout
  if [ "$DRY_RUN" -eq 0 ]; then
    if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
      run env DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=300 install -y ufw curl ca-certificates python3
    else
      run env DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=300 install -y docker.io docker-compose-v2 ufw curl ca-certificates python3
    fi
    run systemctl enable --now docker
  fi

  if [ "$DRY_RUN" -eq 1 ]; then
    mkdir -p "$P_INSTALL"
  else
    install -d -m 755 "$P_INSTALL"
  fi
  ensure_secret_dir

  local keys_state="preserved"
  if [ -s "$P_KEYS" ]; then
    note "key file exists — keeping the current key pair (rotate with --add-key/--drop-key)"
  else
    write_new_pair new
    keys_state="created"
  fi
  chmod 600 "$P_KEYS"

  install_rendered livekit render_livekit_yaml "$P_INSTALL/livekit.yaml"
  install_rendered caddy render_caddy_yaml "$P_INSTALL/caddy.yaml"
  install_rendered compose render_compose_yaml "$P_INSTALL/docker-compose.yml"
  install_rendered settings render_settings "$P_SETTINGS"

  apply_firewall
  compose up -d
  # A changed bind-mounted file does not recreate a running container.
  if [ "$CHANGED_livekit" -eq 1 ]; then compose restart livekit; fi
  if [ "$CHANGED_caddy" -eq 1 ]; then compose restart caddy; fi
  wait_healthy
  warn_dns
  warn_sshd

  note "media server is up: wss://$SIGNAL_DOMAIN (TURN/TLS $TURN_DOMAIN:443, UDP $UDP_PORT_START-$UDP_PORT_END)"
  if [ "$keys_state" = "created" ]; then
    print_credentials "$1"
  else
    note "key pair unchanged; the team server values stay the same (--print-credentials shows them)"
  fi
}

require_installed() {
  [ -s "$P_KEYS" ] || die "no key file at $KEYS_FILE; run the installer first" 1
  [ -f "$P_SETTINGS" ] || die "no settings at $INSTALL_DIR/settings.conf; run the installer first" 1
}

do_print() {
  [ "$DRY_RUN" -eq 1 ] || require_root
  require_installed
  print_credentials "$1"
}

do_add_key() {
  [ "$DRY_RUN" -eq 1 ] || require_root
  require_installed
  if [ -f "$P_PENDING" ]; then resume_drop; fi
  write_new_pair keep
  note "added a key in front of the old pair(s); restarting LiveKit (calls in progress drop — pick a time with no huddle)"
  compose restart livekit
  wait_healthy
  print_credentials "$1"
  note "next: put the new values on the team server (api and notifier), wait 10 minutes (token lifetime), then --drop-key <old key>"
}

# The pinned server rejects an unknown issuer before verifying its signature.
# Match that specific response: a generic 401 can also mean a stale key is loaded.
probe_revocation() {
  python3 - "$P_KEYS" "$1" "$2" <<'PY'
import base64, hashlib, hmac, http.client, json, secrets, sys, time

path, retired, port = sys.argv[1:]
with open(path) as keys:
    current, secret = keys.readline().strip().split(": ")

def encode(value):
    return base64.urlsafe_b64encode(value).rstrip(b"=")

def validate(issuer, signer):
    claims = {"iss": issuer, "sub": "rotation-check", "exp": int(time.time()) + 60,
              "video": {"roomJoin": True, "room": "rotation-check"}}
    data = encode(b'{"alg":"HS256","typ":"JWT"}') + b"." + encode(json.dumps(claims).encode())
    token = data + b"." + encode(hmac.new(signer, data, hashlib.sha256).digest())
    conn = http.client.HTTPConnection("127.0.0.1", int(port), timeout=5)
    try:
        conn.request("GET", "/rtc/validate", headers={"Authorization": "Bearer " + token.decode()})
        response = conn.getresponse()
        return response.status, response.read(512)
    finally:
        conn.close()

if validate(current, secret.encode())[0] != 200:
    sys.exit("LiveKit did not accept the remaining key; revocation pending")
if validate(retired, secrets.token_bytes(32)) != (401, ("invalid API key: " + retired).encode()):
    sys.exit("LiveKit did not confirm the retired key is absent; revocation pending")
PY
}

verify_revocation() {
  if [ "$DRY_RUN" -eq 1 ]; then
    note "dry-run: would verify the remaining and retired keys on loopback"
  else
    probe_revocation "$1" "$API_PORT"
  fi
}

resume_drop() {
  local retired tmp
  retired="$(cat "$P_PENDING")"
  [[ "$retired" =~ ^[A-Za-z0-9]+$ ]] || die "invalid pending key identifier" 1
  if grep -q "^$retired: " "$P_KEYS"; then
    tmp="$(mktemp "$P_SECRET_DIR/.keys.yaml.XXXXXX")"
    grep -v "^$retired: " "$P_KEYS" >"$tmp" || die "refusing to drop the last key pair" 1
    mv -f "$tmp" "$P_KEYS"
  fi
  note "applying pending key revocation"
  compose restart livekit
  wait_healthy
  verify_revocation "$retired"
  rm -- "$P_PENDING"
}

do_drop_key() {
  [ "$DRY_RUN" -eq 1 ] || require_root
  require_installed
  [[ "$DROP_KEY" =~ ^[A-Za-z0-9]+$ ]] || die "--drop-key takes an API key (letters and digits)" 2
  if [ -f "$P_PENDING" ]; then
    local pending
    pending="$(cat "$P_PENDING")"
    resume_drop
    [ "$pending" != "$DROP_KEY" ] || return 0
  fi
  grep -q "^$DROP_KEY: " "$P_KEYS" || die "key is not in $KEYS_FILE" 1
  grep -qv "^$DROP_KEY: " "$P_KEYS" || die "refusing to drop the last key pair" 1
  local marker
  marker="$(mktemp "$P_SECRET_DIR/.pending.XXXXXX")"
  printf '%s\n' "$DROP_KEY" >"$marker"
  mv -- "$marker" "$P_PENDING"
  resume_drop
}

main() {
  case "$MODE" in
    install) do_install "$1" ;;
    print) do_print "$1" ;;
    add-key) do_add_key "$1" ;;
    drop-key) do_drop_key ;;
  esac
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  main stdout_is_terminal
fi
