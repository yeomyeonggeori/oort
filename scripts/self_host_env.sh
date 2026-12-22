#!/usr/bin/env bash
# oort 셀프호스트 env 생성기 (#1229). 정본 절차: docs/SELF_HOST.md
#
# `infra/rust/local.secrets.env` 를 만든다 — 이름을 채워 넣을 자리가 하나도 없는,
# 그대로 기동에 쓰는 파일이다. 이미지 공급 모드는 둘이며 섞지 않는다:
#
# * `--local-build`: 현재 checkout을 `server-rust/Dockerfile`로 빌드한다.
# * `--published-image <ref@sha256:digest>`: 공개된 불변 이미지를 pull한다.
#
# 발행 모드에서 mutable tag나 digest 없는 ref를 받으면 env를 쓰기 전에
# 실패한다. 그 경계가 없으면 사용자는 "공개 이미지"를 골랐다고
# 믿으면서 실제로는 로컬 Dockerfile을 조용히 다시 빌드할 수 있다(#1266).
#
# ## 왜 스크립트인가
#
# 템플릿(`rust-smoke.env.example`)을 손으로 채우는 경로는 값 12개를 사람이
# 만들어 넣는 일이고, 그중 넷은 **다른 줄과 정확히 같아야 한다**
# (`MOMO_APP_POSTGRES_PASSWORD` ↔ `MOMO_APP_DATABASE_URL` 안의 비밀번호, relay도
# 마찬가지). 그 두 쌍이 어긋나면 스택은 뜨고 마이그레이션도 지나간 뒤 api만
# 인증 실패로 죽는다 — 신규 셀프호스터가 원인을 찾을 수 없는 종류의 실패다.
# 여기서 한 번에 만들면 어긋날 자리가 없어진다.
#
# 첫 로그인 2줄(`MOMO_INITIAL_OWNER_*`)도 같이 채운다. 비워 두면 마이그레이션
# 012가 시드 오너의 공개 비밀번호를 잠그기 때문에(fail-closed, 옳다) **healthy한
# 스택에 쓸 수 있는 자격증명이 하나도 없다** — 2026-08-10 진단에서 time-to-hello를
# 가장 크게 늘린 단일 원인이 이것이었다.
#
# 같은 이유로 `PLATFORM_ADMIN_EMAILS`도 그 오너 주소로 채운다(#1534). 그 줄이
# 없으면 인스턴스-전역 표면(설정 › AI 연결 · 워크스페이스 생성)은 **아무에게도**
# 열리지 않고 — 셀프호스트 스택은 대안인 `platform:read` 토큰을 발급할 수 없다 —
# 그 상태에서 사람이 겪는 일은 「에이전트를 만들었는데 영영 대답이 없다」이다
# (#1526 실측 F1). MOMO-583 정책은 그대로이고, 바뀌는 것은 **이 인스턴스의 첫
# owner는 이 인스턴스의 운영자**라는 선언이 셀프호스트 경로에 존재하느냐뿐이다.
#
# `MOMO_CORS_ALLOWED_ORIGINS`도 같은 이유다(#1607). compose 기본값은 빈 값
# (CORS 레이어 비장착 = same-origin 웹 전용)이고, 패키징된 Tauri 릴리스는
# webview origin 이 `tauri://localhost`(Windows/Android 는 `http://tauri.localhost`)
# 이라 `/v1` 이 진짜 교차 오리진이다. 셀프호스트 생성 env 만 그 2종을 기본
# 포함한다. `infra/rust/docker-compose.rust.yml` 의 빈 기본값과
# `caddy.override.yml` 운영 경로는 이 파일을 읽지 않으므로 운영 형상에
# 파급이 없다. Centrifugo WSS origin 은 별개 노브(공백 구분)라, 새 env 의
# `CENTRIFUGO_ALLOWED_ORIGINS`에도 같은 2종을 넣는다 — REST 만 열고 WSS 를
# 안 열면 로그인은 되고 실시간이 403이다.
#
# `MOMO_DRIVE_ARCHIVE_BACKEND=local` 도 같다(#1696 / ADR-0169). compose 기본값은
# 빈 값(첨부 라우트 503 no-archive)이고, 셀프호스트 생성 env 만 로컬 볼륨을
# 켠다. stub 은 MOMO_ENV=staging 에서 부팅 거부라 쓰지 않는다. 운영 google
# 경로는 이 파일을 읽지 않는다.
#
# `MOMO_LIVEKIT_NODE_IP`(#1856)는 신규 생성 env에만 기본을 쓴다. 로컬
# quickstart 브라우저는 같은 호스트라 `127.0.0.1`. 기존 파일에는 소급
# 주입하지 않는다 — 이미 있는 env는 자동 감지를 유지한다. LAN/원격 클라
# 배치면 그 호스트의 클라 도달 가능 IP로 바꾼다.
#
# `MOMO_HOSTED_DELIVERY_ENABLED`(#2263)도 신규 생성 env에만 소문자
# `true`를 쓴다. Agent Port 합류 뒤 tools/list 가 비지 않게 하는 운영자
# 자기 인스턴스 기본값이다. heredoc 밖 append 라 Railway 정본 키 집합과
# doctor required-keys 는 그대로다. 기존 env는 백필하지 않는다 — 켜는
# 법은 docs/SELF_HOST.md §6 hosted 절.
#
# `--platform <name>`(ADR-0184 D3 / #2296)은 플랫폼별 파생을 **표 하나**
# (`platform_profiles`)에서 읽는다. `--railway`는 `--platform railway`의
# 별칭이다. T2(관리형 컨테이너+PG) 행은 정본 키 집합을 stdout에 쓰고,
# T1(compose 컴퓨트) 행은 `--public-origin` 파생과 같은 파일을 만들며
# `MOMO_SELF_HOST_PLATFORM=<name>`만 heredoc 밖에 덧붙인다. 정본 키 집합은
# 어느 행에서도 늘지 않는다.
#
# ## 규율
#
# * 이미 파일이 있으면 **시크릿을 다시 만들지 않는다.** 볼륨이 살아 있는 상태에서
#   시크릿을 다시 만들면 DB 안의 롤 비밀번호와 env가 어긋나 스택이 부팅하지 못한다.
#   `--public-origin` 유지보수는 시크릿을 건드리지 않는다. claim 모드
#   (`MOMO_BOOTSTRAP_CLAIM=1`, 비밀번호 키 없음)에서도 그 경로만 통과한다(#1790).
#   `--claim`은 비밀번호 키를 쓰지 않고 `MOMO_BOOTSTRAP_CLAIM=1`을 기록한다
#   (ADR-0166: 두 키는 상호 배타, 기존 비밀번호 env를 조용히 바꾸지 않는다).
#   `--compose`는 두 키가 함께 있을 때만 거절한다. claim env 기동은 허용한다.
# * 값은 openssl로 만들고, 파일은 0600으로 쓴다. `*.secrets.env` 는 레포 전역
#   gitignore 대상이다.
# * 포트가 이미 쓰이고 있으면 **비어 있는 다음 포트를 골라** 알려 준다. 사람이
#   충돌을 진단하고 파일을 고치는 왕복이 이 스크립트가 없애려는 바로 그것이다.
#
# 환경변수로 바꿀 수 있는 것(전부 선택):
#   COMPOSE_PROJECT_NAME        기본 oort. 체크아웃이 달라도 이 값이 같으면
#                               같은 compose 프로젝트다 (#1613). --compose up/down
#                               은 산 타 체크아웃(working_dir 라벨이 다른 스택)을
#                               거절한다. 인스턴스를 분리하려면 이 값과
#                               DB_VOLUME_NAME 을 함께 바꾼다.
#   MOMO_WEB_PORT               기본 8088 (브라우저가 여는 포트)
#   MOMO_RUST_API_PORT          기본 8080 (루프백 직접 접속용)
#   CENT_HOST_PORT              기본 8000 (루프백 직접 접속용)
#   MOMO_RUST_IMAGE             --local-build 태그(기본 oort:local)
#   MOMO_BUILD_SHA              신규 env에 git HEAD(40 hex) 또는 unknown.
#                               compose 빌드 인자로만 쓰인다 (#2258).
#   MOMO_INITIAL_OWNER_EMAIL    기본 owner@oort.local (소문자여야 한다)
#   MOMO_INITIAL_OWNER_PASSWORD 기본 생성. --claim 이면 이 키를 쓰지 않고
#                               MOMO_BOOTSTRAP_CLAIM=1 을 기록한다.
#
# 생성 뒤의 모든 Compose 명령은 이 스크립트의 `--compose` 경유로 실행한다.
# `--env-file`보다 process env가 우선인 Compose 규칙 때문에, 파일을 만들 때만
# 검증하고 사용 시점의 ambient env를 그대로 두면 같은 파일이 다른 스택이 된다.
#
# #1613 — pgdata 볼륨 정체성은 프로젝트 스코프다(`DB_VOLUME_NAME=$PROJECT-pgdata`).
# 기본 프로젝트명 `oort` 를 유지하는 것은 기존 `oort-pgdata` 를 무언 대체하지
# 않기 위해서다. 고정 전역 이름+무조건 선점은 채택하지 않는다: 프로젝트명을
# 분리해도 볼륨 문자열이 같으면 PostgreSQL이 같은 datadir로 이중 기동된다.
# 산 타 체크아웃은 `com.docker.compose.project.working_dir` 대조로 fail-closed.
set -euo pipefail
umask 077

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH='' cd -- "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

ENV_FILE="${SELF_HOST_ENV_FILE:-infra/rust/local.secrets.env}"
CANONICAL_PUBLISHED_IMAGE="ghcr.io/yeomyeonggeori/oort"
# rust.yml + local.override.yml: runtime-roles migrate api relay
# webhook-sender agent-worker web-init drive-init
PUBLISHED_IMAGE_CONSUMERS=8
REQUESTED_MODE=""
REQUESTED_IMAGE=""
REQUESTED_ACTION="prepare"
COMPOSE_COMMAND_ARGS=()
PUBLIC_ORIGINS=()
# bash 3.2 + set -u treats an empty array as unbound (`${arr[@]}` / `${#arr[@]}`).
# Count is the only length we read without expanding the array.
PUBLIC_ORIGIN_COUNT=0
ALLOW_LOCAL_PROVIDER=0
WITH_AGENTS=0
WITH_HUDDLE=0
LIVEKIT_YAML_FILE="${SELF_HOST_LIVEKIT_YAML:-infra/livekit.yaml}"
REQUESTED_CLAIM=0
REQUESTED_PLATFORM=""
PLATFORM_TIER=""

# Compose contract의 단일 권위는 generated env의 실제 KEY= 행 + canonical file
# 세 개의 `${KEY...}` interpolation이다. `compose_ambient_keys`가 둘을 실행 시
# 추출하므로 새 secret/URL/port가 추가돼도 static unset 목록과 갈라지지 않는다.
# 아래에는 파일 밖에서 동작을 바꾸는 Compose CLI 제어 키만 명시한다.
COMPOSE_CONTRACT_FILES=(
  infra/rust/docker-compose.rust.yml
  infra/rust/docker-compose.rust.build.yml
  infra/rust/local.override.yml
)
COMPOSE_CONTROL_KEYS=(
  COMPOSE_ANSI COMPOSE_BAKE COMPOSE_CONVERT_WINDOWS_PATHS
  COMPOSE_DISABLE_ENV_FILE COMPOSE_ENV_FILES COMPOSE_EXPERIMENTAL COMPOSE_FILE
  COMPOSE_IGNORE_ORPHANS COMPOSE_MENU COMPOSE_PARALLEL_LIMIT
  COMPOSE_PATH_SEPARATOR COMPOSE_PROFILES COMPOSE_PROGRESS
  COMPOSE_REMOVE_ORPHANS COMPOSE_STATUS_STDOUT
)

# #1607 — packaged Tauri webview origins. REST CORS is comma-separated
# (`CorsConfig`); Centrifugo v6 env is space-separated. These cannot be
# derived from APP_DOMAIN. compose 기본값과 운영 overlay 는 이 상수를
# 읽지 않는다.
SELF_HOST_DESKTOP_CORS_ORIGINS="tauri://localhost,http://tauri.localhost"
SELF_HOST_DESKTOP_CENTRIFUGO_ORIGINS="tauri://localhost http://tauri.localhost"
SELF_HOST_DRIVE_LOCAL_DIR="/var/lib/oort/drive"

fail() { printf '[self-host] %s\n' "$*" >&2; exit 1; }
gen() { openssl rand -hex 24; }
gen_instance_id() { printf 'inst-%s' "$(openssl rand -hex 16)"; }

# ADR-0228 D4. Only the worker service consumes this file. Keep the path tied
# to the selected installation, including day-2 commands using --env.
MODEL_ENV="${ENV_FILE}.model.secrets.env"

model_env_is_private() {
  local mode
  [ -f "$MODEL_ENV" ] && [ ! -L "$MODEL_ENV" ] && [ -O "$MODEL_ENV" ] || return 1
  mode="$(stat -c '%a' "$MODEL_ENV" 2>/dev/null || stat -f '%Lp' "$MODEL_ENV")"
  case "$mode" in 400|600) ;; *) return 1 ;; esac
  # One assignment only. Never allow a second environment setting or interpolation.
  LC_ALL=C awk 'NR != 1 || !/^PROVIDER_LINK_MASTER_KEY=[-A-Za-z0-9._~!@%^+=,:\/]*$/ { bad=1 }
    END { exit (bad || NR != 1) }' "$MODEL_ENV"
}

# Output is a path only. A missing file or reuse closes just the model path.
# Compare API-only roots here, without sending them to the worker.
model_env_path() {
  if ! model_env_is_private || ! LC_ALL=C awk '
    NR == FNR { sub(/^PROVIDER_LINK_MASTER_KEY=/,""); master=$0; next }
    /^[A-Za-z_][A-Za-z0-9_]*(PASSWORD|SECRET|KEY|HMAC|TOKEN)=/ {
      sub(/^[^=]*=/,""); gsub(/^["\047]|["\047]$/,"")
      if (length(master) && "x" $0 == "x" master) reused=1
    }
    END { exit reused }' "$MODEL_ENV" "$ENV_FILE"; then
    printf '[self-host] PROVIDER_LINK_MASTER_KEY 파일 없음, 권한·형식 오류 또는 다른 키 재사용 — 모델 기능을 닫는다.\n' >&2
    return 0
  fi
  case "$MODEL_ENV" in
    /*) printf '%s' "$MODEL_ENV" ;;
    *) printf '%s/%s' "$REPO_ROOT" "$MODEL_ENV" ;;
  esac
}

# Installer-internal read-only lookup shared with oort_compose.
if [ "$#" -eq 1 ] && [ "$1" = "--worker-env-path" ]; then
  model_env_path
  exit 0
fi

# Publish atomically without replacing an existing key, even if two installers
# race. A retry after publication but before the env rewrite checks equality.
install_model_env() (
  local master="$1" tmp stage
  validate_env_scalar PROVIDER_LINK_MASTER_KEY "$master"
  [[ "$master" =~ ^[-A-Za-z0-9._~!@%^+=,:/]*$ ]] ||
    fail "PROVIDER_LINK_MASTER_KEY가 설치기 리터럴 형식이 아니다. 원래 값을 보존해 전용 파일로 옮겨야 한다."
  stage="$(mktemp -d "${MODEL_ENV}.XXXXXX")"
  tmp="$stage/model.secrets.env"
  trap 'unlink "$tmp" 2>/dev/null || true; rmdir "$stage"' EXIT
  printf 'PROVIDER_LINK_MASTER_KEY=%s\n' "$master" >"$tmp"
  chmod 600 "$tmp"
  ln "$tmp" "$MODEL_ENV" || fail "모델 전용 파일을 만들 수 없다."
)

move_model_env() (
  local legacy tmp stage
  [ "$(env_key_count PROVIDER_LINK_MASTER_KEY)" -eq 1 ] || return 0
  legacy="$(env_value_once PROVIDER_LINK_MASTER_KEY)"
  if [ -e "$MODEL_ENV" ] || [ -L "$MODEL_ENV" ]; then
    model_env_is_private && [ "$(cat "$MODEL_ENV")" = "PROVIDER_LINK_MASTER_KEY=$legacy" ] ||
      fail "기존 모델 전용 파일과 PROVIDER_LINK_MASTER_KEY가 다르거나 권한이 잘못됐다. 두 파일을 보존한다."
  else
    install_model_env "$legacy"
  fi
  stage="$(mktemp -d "${ENV_FILE}.XXXXXX")"
  tmp="$stage/shared.secrets.env"
  trap 'if [ -e "$tmp" ]; then unlink "$tmp"; fi; rmdir "$stage"' EXIT
  awk '!/^PROVIDER_LINK_MASTER_KEY=/' "$ENV_FILE" >"$tmp"
  chmod 600 "$tmp"
  mv "$tmp" "$ENV_FILE"
  printf '[self-host] PROVIDER_LINK_MASTER_KEY를 agent-worker 전용 파일로 옮겼다.\n' >&2
)

# Canonical public-edge env key names (#1926). The Caddyfile placeholders,
# caddy.override.yml interpolation, and docs/SELF_HOST.md all derive from
# this list — do not type the names in a second place.
oort_public_edge_env_keys() {
  printf '%s\n' 'OORT_SITE_ADDRESS' 'OORT_CSP_CONNECT_SRC'
}

# Local OpenAI-compatible provider opt-in (#2215). Written only when
# --allow-local-provider is set; absent from the generator heredoc so the
# default deny (and --railway key set) stay unchanged.
oort_local_provider_env_keys() {
  printf '%s\n' 'AGENT_PROVIDER_ALLOW_LOCAL_LOOPBACK' 'AGENT_PROVIDER_LOCAL_HOSTS'
}

# Same-server Hermes (#4072, ADR-0203 D8 + 증보 2026-10-19). Written only when
# --with-agents is set; absent from the generator heredoc so the default stack
# (no Hermes, `declared == false`) and the --railway key set stay unchanged.
# The compose `hermes` service (profile `agents`) and the api/agent-worker
# interpolations name these keys. AGENT_PROVIDER_ALLOW_LOCAL_LOOPBACK and
# AGENT_PROVIDER_LOCAL_HOSTS (`hermes` added, exact host) are written through
# oort_local_provider_env_keys' names.
oort_cohosted_agent_env_keys() {
  printf '%s\n' 'COMPOSE_PROFILES' 'HERMES_API_KEY' 'HERMES_BASE_URL' \
    'OORT_COHOSTED_AGENT_TOOLS_LOCKED' 'HERMES_LOGIN_RELAY_KEY' 'HERMES_LOGIN_RELAY_URL'
}
# ADR-0201 증보 v4 P2 G4 (#5369) FLIPS ADR-0203 증보 K-S2's "api only": OORT_COHOSTED_AGENT_TOOLS_LOCKED above and the two
# connection-mode declarations below are read by api AND agent-worker, and compose gives both services the SAME
# `${VAR:-}` for all three (scripts/tests/test_self_host_env_modes.sh and check_railway_catalog.py fail when one side
# differs). The generator writes the team default mode only (TOOLS_LOCKED=1, these two EMPTY); the connection mode (a
# Hermes with one person's apps, ADR-0203 K4) is the operator's, written by hand, and while either of these two holds a
# non-empty value — even `0` — the team AI's delegation to Hermes stays shut on the worker (fail-closed). Not written here,
# so an env file keeps whatever the operator typed; they are only named (never printed with a value) when found set.
oort_cohosted_agent_connection_env_keys() {
  printf '%s\n' 'OORT_COHOSTED_AGENT_CONNECTORS_LOCKED' 'OORT_COHOSTED_AGENT_CONNECTOR_APPS'
}
SELF_HOST_HERMES_BASE_URL="http://hermes:8642/v1"
# #4078 / ADR-0203 증보 2026-10-19 Q3: the login relay sidecar of the same Hermes container.
SELF_HOST_HERMES_LOGIN_RELAY_URL="http://hermes:8643"
SELF_HOST_HERMES_HOST="hermes"

# Same-server huddle / LiveKit opt-in (#2760, #1925 흡수, ADR-0122 증보 2026-11-30 칸 8).
# Written only when --huddle is set; absent from the generator heredoc so the
# default stack (huddles off, HTTP 503) and the --railway canonical 46-key set
# stay unchanged.
oort_huddle_env_keys() {
  printf '%s\n' 'COMPOSE_PROFILES' 'MOMO_LIVEKIT_API_KEY' \
    'MOMO_LIVEKIT_API_SECRET' 'MOMO_LIVEKIT_URL'
}

# ---------------------------------------------------------------------------
# Platform profiles (ADR-0184 D3, #2296). ONE table: every platform this
# generator derives env for is a row here and nowhere else. `--railway` is
# an alias for `--platform railway`. Columns, `|` separated:
#   1 name      the `--platform <name>` argument (exact, lowercase)
#   2 label     human name used in messages
#   3 tier      T1 = compose compute (env file, --public-origin derivation,
#               MOMO_SELF_HOST_PLATFORM stamp outside the heredoc)
#               T2 = managed containers + PG plugin (canonical key set on
#               stdout plus MOMO_SELF_HOST_PLATFORM stamp outside the
#               heredoc, no file, no hosted-delivery key)
#   4 origin    public-origin source: `env:<VAR>` reads a platform-provided
#               host variable; `flag` means the operator passes --public-origin;
#               `none` means T1 without a required public origin at create
#               (--public-origin still works later as maintenance)
#   5 database  `env:<VAR>` reads a platform PG URL; `compose` is the postgres
#               service of the compose canon; `loopback` is that same postgres
#               addressed at 127.0.0.1:<compose port> (host-network)
#   6 internal  hostname suffix sibling services resolve inside the platform
#               network (`-` = compose service names; `127.0.0.1` = loopback)
#   7 hand_keys keys compose interpolates that the generator does NOT emit
#               (comma list, `-` none) — the operator sets them by hand
#   8 hosted    1 = MOMO_HOSTED_DELIVERY_ENABLED=true is appended outside the
#               heredoc on create (T1 file path); 0 = never emitted (T2 stdout
#               is exactly oort_canonical_env_keys)
# The canonical key set (oort_canonical_env_keys, 43) never changes here.
# T2 stdout is that set plus the stamp (44); the stamp is not a heredoc key.
# docs/SELF_HOST_AGENT.md §1 is the prose view of this table.
platform_profiles() {
  cat <<'EOF'
railway|Railway|T2|env:RAILWAY_PUBLIC_DOMAIN|env:DATABASE_URL|.railway.internal|CENT_API_URL,WORKER_DATABASE_URL,CENTRIFUGO_CHANNEL_PROXY_SUBSCRIBE_HTTP_STATIC_HEADERS|0
fly|Fly.io|T1|flag|compose|-|-|1
aws-lightsail|AWS Lightsail/EC2|T1|flag|compose|-|-|1
gcp-vm|GCP Compute Engine VM|T1|flag|compose|-|-|1
host-network|Host network (bridge/iptables blocked)|T1|none|loopback|127.0.0.1|-|1
EOF
}

platform_names() {
  platform_profiles | awk -F'|' 'NF == 8 { print $1 }'
}

# Column N of the row named $1. Empty output = unknown platform.
platform_profile_field() {
  local name="$1" column="$2"
  platform_profiles | awk -F'|' -v name="$name" -v column="$column" '
    NF == 8 && $1 == name { print $column; exit }
  '
}

request_platform() {
  local name="$1" tier
  [ -z "$REQUESTED_PLATFORM" ] ||
    fail "--platform 은 한 번만 지정하라 (--railway 는 --platform railway 의 별칭이다)."
  # Parse-time: only the row names' character class is accepted, so a
  # multi-line or shell-ish value never reaches awk or the env file.
  [[ "$name" =~ ^[a-z0-9-]+$ ]] ||
    fail "알 수 없는 플랫폼: 이름은 소문자·숫자·- 만 쓴다. platform_profiles 에 있는 이름: $(platform_names | tr '\n' ' ' | sed 's/ $//')"
  tier="$(platform_profile_field "$name" 3)"
  [ -n "$tier" ] ||
    fail "알 수 없는 플랫폼: $name. platform_profiles 에 있는 이름: $(platform_names | tr '\n' ' ' | sed 's/ $//')"
  REQUESTED_PLATFORM="$name"
  PLATFORM_TIER="$tier"
}

# Combination rules are checked once after parsing so flag order does not
# matter. T2 prints the canonical set to stdout and therefore refuses every
# file-writing flag; T1 is the --public-origin file path plus a stamp.
validate_platform_request() {
  [ -n "$REQUESTED_PLATFORM" ] || return 0
  local origin_source
  origin_source="$(platform_profile_field "$REQUESTED_PLATFORM" 4)"
  [ "$REQUESTED_ACTION" = "prepare" ] ||
    fail "--platform 은 --compose 와 함께 지정할 수 없다."
  case "$PLATFORM_TIER" in
    T2)
      case "$origin_source" in
        env:?*) ;;
        *) fail "platform_profiles 내부 오류: T2 행의 origin 은 env:<VAR> 여야 한다: $REQUESTED_PLATFORM" ;;
      esac
      [ -z "$REQUESTED_MODE" ] ||
        fail "--platform $REQUESTED_PLATFORM (T2) 은 파일을 쓰지 않는다. 이미지 생성 모드와 함께 지정할 수 없다."
      [ "$PUBLIC_ORIGIN_COUNT" -eq 0 ] ||
        fail "--platform $REQUESTED_PLATFORM 은 ${origin_source#env:} 을 쓴다. --public-origin과 함께 지정하지 마라."
      [ "$ALLOW_LOCAL_PROVIDER" -eq 0 ] ||
        fail "--platform $REQUESTED_PLATFORM 은 로컬 provider opt-in과 함께 지정하지 마라."
      [ "$WITH_AGENTS" -eq 0 ] ||
        fail "--platform $REQUESTED_PLATFORM 은 --with-agents와 함께 지정하지 마라. Railway는 infra/railway/railway.json 의 hermes 서비스를 쓴다."
      [ "$WITH_HUDDLE" -eq 0 ] ||
        fail "--platform $REQUESTED_PLATFORM 은 --huddle 과 함께 지정하지 마라. Railway 는 외부 UDP 통화 서버의 MOMO_LIVEKIT_* 3종을 서비스 변수에 넣는다 (docs/SELF_HOST.md)."
      REQUESTED_ACTION="platform-env"
      ;;
    T1)
      case "$origin_source" in
        flag)
          [ "$PUBLIC_ORIGIN_COUNT" -gt 0 ] ||
            fail "--platform $REQUESTED_PLATFORM (T1) 은 공개 오리진을 --public-origin 으로 받는다. 함께 지정하라."
          ;;
        none)
          ;;
        *)
          fail "platform_profiles 내부 오류: T1 행의 origin 은 flag 또는 none 이어야 한다: $REQUESTED_PLATFORM"
          ;;
      esac
      ;;
    *) fail "platform_profiles 내부 오류: 알 수 없는 tier: $PLATFORM_TIER" ;;
  esac
}

# #2296 — T1 platform stamp. Appended outside the heredoc on create (the
# canonical key set is unchanged); on an existing env it is added once
# when absent and must match when present. Never emitted for T2.
append_platform_stamp() {
  [ -n "$REQUESTED_PLATFORM" ] || return 0
  validate_env_scalar MOMO_SELF_HOST_PLATFORM "$REQUESTED_PLATFORM"
  {
    printf '\n# --- 플랫폼 프로파일 (ADR-0184 / #2296) -----------------------------------\n'
    printf '# scripts/self_host_env.sh --platform %s (tier %s). 레시피: docs/SELF_HOST_AGENT.md §1.\n' \
      "$REQUESTED_PLATFORM" "$PLATFORM_TIER"
    printf 'MOMO_SELF_HOST_PLATFORM=%s\n' "$REQUESTED_PLATFORM"
  } >>"$ENV_FILE"
}

ensure_platform_stamp() {
  local count existing existing_tier
  count="$(env_key_count MOMO_SELF_HOST_PLATFORM)"
  [ "$count" -le 1 ] ||
    fail "${ENV_FILE}의 MOMO_SELF_HOST_PLATFORM 항목은 최대 한 번만 있어야 한다."
  if [ "$count" -eq 1 ]; then
    existing="$(env_value_once MOMO_SELF_HOST_PLATFORM)"
    validate_env_scalar MOMO_SELF_HOST_PLATFORM "$existing"
    # #2328: a stamp that is not a platform_profiles row is refused, even
    # on maintenance without --platform. Character-class alone is not enough
    # (heroku / not-a-platform would pass validate_env_scalar).
    existing_tier="$(platform_profile_field "$existing" 3)"
    [ -n "$existing_tier" ] ||
      fail "알 수 없는 MOMO_SELF_HOST_PLATFORM=${existing}. platform_profiles 행이 아니다. 있는 이름: $(platform_names | tr '\n' ' ' | sed 's/ $//')"
    if [ -n "$REQUESTED_PLATFORM" ] && [ "$existing" != "$REQUESTED_PLATFORM" ]; then
      fail "${ENV_FILE}은 플랫폼 ${existing} 으로 만들었다. --platform ${REQUESTED_PLATFORM} 으로 바꿀 수 없다 — 볼륨을 내리고 env를 지운 뒤 다시 만들라."
    fi
    return 0
  fi
  [ -n "$REQUESTED_PLATFORM" ] || return 0
  append_platform_stamp
  printf '[self-host] %s 에 MOMO_SELF_HOST_PLATFORM=%s 를 추가했다 (시크릿은 그대로).\n' \
    "$ENV_FILE" "$REQUESTED_PLATFORM" >&2
}

# #2340 — host-network (T1, database=loopback). Internal URLs use
# 127.0.0.1:<compose port> and --compose appends
# infra/rust/docker-compose.host-network.yml (network_mode: host).
HOST_NETWORK_OVERLAY="infra/rust/docker-compose.host-network.yml"

platform_uses_loopback() {
  [ -n "$REQUESTED_PLATFORM" ] || return 1
  [ "$(platform_profile_field "$REQUESTED_PLATFORM" 5)" = "loopback" ]
}

env_is_host_network() {
  [ -f "$ENV_FILE" ] || return 1
  [ "$(env_key_count MOMO_SELF_HOST_PLATFORM)" -eq 1 ] || return 1
  [ "$(env_value_once MOMO_SELF_HOST_PLATFORM)" = "host-network" ]
}

# Render the overlay next to the compose files. The committed template is
# the source; writing it here means a fixture that only copied the script
# still gets network_mode: host after make_fixture copies the template.
write_host_network_overlay() {
  local dest="$HOST_NETWORK_OVERLAY"
  local src="$SCRIPT_DIR/../infra/rust/docker-compose.host-network.yml"
  local tmp count
  [ -f "$src" ] ||
    fail "host-network overlay template 이 없다: $src"
  tmp="$(mktemp "${TMPDIR:-/tmp}/oort-host-network-overlay.XXXXXX")"
  cat "$src" >"$tmp"
  # Anchored YAML key only (#2328 / #2373 L1). Unanchored grep -c
  # 'network_mode: host' also counted header comments, so deleting all
  # 12 keys still passed (≥1 from the prose). POSIX [[:space:]] is the
  # portable form of \s.
  count="$(grep -cE '^[[:space:]]*network_mode: host$' "$tmp" || true)"
  [ "$count" -ge 1 ] || {
    rm -f "$tmp"
    fail "host-network overlay 에 network_mode: host 가 없다."
  }
  mkdir -p "$(dirname -- "$dest")"
  chmod 644 "$tmp"
  mv "$tmp" "$dest"
}

# WORKER_DATABASE_URL is compose-hardcoded (@postgres) for other T1 rows, so
# it is not in the generator heredoc (doctor required-keys / Railway canonical
# set stay put). Host-network is the one row that must emit it as 127.0.0.1 — outside
# the heredoc, like the platform stamp.
append_host_network_internal_urls() {
  platform_uses_loopback || return 0
  local worker_url
  worker_url="postgres://momo_worker:${WORKER_PASSWORD}@${PG_HOST}:${PG_PORT}/momo"
  validate_env_scalar WORKER_DATABASE_URL "$worker_url"
  {
    printf '\n# --- host-network 내부 URL (#2340) -------------------------------------\n'
    printf '# WORKER 롤 URL (heredoc 밖). compose overlay 가 CENT_API_URL 을 같은 루프백으로 덮는다.\n'
    printf 'WORKER_DATABASE_URL=%s\n' "$worker_url"
  } >>"$ENV_FILE"
}

# Keys the generator heredoc actually writes. Same awk as
# oort_doctor_generator_keys — do not hand-copy the names.
oort_generator_env_keys() {
  awk '
    /^cat >"\$ENV_FILE" <<EOF$/ { grab = 1; next }
    grab && /^EOF$/ { exit }
    grab && /^[A-Za-z_][A-Za-z0-9_]*=/ {
      key = $0
      sub(/=.*/, "", key)
      print key
    }
  ' "$SCRIPT_DIR/self_host_env.sh"
}

# Canonical 43-key set (generator heredoc + public-edge keys). T2 stdout is
# this set plus MOMO_SELF_HOST_PLATFORM outside the heredoc (#2328). Doctor
# env.required_keys reads the heredoc only. --claim swaps exactly one key
# (MOMO_INITIAL_OWNER_PASSWORD ↔ MOMO_BOOTSTRAP_CLAIM); the count stays 43.
oort_canonical_env_keys() {
  { oort_generator_env_keys; oort_public_edge_env_keys; } | LC_ALL=C sort -u
}

# Emit-time view of the canonical set. Default is the heredoc (password key).
# --claim replaces that one key; nothing else is added or dropped.
oort_emit_canonical_keys() {
  oort_canonical_env_keys | awk -v claim="${REQUESTED_CLAIM:-0}" '
    $0 == "MOMO_INITIAL_OWNER_PASSWORD" && claim == 1 {
      print "MOMO_BOOTSTRAP_CLAIM"
      next
    }
    { print }
  '
}

# SPA <meta name="momo-build"> / OCI revision stamp (#2258). Written on
# *create* only — not in the heredoc, so the Railway canonical set and doctor
# required-keys stay unchanged. Existing env without the line is `unknown`
# at compose interpolation (`${MOMO_BUILD_SHA:-unknown}`); do not backfill.
#
# Hosted Agent Port delivery (#2263) is the same create-only shape: append
# `MOMO_HOSTED_DELIVERY_ENABLED=true` after the heredoc. Not a Railway
# canonical key — public Railway env stays the generator set; compose default
# remains `${VAR:-}` (closed). Existing env is not backfilled.
momo_build_sha() {
  local sha
  if ! command -v git >/dev/null 2>&1; then
    printf 'unknown'
    return 0
  fi
  sha="$(git -C "$REPO_ROOT" rev-parse --verify HEAD 2>/dev/null || true)"
  if printf '%s' "$sha" | grep -Eq '^[0-9a-f]{40}$'; then
    printf '%s' "$sha"
  else
    printf 'unknown'
  fi
}

append_momo_build_sha() {
  local sha
  sha="$(momo_build_sha)"
  validate_env_scalar MOMO_BUILD_SHA "$sha"
  {
    printf '\n# --- 빌드 스탬프 (#2258) ------------------------------------------------\n'
    printf '# SPA <meta name="momo-build"> 와 OCI revision. compose 빌드 인자로만 전달한다.\n'
    printf '# 런타임 컨테이너 env 로 새지 않는다 — 이미지 Dockerfile ENV 가 이미 싣는다.\n'
    printf 'MOMO_BUILD_SHA=%s\n' "$sha"
  } >>"$ENV_FILE"
}

# Missing is honest `unknown` at compose time. Present → scalar check only.
# Never rewrite or append on an existing file (secrets stay put).
check_existing_momo_build_sha() {
  local count
  count="$(env_key_count MOMO_BUILD_SHA)"
  [ "$count" -le 1 ] ||
    fail "${ENV_FILE}의 MOMO_BUILD_SHA 항목은 최대 한 번만 있어야 한다."
  [ "$count" -eq 1 ] || return 0
  validate_env_scalar MOMO_BUILD_SHA "$(env_value_once MOMO_BUILD_SHA)"
}

# #2263 — hosted Agent Port delivery. Create-only lowercase `true`.
# Compose interpolates `${MOMO_HOSTED_DELIVERY_ENABLED:-}` so absence is
# closed. Do not put this in the heredoc: doctor required-keys and the
# Railway canonical set stay the pre-#2263 set. Existing env is not repaired
# (unlike PLATFORM_ADMIN_EMAILS) — the operator may have left the gate
# closed on purpose; docs/SELF_HOST.md §6 tells them how to open it.
append_hosted_delivery_enabled() {
  validate_env_scalar MOMO_HOSTED_DELIVERY_ENABLED true
  {
    printf '\n# --- Hosted Agent Port delivery (#2263) --------------------------------\n'
    printf '# 신규 env 만. 소문자 true 만 멘션→hosted inbox. True/1/yes 는 닫힘.\n'
    printf '# 기존 파일에는 소급하지 않는다. 켜는 법: docs/SELF_HOST.md §6.\n'
    printf 'MOMO_HOSTED_DELIVERY_ENABLED=true\n'
  } >>"$ENV_FILE"
}

# Present → scalar + exact-once. Absent → leave absent (no backfill).
check_existing_hosted_delivery_enabled() {
  local count
  count="$(env_key_count MOMO_HOSTED_DELIVERY_ENABLED)"
  [ "$count" -le 1 ] ||
    fail "${ENV_FILE}의 MOMO_HOSTED_DELIVERY_ENABLED 항목은 최대 한 번만 있어야 한다."
  [ "$count" -eq 1 ] || return 0
  validate_env_scalar MOMO_HOSTED_DELIVERY_ENABLED \
    "$(env_value_once MOMO_HOSTED_DELIVERY_ENABLED)"
}

# #6564 (ADR-0222 F1 · ADR-0229 D3) — work-item departure handoff notifications.
# Default OFF (absent/commented). Appended as comments only outside the heredoc
# so oort_canonical_env_keys and doctor env.required_keys stay unchanged, while
# the operator sees the exact switch name in local.secrets.env.
append_work_item_handoff_notifications_hint() {
  {
    printf '\n# --- 일감 인계 알림 (ADR-0222 F1 · ADR-0229 D3, #6564) -------------------\n'
    printf '# 기본 꺼짐. 소문자 true 만 켜지며 바꾼 뒤 api를 재시작한다 (docs/SELF_HOST.md).\n'
    printf '# MOMO_WORK_ITEM_HANDOFF_NOTIFICATIONS_ENABLED=true\n'
  } >>"$ENV_FILE"
}

# #8071 (ADR-0222 증보 2026-12-22 K7) — work items made from runs. Same shape as the hint above.
append_work_item_from_run_hint() {
  {
    printf '\n# --- 맡긴 일에서 생기는 업무 (ADR-0222 증보 K7, #8071) ---------------------\n'
    printf '# 기본 꺼짐. 소문자 true 만 켜지며 바꾼 뒤 api를 재시작한다 (docs/SELF_HOST.md).\n'
    printf '# MOMO_WORK_ITEM_FROM_RUN_ENABLED=true\n'
  } >>"$ENV_FILE"
}

check_existing_work_item_from_run_enabled() {
  local count
  count="$(env_key_count MOMO_WORK_ITEM_FROM_RUN_ENABLED)"
  [ "$count" -le 1 ] ||
    fail "${ENV_FILE}의 MOMO_WORK_ITEM_FROM_RUN_ENABLED 항목은 최대 한 번만 있어야 한다."
  [ "$count" -eq 1 ] || return 0
  validate_env_scalar MOMO_WORK_ITEM_FROM_RUN_ENABLED \
    "$(env_value_once MOMO_WORK_ITEM_FROM_RUN_ENABLED)"
}

# Present → scalar + exact-once. Absent → leave absent (default OFF, no backfill).
check_existing_work_item_handoff_notifications_enabled() {
  local count
  count="$(env_key_count MOMO_WORK_ITEM_HANDOFF_NOTIFICATIONS_ENABLED)"
  [ "$count" -le 1 ] ||
    fail "${ENV_FILE}의 MOMO_WORK_ITEM_HANDOFF_NOTIFICATIONS_ENABLED 항목은 최대 한 번만 있어야 한다."
  [ "$count" -eq 1 ] || return 0
  validate_env_scalar MOMO_WORK_ITEM_HANDOFF_NOTIFICATIONS_ENABLED \
    "$(env_value_once MOMO_WORK_ITEM_HANDOFF_NOTIFICATIONS_ENABLED)"
}

usage() {
  cat <<'EOF'
Usage:
  scripts/self_host_env.sh --local-build
  scripts/self_host_env.sh --local-build --claim
  scripts/self_host_env.sh --published-image ghcr.io/yeomyeonggeori/oort@sha256:<64 lowercase hex>
  scripts/self_host_env.sh --public-origin https://<host>
  scripts/self_host_env.sh --compose <docker-compose arguments...>
  scripts/self_host_env.sh --platform railway        (alias: --railway)
  scripts/self_host_env.sh --platform railway --claim
  scripts/self_host_env.sh --platform fly --published-image <ref@sha256:…> --public-origin https://<host>
  scripts/self_host_env.sh --local-build --allow-local-provider
  scripts/self_host_env.sh --local-build --huddle

No argument is a backwards-compatible alias for --local-build.
--public-origin may be repeated. It idempotently adds the origin (and its
ws/wss twin, for React Native) to CENTRIFUGO_ALLOWED_ORIGINS and rewrites
MOMO_DRIVE_ARCHIVE_LOCAL_BASE_URL; existing Centrifugo tokens are preserved.
The same call derives OORT_SITE_ADDRESS and OORT_CSP_CONNECT_SRC (canonical
names: oort_public_edge_env_keys) for the public Caddy template. A wildcard
in the origin is rejected (#1792). Without --public-origin those two keys
are not written (local loopback path unchanged).
On an existing env it does not regenerate secrets. Claim-mode env
(MOMO_BOOTSTRAP_CLAIM=1, no owner password) may use this maintenance path
and --compose. --claim on a password env is refused (ADR-0166: never
silently convert). --compose refuses only when both keys are present.
After preparation, use --compose for every start/stop/log command so ambient
Compose variables cannot override infra/rust/local.secrets.env. --claim
writes MOMO_BOOTSTRAP_CLAIM=1 and omits MOMO_INITIAL_OWNER_PASSWORD; it
composes with every image/platform/origin/opt-in flag and not with --compose.
--platform <name> reads one row of platform_profiles (ADR-0184 D3): the
public-origin source, the PG source, the internal hostname suffix, the keys
the operator sets by hand, and whether MOMO_HOSTED_DELIVERY_ENABLED is
emitted. Known names: railway (T2) · fly · aws-lightsail · gcp-vm ·
host-network (T1). An unknown name is refused. --railway is an alias for
--platform railway.
  T2 (railway): prints the canonical key set (oort_canonical_env_keys)
  as KEY=value on stdout from platform-provided RAILWAY_PUBLIC_DOMAIN and
  DATABASE_URL, then appends MOMO_SELF_HOST_PLATFORM=<name> outside the
  heredoc (same stamp rule as T1). It does not write a file. Both
  variables are required (compose :? equivalent); a missing one is an
  explicit failure, not a public.* skip. Do not combine with an image
  mode, --compose, --public-origin, or --allow-local-provider.
  T1 (fly, aws-lightsail, gcp-vm): the same derivation as --public-origin
  (which is required) plus MOMO_SELF_HOST_PLATFORM=<name> appended outside
  the heredoc. Combine with an image mode to create, or alone with
  --public-origin to maintain an existing env; a different stamp already in
  the file is refused.
  T1 (host-network): origin is optional (Grok Bot env is created before a
  public URL exists). database=loopback writes postgres URLs as
  127.0.0.1:5432 and renders infra/rust/docker-compose.host-network.yml
  (network_mode: host). --compose appends that overlay from the stamp.
--with-agents turns on the compose `agents` profile (#4072, ADR-0203 D8): the
official Hermes image, started behind the tool-lock gate (infra/hermes/
lockgate.py, exit 0 or the container never listens), no published port, only
reachable as http://hermes:8642 from api and agent-worker. It writes
COMPOSE_PROFILES=agents, HERMES_API_KEY (generated once, never rewritten),
HERMES_LOGIN_RELAY_KEY (generated once, never rewritten; the login relay sidecar's
own key, ADR-0203 증보 2026-10-19 Q3: without it the sidecar does not start and
oort answers login_relay_off), HERMES_LOGIN_RELAY_URL=http://hermes:8643,
HERMES_BASE_URL=http://hermes:8642/v1, the local-provider opt-in with the
exact host `hermes` (merged with any host already listed) and
OORT_COHOSTED_AGENT_TOOLS_LOCKED=1 (canonical names:
oort_cohosted_agent_env_keys). The last line is the operator's own
declaration that the lock holds; here it is backed by the gate, and it stops
being true if you edit infra/hermes/config.yaml or the start command. An env
that already declares a different HERMES_BASE_URL is refused. Model
authentication is a separate step. Local-install only — not for a T2 platform.
The declarations are read by api AND agent-worker (the same value on both; compose
gives them the same expression). This writes the team default mode: the two
connection-mode declarations (oort_cohosted_agent_connection_env_keys) are never
written and stay empty. A value you typed there is kept and only named: while either
is non-empty the team AI's delegation to Hermes stays shut (ADR-0201 증보 v4 G4).
On an existing env it writes the missing keys and sets the declaration keys
to the bundled values (an empty value you chose is replaced); the generated
HERMES_API_KEY and a valid HERMES_LOGIN_RELAY_KEY are never replaced.
--allow-local-provider writes AGENT_PROVIDER_ALLOW_LOCAL_LOOPBACK=1 and
AGENT_PROVIDER_LOCAL_HOSTS=host.docker.internal (canonical names:
oort_local_provider_env_keys). Without it those two keys are absent
(default deny). Local-install only — do not combine with a T2 platform.
--huddle turns on the compose `huddle` profile (#2760, ADR-0122 증보
2026-11-30 칸 8): generates a LiveKit API key/secret pair once (never
rewritten, never printed), writes MOMO_LIVEKIT_API_KEY,
MOMO_LIVEKIT_API_SECRET, MOMO_LIVEKIT_URL (default ws://127.0.0.1:7880;
external hosts require wss:// or https://), merges `huddle` into
COMPOSE_PROFILES (canonical names: oort_huddle_env_keys), and ensures the
TURN block template in infra/livekit.yaml (room.max_participants: 15, UDP
50000-50199, deny_peer_cidrs). Off by default (HTTP 503). Local/T1 compose
install only — do not combine with a T2 platform (Railway points at an
external UDP LiveKit host; see docs/SELF_HOST.md).
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --local-build)
      [ -z "$REQUESTED_MODE" ] || fail "이미지 모드는 한 번만 지정하라."
      REQUESTED_MODE="local-build"
      shift
      ;;
    --published-image)
      [ -z "$REQUESTED_MODE" ] || fail "이미지 모드는 한 번만 지정하라."
      [ "$#" -ge 2 ] || fail "--published-image 뒤에 ref@sha256:digest가 필요하다."
      REQUESTED_MODE="published-digest"
      REQUESTED_IMAGE="$2"
      shift 2
      ;;
    --public-origin)
      [ "$#" -ge 2 ] || fail "--public-origin 뒤에 http(s)://host 가 필요하다."
      PUBLIC_ORIGINS+=("$2")
      PUBLIC_ORIGIN_COUNT=$((PUBLIC_ORIGIN_COUNT + 1))
      shift 2
      ;;
    --compose)
      [ "$REQUESTED_ACTION" = "prepare" ] || fail "--compose는 한 번만 지정하라."
      [ -z "$REQUESTED_MODE" ] || fail "--compose와 이미지 생성 모드를 함께 지정할 수 없다."
      shift
      [ "$#" -gt 0 ] || fail "--compose 뒤에 docker compose 인자가 필요하다."
      REQUESTED_ACTION="compose"
      COMPOSE_COMMAND_ARGS=("$@")
      set --
      ;;
    --platform)
      [ "$#" -ge 2 ] || fail "--platform 뒤에 플랫폼 이름이 필요하다 (platform_profiles)."
      request_platform "$2"
      shift 2
      ;;
    --railway)
      request_platform railway
      shift
      ;;
    --ensure-managed-keys)
      [ "$REQUESTED_ACTION" = "prepare" ] || fail "--ensure-managed-keys 는 한 번만 지정하라."
      [ -z "$REQUESTED_MODE" ] || fail "--ensure-managed-keys 와 이미지 생성 모드를 함께 지정할 수 없다."
      REQUESTED_ACTION="ensure-managed-keys"
      shift
      ;;
    --allow-local-provider)
      ALLOW_LOCAL_PROVIDER=1
      shift
      ;;
    --with-agents)
      WITH_AGENTS=1
      shift
      ;;
    --huddle)
      WITH_HUDDLE=1
      shift
      ;;
    --claim)
      [ "$REQUESTED_CLAIM" -eq 0 ] || fail "--claim 은 한 번만 지정하라."
      REQUESTED_CLAIM=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      usage >&2
      fail "알 수 없는 인자: $1"
      ;;
  esac
done
validate_platform_request
if [ "$REQUESTED_CLAIM" -eq 1 ] && [ "$REQUESTED_ACTION" = "compose" ]; then
  fail "--claim 은 env 생성 플래그다. --compose 와 함께 지정할 수 없다."
fi
if [ "$REQUESTED_CLAIM" -eq 1 ] && [ -n "${MOMO_INITIAL_OWNER_PASSWORD:-}" ]; then
  fail "--claim 은 MOMO_INITIAL_OWNER_PASSWORD 를 쓰지 않는다 (ADR-0166)."
fi
if [ "$WITH_HUDDLE" -eq 1 ] && [ "$REQUESTED_ACTION" = "compose" ]; then
  fail "--huddle 은 env 생성/유지보수 플래그다. --compose 와 함께 지정할 수 없다."
fi
if [ "$WITH_HUDDLE" -eq 1 ] && [ "$REQUESTED_ACTION" = "ensure-managed-keys" ]; then
  fail "--huddle 은 --ensure-managed-keys 와 함께 지정할 수 없다."
fi

validate_local_image() {
  local image="$1"
  validate_env_scalar MOMO_RUST_IMAGE "$image"
  # `grep` would validate line by line: a valid first line followed by an
  # injected `KEY=value` line could then enter the generated env file. Match
  # the Bash string as one value so embedded newlines fail closed.
  [[ "$image" =~ ^[a-z0-9][a-z0-9./:_-]*$ ]] ||
    fail "로컬 빌드 이미지는 공백 없는 소문자 OCI tag여야 한다."
  case "$image" in
    *@*) fail "--local-build에서는 digest ref를 받지 않는다." ;;
  esac
}

validate_published_image() {
  local image="$1"
  validate_env_scalar MOMO_RUST_IMAGE "$image"
  [[ "$image" =~ ^ghcr\.io/yeomyeonggeori/oort@sha256:[0-9a-f]{64}$ ]] ||
    fail "공개 이미지는 ${CANONICAL_PUBLISHED_IMAGE}@sha256:<64 lowercase hex>로 pin해야 한다."
}

# Docker env files are line-oriented. Every external value written to one must
# remain one scalar line; otherwise a password can become a second KEY=value
# assignment. POSIX argv/environment entries cannot contain NUL (execve rejects
# it and Bash cannot represent it); reject both representable record separators
# before the file exists. Diagnostics name only the key, never a secret value.
# A CR in a value read back out of an existing env file almost never means
# somebody typed one: it means the file itself is CRLF, and `env_value_once`'s
# `substr` carries the line's trailing `\r` into the value (#2066 R2 / 검수 C).
# Same refusal, same exit — the sentence just names the cause, because "값에는
# 줄바꿈을 넣을 수 없다" on a value with no visible newline is a dead end.
validate_env_scalar() {
  local key="$1" value="$2"
  case "$value" in
    *$'\r'*)
      fail "$key 값에 CR 이 있다 — env 파일이 CRLF 줄바꿈으로 저장돼 있다. LF 로 바꾼 뒤 다시 실행하라: tr -d '\\r' < ${ENV_FILE} > ${ENV_FILE}.lf && mv ${ENV_FILE}.lf ${ENV_FILE} (0600 유지). 값 자체에는 LF/CR 을 넣을 수 없다."
      ;;
    *$'\n'*) fail "$key 값에는 LF/CR 줄바꿈을 넣을 수 없다." ;;
  esac
}

validate_owner_email() {
  local email="$1"
  validate_env_scalar MOMO_INITIAL_OWNER_EMAIL "$email"
  [ "${#email}" -le 254 ] &&
    [[ "$email" =~ ^[a-z0-9][a-z0-9._%+-]{0,63}@[a-z0-9]([a-z0-9.-]{0,187}[a-z0-9])?$ ]] ||
    fail "MOMO_INITIAL_OWNER_EMAIL은 dotenv-safe 소문자 이메일 형식이어야 한다."
}

validate_owner_password() {
  local password="$1"
  validate_env_scalar MOMO_INITIAL_OWNER_PASSWORD "$password"
  # Compose dotenv에서 $, quotes, backslash, whitespace, #는 보간/인용/주석
  # 의미가 있다. 생성 경로는 hex이고, 수동 override도 아래 literal 집합으로
  # 제한해 파일 bytes와 컨테이너 credential이 정확히 같게 만든다.
  [[ "$password" =~ ^[-A-Za-z0-9._~!@%^+=,:/]{12,128}$ ]] ||
    fail "MOMO_INITIAL_OWNER_PASSWORD는 12..128자 dotenv-safe literal이어야 한다."
}

validate_project_name() {
  local project="$1"
  validate_env_scalar COMPOSE_PROJECT_NAME "$project"
  [[ "$project" =~ ^[a-z0-9][a-z0-9_-]*$ ]] && [ "${#project}" -le 63 ] ||
    fail "COMPOSE_PROJECT_NAME은 63자 이하 소문자 영숫자·_·- 형식이어야 한다."
}

# ADR-0146 / ADR-0228 D4 (#6552) — api와 agent-worker가 공유하는 설치 식별자.
# 서버·워커 부팅 파서(momo_settings::parse_installation_id)와 같은 규칙으로
# 1..=256바이트·공백 전용 불가·제어 문자(LF/CR 포함) 불가를 강제한다.
validate_instance_id() {
  local id="$1" byte_len trimmed
  validate_env_scalar MOMO_INSTANCE_ID "$id"
  if printf '%s' "$id" | LC_ALL=C grep -q '[[:cntrl:]]'; then
    fail "MOMO_INSTANCE_ID 값에는 제어 문자를 넣을 수 없다."
  fi
  trimmed="$(printf '%s' "$id" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
  byte_len="$(LC_ALL=C printf '%s' "$trimmed" | wc -c | tr -d '[:space:]')"
  [ "$byte_len" -ge 1 ] && [ "$byte_len" -le 256 ] ||
    fail "MOMO_INSTANCE_ID는 공백을 제외하고 1..256바이트여야 한다."
}

# ADR-0228 D4 금1 ②-1 (#6665) — api와 agent-worker만 공유하는 내부 모델 금고 봉인 인증 키.
# momo_settings::parse_internal_auth_key와 같은 규칙(32..=256자, 공백·제어 문자 불가).
validate_model_vault_internal_auth_key() {
  local key="$1" len
  validate_env_scalar MODEL_VAULT_INTERNAL_AUTH_KEY "$key"
  if printf '%s' "$key" | LC_ALL=C grep -q '[[:cntrl:][:space:]]'; then
    fail "MODEL_VAULT_INTERNAL_AUTH_KEY 값에는 공백이나 제어 문자를 넣을 수 없다."
  fi
  len="$(LC_ALL=C printf '%s' "$key" | wc -c | tr -d '[:space:]')"
  [ "$len" -ge 32 ] && [ "$len" -le 256 ] ||
    fail "MODEL_VAULT_INTERNAL_AUTH_KEY는 32..256자여야 한다."
  printf '%s' "$key" | LC_ALL=C grep -Eq '^[A-Za-z0-9._~+/=-]+$' ||
    fail "MODEL_VAULT_INTERNAL_AUTH_KEY는 허용된 ASCII 문자([A-Za-z0-9._~+/=-])만 써야 한다."
}

normalize_port() {
  local key="$1" raw="$2" port
  validate_env_scalar "$key" "$raw"
  [[ "$raw" =~ ^[0123456789]{1,5}$ ]] ||
    fail "$key 값은 1..65535 범위의 ASCII 10진수여야 한다."
  port=$((10#$raw))
  [ "$port" -ge 1 ] && [ "$port" -le 65535 ] ||
    fail "$key 값은 1..65535 범위의 ASCII 10진수여야 한다."
  printf '%s' "$port"
}

env_key_count() {
  local key="$1"
  awk -v key="$key" 'index($0, key "=") == 1 { count += 1 } END { print count + 0 }' "$ENV_FILE"
}

env_value_once() {
  local key="$1" count
  count="$(env_key_count "$key")"
  [ "$count" -eq 1 ] || fail "${ENV_FILE}의 $key 항목은 정확히 한 번 있어야 한다."
  awk -v key="$key" 'index($0, key "=") == 1 { print substr($0, length(key) + 2) }' "$ENV_FILE"
}

# ADR-0166 claim bootstrap: --claim writes MOMO_BOOTSTRAP_CLAIM=1 and omits
# MOMO_INITIAL_OWNER_PASSWORD. That absence is the contract, not a malformed
# env. Other values (created/skipped) are migrate stdout, not this file.
is_claim_bootstrap_env() {
  [ -f "$ENV_FILE" ] || return 1
  [ "$(env_key_count MOMO_BOOTSTRAP_CLAIM)" -eq 1 ] || return 1
  [ "$(env_value_once MOMO_BOOTSTRAP_CLAIM)" = "1" ] || return 1
  [ "$(env_key_count MOMO_INITIAL_OWNER_PASSWORD)" -eq 0 ]
}

env_has_claim_and_password() {
  [ -f "$ENV_FILE" ] || return 1
  [ "$(env_key_count MOMO_INITIAL_OWNER_PASSWORD)" -ge 1 ] || return 1
  [ "$(env_key_count MOMO_BOOTSTRAP_CLAIM)" -eq 1 ] || return 1
  [ "$(env_value_once MOMO_BOOTSTRAP_CLAIM)" = "1" ]
}

refuse_claim_password_coexistence() {
  env_has_claim_and_password || return 0
  fail "${ENV_FILE}에 MOMO_INITIAL_OWNER_PASSWORD 와 MOMO_BOOTSTRAP_CLAIM=1 이 함께 있다. 상호 배타다 (ADR-0166)."
}

# After the heredoc (which always contains the password key so the static
# 43-key extractor stays stable), --claim swaps that one line in place.
apply_claim_key_swap() {
  [ "$REQUESTED_CLAIM" -eq 1 ] || return 0
  local tmp
  tmp="$(mktemp "${TMPDIR:-/tmp}/oort-claim-env.XXXXXX")"
  awk '
    index($0, "MOMO_INITIAL_OWNER_PASSWORD=") == 1 { next }
    index($0, "MOMO_BOOTSTRAP_CLAIM=") == 1 { next }
    index($0, "MOMO_INITIAL_OWNER_EMAIL=") == 1 {
      print
      print "MOMO_BOOTSTRAP_CLAIM=1"
      next
    }
    { print }
  ' "$ENV_FILE" >"$tmp"
  if ! awk 'index($0, "MOMO_BOOTSTRAP_CLAIM=") == 1 { found = 1 } END { exit !found }' "$tmp"; then
    printf 'MOMO_BOOTSTRAP_CLAIM=1\n' >>"$tmp"
  fi
  if awk 'index($0, "MOMO_INITIAL_OWNER_PASSWORD=") == 1 { found = 1 } END { exit !found }' "$tmp"; then
    rm -f "$tmp"
    fail "내부 오류: --claim 이 비밀번호 키를 남겼다."
  fi
  chmod 600 "$tmp"
  mv "$tmp" "$ENV_FILE"
}

stack_restart_hint() {
  # 두 갈래 모두 %s 로 낸다. 문자열이 `--` 로 시작하는데, bash printf 는
  # 그것을 자기 옵션으로 읽어 `invalid option` 으로 죽는다(#1790 회귀).
  printf '%s' '--compose up -d'
}

reject_duplicate_env_keys() {
  local duplicate
  duplicate="$(awk -F= '
    /^[A-Za-z_][A-Za-z0-9_]*=/ {
      if (++seen[$1] == 2) { print $1; exit }
    }
  ' "$ENV_FILE")"
  [ -z "$duplicate" ] || fail "${ENV_FILE}에 중복 env 키가 있다: $duplicate"
}

compose_ambient_keys() {
  local file key
  {
    awk -F= '/^[A-Za-z_][A-Za-z0-9_]*=/ { print $1 }' "$ENV_FILE"
    for file in "${COMPOSE_CONTRACT_FILES[@]}"; do
      awk '
        {
          line = $0
          while (match(line, /\$\{[A-Za-z_][A-Za-z0-9_]*/)) {
            print substr(line, RSTART + 2, RLENGTH - 2)
            line = substr(line, RSTART + RLENGTH)
          }
        }
      ' "$file"
    done
    if env_is_host_network && [ -f "$HOST_NETWORK_OVERLAY" ]; then
      awk '
        {
          line = $0
          while (match(line, /\$\{[A-Za-z_][A-Za-z0-9_]*/)) {
            print substr(line, RSTART + 2, RLENGTH - 2)
            line = substr(line, RSTART + RLENGTH)
          }
        }
      ' "$HOST_NETWORK_OVERLAY"
    fi
    for key in "${COMPOSE_CONTROL_KEYS[@]}"; do
      printf '%s\n' "$key"
    done
  } | LC_ALL=C sort -u
}

validate_compose_command_args() {
  local subcommand="${1:-}" argument after_delimiter=0
  case "$subcommand" in
    build|config|cp|create|down|events|exec|help|images|kill|logs|ls|pause|port|ps|pull|restart|rm|run|start|stop|top|unpause|up|version|wait|watch) ;;
    *) fail "--compose는 허용된 compose subcommand로 시작해야 한다." ;;
  esac
  for argument in "$@"; do
    if [ "$after_delimiter" -eq 1 ]; then
      continue
    fi
    if [ "$argument" = "--" ]; then
      after_delimiter=1
      continue
    fi
    case "$argument" in
      -f|-f?*|--file|--file=*|-p|-p?*|--project-name|--project-name=*|--env-file|--env-file=*|--project-directory|--project-directory=*|--profile|--profile=*|--all-resources|--ansi|--ansi=*|--compatibility|--dry-run|--parallel|--parallel=*|--progress|--progress=*)
        fail "--compose에서는 canonical env/file/project/profile 또는 Compose global control을 바꾸는 인자를 사용할 수 없다."
        ;;
    esac
  done
}

# #1534 — the operator allow-list, for env files written before it existed.
#
# The "never rewrite an existing file" rule guards *secrets*: regenerating one
# desynchronises it from the role password already inside a migrated database.
# This key is not a secret and is not generated — it is a copy of an address the
# file already carries, so appending it can desynchronise nothing. Refusing to
# touch the file here would mean the fix reaches only brand-new installs, while
# every instance that followed the document before today keeps a permanently 403
# AI-연결 surface and no line in any document telling them which key to add.
#
# Only ever ADDS, and only when the key is absent: a value somebody typed on
# purpose (including a deliberately empty one) is left exactly as it is.
ensure_operator_allowlist() {
  local owner_email="$1" count
  count="$(env_key_count PLATFORM_ADMIN_EMAILS)"
  [ "$count" -le 1 ] ||
    fail "${ENV_FILE}의 PLATFORM_ADMIN_EMAILS 항목은 최대 한 번만 있어야 한다."
  [ "$count" -eq 0 ] || return 0
  validate_owner_email "$owner_email"
  {
    printf '\n# --- 인스턴스 운영자 (#1534, 기존 env에 추가) -----------------------------\n'
    printf '# 이 줄이 없으면 설정 › AI 연결과 워크스페이스 생성이 설치한 본인에게도 403이다.\n'
    printf '# 반영에는 api 재시작이 필요하다(프로세스 env). 시크릿은 하나도 바뀌지 않았다.\n'
    printf 'PLATFORM_ADMIN_EMAILS=%s\n' "$owner_email"
  } >>"$ENV_FILE"
  # stderr: this function also runs on the `--compose` path, whose stdout is a
  # machine surface (`config --format json`, `config --images`). A diagnostic
  # that lands in the middle of rendered Compose JSON is worse than no notice.
  printf '[self-host] %s 에 PLATFORM_ADMIN_EMAILS=%s 를 추가했다 (시크릿은 그대로).\n' \
    "$ENV_FILE" "$owner_email" >&2
  printf '[self-host] 이미 떠 있는 스택이라면 api를 재시작해야 반영된다: %s\n' \
    "$(stack_restart_hint)" >&2
}

# #1607 — desktop CORS allowlist, for env files written before it existed.
#
# Same add-only rule as `ensure_operator_allowlist`: this key is not a secret.
# A value somebody typed (including a deliberately empty one, which is the
# only way to keep CORS unmounted on this instance) is left exactly as it is.
# Existing `CENTRIFUGO_ALLOWED_ORIGINS` is never rewritten — REST and WSS are
# different knobs, and overwriting a space-separated list the operator already
# has would violate the env-file contract. A missing tauri origin is a
# diagnostic on stderr, not a mutation.
ensure_desktop_cors_allowlist() {
  local count
  count="$(env_key_count MOMO_CORS_ALLOWED_ORIGINS)"
  [ "$count" -le 1 ] ||
    fail "${ENV_FILE}의 MOMO_CORS_ALLOWED_ORIGINS 항목은 최대 한 번만 있어야 한다."
  [ "$count" -eq 0 ] || return 0
  validate_env_scalar MOMO_CORS_ALLOWED_ORIGINS "$SELF_HOST_DESKTOP_CORS_ORIGINS"
  {
    printf '\n# --- 데스크탑 CORS (#1607, 기존 env에 추가) --------------------------------\n'
    printf '# 패키징된 Tauri 릴리스는 tauri://localhost 에서 /v1 을 부르므로 교차 오리진이다.\n'
    printf '# 반영에는 api 재시작이 필요하다(프로세스 env). 시크릿은 하나도 바뀌지 않았다.\n'
    printf 'MOMO_CORS_ALLOWED_ORIGINS=%s\n' "$SELF_HOST_DESKTOP_CORS_ORIGINS"
  } >>"$ENV_FILE"
  printf '[self-host] %s 에 MOMO_CORS_ALLOWED_ORIGINS=%s 를 추가했다 (시크릿은 그대로).\n' \
    "$ENV_FILE" "$SELF_HOST_DESKTOP_CORS_ORIGINS" >&2
  printf '[self-host] 이미 떠 있는 스택이라면 api를 재시작해야 반영된다: %s\n' \
    "$(stack_restart_hint)" >&2
}

# #2193 — managed role passwords/URLs compose interpolates with :?.
# Existing env written before the notifier role is missing two keys; re-running
# the generator used to exit 0 and leave the file untouched. Add-only: never
# rewrite a value that is already present (it may already match the DB role).
ensure_managed_role_keys() {
  local added="" sample_url password count quoted url pw tmp
  sample_url=""
  if [ "$(env_key_count MIGRATE_DATABASE_URL)" -eq 1 ]; then
    sample_url="$(env_value_once MIGRATE_DATABASE_URL)"
  elif [ "$(env_key_count MOMO_APP_DATABASE_URL)" -eq 1 ]; then
    sample_url="$(env_value_once MOMO_APP_DATABASE_URL)"
  fi
  tmp="$(mktemp "${TMPDIR:-/tmp}/oort-managed-keys.XXXXXX")"

  derive_managed_role_url() {
    local role="$1" pass="$2"
    [ -n "$sample_url" ] || fail "MIGRATE_DATABASE_URL 또는 MOMO_APP_DATABASE_URL 이 있어야 롤 URL을 보강한다."
    DATABASE_URL="$sample_url" PLATFORM_ROLE_USER="$role" PLATFORM_ROLE_PASSWORD="$pass" python3 -c '
import os, urllib.parse
u = urllib.parse.urlparse(os.environ["DATABASE_URL"])
user = os.environ["PLATFORM_ROLE_USER"]
password = os.environ["PLATFORM_ROLE_PASSWORD"]
netloc = "%s:%s@%s" % (
    urllib.parse.quote(user, safe=""),
    urllib.parse.quote(password, safe=""),
    u.netloc.split("@", 1)[-1],
)
print(urllib.parse.urlunparse(("postgres", netloc, u.path, "", u.query, "")))
'
  }

  password_from_url() {
    local from="$1"
    DATABASE_URL="$from" python3 -c '
import os, urllib.parse
u = urllib.parse.urlparse(os.environ["DATABASE_URL"])
print(urllib.parse.unquote(u.password or ""))
'
  }

  ensure_one_managed_pair() {
    local pw_key="$1" url_key="$2" role="$3"
    local pw_count url_count
    pw_count="$(env_key_count "$pw_key")"
    url_count="$(env_key_count "$url_key")"
    [ "$pw_count" -le 1 ] || fail "${ENV_FILE}의 ${pw_key} 항목은 최대 한 번만 있어야 한다."
    [ "$url_count" -le 1 ] || fail "${ENV_FILE}의 ${url_key} 항목은 최대 한 번만 있어야 한다."
    pw=""
    url=""
    [ "$pw_count" -eq 1 ] && pw="$(env_value_once "$pw_key")"
    [ "$url_count" -eq 1 ] && url="$(env_value_once "$url_key")"
    if [ "$pw_count" -eq 0 ] && [ "$url_count" -eq 1 ]; then
      pw="$(password_from_url "$url")"
      [ -n "$pw" ] || fail "${url_key} 에서 비밀번호를 읽지 못했다."
      validate_env_scalar "$pw_key" "$pw"
      printf '%s=%s\n' "$pw_key" "$(quote_env_file_value "$pw")" >>"$tmp"
      added="${added}${pw_key} "
    elif [ "$pw_count" -eq 0 ]; then
      pw="$(gen)"
      validate_env_scalar "$pw_key" "$pw"
      printf '%s=%s\n' "$pw_key" "$(quote_env_file_value "$pw")" >>"$tmp"
      added="${added}${pw_key} "
    fi
    if [ "$url_count" -eq 0 ]; then
      [ -n "$pw" ] || pw="$(env_value_once "$pw_key")"
      url="$(derive_managed_role_url "$role" "$pw")"
      validate_env_scalar "$url_key" "$url"
      printf '%s=%s\n' "$url_key" "$(quote_env_file_value "$url")" >>"$tmp"
      added="${added}${url_key} "
    fi
  }

  ensure_one_managed_pair MOMO_APP_POSTGRES_PASSWORD MOMO_APP_DATABASE_URL momo_app
  ensure_one_managed_pair RELAY_POSTGRES_PASSWORD RELAY_DATABASE_URL momo_relay
  count="$(env_key_count WORKER_POSTGRES_PASSWORD)"
  [ "$count" -le 1 ] || fail "${ENV_FILE}의 WORKER_POSTGRES_PASSWORD 항목은 최대 한 번만 있어야 한다."
  if [ "$count" -eq 0 ]; then
    password="$(gen)"
    validate_env_scalar WORKER_POSTGRES_PASSWORD "$password"
    printf 'WORKER_POSTGRES_PASSWORD=%s\n' "$(quote_env_file_value "$password")" >>"$tmp"
    added="${added}WORKER_POSTGRES_PASSWORD "
  fi
  ensure_one_managed_pair NOTIFIER_POSTGRES_PASSWORD NOTIFIER_DATABASE_URL momo_notifier

  if [ -z "$added" ]; then
    rm -f "$tmp"
    return 0
  fi
  {
    printf '\n# --- 런타임 롤 보강 (#2193, 기존 env에 추가) ------------------------------\n'
    printf '# 없는 키만 덧붙인다. 이미 있는 값은 그대로 둔다 (DB 롤 비밀번호와 어긋나지 않게).\n'
    cat "$tmp"
  } >>"$ENV_FILE"
  rm -f "$tmp"
  added="$(printf '%s' "$added" | awk '{$1=$1; print}')"
  count="$(printf '%s' "$added" | awk '{ print NF }')"
  printf '[self-host] env 보강: %s키 추가(%s)\n' "$count" "$added" >&2
}

# ADR-0004 증보 4 D2(a) / #2066 — 웹훅 마스터키 2종을 기존 env 에 백필한다.
#
# **이행 복사**: 지금 실제로 파생에 쓰이고 있는 값(= `JWT_HMAC`)을 명시 복사로
# 넣는다. 서버가 폴백을 잃는 순간에도 파생 입력이 바이트 동일하므로 이미 발급된
# webhook secret 은 하나도 무효화되지 않는다(재발급 0). 이 줄이 들어간 순간부터
# 세 키는 서로 독립 변수이고, 다음 `JWT_HMAC` 회전은 webhook secret 을 건드리지
# 않는다 — 그게 이 티켓 전체의 목적이다.
#
# 값은 원문 그대로 복사한다. 따옴표까지 포함해 같은 바이트여야 compose 가 두 키를
# 같은 값으로 해석한다. add-only: 이미 있는 키는 절대 덮어쓰지 않는다(운영자가
# 이미 회전해 둔 키를 되돌리는 것이야말로 조용한 무효화다).
ensure_webhook_master_keys() {
  local added="" jwt_raw count tmp
  tmp="$(mktemp "${TMPDIR:-/tmp}/oort-webhook-keys.XXXXXX")"
  : >"$tmp"

  count="$(env_key_count JWT_HMAC)"
  [ "$count" -le 1 ] || fail "${ENV_FILE}의 JWT_HMAC 항목은 최대 한 번만 있어야 한다."
  jwt_raw=""
  if [ "$count" -eq 1 ]; then
    jwt_raw="$(env_value_once JWT_HMAC)"
    validate_env_scalar JWT_HMAC "$jwt_raw"
  fi

  add_one_webhook_master_key() {
    local key="$1" present
    present="$(env_key_count "$key")"
    [ "$present" -le 1 ] || fail "${ENV_FILE}의 $key 항목은 최대 한 번만 있어야 한다."
    [ "$present" -eq 0 ] || return 0
    [ -n "$jwt_raw" ] ||
      fail "${ENV_FILE}에 JWT_HMAC 이 없어 $key 를 현재 유효값으로 백필할 수 없다. env 를 먼저 고쳐라."
    printf '%s=%s\n' "$key" "$jwt_raw" >>"$tmp"
    added="${added}${key} "
  }

  add_one_webhook_master_key WEBHOOK_INGRESS_MASTER_KEY
  add_one_webhook_master_key OUTBOUND_WEBHOOK_MASTER_KEY

  if [ -z "$added" ]; then
    rm -f "$tmp"
    return 0
  fi
  {
    printf '\n# --- 웹훅 마스터키 (#2066 / ADR-0004 증보 4, 기존 env에 추가) --------------\n'
    printf '# 이행 복사: 지금 쓰이는 값(JWT_HMAC)과 같은 값이다. 발급된 webhook secret 은\n'
    printf '# 하나도 무효화되지 않고, 이후 JWT 회전은 webhook secret 과 무관해진다.\n'
    printf '# 두 값이 같은 동안 scripts/oort doctor 가 회전을 권고한다(경고, 실패 아님).\n'
    printf '# 반영에는 api 재시작이 필요하다(프로세스 env).\n'
    cat "$tmp"
  } >>"$ENV_FILE"
  rm -f "$tmp"
  added="$(printf '%s' "$added" | awk '{$1=$1; print}')"
  count="$(printf '%s' "$added" | awk '{ print NF }')"
  printf '[self-host] 웹훅 마스터키 백필: %s키 추가(%s). 값은 현재 JWT_HMAC 의 복사이므로 재발급은 0건이다.\n' \
    "$count" "$added" >&2
  printf '[self-host] 이미 떠 있는 스택이라면 api를 재시작해야 반영된다: %s\n' \
    "$(stack_restart_hint)" >&2
}

# ADR-0205 D1 / #3947 — GitHub App 봉인 마스터키를 기존 env 에 백필한다.
#
# 웹훅 키와 달리 이행 복사 대상이 없다(이 키로 봉인된 값이 아직 없다). 그래서
# 독립 난수를 만든다. add-only: 이미 있는 값(운영자가 정한 키)은 절대 덮어쓰지
# 않는다. 덮어쓰면 그 키로 봉인한 GitHub 앱 자격증명이 열리지 않게 된다. 값은
# stdout/stderr 어디에도 출력하지 않는다.
ensure_github_app_master_key() {
  local count value
  count="$(env_key_count GITHUB_APP_MASTER_KEY)"
  [ "$count" -le 1 ] ||
    fail "${ENV_FILE}의 GITHUB_APP_MASTER_KEY 항목은 최대 한 번만 있어야 한다."
  [ "$count" -eq 0 ] || return 0
  value="$(gen)"
  validate_env_scalar GITHUB_APP_MASTER_KEY "$value"
  {
    printf '\n# --- GitHub 앱 마스터키 (#3947 / ADR-0205 D1, 기존 env에 추가) -------------\n'
    printf '# GitHub 앱 개인키·webhook secret 을 DB 에 봉인하는 독립 키다. 다른 키와 같은\n'
    printf '# 값이면 api 가 기동을 거부한다. 반영에는 api 재시작이 필요하다(프로세스 env).\n'
    printf 'GITHUB_APP_MASTER_KEY=%s\n' "$(quote_env_file_value "$value")"
  } >>"$ENV_FILE"
  printf '[self-host] GitHub 앱 마스터키 백필: 1키 추가(GITHUB_APP_MASTER_KEY). 값은 출력하지 않는다.\n' >&2
  printf '[self-host] 이미 떠 있는 스택이라면 api를 재시작해야 반영된다: %s\n' \
    "$(stack_restart_hint)" >&2
}

# ADR-0146 / ADR-0228 D4 (#6552) — api와 agent-worker가 공유하는 설치 식별자 백필.
# add-only: 이미 정해진 MOMO_INSTANCE_ID는 절대 덮어쓰지 않는다(바꾸면 기존 모델 금고
# 새 봉투 결합과 기기 키 서명문이 어긋난다).
ensure_instance_id() {
  local count value existing
  count="$(env_key_count MOMO_INSTANCE_ID)"
  [ "$count" -le 1 ] ||
    fail "${ENV_FILE}의 MOMO_INSTANCE_ID 항목은 최대 한 번만 있어야 한다."
  if [ "$count" -eq 1 ]; then
    existing="$(env_value_once MOMO_INSTANCE_ID)"
    if [ -n "$existing" ]; then
      validate_instance_id "$existing"
    fi
    return 0
  fi
  value="${MOMO_INSTANCE_ID:-$(gen_instance_id)}"
  validate_instance_id "$value"
  {
    printf '\n# --- 설치 식별자 (#6552 / ADR-0146 · ADR-0228 D4, 기존 env에 추가) ---------\n'
    printf '# api와 agent-worker가 같은 출처에서 읽는 설치 식별자다. 이미 쓰던 값은 바꾸지 않는다.\n'
    printf 'MOMO_INSTANCE_ID=%s\n' "$(quote_env_file_value "$value")"
  } >>"$ENV_FILE"
  printf '[self-host] 설치 식별자 백필: 1키 추가(MOMO_INSTANCE_ID).\n' >&2
  printf '[self-host] 이미 떠 있는 스택이라면 api · agent-worker를 함께 재시작해야 반영된다: %s\n' \
    "$(stack_restart_hint)" >&2
}

# ADR-0228 D4 금1 ②-1 (#6665) — api와 agent-worker가 공유하는 모델 금고 내부 인증 키 백필.
# add-only: 이미 정해진 값은 절대 덮어쓰지 않고, 새로 만들 때 PROVIDER_LINK_MASTER_KEY와 다른 난수를 쓴다.
ensure_model_vault_internal_auth_key() {
  local count value existing master tries
  master=""
  if [ "$(env_key_count PROVIDER_LINK_MASTER_KEY)" -eq 1 ]; then
    master="$(env_value_once PROVIDER_LINK_MASTER_KEY)"
  elif model_env_is_private; then
    master="$(sed 's/^PROVIDER_LINK_MASTER_KEY=//' "$MODEL_ENV")"
  fi
  count="$(env_key_count MODEL_VAULT_INTERNAL_AUTH_KEY)"
  [ "$count" -le 1 ] ||
    fail "${ENV_FILE}의 MODEL_VAULT_INTERNAL_AUTH_KEY 항목은 최대 한 번만 있어야 한다."
  if [ "$count" -eq 1 ]; then
    existing="$(env_value_once MODEL_VAULT_INTERNAL_AUTH_KEY)"
    if [ -n "$existing" ]; then
      validate_model_vault_internal_auth_key "$existing"
      # #7223: 이미 적힌 값이 마스터 키와 같으면 모델 기능이 닫히기 전에
      # 업그레이드 단계에서 먼저 말한다(경고, 실패 아님 — env는 고치지 않고 값도 찍지 않는다).
      if [ "$existing" = "$master" ]; then
        printf '[self-host] 경고: %s의 MODEL_VAULT_INTERNAL_AUTH_KEY가 PROVIDER_LINK_MASTER_KEY와 같다. 모델 기능이 닫힌다. MODEL_VAULT_INTERNAL_AUTH_KEY 줄을 지우고 --ensure-managed-keys로 다시 실행하면 새 값을 만든다.\n' "$ENV_FILE" >&2
      fi
    fi
    return 0
  fi
  if [ -n "${MODEL_VAULT_INTERNAL_AUTH_KEY:-}" ]; then
    value="$MODEL_VAULT_INTERNAL_AUTH_KEY"
    if [ -n "$master" ] && [ "$value" = "$master" ]; then
      fail "MODEL_VAULT_INTERNAL_AUTH_KEY는 PROVIDER_LINK_MASTER_KEY와 같은 값을 쓸 수 없다."
    fi
  else
    value="$(gen)"
    tries=0
    while [ -n "$master" ] && [ "$value" = "$master" ] && [ "$tries" -lt 8 ]; do
      value="$(gen)"
      tries=$((tries + 1))
    done
    if [ -n "$master" ] && [ "$value" = "$master" ]; then
      fail "MODEL_VAULT_INTERNAL_AUTH_KEY를 PROVIDER_LINK_MASTER_KEY와 다른 값으로 생성하지 못했다."
    fi
  fi
  validate_model_vault_internal_auth_key "$value"
  {
    printf '\n# --- 모델 금고 내부 인증 키 (#6665 / ADR-0228 D4, 기존 env에 추가) -----------\n'
    printf '# api와 agent-worker만 공유하며 PROVIDER_LINK_MASTER_KEY와 반드시 다른 값이다.\n'
    printf 'MODEL_VAULT_INTERNAL_AUTH_KEY=%s\n' "$(quote_env_file_value "$value")"
  } >>"$ENV_FILE"
  printf '[self-host] 모델 금고 내부 인증 키 백필: 1키 추가(MODEL_VAULT_INTERNAL_AUTH_KEY). 값은 출력하지 않는다.\n' >&2
  printf '[self-host] 이미 떠 있는 스택이라면 api · agent-worker를 함께 재시작해야 반영된다: %s\n' \
    "$(stack_restart_hint)" >&2
}

# #1696 / ADR-0169 — local file archive, for env files written before it existed.
#
# Same add-only rule as `ensure_operator_allowlist`: these keys are not secrets.
# A value somebody typed (including a deliberately empty backend, which keeps
# the 503 no-archive surface) is left exactly as it is.
ensure_local_drive_archive() {
  local project count
  project="$(self_host_compose_project_name)"
  validate_project_name "$project"
  validate_env_scalar MOMO_DRIVE_LOCAL_DIR "$SELF_HOST_DRIVE_LOCAL_DIR"
  validate_env_scalar MOMO_DRIVE_ARCHIVE_LOCAL_BASE_URL "same-origin"
  validate_env_scalar DRIVE_VOLUME_NAME "${project}-drive"

  count="$(env_key_count MOMO_DRIVE_ARCHIVE_BACKEND)"
  [ "$count" -le 1 ] ||
    fail "${ENV_FILE}의 MOMO_DRIVE_ARCHIVE_BACKEND 항목은 최대 한 번만 있어야 한다."
  if [ "$count" -eq 0 ]; then
    {
      printf '\n# --- 첨부 보관소 (#1696, 기존 env에 추가) -------------------------------\n'
      printf '# 셀프호스트 기본은 로컬 볼륨. Google SA 없이 첨부가 켜진다.\n'
      printf '# 반영에는 api 재시작이 필요하다(프로세스 env). 시크릿은 하나도 바뀌지 않았다.\n'
      printf 'MOMO_DRIVE_ARCHIVE_BACKEND=local\n'
    } >>"$ENV_FILE"
    printf '[self-host] %s 에 MOMO_DRIVE_ARCHIVE_BACKEND=local 를 추가했다 (시크릿은 그대로).\n' \
      "$ENV_FILE" >&2
  fi

  count="$(env_key_count MOMO_DRIVE_LOCAL_DIR)"
  [ "$count" -le 1 ] ||
    fail "${ENV_FILE}의 MOMO_DRIVE_LOCAL_DIR 항목은 최대 한 번만 있어야 한다."
  if [ "$count" -eq 0 ]; then
    printf 'MOMO_DRIVE_LOCAL_DIR=%s\n' "$SELF_HOST_DRIVE_LOCAL_DIR" >>"$ENV_FILE"
    printf '[self-host] %s 에 MOMO_DRIVE_LOCAL_DIR=%s 를 추가했다 (시크릿은 그대로).\n' \
      "$ENV_FILE" "$SELF_HOST_DRIVE_LOCAL_DIR" >&2
  fi

  count="$(env_key_count MOMO_DRIVE_ARCHIVE_LOCAL_BASE_URL)"
  [ "$count" -le 1 ] ||
    fail "${ENV_FILE}의 MOMO_DRIVE_ARCHIVE_LOCAL_BASE_URL 항목은 최대 한 번만 있어야 한다."
  if [ "$count" -eq 0 ]; then
    printf 'MOMO_DRIVE_ARCHIVE_LOCAL_BASE_URL=same-origin\n' >>"$ENV_FILE"
    printf '[self-host] %s 에 MOMO_DRIVE_ARCHIVE_LOCAL_BASE_URL=same-origin 를 추가했다 (시크릿은 그대로).\n' \
      "$ENV_FILE" >&2
  fi

  count="$(env_key_count DRIVE_VOLUME_NAME)"
  [ "$count" -le 1 ] ||
    fail "${ENV_FILE}의 DRIVE_VOLUME_NAME 항목은 최대 한 번만 있어야 한다."
  if [ "$count" -eq 0 ]; then
    printf 'DRIVE_VOLUME_NAME=%s-drive\n' "$project" >>"$ENV_FILE"
    printf '[self-host] %s 에 DRIVE_VOLUME_NAME=%s-drive 를 추가했다 (시크릿은 그대로).\n' \
      "$ENV_FILE" "$project" >&2
  fi
}

ensure_local_drive_public_base() {
  [ "$PUBLIC_ORIGIN_COUNT" -gt 0 ] || return 0
  local origin="${PUBLIC_ORIGINS[0]}"
  local count
  count="$(env_key_count MOMO_DRIVE_ARCHIVE_LOCAL_BASE_URL)"
  [ "$count" -le 1 ] ||
    fail "${ENV_FILE}의 MOMO_DRIVE_ARCHIVE_LOCAL_BASE_URL 항목은 최대 한 번만 있어야 한다."
  # #1788 — same-origin 은 이미 모든 오리진을 덮는다. 공개 오리진 절대 URL로
  # 내리면 터널 URL이 바뀔 때 다시 낡는다(ADR-0169 증보 1이 없애려던 바로 그
  # 상태). 그러므로 센티널은 강등하지 않는다. 절대 URL로 고정하고 싶은 운영자는
  # 그 값을 직접 적으면 되고, 그때는 verbatim으로 유지된다.
  if [ "$count" -eq 1 ]; then
    case "$(printf '%s' "$(env_value_once MOMO_DRIVE_ARCHIVE_LOCAL_BASE_URL)" | tr '[:upper:]' '[:lower:]')" in
      same-origin)
        printf '[self-host] MOMO_DRIVE_ARCHIVE_LOCAL_BASE_URL 은 same-origin 이라 그대로 둔다 (요청 오리진에서 파생 — 공개 오리진도 덮는다).\n' >&2
        return 0
        ;;
    esac
  fi
  rewrite_env_assignment MOMO_DRIVE_ARCHIVE_LOCAL_BASE_URL "$origin"
  printf '[self-host] %s 의 MOMO_DRIVE_ARCHIVE_LOCAL_BASE_URL 을 공개 오리진으로 맞췄다.\n' \
    "$ENV_FILE" >&2
}

normalize_public_origin() {
  local raw="$1"
  validate_env_scalar MOMO_PUBLIC_ORIGIN "$raw"
  case "$raw" in
    *'*'*)
      fail "--public-origin 은 와일드카드를 허용하지 않는다 (#1792). 운영자가 선언한 오리진만 Caddy env 보간으로 주입한다."
      ;;
  esac
  case "$raw" in
    */) raw="${raw%/}" ;;
  esac
  case "$raw" in
    https://*|http://*) ;;
    *) fail "--public-origin 은 http:// 또는 https:// 오리진이어야 한다 (경로·쿼리 불가)." ;;
  esac
  [[ "$raw" =~ ^https://[A-Za-z0-9._-]+(:[1-9][0-9]{0,4})?$ ]] ||
    [[ "$raw" =~ ^http://[A-Za-z0-9._-]+(:[1-9][0-9]{0,4})?$ ]] ||
    fail "--public-origin 은 http(s)://host[:port] 형식이어야 한다."
  if [[ "$raw" =~ :([0-9]+)$ ]]; then
    [ "${BASH_REMATCH[1]}" -le 65535 ] ||
      fail "--public-origin 포트는 1..65535 이어야 한다."
  fi
  printf '%s' "$raw"
}

public_origin_websocket() {
  local origin="$1"
  case "$origin" in
    https://*) printf 'wss://%s' "${origin#https://}" ;;
    http://*) printf 'ws://%s' "${origin#http://}" ;;
    *) fail "--public-origin 내부 오류: 스킴 화이트리스트를 통과한 값이 아니다." ;;
  esac
}

list_has_token() {
  local list="$1" want="$2" item
  for item in $list; do
    [ "$item" = "$want" ] && return 0
  done
  return 1
}

append_space_token() {
  local list="$1" token="$2"
  if [ -z "$list" ]; then
    printf '%s' "$token"
    return
  fi
  if list_has_token "$list" "$token"; then
    printf '%s' "$list"
    return
  fi
  printf '%s %s' "$list" "$token"
}

rewrite_env_assignment() {
  local key="$1" value="$2" tmp
  validate_env_scalar "$key" "$value"
  tmp="$(mktemp "${TMPDIR:-/tmp}/oort-self-host-env.XXXXXX")"
  # ENVIRON, not `awk -v`: -v interprets backslash escapes, so a value with `\n`
  # became two lines (#4072 review L3). rewrite_env_assignment_quoted already does this.
  OORT_REWRITE_VALUE="$value" awk -v key="$key" '
    BEGIN { done = 0; value = ENVIRON["OORT_REWRITE_VALUE"] }
    index($0, key "=") == 1 && done == 0 {
      print key "=" value
      done = 1
      next
    }
    { print }
    END {
      if (done == 0) print key "=" value
    }
  ' "$ENV_FILE" >"$tmp"
  chmod 600 "$tmp"
  mv "$tmp" "$ENV_FILE"
}

# Same as rewrite_env_assignment, but the value may contain quotes (CSP 'self').
rewrite_env_assignment_quoted() {
  local key="$1" value="$2" tmp
  validate_env_scalar "$key" "$value"
  tmp="$(mktemp "${TMPDIR:-/tmp}/oort-self-host-env.XXXXXX")"
  OORT_REWRITE_VALUE="$value" awk -v key="$key" '
    BEGIN { done = 0; value = ENVIRON["OORT_REWRITE_VALUE"] }
    index($0, key "=") == 1 && done == 0 {
      print key "=" value
      done = 1
      next
    }
    { print }
    END {
      if (done == 0) print key "=" value
    }
  ' "$ENV_FILE" >"$tmp"
  chmod 600 "$tmp"
  mv "$tmp" "$ENV_FILE"
}

public_edge_site_address() {
  local origin="$1"
  case "$origin" in
    https://*) printf '%s' "${origin#https://}" ;;
    http://*) printf '%s' "${origin#http://}" ;;
    *) fail "--public-origin 내부 오류: 스킴 화이트리스트를 통과한 값이 아니다." ;;
  esac
}

# Docker env-file: a value that starts with a single quote is parsed as a quoted
# scalar, which would drop the CSP 'self' token. Wrap those values in double
# quotes so the file bytes and the container env are the same string.
quote_env_file_value() {
  local value="$1"
  case "$value" in
    "'"*) printf '"%s"' "$value" ;;
    *) printf '%s' "$value" ;;
  esac
}

csp_origin_from_endpoint() {
  local url="$1" scheme rest hostport
  case "$url" in
    wss://*|ws://*|https://*|http://*) ;;
    *) return 1 ;;
  esac
  scheme="${url%%://*}"
  rest="${url#*://}"
  hostport="${rest%%/*}"
  hostport="${hostport%%\?*}"
  hostport="${hostport%%#*}"
  [ -n "$hostport" ] || return 1
  printf '%s://%s' "$scheme" "$hostport"
}

livekit_csp_origins_from_env() {
  [ -f "$ENV_FILE" ] || return 0
  awk -F= '
    /^MOMO_LIVEKIT_[A-Za-z0-9_]+=/ {
      key = $1
      value = substr($0, length(key) + 2)
      if (value ~ /^https?:\/\// || value ~ /^wss?:\/\//) print value
    }
  ' "$ENV_FILE"
}

public_edge_csp_connect_src() {
  local origin="$1" ws extra token i=1
  ws="$(public_origin_websocket "$origin")"
    extra="'self' ${origin} ${ws} https://www.googleapis.com"
  while [ "$i" -lt "$PUBLIC_ORIGIN_COUNT" ]; do
    origin="${PUBLIC_ORIGINS[i]}"
    extra="$(append_space_token "$extra" "$origin")"
    extra="$(append_space_token "$extra" "$(public_origin_websocket "$origin")")"
    i=$((i + 1))
  done
  while IFS= read -r token; do
    [ -n "$token" ] || continue
    origin="$(csp_origin_from_endpoint "$token")" || continue
    extra="$(append_space_token "$extra" "$origin")"
  done <<EOF
$(livekit_csp_origins_from_env)
EOF
  printf '%s' "$extra"
}

ensure_public_edge_env() {
  [ "$PUBLIC_ORIGIN_COUNT" -gt 0 ] || return 0
  local origin host csp quoted
  origin="${PUBLIC_ORIGINS[0]}"
  host="$(public_edge_site_address "$origin")"
  csp="$(public_edge_csp_connect_src "$origin")"
  validate_env_scalar OORT_SITE_ADDRESS "$host"
  validate_env_scalar OORT_CSP_CONNECT_SRC "$csp"
  rewrite_env_assignment OORT_SITE_ADDRESS "$host"
  quoted="$(quote_env_file_value "$csp")"
  rewrite_env_assignment_quoted OORT_CSP_CONNECT_SRC "$quoted"
  printf '[self-host] %s 의 공개 엣지 키를 --public-origin 에서 파생했다.\n' \
    "$ENV_FILE" >&2
}

ensure_local_provider_optin() {
  [ "$ALLOW_LOCAL_PROVIDER" -eq 1 ] || return 0
  local key hosts
  while IFS= read -r key; do
    [ -n "$key" ] || continue
    case "$key" in
      AGENT_PROVIDER_ALLOW_LOCAL_LOOPBACK)
        rewrite_env_assignment "$key" "1"
        ;;
      AGENT_PROVIDER_LOCAL_HOSTS)
        # #4072: a re-run of this flag alone must not drop the exact host the
        # same-server Hermes (--with-agents) was given.
        hosts="host.docker.internal"
        if [ "$(env_key_count AGENT_PROVIDER_LOCAL_HOSTS)" -eq 1 ]; then
          case ",$(env_value_once AGENT_PROVIDER_LOCAL_HOSTS)," in
            *,"$SELF_HOST_HERMES_HOST",*) hosts="$hosts,$SELF_HOST_HERMES_HOST" ;;
          esac
        fi
        rewrite_env_assignment "$key" "$hosts"
        ;;
      *)
        fail "oort_local_provider_env_keys 가 알 수 없는 키를 냈다: $key"
        ;;
    esac
  done <<EOF
$(oort_local_provider_env_keys)
EOF
  printf '[self-host] %s 에 로컬 provider opt-in 키를 썼다 (oort_local_provider_env_keys).\n' \
    "$ENV_FILE" >&2
}

# #4072 — same-server Hermes opt-in (--with-agents). Add-only on an existing
# env: HERMES_API_KEY is a secret, so a value already there is never replaced;
# a HERMES_BASE_URL that points anywhere else is the operator's own external
# Hermes and is refused rather than overwritten (the attestation below would
# otherwise be written over somebody else's host).
csv_with_item() (
  # Subshell with globbing off: an unquoted `for entry in $list` would otherwise
  # expand `*` against the current directory (#4072 review L2).
  set -f
  list="$1"
  item="$2"
  found=0
  out=""
  IFS=','
  for entry in $list; do
    entry="$(printf '%s' "$entry" | tr -d '[:space:]')"
    [ -n "$entry" ] || continue
    [ "$entry" != "$item" ] || found=1
    out="${out:+$out,}$entry"
  done
  [ "$found" -eq 1 ] || out="${out:+$out,}$item"
  printf '%s' "$out"
)

ensure_cohosted_agent_env() {
  [ "$WITH_AGENTS" -eq 1 ] || return 0
  local count current key
  count="$(env_key_count HERMES_BASE_URL)"
  [ "$count" -le 1 ] ||
    fail "${ENV_FILE}의 HERMES_BASE_URL 항목은 최대 한 번만 있어야 한다."
  if [ "$count" -eq 1 ]; then
    current="$(env_value_once HERMES_BASE_URL)"
    if [ -n "$current" ] && [ "$current" != "$SELF_HOST_HERMES_BASE_URL" ]; then
      fail "${ENV_FILE}에 다른 HERMES_BASE_URL 이 이미 있다. --with-agents 는 같은 서버 Hermes(${SELF_HOST_HERMES_BASE_URL})만 쓴다. 외부 Hermes 선언을 덮어쓰지 않는다."
    fi
  fi
  count="$(env_key_count HERMES_API_KEY)"
  [ "$count" -le 1 ] ||
    fail "${ENV_FILE}의 HERMES_API_KEY 항목은 최대 한 번만 있어야 한다."
  current=""
  if [ "$count" -eq 1 ]; then
    current="$(env_value_once HERMES_API_KEY)"
  fi
  # lockgate refuses a key under 32 characters: a short operator-typed one would
  # leave a Hermes that can never start, so it is replaced only when empty.
  if [ -z "$current" ]; then
    rewrite_env_assignment HERMES_API_KEY "$(gen)"
  fi
  rewrite_env_assignment HERMES_BASE_URL "$SELF_HOST_HERMES_BASE_URL"
  # #4078 (ADR-0203 증보 Q3): the login relay key. Its OWN secret: a leaked chat key must not carry login
  # authority, so it is never derived from HERMES_API_KEY. Generated once and never rewritten; an empty
  # or too-short value (the sidecar refuses under 32 characters) is replaced.
  count="$(env_key_count HERMES_LOGIN_RELAY_KEY)"
  [ "$count" -le 1 ] ||
    fail "${ENV_FILE}의 HERMES_LOGIN_RELAY_KEY 항목은 최대 한 번만 있어야 한다."
  current=""
  if [ "$count" -eq 1 ]; then
    current="$(env_value_once HERMES_LOGIN_RELAY_KEY)"
  fi
  # The sidecar takes only 32-256 characters of [A-Za-z0-9._~+/=-]; anything else would leave it silently off.
  if ! [[ "$current" =~ ^[A-Za-z0-9._~+/=-]{32,256}$ ]]; then
    rewrite_env_assignment HERMES_LOGIN_RELAY_KEY "$(gen)"
  fi
  rewrite_env_assignment HERMES_LOGIN_RELAY_URL "$SELF_HOST_HERMES_LOGIN_RELAY_URL"
  rewrite_env_assignment AGENT_PROVIDER_ALLOW_LOCAL_LOOPBACK "1"
  count="$(env_key_count AGENT_PROVIDER_LOCAL_HOSTS)"
  current=""
  if [ "$count" -eq 1 ]; then
    current="$(env_value_once AGENT_PROVIDER_LOCAL_HOSTS)"
  fi
  rewrite_env_assignment AGENT_PROVIDER_LOCAL_HOSTS "$(csv_with_item "$current" "$SELF_HOST_HERMES_HOST")"
  rewrite_env_assignment OORT_COHOSTED_AGENT_TOOLS_LOCKED "1"
  # ADR-0201 증보 v4 G4: a connection-mode declaration left from an earlier hand-made setup is the operator's — kept,
  # never rewritten, never printed with its value. Naming it is the point: api and agent-worker both read it, and
  # while it is set the worker keeps the team AI's Hermes delegation shut.
  local connection_set=""
  while IFS= read -r key; do
    [ -n "$key" ] || continue
    [ "$(env_key_count "$key")" -le 1 ] ||
      fail "${ENV_FILE}의 $key 항목은 최대 한 번만 있어야 한다."
    if [ "$(env_key_count "$key")" -eq 1 ] &&
      [ -n "$(env_value_once "$key" | tr -d '[:space:]')" ]; then
      connection_set="${connection_set}${connection_set:+ }${key}"
    fi
  done <<EOF
$(oort_cohosted_agent_connection_env_keys)
EOF
  count="$(env_key_count COMPOSE_PROFILES)"
  current=""
  if [ "$count" -eq 1 ]; then
    current="$(env_value_once COMPOSE_PROFILES)"
  fi
  rewrite_env_assignment COMPOSE_PROFILES "$(csv_with_item "$current" "agents")"
  while IFS= read -r key; do
    [ -n "$key" ] || continue
    validate_env_scalar "$key" "$(env_value_once "$key")"
  done <<EOF
$(oort_cohosted_agent_env_keys)
EOF
  printf '[self-host] %s 에 같은 서버 Hermes 키를 썼다 (oort_cohosted_agent_env_keys, 프로파일 agents).\n' \
    "$ENV_FILE" >&2
  printf '[self-host] OORT_COHOSTED_AGENT_TOOLS_LOCKED=1 은 운영자의 자기 선언이다. 여기서는 hermes 서비스가 잠금 게이트(exit 0) 없이는 뜨지 않는 것이 근거다.\n' >&2
  if [ -n "$connection_set" ]; then
    printf '[self-host] 연결 모드 선언이 env 에 남아 있다: %s (값은 출력하지 않는다). api 와 agent-worker 가 같은 값을 읽고, 값이 있는 동안 팀 AI 의 Hermes 위임(ADR-0201 증보 v4 G4)은 닫혀 있다. 팀 기본 모드로 돌아가려면 이 줄을 지운다.\n' \
      "$connection_set" >&2
  fi
  printf '[self-host] 이미 떠 있는 스택이라면 api · agent-worker 를 다시 만들어야 반영된다: %s\n' \
    "$(stack_restart_hint)" >&2
}

gen_livekit_api_key() {
  printf 'API%s' "$(openssl rand -hex 6)"
}

# ADR-0122 증보 2026-11-30 D-H11 2 (#6235 ④): plaintext ws:// or http:// is
# accepted only for loopback, RFC 1918 private IPv4, IPv6 ::1 / fc00::/7, or
# a single DNS label (compose service name). External hosts must use wss:// or
# https://. Mirrors server-rust/crates/momo-messaging/src/huddle.rs.
validate_livekit_url() {
  local raw="$1" scheme rest authority host port o1 o2 o3 o4
  validate_env_scalar MOMO_LIVEKIT_URL "$raw"
  case "$raw" in
    ''|*[[:space:]]*) fail "MOMO_LIVEKIT_URL 은 공백 없는 URL 이어야 한다." ;;
    *'*'*) fail "MOMO_LIVEKIT_URL 은 와일드카드를 허용하지 않는다." ;;
  esac
  case "$raw" in
    *://*) ;;
    *) fail "MOMO_LIVEKIT_URL 은 ws://, wss://, http:// 또는 https:// URL 이어야 한다." ;;
  esac
  scheme="$(printf '%s' "${raw%%://*}" | LC_ALL=C tr '[:upper:]' '[:lower:]')"
  rest="${raw#*://}"
  authority="${rest%%/*}"
  authority="${authority%%\?*}"
  authority="${authority%%#*}"
  [ -n "$authority" ] || fail "MOMO_LIVEKIT_URL 에 호스트가 없다."
  case "$authority" in
    *@*|*\\*|*%*) fail "MOMO_LIVEKIT_URL 호스트에 사용자정보·역슬래시·퍼센트 인코딩을 넣을 수 없다." ;;
  esac
  case "$scheme" in
    wss|https)
      if [[ "$authority" == \[* ]]; then
        [[ "$authority" =~ ^\[[0-9A-Fa-f:]+\](:([0-9]+))?$ ]] ||
          fail "MOMO_LIVEKIT_URL IPv6 호스트 형식이 잘못됐다."
        port="${BASH_REMATCH[2]:-}"
        [ -z "$port" ] || normalize_port MOMO_LIVEKIT_URL "$port" >/dev/null
      else
        if [[ "$authority" == *:* ]]; then
          host="${authority%%:*}"
          port="${authority#*:}"
          normalize_port MOMO_LIVEKIT_URL "$port" >/dev/null
        else
          host="$authority"
        fi
        [[ "$host" =~ ^[A-Za-z0-9._-]+$ ]] ||
          fail "MOMO_LIVEKIT_URL 호스트 형식이 잘못됐다."
      fi
      return 0
      ;;
    ws|http)
      ;;
    *)
      fail "MOMO_LIVEKIT_URL 은 ws://, wss://, http:// 또는 https:// 스킴만 허용한다."
      ;;
  esac
  if [[ "$authority" == \[* ]]; then
    [[ "$authority" =~ ^\[([0-9A-Fa-f:]+)\](:([0-9]+))?$ ]] ||
      fail "MOMO_LIVEKIT_URL IPv6 호스트 형식이 잘못됐다."
    host="$(printf '%s' "${BASH_REMATCH[1]}" | LC_ALL=C tr '[:upper:]' '[:lower:]')"
    port="${BASH_REMATCH[3]:-}"
    if [ -n "$port" ]; then
      normalize_port MOMO_LIVEKIT_URL "$port" >/dev/null
    fi
    if [ "$host" = "::1" ] || [[ "$host" =~ ^(fc|fd)[0-9a-f]{2}:[0-9a-f:]*$ ]]; then
      return 0
    fi
    fail "외부 주소에 평문 ${scheme}:// MOMO_LIVEKIT_URL 은 허용하지 않는다 (ADR-0122 D-H11). wss:// 를 쓰라."
  fi
  if [[ "$authority" == *:* ]]; then
    host="${authority%%:*}"
    port="${authority#*:}"
    normalize_port MOMO_LIVEKIT_URL "$port" >/dev/null
  else
    host="$authority"
  fi
  [ -n "$host" ] || fail "MOMO_LIVEKIT_URL 에 호스트가 없다."
  if [[ "$host" =~ ^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$ ]]; then
    o1=$((10#${BASH_REMATCH[1]}))
    o2=$((10#${BASH_REMATCH[2]}))
    o3=$((10#${BASH_REMATCH[3]}))
    o4=$((10#${BASH_REMATCH[4]}))
    if [ "$o1" -le 255 ] && [ "$o2" -le 255 ] && [ "$o3" -le 255 ] && [ "$o4" -le 255 ]; then
      if [ "$o1" -eq 127 ] || [ "$o1" -eq 10 ] ||
         { [ "$o1" -eq 172 ] && [ "$o2" -ge 16 ] && [ "$o2" -le 31 ]; } ||
         { [ "$o1" -eq 192 ] && [ "$o2" -eq 168 ]; }; then
        return 0
      fi
    fi
    fail "외부 IP 에 평문 ${scheme}:// MOMO_LIVEKIT_URL 은 허용하지 않는다 (ADR-0122 D-H11). wss:// 를 쓰라."
  fi
  if [[ "$host" =~ ^[A-Za-z]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$ ]]; then
    return 0
  fi
  fail "외부 도메인에 평문 ${scheme}:// MOMO_LIVEKIT_URL 은 허용하지 않는다 (ADR-0122 D-H11). wss:// 를 쓰라."
}

render_livekit_turn_template() {
  cat <<'EOF'
# TURN block template (ADR-0122 D-H11·D-H12, #2760).
# Uncomment when a public TURN domain (DIFFERENT from the signal domain) and
# TLS termination exist. Standard caddy:2-alpine in caddy.override.yml has no
# layer4 module; for public 443 signal+TURN/TLS, use the standalone UDP media
# server installer or front LiveKit with a layer4 TLS proxy (external_tls: true).
# Never set allow_restricted_peer_cidrs (invariant 11: TURN never relays inward).
# turn:
#   enabled: true
#   domain: turn.example.com
#   udp_port: 3478
#   tls_port: 5349
#   external_tls: true
#   deny_peer_cidrs:
#     - 0.0.0.0/8
#     - 100.64.0.0/10
EOF
}

render_livekit_yaml_template() {
  cat <<'EOF'
# ADR-0122 local/single-node LiveKit configuration (#2760, 칸 1 / D-H12·D-H14).
# API credentials are deliberately absent: docker-compose injects them through
# LIVEKIT_KEYS from MOMO_LIVEKIT_API_KEY/MOMO_LIVEKIT_API_SECRET.
port: 7880

rtc:
  tcp_port: 7881
  port_range_start: 50000
  port_range_end: 50199

room:
  max_participants: 15

logging:
  level: info

EOF
  render_livekit_turn_template
}

ensure_livekit_yaml_template() {
  local dest="$LIVEKIT_YAML_FILE" tmp
  if [ ! -e "$dest" ]; then
    mkdir -p "$(dirname -- "$dest")"
    tmp="$(mktemp "${TMPDIR:-/tmp}/oort-livekit-yaml.XXXXXX")"
    render_livekit_yaml_template >"$tmp"
    chmod 644 "$tmp"
    mv "$tmp" "$dest"
    printf '[self-host] %s 템플릿을 만들었다 (room.max_participants=15, UDP 50000-50199, TURN 블록 템플릿).\n' \
      "$dest" >&2
    return 0
  fi
  if grep -Eq '^[[:space:]]*turn:' "$dest"; then
    return 0
  fi
  if grep -Eq '^[[:space:]]*#[[:space:]]*turn:' "$dest"; then
    return 0
  fi
  printf '\n' >>"$dest"
  render_livekit_turn_template >>"$dest"
  printf '[self-host] %s 에 TURN 블록 템플릿을 추가했다 (기존 설정은 그대로).\n' \
    "$dest" >&2
}

# #2760 (#1925 흡수, ADR-0122 증보 2026-11-30 칸 8) — same-server huddle opt-in
# (--huddle). Add-only on an existing env: generated API key/secret and an
# already configured MOMO_LIVEKIT_URL are never replaced. Values are never
# printed to stdout/stderr.
ensure_huddle_env() {
  [ "$WITH_HUDDLE" -eq 1 ] || return 0
  local count current key lk_port lk_url
  count="$(env_key_count MOMO_LIVEKIT_API_KEY)"
  [ "$count" -le 1 ] ||
    fail "${ENV_FILE}의 MOMO_LIVEKIT_API_KEY 항목은 최대 한 번만 있어야 한다."
  current=""
  if [ "$count" -eq 1 ]; then
    current="$(env_value_once MOMO_LIVEKIT_API_KEY)"
  fi
  if [ -z "$current" ]; then
    rewrite_env_assignment MOMO_LIVEKIT_API_KEY "$(gen_livekit_api_key)"
  else
    validate_env_scalar MOMO_LIVEKIT_API_KEY "$current"
  fi

  count="$(env_key_count MOMO_LIVEKIT_API_SECRET)"
  [ "$count" -le 1 ] ||
    fail "${ENV_FILE}의 MOMO_LIVEKIT_API_SECRET 항목은 최대 한 번만 있어야 한다."
  current=""
  if [ "$count" -eq 1 ]; then
    current="$(env_value_once MOMO_LIVEKIT_API_SECRET)"
  fi
  if [ -z "$current" ]; then
    rewrite_env_assignment MOMO_LIVEKIT_API_SECRET "$(gen)"
  else
    validate_env_scalar MOMO_LIVEKIT_API_SECRET "$current"
  fi

  count="$(env_key_count MOMO_LIVEKIT_URL)"
  [ "$count" -le 1 ] ||
    fail "${ENV_FILE}의 MOMO_LIVEKIT_URL 항목은 최대 한 번만 있어야 한다."
  current=""
  if [ "$count" -eq 1 ]; then
    current="$(env_value_once MOMO_LIVEKIT_URL)"
  fi
  if [ -n "$current" ]; then
    validate_livekit_url "$current"
  elif [ -n "${MOMO_LIVEKIT_URL:-}" ]; then
    validate_livekit_url "$MOMO_LIVEKIT_URL"
    rewrite_env_assignment MOMO_LIVEKIT_URL "$MOMO_LIVEKIT_URL"
  else
    lk_port="$(normalize_port LIVEKIT_PORT "${LIVEKIT_PORT:-7880}")"
    lk_url="ws://127.0.0.1:${lk_port}"
    validate_livekit_url "$lk_url"
    rewrite_env_assignment MOMO_LIVEKIT_URL "$lk_url"
  fi

  count="$(env_key_count COMPOSE_PROFILES)"
  [ "$count" -le 1 ] ||
    fail "${ENV_FILE}의 COMPOSE_PROFILES 항목은 최대 한 번만 있어야 한다."
  current=""
  if [ "$count" -eq 1 ]; then
    current="$(env_value_once COMPOSE_PROFILES)"
  fi
  rewrite_env_assignment COMPOSE_PROFILES "$(csv_with_item "$current" "huddle")"

  while IFS= read -r key; do
    [ -n "$key" ] || continue
    validate_env_scalar "$key" "$(env_value_once "$key")"
  done <<EOF
$(oort_huddle_env_keys)
EOF

  ensure_livekit_yaml_template

  printf '[self-host] %s 에 허들(LiveKit) 키를 썼다 (oort_huddle_env_keys, 프로파일 huddle). 시크릿 값은 출력하지 않는다.\n' \
    "$ENV_FILE" >&2
  printf '[self-host] 원격·공개 배치라면 MOMO_LIVEKIT_URL 을 wss://<신호 도메인>, MOMO_LIVEKIT_NODE_IP 를 공인 IP 로 바꾸고 %s 의 TURN 블록을 채우라 (docs/SELF_HOST.md).\n' \
    "$LIVEKIT_YAML_FILE" >&2
  printf '[self-host] 이미 떠 있는 스택이라면 api · livekit · huddle-notifier 를 다시 만들어야 반영된다: %s\n' \
    "$(stack_restart_hint)" >&2
}

# Managed-platform PG URL (profile column 5, `env:<VAR>`). Parsed once into
# PLATFORM_PG_*; the role URLs below are rebuilt from those parts.
managed_pg_parse_database_url() {
  local var="$1" json
  PLATFORM_DATABASE_URL="${!var:-}"
  [ -n "$PLATFORM_DATABASE_URL" ] ||
    fail "${var} 이 없다. Postgres 플러그인 변수 없이 env를 만들 수 없다."
  command -v python3 >/dev/null 2>&1 ||
    fail "python3 이 필요하다 (--platform 이 ${var} 을 파싱한다)."
  json="$(
    DATABASE_URL="$PLATFORM_DATABASE_URL" python3 -c '
import json, os, sys, urllib.parse
raw = os.environ.get("DATABASE_URL", "")
u = urllib.parse.urlparse(raw)
if u.scheme not in ("postgres", "postgresql"):
    sys.stderr.write("[self-host] DATABASE_URL 은 postgres:// URL 이어야 한다.\n")
    sys.exit(1)
host = u.hostname or ""
if not host:
    sys.stderr.write("[self-host] DATABASE_URL 에 호스트가 없다.\n")
    sys.exit(1)
path = (u.path or "/").lstrip("/")
db = urllib.parse.unquote(path.split("/")[0] if path else "")
if not db:
    sys.stderr.write("[self-host] DATABASE_URL 에 데이터베이스 이름이 없다.\n")
    sys.exit(1)
print(json.dumps({
    "user": u.username or "",
    "password": u.password or "",
    "host": host,
    "port": str(u.port or 5432),
    "db": db,
    "query": u.query or "",
}))
'
  )" || fail "${var} 을 파싱하지 못했다."
  command -v jq >/dev/null 2>&1 || fail "jq 이 필요하다 (--platform 이 ${var} 을 파싱한다)."
  PLATFORM_PG_USER="$(printf '%s' "$json" | jq -er '.user')"
  PLATFORM_PG_PASSWORD="$(printf '%s' "$json" | jq -er '.password')"
  PLATFORM_PG_HOST="$(printf '%s' "$json" | jq -er '.host')"
  PLATFORM_PG_PORT="$(printf '%s' "$json" | jq -er '.port')"
  PLATFORM_PG_DB="$(printf '%s' "$json" | jq -er '.db')"
  PLATFORM_PG_QUERY="$(printf '%s' "$json" | jq -er '.query')"
  [ -n "$PLATFORM_PG_USER" ] || fail "${var} 에 사용자가 없다."
  [ -n "$PLATFORM_PG_PASSWORD" ] || fail "${var} 에 비밀번호가 없다."
}

managed_role_url() {
  local user="$1" password="$2" suffix=""
  [ -n "$PLATFORM_PG_QUERY" ] && suffix="?${PLATFORM_PG_QUERY}"
  DATABASE_URL="postgres://unused:unused@${PLATFORM_PG_HOST}:${PLATFORM_PG_PORT}/${PLATFORM_PG_DB}${suffix}" \
    PLATFORM_ROLE_USER="$user" PLATFORM_ROLE_PASSWORD="$password" python3 -c '
import os, urllib.parse
u = urllib.parse.urlparse(os.environ["DATABASE_URL"])
user = os.environ["PLATFORM_ROLE_USER"]
password = os.environ["PLATFORM_ROLE_PASSWORD"]
netloc = "%s:%s@%s" % (
    urllib.parse.quote(user, safe=""),
    urllib.parse.quote(password, safe=""),
    u.netloc.split("@", 1)[-1],
)
print(urllib.parse.urlunparse(("postgres", netloc, u.path, "", u.query, "")))
'
}

platform_published_image() {
  local latest="$REPO_ROOT/releases/latest.json" image
  if [ -n "${MOMO_RUST_IMAGE:-}" ]; then
    image="$MOMO_RUST_IMAGE"
  elif [ -f "$latest" ]; then
    command -v jq >/dev/null 2>&1 || fail "jq 이 필요하다 (releases/latest.json)."
    image="$(jq -er '"\(.images.app.ref)@\(.images.app.digest_list)"' "$latest")"
  else
    fail "MOMO_RUST_IMAGE 또는 releases/latest.json 이 필요하다."
  fi
  validate_published_image "$image"
  printf '%s' "$image"
}

platform_secret() {
  local key="$1" current
  current="$(eval "printf '%s' \"\${$key:-}\"")"
  if [ -n "$current" ]; then
    printf '%s' "$current"
  else
    gen
  fi
}

# ADR-0004 증보 4 D2(a) on T2 (#2066 R2 / 독립 검수 C M-1).
#
# A platform install has **no env file**, so `--ensure-managed-keys` — the
# backfill that copies the value already in use — never runs there
# (`oort_upgrade_t2` prints digest instructions and returns; it does not touch
# keys). The only way a T2 operator gets the two new variables is by
# re-rendering `--platform <name>`, and plain `platform_secret` would mint fresh
# randoms for them: every issued native ingress secret, event subscription and
# doorbell secret would go invalid at once — the exact outcome D2(a) exists to
# prevent, arriving through the fail-closed boot error that tells the operator
# to re-run the generator.
#
# So: a webhook master key already in the surrounding env is reused verbatim
# (operator rotated, or a previous render). Otherwise, if `JWT_HMAC` is in the
# surrounding env, that is a pre-#2066 install whose secrets are *derived from
# it right now* — emit the same explicit copy the file backfill writes, and
# nothing is re-issued. With no `JWT_HMAC` either, this is a fresh install: the
# JWT is itself new, so an independent random is correct.
#
# The predicate is its own function because the emitter runs in a command
# substitution: a flag it set would die with that subshell, and the notice has
# to be decided from the same condition, not a second copy of it.
platform_webhook_is_transition_copy() {
  local key="$1"
  [ -z "$(eval "printf '%s' \"\${$key:-}\"")" ] && [ -n "${JWT_HMAC:-}" ]
}

platform_webhook_master_secret() {
  local key="$1" current
  current="$(eval "printf '%s' \"\${$key:-}\"")"
  if [ -n "$current" ]; then
    printf '%s' "$current"
    return 0
  fi
  if platform_webhook_is_transition_copy "$key"; then
    # Byte-identical to the surrounding JWT_HMAC: in this branch
    # `platform_secret JWT_HMAC` returned that same value.
    printf '%s' "$JWT_SECRET"
    return 0
  fi
  gen
}

platform_value_for() {
  case "$1" in
    COMPOSE_PROJECT_NAME) printf '%s' "$PROJECT" ;;
    MOMO_SELF_HOST_MODE) printf '%s' "published-digest" ;;
    MOMO_RUST_IMAGE) printf '%s' "$IMAGE" ;;
    MOMO_ENV) printf '%s' "staging" ;;
    MOMO_MIGRATE_ENV) printf '%s' "development" ;;
    MOMO_PITR_EVIDENCE_REQUIRED) printf '%s' "0" ;;
    MOMO_PITR_BOOTSTRAP_EMPTY) printf '%s' "0" ;;
    LOG_LEVEL) printf '%s' "info" ;;
    POSTGRES_DB) printf '%s' "$PLATFORM_PG_DB" ;;
    POSTGRES_USER) printf '%s' "$PLATFORM_PG_USER" ;;
    POSTGRES_PASSWORD) printf '%s' "$PLATFORM_PG_PASSWORD" ;;
    MIGRATE_DATABASE_URL) printf '%s' "$PLATFORM_DATABASE_URL" ;;
    DB_VOLUME_NAME) printf '%s' "${PROJECT}-pgdata" ;;
    MOMO_APP_POSTGRES_PASSWORD) printf '%s' "$APP_PASSWORD" ;;
    RELAY_POSTGRES_PASSWORD) printf '%s' "$RELAY_PASSWORD" ;;
    WORKER_POSTGRES_PASSWORD) printf '%s' "$WORKER_PASSWORD" ;;
    NOTIFIER_POSTGRES_PASSWORD) printf '%s' "$NOTIFIER_PASSWORD" ;;
    MOMO_APP_DATABASE_URL) printf '%s' "$APP_DATABASE_URL" ;;
    RELAY_DATABASE_URL) printf '%s' "$RELAY_DB_URL" ;;
    NOTIFIER_DATABASE_URL) printf '%s' "$NOTIFIER_DB_URL" ;;
    JWT_HMAC) printf '%s' "$JWT_SECRET" ;;
    CENT_TOKEN_HMAC) printf '%s' "$CENT_TOKEN_SECRET" ;;
    CENT_API_KEY) printf '%s' "$CENT_API_SECRET" ;;
    CENT_PROXY_SECRET) printf '%s' "$CENT_PROXY_SECRET_VALUE" ;;
    MOMO_INSTANCE_ID) printf '%s' "$INSTANCE_ID" ;;
    MODEL_VAULT_INTERNAL_AUTH_KEY) printf '%s' "$MODEL_VAULT_INTERNAL_AUTH_SECRET" ;;
    GITHUB_APP_MASTER_KEY) printf '%s' "$GITHUB_APP_SECRET" ;;
    WEBHOOK_INGRESS_MASTER_KEY) printf '%s' "$WEBHOOK_INGRESS_SECRET" ;;
    OUTBOUND_WEBHOOK_MASTER_KEY) printf '%s' "$OUTBOUND_WEBHOOK_SECRET" ;;
    MOMO_WEB_PORT) printf '%s' "8080" ;;
    MOMO_CENTRIFUGO_WS_URL) printf '%s' "same-origin" ;;
    CENTRIFUGO_ALLOWED_ORIGINS) printf '%s' "$CENTRIFUGO_ORIGINS" ;;
    MOMO_RUST_API_PORT) printf '%s' "8080" ;;
    CENT_HOST_PORT) printf '%s' "8000" ;;
    MOMO_CORS_ALLOWED_ORIGINS) printf '%s' "$SELF_HOST_DESKTOP_CORS_ORIGINS" ;;
    MOMO_AGENT_SEED_MODE) printf '%s' "none" ;;
    MIGRATE_IDEMPOTENCY_CHECK) printf '%s' "1" ;;
    MOMO_INITIAL_OWNER_EMAIL) printf '%s' "$OWNER_EMAIL" ;;
    MOMO_INITIAL_OWNER_PASSWORD) printf '%s' "$OWNER_PASSWORD" ;;
    MOMO_BOOTSTRAP_CLAIM) printf '%s' "1" ;;
    PLATFORM_ADMIN_EMAILS) printf '%s' "$OWNER_EMAIL" ;;
    MOMO_DRIVE_ARCHIVE_BACKEND) printf '%s' "local" ;;
    MOMO_DRIVE_LOCAL_DIR) printf '%s' "$SELF_HOST_DRIVE_LOCAL_DIR" ;;
    MOMO_DRIVE_ARCHIVE_LOCAL_BASE_URL) printf '%s' "same-origin" ;;
    DRIVE_VOLUME_NAME) printf '%s' "${PROJECT}-drive" ;;
    MOMO_LIVEKIT_NODE_IP) printf '%s' "127.0.0.1" ;;
    OORT_SITE_ADDRESS) printf '%s' "$SITE_HOST" ;;
    OORT_CSP_CONNECT_SRC) printf '%s' "$CSP" ;;
    *) fail "--platform 이 이 키를 파생하지 못한다: $1" ;;
  esac
}

# T2 rows: every value comes from the profile row + platform-provided env.
# Output is oort_canonical_env_keys (43) plus MOMO_SELF_HOST_PLATFORM=<name>
# appended outside the heredoc (#2328). No hosted-delivery key, no file.
emit_managed_platform_env() {
  local name="$REQUESTED_PLATFORM" label origin_var db_var internal hand_keys hosted
  local origin raw key value quoted transition_keys
  label="$(platform_profile_field "$name" 2)"
  origin_var="$(platform_profile_field "$name" 4)"
  origin_var="${origin_var#env:}"
  db_var="$(platform_profile_field "$name" 5)"
  db_var="${db_var#env:}"
  internal="$(platform_profile_field "$name" 6)"
  hand_keys="$(platform_profile_field "$name" 7)"
  hosted="$(platform_profile_field "$name" 8)"
  [ "$hosted" = "0" ] ||
    fail "platform_profiles 내부 오류: T2 행은 hosted 0 이어야 한다 (stdout 은 정본 키 + 스탬프): $name"
  raw="${!origin_var:-}"
  [ -n "$raw" ] ||
    fail "${origin_var} 이 없다. ${label} 공개 도메인 없이 env를 만들 수 없다."
  case "$raw" in
    *'*'*) fail "--platform ${name} 의 ${origin_var} 은 와일드카드를 허용하지 않는다 (#1792)." ;;
    https://*|http://*) origin="$raw" ;;
    *) origin="https://${raw}" ;;
  esac
  origin="$(normalize_public_origin "$origin")"
  PUBLIC_ORIGINS=("$origin")
  PUBLIC_ORIGIN_COUNT=1
  SITE_HOST="$(public_edge_site_address "$origin")"
  CSP="$(public_edge_csp_connect_src "$origin")"

  managed_pg_parse_database_url "$db_var"
  PROJECT="${COMPOSE_PROJECT_NAME:-oort}"
  validate_project_name "$PROJECT"
  IMAGE="$(platform_published_image)"

  RAW_OWNER_EMAIL="${MOMO_INITIAL_OWNER_EMAIL:-owner@oort.local}"
  validate_env_scalar MOMO_INITIAL_OWNER_EMAIL "$RAW_OWNER_EMAIL"
  OWNER_EMAIL="$(printf '%s' "$RAW_OWNER_EMAIL" | LC_ALL=C tr '[:upper:]' '[:lower:]')"
  validate_owner_email "$OWNER_EMAIL"
  if [ "$REQUESTED_CLAIM" -eq 1 ]; then
    OWNER_PASSWORD=""
  else
    OWNER_PASSWORD="${MOMO_INITIAL_OWNER_PASSWORD:-$(openssl rand -hex 12)}"
    validate_owner_password "$OWNER_PASSWORD"
  fi

  APP_PASSWORD="${MOMO_APP_POSTGRES_PASSWORD:-$(gen)}"
  RELAY_PASSWORD="${RELAY_POSTGRES_PASSWORD:-$(gen)}"
  WORKER_PASSWORD="${WORKER_POSTGRES_PASSWORD:-$(gen)}"
  NOTIFIER_PASSWORD="${NOTIFIER_POSTGRES_PASSWORD:-$(gen)}"
  JWT_SECRET="$(platform_secret JWT_HMAC)"
  CENT_TOKEN_SECRET="$(platform_secret CENT_TOKEN_HMAC)"
  CENT_API_SECRET="$(platform_secret CENT_API_KEY)"
  CENT_PROXY_SECRET_VALUE="$(platform_secret CENT_PROXY_SECRET)"
  # ADR-0146 / ADR-0228 D4 (#6552): shared installation id for api and agent-worker.
  INSTANCE_ID="${MOMO_INSTANCE_ID:-$(gen_instance_id)}"
  validate_instance_id "$INSTANCE_ID"
  # ADR-0228 D4 금1 ②-1 (#6665): mutual auth secret for api → agent-worker seal door.
  MODEL_VAULT_INTERNAL_AUTH_SECRET="$(platform_secret MODEL_VAULT_INTERNAL_AUTH_KEY)"
  validate_model_vault_internal_auth_key "$MODEL_VAULT_INTERNAL_AUTH_SECRET"
  # ADR-0205 D1 (#3947): independent sealing key for the GitHub App credential.
  GITHUB_APP_SECRET="$(platform_secret GITHUB_APP_MASTER_KEY)"
  # ADR-0004 증보 4 D1 (#2066). Independent from JWT_HMAC and from each other on
  # a **new** install: a webhook secret is derived from these, so sharing one
  # with the token signing key makes a JWT rotation invalidate every issued
  # webhook secret. An **existing** T2 install crossing #2066 gets the D2(a)
  # transition copy instead — see `platform_webhook_master_secret`.
  WEBHOOK_INGRESS_SECRET="$(platform_webhook_master_secret WEBHOOK_INGRESS_MASTER_KEY)"
  OUTBOUND_WEBHOOK_SECRET="$(platform_webhook_master_secret OUTBOUND_WEBHOOK_MASTER_KEY)"
  transition_keys=""
  for key in WEBHOOK_INGRESS_MASTER_KEY OUTBOUND_WEBHOOK_MASTER_KEY; do
    if platform_webhook_is_transition_copy "$key"; then
      transition_keys="${transition_keys}${key} "
    fi
  done

  APP_DATABASE_URL="$(managed_role_url momo_app "$APP_PASSWORD")"
  RELAY_DB_URL="$(managed_role_url momo_relay "$RELAY_PASSWORD")"
  NOTIFIER_DB_URL="$(managed_role_url momo_notifier "$NOTIFIER_PASSWORD")"
  CENTRIFUGO_ORIGINS="$SELF_HOST_DESKTOP_CENTRIFUGO_ORIGINS"
  CENTRIFUGO_ORIGINS="$(centrifugo_origins_with_public "$CENTRIFUGO_ORIGINS")"

  for key in PROJECT IMAGE APP_PASSWORD RELAY_PASSWORD WORKER_PASSWORD \
             NOTIFIER_PASSWORD JWT_SECRET CENT_TOKEN_SECRET CENT_API_SECRET \
             CENT_PROXY_SECRET_VALUE INSTANCE_ID \
             MODEL_VAULT_INTERNAL_AUTH_SECRET GITHUB_APP_SECRET \
             WEBHOOK_INGRESS_SECRET OUTBOUND_WEBHOOK_SECRET OWNER_EMAIL SITE_HOST \
             CSP CENTRIFUGO_ORIGINS APP_DATABASE_URL RELAY_DB_URL NOTIFIER_DB_URL; do
    validate_env_scalar "$key" "$(eval "printf '%s' \"\${$key}\"")"
  done

  while IFS= read -r key; do
    [ -n "$key" ] || continue
    value="$(platform_value_for "$key")"
    quoted="$(quote_env_file_value "$value")"
    printf '%s=%s\n' "$key" "$quoted"
  done <<EOF
$(oort_emit_canonical_keys)
EOF
  # Stamp outside the heredoc — not a generator/required-keys member.
  validate_env_scalar MOMO_SELF_HOST_PLATFORM "$name"
  printf 'MOMO_SELF_HOST_PLATFORM=%s\n' "$name"
  printf '[self-host] --platform %s 키 %s개를 stdout에 썼다 (파일 없음).\n' \
    "$name" "$(($(oort_emit_canonical_keys | grep -c .) + 1))" >&2
  printf '[self-host] PROVIDER_LINK_MASTER_KEY는 agent-worker 서비스에만 비밀 변수로 둔다.\n' >&2
  printf '[self-host] 손으로 넣는 키(생성기가 내지 않는다): %s · 내부 호스트 접미사: %s\n' \
    "$hand_keys" "$internal" >&2
  # D2(a) 이행 복사를 했으면 말한다. 값은 절대 출력하지 않는다.
  if [ -n "$transition_keys" ]; then
    printf '[self-host] 웹훅 마스터키 이행 복사(#2066 / ADR-0004 증보 4 D2(a)): %s는 지금 쓰이는 JWT_HMAC 값의 복사다. 발급된 webhook secret 재발급 0. 두 값이 같은 동안 scripts/oort doctor 가 회전을 권고한다.\n' \
      "$(printf '%s' "$transition_keys" | awk '{$1=$1; print}')" >&2
  elif [ -z "${WEBHOOK_INGRESS_MASTER_KEY:-}${OUTBOUND_WEBHOOK_MASTER_KEY:-}" ]; then
    printf '[self-host] 새 설치로 보고 웹훅 마스터키 2종을 독립 난수로 만들었다(#2066). 이미 돌던 설치를 옮기는 중이라면 이 출력을 쓰지 말고, 현재 JWT_HMAC 을 export 한 뒤 다시 실행하라 — 그러지 않으면 발급된 native ingress·이벤트구독·doorbell secret 이 전부 무효가 된다.\n' >&2
  fi
}

normalize_requested_public_origins() {
  local i=0
  [ "$PUBLIC_ORIGIN_COUNT" -gt 0 ] || return 0
  while [ "$i" -lt "$PUBLIC_ORIGIN_COUNT" ]; do
    PUBLIC_ORIGINS[i]="$(normalize_public_origin "${PUBLIC_ORIGINS[i]}")"
    i=$((i + 1))
  done
}

centrifugo_origins_with_public() {
  local current="$1" origin ws_origin i=0
  [ "$PUBLIC_ORIGIN_COUNT" -gt 0 ] || {
    printf '%s' "$current"
    return 0
  }
  while [ "$i" -lt "$PUBLIC_ORIGIN_COUNT" ]; do
    origin="${PUBLIC_ORIGINS[i]}"
    ws_origin="$(public_origin_websocket "$origin")"
    current="$(append_space_token "$current" "$origin")"
    current="$(append_space_token "$current" "$ws_origin")"
    i=$((i + 1))
  done
  printf '%s' "$current"
}

ensure_public_origins() {
  [ "$PUBLIC_ORIGIN_COUNT" -gt 0 ] || return 0
  local current="" count next
  count="$(env_key_count CENTRIFUGO_ALLOWED_ORIGINS)"
  [ "$count" -le 1 ] ||
    fail "${ENV_FILE}의 CENTRIFUGO_ALLOWED_ORIGINS 항목은 최대 한 번만 있어야 한다."
  if [ "$count" -eq 1 ]; then
    current="$(env_value_once CENTRIFUGO_ALLOWED_ORIGINS)"
  fi
  next="$(centrifugo_origins_with_public "$current")"
  if [ "$next" = "$current" ] && [ "$count" -eq 1 ]; then
    printf '[self-host] CENTRIFUGO_ALLOWED_ORIGINS 에 공개 오리진이 이미 있다 (멱등).\n' >&2
    return 0
  fi
  rewrite_env_assignment CENTRIFUGO_ALLOWED_ORIGINS "$next"
  printf '[self-host] %s 의 CENTRIFUGO_ALLOWED_ORIGINS 에 공개 오리진을 추가했다.\n' \
    "$ENV_FILE" >&2
  printf '[self-host] 브라우저 Origin(https)과 RN 소켓 Origin(wss)을 같이 넣는다. centrifugo 재시작: %s\n' \
    "$(stack_restart_hint)" >&2
}

warn_if_legacy_localhost_drive_base() {
  local count current
  count="$(env_key_count MOMO_DRIVE_ARCHIVE_LOCAL_BASE_URL)"
  [ "$count" -eq 1 ] || return 0
  current="$(env_value_once MOMO_DRIVE_ARCHIVE_LOCAL_BASE_URL)"
  case "$(printf '%s' "$current" | tr '[:upper:]' '[:lower:]')" in
    same-origin) return 0 ;;
    http://localhost:*|https://localhost:*|http://127.0.0.1:*|https://127.0.0.1:*)
      printf '[self-host] %s 의 MOMO_DRIVE_ARCHIVE_LOCAL_BASE_URL 이 루프백을 가리킨다.\n' "$ENV_FILE" >&2
      printf '[self-host] 원격 클라는 자기 localhost 로 첨부를 올린다 (ADR-0169 증보 1). 그 줄을\n' >&2
      printf '[self-host] MOMO_DRIVE_ARCHIVE_LOCAL_BASE_URL=same-origin 으로 고친 뒤 api 를 재시작하라.\n' >&2
      ;;
  esac
}

warn_if_legacy_localhost_realtime_ws() {
  local count current
  count="$(env_key_count MOMO_CENTRIFUGO_WS_URL)"
  [ "$count" -eq 1 ] || return 0
  current="$(env_value_once MOMO_CENTRIFUGO_WS_URL)"
  case "$(printf '%s' "$current" | tr '[:upper:]' '[:lower:]')" in
    same-origin) return 0 ;;
    ws://localhost:*|wss://localhost:*|ws://127.0.0.1:*|wss://127.0.0.1:*)
      printf '[self-host] %s 의 MOMO_CENTRIFUGO_WS_URL 이 루프백을 가리킨다.\n' "$ENV_FILE" >&2
      printf '[self-host] 원격 클라는 자기 localhost 로 WS 를 연다 (ADR-0167). 그 줄을\n' >&2
      printf '[self-host] MOMO_CENTRIFUGO_WS_URL=same-origin 으로 고친 뒤 api 를 재시작하라.\n' >&2
      ;;
  esac
}

warn_if_centrifugo_missing_desktop_origins() {
  local count current missing=0
  count="$(env_key_count CENTRIFUGO_ALLOWED_ORIGINS)"
  [ "$count" -eq 1 ] || return 0
  current="$(env_value_once CENTRIFUGO_ALLOWED_ORIGINS)"
  case "$current" in
    *tauri://localhost*) ;;
    *) missing=1 ;;
  esac
  case "$current" in
    *http://tauri.localhost*) ;;
    *) missing=1 ;;
  esac
  [ "$missing" -eq 0 ] && return 0
  printf '[self-host] %s 의 CENTRIFUGO_ALLOWED_ORIGINS 에 tauri://localhost 또는 http://tauri.localhost 가 없다.\n' \
    "$ENV_FILE" >&2
  printf '[self-host] 데스크탑 실시간은 업그레이드 전 Origin 대조에서 403이 된다. 시크릿을\n' >&2
  printf '[self-host] 건드리지 말고 그 줄 끝에 " tauri://localhost http://tauri.localhost" 를\n' >&2
  printf '[self-host] 추가한 뒤 centrifugo를 재시작하라: %s\n' \
    "$(stack_restart_hint)" >&2
}

# Historical self-host volume name (#1613). Existing installs used the generator
# default COMPOSE_PROJECT_NAME=oort → DB_VOLUME_NAME=oort-pgdata. Tests may
# retarget this at a throwaway volume; production stays oort-pgdata. Never
# delete or rename that volume from this script.
SELF_HOST_LEGACY_PGDATA_VOLUME="${SELF_HOST_LEGACY_PGDATA_VOLUME:-oort-pgdata}"

self_host_canonical_dir() {
  local path="$1"
  [ -n "$path" ] || return 1
  CDPATH='' cd -P -- "$path" 2>/dev/null && pwd
}

self_host_same_workdir() {
  local left="$1" right="$2" cleft cright
  [ -n "$left" ] && [ -n "$right" ] || return 1
  left="${left%/}"
  right="${right%/}"
  [ "$left" = "$right" ] && return 0
  cleft="$(self_host_canonical_dir "$left")" || return 1
  cright="$(self_host_canonical_dir "$right")" || return 1
  [ "$cleft" = "$cright" ]
}

self_host_compose_project_name() {
  if [ "$(env_key_count COMPOSE_PROJECT_NAME)" -eq 1 ]; then
    env_value_once COMPOSE_PROJECT_NAME
  else
    # Matches infra/rust/docker-compose.rust.yml `name:` fallback.
    printf '%s' 'momo-rust'
  fi
}

self_host_db_volume_name() {
  local project
  if [ "$(env_key_count DB_VOLUME_NAME)" -eq 1 ]; then
    env_value_once DB_VOLUME_NAME
    return 0
  fi
  project="$(self_host_compose_project_name)"
  printf '%s-pgdata' "$project"
}

self_host_volume_exists() {
  local name="$1" rendered
  [ -n "$name" ] || return 1
  rendered="$("$DOCKER_BIN" volume inspect "$name" --format '{{.Name}}' 2>/dev/null || true)"
  [ "$rendered" = "$name" ]
}

self_host_stack_guard_applies() {
  case "${1:-}" in
    up|create|start|run|down|restart|kill|stop|rm|pause|unpause|watch)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

warn_legacy_pgdata_identity() {
  local intended="$1"
  local legacy="$SELF_HOST_LEGACY_PGDATA_VOLUME"
  self_host_volume_exists "$legacy" || return 0
  if [ "$intended" = "$legacy" ]; then
    printf '[self-host] 기존 볼륨 %s 를 이 프로젝트의 데이터로 채택한다. 삭제·복사하지 않는다 (#1613).\n' \
      "$legacy"
    return 0
  fi
  printf '[self-host] 이 머신에 기존 셀프호스트 볼륨 %s 가 있다. 새 env 의 DB_VOLUME_NAME 은 %s 다.\n' \
    "$legacy" "$intended"
  printf '[self-host] 데이터가 사라진 것이 아니다. 이어받으려면 이 파일을 지우고 COMPOSE_PROJECT_NAME=oort 로\n'
  printf '[self-host] 다시 만들거나, DB_VOLUME_NAME=%s 로 고친다. 프로젝트명만 바꾸고 볼륨을 공유한 채\n' \
    "$legacy"
  printf '[self-host] up 하면 PostgreSQL이 같은 데이터 디렉토리로 이중 기동된다 (#1613).\n'
}

guard_self_host_stack_collision() {
  local our_project our_volume our_wd id their_wd their_project
  local ids_project ids_volume
  local collisions=0
  local our_compose_wd
  local -a reports=()

  our_project="$(self_host_compose_project_name)"
  validate_project_name "$our_project"
  our_volume="$(self_host_db_volume_name)"
  validate_env_scalar DB_VOLUME_NAME "$our_volume"
  our_wd="$(self_host_canonical_dir "$REPO_ROOT")" ||
    fail "이 체크아웃 경로를 정규화할 수 없다: $REPO_ROOT"
  # docker compose 는 working_dir 라벨에 **첫 compose 파일의 디렉토리**를 적는다.
  # 우리 파일들은 infra/rust 아래이므로 라벨은 REPO_ROOT 가 아니라 REPO_ROOT/infra/rust 다.
  # REPO_ROOT 하나로만 비교하면 **자기 스택이 영원히 남의 것으로 보이고**, up 도 down 도
  # 막혀 교착이 된다. 두 형태를 모두 자기 것으로 인정한다.
  our_compose_wd="$(self_host_canonical_dir "$REPO_ROOT/infra/rust")" ||
    fail "이 체크아웃의 compose 경로를 정규화할 수 없다: $REPO_ROOT/infra/rust"

  if ! "$DOCKER_BIN" info >/dev/null 2>&1; then
    fail "docker daemon에 연결할 수 없다 — 스택 충돌 여부를 확인할 수 없어 중단한다."
  fi

  ids_project="$("$DOCKER_BIN" ps -aq --filter "label=com.docker.compose.project=${our_project}")" ||
    fail "docker ps 실패 — 스택 충돌 여부를 확인할 수 없어 중단한다."
  ids_volume=""
  if [ -n "$our_volume" ]; then
    ids_volume="$("$DOCKER_BIN" ps -aq --filter "volume=${our_volume}")" ||
      fail "docker ps 실패 — 스택 충돌 여부를 확인할 수 없어 중단한다."
  fi

  while IFS= read -r id; do
    [ -n "$id" ] || continue
    their_wd="$("$DOCKER_BIN" inspect --format '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' "$id")" ||
      fail "컨테이너 $id 를 inspect할 수 없다 — 스택 충돌 여부를 확인할 수 없어 중단한다."
    their_project="$("$DOCKER_BIN" inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' "$id")" ||
      fail "컨테이너 $id 를 inspect할 수 없다 — 스택 충돌 여부를 확인할 수 없어 중단한다."
    if [ "$their_project" = "$our_project" ] &&
       { self_host_same_workdir "$their_wd" "$our_wd" ||
         self_host_same_workdir "$their_wd" "$our_compose_wd"; }; then
      continue
    fi
    collisions=$((collisions + 1))
    reports+=("$id project=${their_project:-?} dir=${their_wd:-?}")
  done < <(printf '%s\n%s\n' "$ids_project" "$ids_volume" | awk 'NF && !seen[$0]++')

  [ "$collisions" -eq 0 ] && return 0

  printf '[self-host] 다른 체크아웃의 살아있는 스택이 같은 compose 프로젝트 또는 pgdata 볼륨을 쓰고 있다.\n' >&2
  printf '[self-host] 이 체크아웃:  project=%s  volume=%s  dir=%s\n' \
    "$our_project" "$our_volume" "$our_wd" >&2
  local report
  for report in "${reports[@]}"; do
    printf '[self-host] 충돌: %s\n' "$report" >&2
  done
  printf '[self-host] 무경고로 재생성하면 그 스택이 이 체크아웃의 이미지/env로 바뀌고,\n' >&2
  printf '[self-host] 같은 PostgreSQL 데이터 디렉토리가 이중 기동될 수 있다 (#1613).\n' >&2
  printf '[self-host] 해법:\n' >&2
  printf '[self-host]   1) 그 체크아웃에서 내린다: 그 트리에서 scripts/self_host_env.sh --compose down\n' >&2
  printf '[self-host]   2) 이 클론을 독립 인스턴스로 쓰려면 COMPOSE_PROJECT_NAME 과 DB_VOLUME_NAME 을\n' >&2
  printf '[self-host]      함께 바꾼다. 프로젝트명만 바꾸면 볼륨 %s 를 계속 공유한다.\n' \
    "$our_volume" >&2
  printf '[self-host]   3) 기존 %s 데이터를 이 체크아웃이 이어받으려면 그 이름을 유지한 채\n' \
    "$SELF_HOST_LEGACY_PGDATA_VOLUME" >&2
  printf '[self-host]      먼저 다른 체크아웃을 down 한다. 볼륨을 삭제·복사하지 않는다.\n' >&2
  exit 1
}

run_self_host_compose() {
  local mode="$1"
  shift
  local key
  local -a unset_args=() compose_args=(
    --env-file "$ENV_FILE"
    -f infra/rust/docker-compose.rust.yml
  )
  validate_compose_command_args "$@"
  for key in "${COMPOSE_CONTRACT_FILES[@]}"; do
    [ -f "$key" ] || fail "canonical Compose file이 없다: $key"
  done
  if self_host_stack_guard_applies "${1:-}"; then
    guard_self_host_stack_collision
  fi
  while IFS= read -r key; do
    case "$key" in
      DOCKER_HOST|DOCKER_CONTEXT|DOCKER_CONFIG) continue ;;
    esac
    unset_args+=(-u "$key")
  done < <(compose_ambient_keys)
  case "$mode" in
    local-build)
      compose_args+=(
        -f infra/rust/docker-compose.rust.build.yml
        -f infra/rust/local.override.yml
      )
      ;;
    published-digest)
      compose_args+=(-f infra/rust/local.override.yml)
      ;;
    *) fail "저장된 MOMO_SELF_HOST_MODE가 잘못됐다: $mode" ;;
  esac
  if env_is_host_network; then
    write_host_network_overlay
    [ -f "$HOST_NETWORK_OVERLAY" ] ||
      fail "host-network overlay가 없다: $HOST_NETWORK_OVERLAY"
    compose_args+=(-f "$HOST_NETWORK_OVERLAY")
  fi
  env "${unset_args[@]}" OORT_MODEL_VAULT_ENV_FILE="$(model_env_path)" "$DOCKER_BIN" compose "${compose_args[@]}" "$@"
}

verify_published_compose_image() {
  local expected_image="$1" rendered_images count
  validate_published_image "$expected_image"
  rendered_images="$(run_self_host_compose published-digest config --images)" ||
    fail "published-digest Compose 렌더링에 실패했다."
  count="$(printf '%s\n' "$rendered_images" | awk -v expected="$expected_image" '
    $0 == expected { count += 1 }
    END { print count + 0 }
  ')"
  [ "$count" -eq "$PUBLISHED_IMAGE_CONSUMERS" ] ||
    fail "published-digest Compose의 앱 이미지가 pin과 다르다(expected consumers=$PUBLISHED_IMAGE_CONSUMERS, matched=$count)."
}

normalize_requested_public_origins

command -v openssl >/dev/null 2>&1 || fail "openssl 없음 — 시크릿을 만들 수 없다."
if [ "$REQUESTED_ACTION" = "platform-env" ]; then
  emit_managed_platform_env
  exit 0
fi
# --ensure-managed-keys is add-only env surgery. Upgrade calls it before
# compose, including under a fake docker PATH in tests; do not require a daemon.
if [ "$REQUESTED_ACTION" != "ensure-managed-keys" ]; then
  DOCKER_BIN="$(command -v docker || true)"
  [ -n "$DOCKER_BIN" ] || fail "docker 없음 — https://docs.docker.com/get-docker/"
else
  DOCKER_BIN="$(command -v docker || true)"
fi

# 이미 쓰이는 포트인가. bash /dev/tcp 로만 재므로 추가 의존이 없다.
port_busy() {
  local port="$1"
  (exec 3<>"/dev/tcp/127.0.0.1/$port") >/dev/null 2>&1 && { exec 3>&- 3<&-; return 0; }
  return 1
}

# 요청한 포트가 비어 있으면 그대로, 아니면 비어 있는 다음 포트를 돌려준다.
pick_port() {
  local port="$1" limit
  # The caller has normalized `port`. Never feed an untrusted string to Bash
  # arithmetic: arithmetic expressions recursively evaluate their contents.
  limit=$((port + 40))
  [ "$limit" -le 65536 ] || limit=65536
  while [ "$port" -lt "$limit" ]; do
    port_busy "$port" || { printf '%s' "$port"; return 0; }
    port=$((port + 1))
  done
  fail "포트 $1..$limit 가 전부 사용 중이다. MOMO_WEB_PORT 등으로 직접 지정하라."
}

print_next_steps() {
  local mode="$1" web_port="$2" owner_email="$3"
  local up_args mode_summary
  case "$mode" in
    local-build)
      up_args="up -d --build --wait"
      mode_summary="로컬 빌드 — 현재 checkout을 server-rust/Dockerfile로 짓는다."
      ;;
    published-digest)
      # Pull only absent artifacts. The oort ref is immutable, while `always`
      # would also refresh unrelated mutable helper images such as caddy:2-alpine.
      up_args="up -d --pull missing --wait"
      mode_summary="공개 digest pull — 로컬 빌드 오버레이와 빌드 실행을 생략한다."
      ;;
    *) fail "저장된 MOMO_SELF_HOST_MODE가 잘못됐다: $mode" ;;
  esac
  cat <<EOF

[self-host] 준비됐다. 모드: $mode_summary
[self-host] 다음 한 줄이 스택을 띄운다:

  scripts/self_host_env.sh --compose $up_args

[self-host] --wait 가 붙어 있으므로 그 명령이 끝나면 준비가 끝난 것이다.
[self-host] 주의: 이 quickstart는 로컬 named volume만 사용하며 production 백업/PITR가 아니다.
[self-host] 운영 업그레이드는 pgBackRest 오버레이+서명된 fresh evidence gate를 따라야 한다.
[self-host] 브라우저에서 열고 아래로 로그인한다:

  http://localhost:${web_port}
  email    ${owner_email}
EOF
  if is_claim_bootstrap_env; then
    cat <<EOF
[self-host] 이 env는 claim 모드다. 비밀번호 키는 이 파일에 없다 (ADR-0166).
[self-host] 기동 뒤 claim 경로는 migrate 로그에서 수거한다 (토큰 원문은 로그에만, ADR-0004):
[self-host]   scripts/self_host_env.sh --compose logs migrate | grep MOMO_CLAIM_PATH
EOF
  else
    cat <<EOF
  password $ENV_FILE 의 MOMO_INITIAL_OWNER_PASSWORD 값

[self-host] 비밀번호는 stdout에 쓰지 않는다. $ENV_FILE 에서 직접 확인하라(파일 권한 600).
EOF
  fi
  cat <<EOF
[self-host] 이 계정이 이 인스턴스의 운영자다(PLATFORM_ADMIN_EMAILS) — 설정 › AI 연결에서
[self-host] 프로바이더 키를 넣을 수 있다. 절차: docs/SELF_HOST.md §5.
[self-host] 패키징된 데스크탑 릴리스(tauri://localhost)는 같은 스택에 교차 오리진으로
[self-host] 붙는다. 새 env 는 MOMO_CORS_ALLOWED_ORIGINS 와 CENTRIFUGO_ALLOWED_ORIGINS 에
[self-host] tauri origin 2종을 기본으로 넣는다(#1607). 브라우저 경로는 같은 오리진이라
[self-host] CORS가 필요 없다.
EOF
  if env_is_host_network; then
    printf '[self-host] host-network: --compose 가 %s 를 붙인다 (network_mode: host).\n' \
      "$HOST_NETWORK_OVERLAY"
  fi
}

print_claim_path_hint() {
  is_claim_bootstrap_env || return 0
  # Point at migrate stdout (`MOMO_CLAIM_PATH=/claim/<token>` —
  # server-rust/bins/momo-migrate/src/main.rs println of that key). Never
  # print the token itself (ADR-0004).
  printf '[self-host] claim 경로는 migrate 로그에 있다: scripts/self_host_env.sh --compose logs migrate | grep MOMO_CLAIM_PATH\n'
}

# ---------------------------------------------------------------------------
# 이미 있으면 다시 만들지 않는다
# ---------------------------------------------------------------------------
if [ -e "$ENV_FILE" ]; then
  reject_duplicate_env_keys
  check_existing_momo_build_sha
  check_existing_hosted_delivery_enabled
  check_existing_work_item_handoff_notifications_enabled
  check_existing_work_item_from_run_enabled
  existing_image="$(env_value_once MOMO_RUST_IMAGE)"
  existing_web_port="$(env_value_once MOMO_WEB_PORT)"
  existing_email="$(env_value_once MOMO_INITIAL_OWNER_EMAIL)"
  password_count="$(env_key_count MOMO_INITIAL_OWNER_PASSWORD)"
  [ "$password_count" -le 1 ] ||
    fail "${ENV_FILE}의 MOMO_INITIAL_OWNER_PASSWORD 항목은 최대 한 번만 있어야 한다."
  claim_count="$(env_key_count MOMO_BOOTSTRAP_CLAIM)"
  [ "$claim_count" -le 1 ] ||
    fail "${ENV_FILE}의 MOMO_BOOTSTRAP_CLAIM 항목은 최대 한 번만 있어야 한다."
  refuse_claim_password_coexistence
  if [ "$password_count" -eq 1 ]; then
    # ADR-0166: never silently convert a password env into claim.
    if [ "$REQUESTED_CLAIM" -eq 1 ]; then
      fail "${ENV_FILE}는 비밀번호 키를 가지고 있다. --claim 으로 조용히 바꾸지 않는다 (ADR-0166)."
    fi
    validate_owner_password "$(env_value_once MOMO_INITIAL_OWNER_PASSWORD)"
  elif is_claim_bootstrap_env; then
    # #1790 — password absence is normal in claim mode. Origin refresh,
    # backfill, and --compose may proceed. Backfill must not inject a
    # password key. --compose refuses only when both keys are present.
    :
  else
    fail "${ENV_FILE}의 MOMO_INITIAL_OWNER_PASSWORD 항목은 정확히 한 번 있어야 한다."
  fi
  mode_count="$(env_key_count MOMO_SELF_HOST_MODE)"
  [ "$mode_count" -le 1 ] ||
    fail "${ENV_FILE}의 MOMO_SELF_HOST_MODE 항목은 최대 한 번만 있어야 한다."
  existing_mode=""
  if [ "$mode_count" -eq 1 ]; then
    existing_mode="$(env_value_once MOMO_SELF_HOST_MODE)"
  fi
  validate_env_scalar MOMO_RUST_IMAGE "$existing_image"
  validate_owner_email "$existing_email"
  existing_web_port="$(normalize_port MOMO_WEB_PORT "$existing_web_port")"
  ensure_operator_allowlist "$existing_email"
  ensure_desktop_cors_allowlist
  ensure_local_drive_archive
  ensure_managed_role_keys
  # #2066: before the early exit, so `oort upgrade` (which calls
  # `--ensure-managed-keys`) is the backfill ADR-0004 증보 4 D2(a) promises.
  ensure_webhook_master_keys
  ensure_github_app_master_key
  ensure_instance_id
  ensure_model_vault_internal_auth_key
  move_model_env
  if [ "$REQUESTED_ACTION" = "ensure-managed-keys" ]; then
    exit 0
  fi
  warn_if_centrifugo_missing_desktop_origins
  ensure_public_origins
  ensure_local_drive_public_base
  ensure_huddle_env
  ensure_public_edge_env
  ensure_platform_stamp
  if env_is_host_network || platform_uses_loopback; then
    write_host_network_overlay
  fi
  ensure_local_provider_optin
  ensure_cohosted_agent_env
  warn_if_legacy_localhost_realtime_ws
  warn_if_legacy_localhost_drive_base

  # #1229로 이미 만든 로컬 파일은 mode marker가 없다. 이미지만 보고
  # 가역적으로 승격하되, digest가 없는 ref를 published로 추정하지 않는다.
  if [ -z "$existing_mode" ]; then
    case "$existing_image" in
      "$CANONICAL_PUBLISHED_IMAGE"@sha256:*) existing_mode="published-digest" ;;
      *) existing_mode="local-build" ;;
    esac
    printf '[self-host] 기존 env에 MOMO_SELF_HOST_MODE가 없어 %s로 판정했다.\n' "$existing_mode"
  fi

  case "$existing_mode" in
    local-build) validate_local_image "$existing_image" ;;
    published-digest) validate_published_image "$existing_image" ;;
    *) fail "${ENV_FILE}의 MOMO_SELF_HOST_MODE가 잘못됐다." ;;
  esac
  if [ -n "$REQUESTED_MODE" ] && [ "$REQUESTED_MODE" != "$existing_mode" ]; then
    fail "${ENV_FILE}은 $existing_mode 모드다. 볼륨을 내리고 env를 지운 뒤 모드를 바꾸라."
  fi
  if [ "$REQUESTED_MODE" = "published-digest" ] && [ "$REQUESTED_IMAGE" != "$existing_image" ]; then
    fail "${ENV_FILE}이 다른 digest를 pin하고 있다. 업그레이드는 별도 절차로 하라."
  fi
  if [ "$existing_mode" = "published-digest" ]; then
    verify_published_compose_image "$existing_image"
  fi
  if [ "$REQUESTED_ACTION" = "compose" ]; then
    run_self_host_compose "$existing_mode" "${COMPOSE_COMMAND_ARGS[@]}"
    compose_ec=$?
    if [ "$compose_ec" -eq 0 ] && [ "${COMPOSE_COMMAND_ARGS[0]}" = "up" ]; then
      print_claim_path_hint
    fi
    exit "$compose_ec"
  fi
  if [ "$PUBLIC_ORIGIN_COUNT" -gt 0 ]; then
    printf '[self-host] %s 시크릿은 그대로 두고 공개 오리진만 반영했다.\n' "$ENV_FILE"
  else
    printf '[self-host] %s 는 이미 있다 — 그대로 둔다.\n' "$ENV_FILE"
  fi
  printf '[self-host] 시크릿을 다시 만들면 이미 마이그레이션된 DB의 롤 비밀번호와 어긋난다.\n'
  printf '[self-host] 정말 처음부터 다시 하려면: 스택을 down -v 로 내리고 이 파일을 지운 뒤 다시 실행.\n'
  print_next_steps "$existing_mode" "$existing_web_port" "${existing_email:-?}"
  exit 0
fi

[ "$REQUESTED_ACTION" = "prepare" ] || fail "$ENV_FILE 없음 — 먼저 이미지 모드를 선택해 env를 생성하라."
if [ -z "$REQUESTED_MODE" ] && [ "$PUBLIC_ORIGIN_COUNT" -gt 0 ]; then
  fail "$ENV_FILE 없음 — 먼저 --local-build 또는 --published-image 로 env를 생성하라."
fi

# ---------------------------------------------------------------------------
# 값
# ---------------------------------------------------------------------------
PROJECT="${COMPOSE_PROJECT_NAME:-oort}"
validate_project_name "$PROJECT"
MODE="${REQUESTED_MODE:-local-build}"
case "$MODE" in
  local-build)
    IMAGE="${MOMO_RUST_IMAGE:-oort:local}"
    validate_local_image "$IMAGE"
    ;;
  published-digest)
    IMAGE="$REQUESTED_IMAGE"
    validate_published_image "$IMAGE"
    ;;
  *) fail "이미지 모드가 잘못됐다: $MODE" ;;
esac

REQUESTED_WEB_PORT="$(normalize_port MOMO_WEB_PORT "${MOMO_WEB_PORT:-8088}")"
REQUESTED_API_PORT="$(normalize_port MOMO_RUST_API_PORT "${MOMO_RUST_API_PORT:-8080}")"
REQUESTED_CENT_PORT="$(normalize_port CENT_HOST_PORT "${CENT_HOST_PORT:-8000}")"
WEB_PORT="$(pick_port "$REQUESTED_WEB_PORT")"
API_PORT="$(pick_port "$REQUESTED_API_PORT")"
CENT_PORT="$(pick_port "$REQUESTED_CENT_PORT")"

# 오너 주소는 소문자여야 한다: 자격증명은 lower(btrim(...))로 저장되는데 로그인
# 조회는 입력을 그대로 비교하므로, 대문자가 섞이면 계정은 생기고 로그인은 영영
# 안 된다. migrate가 부팅에서 거부하지만, 여기서 미리 막는 편이 싸다.
RAW_OWNER_EMAIL="${MOMO_INITIAL_OWNER_EMAIL:-owner@oort.local}"
validate_env_scalar MOMO_INITIAL_OWNER_EMAIL "$RAW_OWNER_EMAIL"
OWNER_EMAIL="$(printf '%s' "$RAW_OWNER_EMAIL" | LC_ALL=C tr '[:upper:]' '[:lower:]')"
validate_owner_email "$OWNER_EMAIL"
# 사람이 브라우저에 타이핑할 값이라 hex로 만든다(96비트). 복붙도 쉽고, base64가
# 흘리는 +/= 가 env 파일과 셸 인용을 지나며 만드는 사고가 없다.
# --claim: 비밀번호를 만들지 않는다. heredoc 은 정적 43키를 위해 비밀번호
# 줄을 쓰지만 apply_claim_key_swap 이 그 한 줄을 claim 키로 바꾼다.
if [ "$REQUESTED_CLAIM" -eq 1 ]; then
  OWNER_PASSWORD="claim-unused"
else
  OWNER_PASSWORD="${MOMO_INITIAL_OWNER_PASSWORD:-$(openssl rand -hex 12)}"
  validate_owner_password "$OWNER_PASSWORD"
fi

PG_PASSWORD="$(gen)"
APP_PASSWORD="$(gen)"
RELAY_PASSWORD="$(gen)"
WORKER_PASSWORD="$(gen)"
NOTIFIER_PASSWORD="$(gen)"
JWT_SECRET="$(gen)"
CENT_TOKEN_SECRET="$(gen)"
CENT_API_SECRET="$(gen)"
CENT_PROXY_SECRET_VALUE="$(gen)"
# ADR-0146 / ADR-0228 D4 (#6552) — api와 agent-worker가 공유하는 설치 식별자.
INSTANCE_ID="${MOMO_INSTANCE_ID:-$(gen_instance_id)}"
validate_instance_id "$INSTANCE_ID"
# ADR-0228 D4 금1 ②-1 (#6665) — api와 agent-worker가 공유하는 내부 모델 금고 봉인 인증 키.
MODEL_VAULT_INTERNAL_AUTH_SECRET="$(gen)"
validate_model_vault_internal_auth_key "$MODEL_VAULT_INTERNAL_AUTH_SECRET"
# ADR-0205 D1 (#3947) — GitHub 앱 봉인 키, 새 설치는 처음부터 독립 난수.
GITHUB_APP_SECRET="$(gen)"
# ADR-0004 증보 4 D1 (#2066) — 새 설치는 처음부터 독립 난수 2개.
WEBHOOK_INGRESS_SECRET="$(gen)"
OUTBOUND_WEBHOOK_SECRET="$(gen)"

CENTRIFUGO_ORIGINS="http://localhost:$WEB_PORT http://127.0.0.1:$WEB_PORT $SELF_HOST_DESKTOP_CENTRIFUGO_ORIGINS"
CENTRIFUGO_ORIGINS="$(centrifugo_origins_with_public "$CENTRIFUGO_ORIGINS")"
DRIVE_LOCAL_DIR="$SELF_HOST_DRIVE_LOCAL_DIR"
DRIVE_VOLUME="${PROJECT}-drive"
DRIVE_LOCAL_BASE="same-origin"
if [ "$PUBLIC_ORIGIN_COUNT" -gt 0 ]; then
  DRIVE_LOCAL_BASE="${PUBLIC_ORIGINS[0]}"
fi

# Compose service DNS (`postgres`) unless the T1 row says loopback (#2340).
PG_HOST=postgres
PG_PORT=5432
if platform_uses_loopback; then
  PG_HOST=127.0.0.1
  PG_PORT=5432
fi

# Keep every interpolation used by the env-file sink on the same scalar guard.
for key in MODE IMAGE PG_PASSWORD APP_PASSWORD RELAY_PASSWORD WORKER_PASSWORD \
           NOTIFIER_PASSWORD JWT_SECRET CENT_TOKEN_SECRET CENT_API_SECRET \
           CENT_PROXY_SECRET_VALUE INSTANCE_ID MODEL_VAULT_INTERNAL_AUTH_SECRET GITHUB_APP_SECRET WEB_PORT API_PORT \
           CENT_PORT OWNER_EMAIL SELF_HOST_DESKTOP_CORS_ORIGINS \
           SELF_HOST_DESKTOP_CENTRIFUGO_ORIGINS CENTRIFUGO_ORIGINS \
           DRIVE_LOCAL_DIR DRIVE_VOLUME DRIVE_LOCAL_BASE PG_HOST PG_PORT; do
  validate_env_scalar "$key" "${!key}"
done

mkdir -p "$(dirname "$ENV_FILE")"
if [ ! -e "$MODEL_ENV" ] && [ ! -L "$MODEL_ENV" ]; then
  model_secret="$(openssl rand -hex 32)"
  [[ "$model_secret" =~ ^[0-9a-f]{64}$ ]] || fail "모델 전용 난수 생성 실패"
  install_model_env "$model_secret"
  unset model_secret
fi
cat >"$ENV_FILE" <<EOF
# oort 로컬 셀프호스트 env — scripts/self_host_env.sh 가 생성했다 (#1229).
# 절차: docs/SELF_HOST.md · 커밋 금지(*.secrets.env 는 gitignore 대상).
# 여기 값을 다시 만들려면 스택을 down -v 로 내리고 이 파일을 지운 뒤 재실행한다.

COMPOSE_PROJECT_NAME=$PROJECT
MOMO_SELF_HOST_MODE=$MODE
MOMO_RUST_IMAGE=$IMAGE
MOMO_ENV=staging
# 이 생성기는 로컬 quickstart이다. API는 staging 시크릿 가드를 유지하지만,
# migrate는 production PITR 증거를 가지고 있다고 거짓말하지 않고 development warning 모드다.
MOMO_MIGRATE_ENV=development
MOMO_PITR_EVIDENCE_REQUIRED=0
MOMO_PITR_BOOTSTRAP_EMPTY=0
LOG_LEVEL=info

# --- postgres ---------------------------------------------------------------
POSTGRES_DB=momo
POSTGRES_USER=momo
POSTGRES_PASSWORD=$PG_PASSWORD
MIGRATE_DATABASE_URL=postgres://momo:$PG_PASSWORD@$PG_HOST:$PG_PORT/momo
DB_VOLUME_NAME=$PROJECT-pgdata

# --- 런타임 롤 (MOMO-554) ---------------------------------------------------
# 아래 네 비밀번호와 롤 URL 안의 비밀번호는 같아야 한다. 이 파일에서는 같다.
MOMO_APP_POSTGRES_PASSWORD=$APP_PASSWORD
RELAY_POSTGRES_PASSWORD=$RELAY_PASSWORD
WORKER_POSTGRES_PASSWORD=$WORKER_PASSWORD
NOTIFIER_POSTGRES_PASSWORD=$NOTIFIER_PASSWORD
MOMO_APP_DATABASE_URL=postgres://momo_app:$APP_PASSWORD@$PG_HOST:$PG_PORT/momo
RELAY_DATABASE_URL=postgres://momo_relay:$RELAY_PASSWORD@$PG_HOST:$PG_PORT/momo
NOTIFIER_DATABASE_URL=postgres://momo_notifier:$NOTIFIER_PASSWORD@$PG_HOST:$PG_PORT/momo

# --- 앱 시크릿 --------------------------------------------------------------
JWT_HMAC=$JWT_SECRET
CENT_TOKEN_HMAC=$CENT_TOKEN_SECRET
CENT_API_KEY=$CENT_API_SECRET
CENT_PROXY_SECRET=$CENT_PROXY_SECRET_VALUE
# ADR-0146 / ADR-0228 D4 (#6552) — api와 agent-worker가 같은 출처에서 읽는 설치 식별자.
# 모델 금고 새 봉투 결합과 기기 키 서명에 쓰이므로 이미 사용 중인 값은 바꾸지 않는다.
MOMO_INSTANCE_ID=$INSTANCE_ID
# ADR-0228 D4 금1 ②-1 (#6665) — api와 agent-worker가 내부 모델 금고 봉인 문에서
# 서로를 확인하는 전용 인증 키. PROVIDER_LINK_MASTER_KEY 및 다른 마스터키와 분리된다.
MODEL_VAULT_INTERNAL_AUTH_KEY=$MODEL_VAULT_INTERNAL_AUTH_SECRET
# ADR-0205 D1 (#3947) — GitHub 앱 개인키·webhook secret 을 DB 에 봉인하는 독립 키.
# 비어 있으면 GitHub 알림 표면만 503 이다. 다른 마스터키와 같은 값은 기동 거부.
GITHUB_APP_MASTER_KEY=$GITHUB_APP_SECRET
# ADR-0004 증보 4 (#2066) — 웹훅 마스터키 2종. 인바운드(native ingress)와
# 아웃바운드(이벤트구독·doorbell) secret 이 각각 이 키에서 파생된다. JWT_HMAC 과
# 분리돼 있으므로 JWT 를 회전해도 이미 발급한 webhook secret 은 살아 있다.
# 반대로 이 키를 회전하면 그 방향의 발급 secret 은 전부 재발급해야 한다
# (docs/SELF_HOST.md §시크릿 회전).
WEBHOOK_INGRESS_MASTER_KEY=$WEBHOOK_INGRESS_SECRET
OUTBOUND_WEBHOOK_MASTER_KEY=$OUTBOUND_WEBHOOK_SECRET

# --- 주소 -------------------------------------------------------------------
# 브라우저가 여는 곳. SPA · /v1 · /connection 이 전부 이 오리진에서 나오므로
# 브라우저 경로에서는 CORS가 성립할 여지가 없다(infra/rust/local.override.yml).
# 패키징된 Tauri 릴리스는 예외다: webview origin 이 tauri://localhost
# (Windows/Android 는 http://tauri.localhost) 이라 /v1 이 진짜 교차 오리진이다.
MOMO_WEB_PORT=$WEB_PORT
# 로그인 응답이 클라이언트에게 돌려주는 레일 주소(ADR-0110 유일 권위).
# ADR-0167: same-origin — 로그인 요청 Host/X-Forwarded-Proto에서 WS URL을 파생한다.
MOMO_CENTRIFUGO_WS_URL=same-origin
# Centrifugo는 업그레이드 전에 Origin을 대조한다. **공백 구분** 목록이고,
# localhost 로 열든 127.0.0.1 로 열든 통하도록 둘 다 적는다. tauri 2종은
# REST CORS 와 별개 노브(#1607) — 빠지면 로그인은 되고 실시간이 403이다.
CENTRIFUGO_ALLOWED_ORIGINS=$CENTRIFUGO_ORIGINS
# 엣지를 거치지 않는 직접 접속(curl·디버깅)용 루프백 포트.
MOMO_RUST_API_PORT=$API_PORT
CENT_HOST_PORT=$CENT_PORT

# --- 데스크탑 CORS (#1607) ---------------------------------------------------
# 택일: 셀프호스트 생성 env 는 tauri origin 2종을 기본 포함한다.
# 보안: exact-match, 와일드카드 거부, credentials 미전송, 루프백 바인딩
# (local.override.yml 은 127.0.0.1). compose 기본값은 빈 값
# (MOMO_CORS_ALLOWED_ORIGINS 미설정)이고, caddy.override.yml 운영 경로는
# 이 파일을 읽지 않으므로 운영 형상에 파급이 없다. 빈 값으로 바꿔 끄면
# 이후 실행이 그대로 둔다.
MOMO_CORS_ALLOWED_ORIGINS=$SELF_HOST_DESKTOP_CORS_ORIGINS

# --- 마이그레이션 -----------------------------------------------------------
MOMO_AGENT_SEED_MODE=none
MIGRATE_IDEMPOTENCY_CHECK=1

# --- 첫 로그인 (#1227) ------------------------------------------------------
# 마이그레이션 012가 시드 오너의 공개 비밀번호를 잠그므로, 이 두 줄이 비어 있으면
# healthy한 스택에 쓸 수 있는 자격증명이 하나도 없다. 첫 부팅의 migrate 서비스가
# 이 값으로 로그인을 만든다(멱등 — 이후 재부팅은 아무것도 덮어쓰지 않는다).
MOMO_INITIAL_OWNER_EMAIL=$OWNER_EMAIL
MOMO_INITIAL_OWNER_PASSWORD=$OWNER_PASSWORD

# --- 인스턴스 운영자 (#1534) ------------------------------------------------
# 이 한 줄이 「이 인스턴스의 첫 owner는 이 인스턴스의 운영자다」라는 선언이다.
# MOMO-583 정책은 그대로다: 인스턴스-전역 표면(설정 › AI 연결 · 워크스페이스 생성)은
# platform:read 토큰 **또는** 여기 등재된 검증 이메일의 owner/admin에게만 열린다.
# 그런데 셀프호스트 스택은 platform:read 토큰을 발급할 방법이 없으므로, 이 줄이
# 비어 있으면 그 표면은 **아무에게도** 열리지 않는다 — 설치한 사람 본인에게도.
# 그 상태의 증상은 「에이전트를 만들었는데 영영 대답하지 않는다」이고, 화면은
# 이유를 말해 주지 않는다(#1526 실측 F1).
#
# 값은 쉼표로 나눠 여러 명을 적을 수 있다. 바꾼 뒤에는 **api를 재시작**해야 한다
# (프로세스 env다). provider 키 자체는 DB 행이라 재시작이 필요 없다.
PLATFORM_ADMIN_EMAILS=$OWNER_EMAIL

# --- 첨부 보관소 (ADR-0169 / #1696) ------------------------------------------
# 셀프호스트 기본은 로컬 볼륨. Google SA 없이 첨부가 켜진다. stub 은
# MOMO_ENV=staging 에서 부팅 거부라 쓰지 않는다. 운영 google 경로는 이
# 파일을 읽지 않는다. 디렉터리는 api 컨테이너 안 경로이고, 호스트 볼륨
# 이름은 DRIVE_VOLUME_NAME 이다. 백업 때 pg_dump 와 이 볼륨을 같이 가져가라.
# same-origin: capability URL을 요청 Host/X-Forwarded-Proto에서 파생한다
# (ADR-0169 증보 1 · 0167 준용). 절대 URL이면 verbatim.
MOMO_DRIVE_ARCHIVE_BACKEND=local
MOMO_DRIVE_LOCAL_DIR=$DRIVE_LOCAL_DIR
MOMO_DRIVE_ARCHIVE_LOCAL_BASE_URL=$DRIVE_LOCAL_BASE
DRIVE_VOLUME_NAME=$DRIVE_VOLUME

# --- 허들 / LiveKit (#1856) ------------------------------------------------
# LAN/원격 클라 배치면 이 값을 그 호스트의 클라 도달 가능 IP로 바꿔라.
# 유령 참가자 스윕(#2758, huddle 프로파일의 huddle-notifier)은 새 키가
# 필요 없다: 쓰기 연결은 위 MOMO_APP_DATABASE_URL(momo_app, RLS)을, 읽기는
# NOTIFIER_DATABASE_URL을 그대로 쓰고, LiveKit에는 compose 사설망으로 닿는다.
# MOMO_LIVEKIT_API_KEY·SECRET·URL을 넣어 허들을 켜면 스윕도 함께 돈다.
MOMO_LIVEKIT_NODE_IP=127.0.0.1
EOF
chmod 600 "$ENV_FILE"
apply_claim_key_swap

append_momo_build_sha
append_hosted_delivery_enabled
append_work_item_handoff_notifications_hint
append_work_item_from_run_hint
append_platform_stamp
append_host_network_internal_urls
if platform_uses_loopback; then
  write_host_network_overlay
fi
ensure_huddle_env
ensure_public_edge_env
ensure_local_provider_optin
ensure_cohosted_agent_env
reject_duplicate_env_keys
if [ "$MODE" = "published-digest" ]; then
  verify_published_compose_image "$IMAGE"
fi

printf '[self-host] %s 를 만들었다 (권한 600).\n' "$ENV_FILE"
warn_legacy_pgdata_identity "$PROJECT-pgdata"
[ "$REQUESTED_WEB_PORT" = "$WEB_PORT" ] ||
  printf '[self-host] 포트 %s 가 사용 중이라 MOMO_WEB_PORT=%s 로 잡았다.\n' "$REQUESTED_WEB_PORT" "$WEB_PORT"
[ "$REQUESTED_API_PORT" = "$API_PORT" ] ||
  printf '[self-host] 포트 %s 가 사용 중이라 MOMO_RUST_API_PORT=%s 로 잡았다.\n' "$REQUESTED_API_PORT" "$API_PORT"
[ "$REQUESTED_CENT_PORT" = "$CENT_PORT" ] ||
  printf '[self-host] 포트 %s 가 사용 중이라 CENT_HOST_PORT=%s 로 잡았다.\n' "$REQUESTED_CENT_PORT" "$CENT_PORT"
print_next_steps "$MODE" "$WEB_PORT" "$OWNER_EMAIL"
