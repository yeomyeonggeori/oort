#!/usr/bin/env bash
# sourced by scripts/oort — SH-3a install verdict. bash 3.2.
# Compose and env files are read-only. Never print secret values.
# Relies on OORT_ROOT from the dispatcher.

oort_doctor_usage() {
  cat <<'EOF'
Usage: scripts/oort doctor [--env FILE] [--json] [--strict] [--tier t1|t2]

Read-only self-host verdict (tools, env, stack). Secrets are never printed.

  --env FILE   Env file to inspect (default: infra/rust/local.secrets.env)
  --json       Machine report: {summary, checks[]}
  --strict     Promote major failures to exit 2
  --tier t1|t2 Must match MOMO_SELF_HOST_PLATFORM when that stamp exists.
               Explicit --tier is accepted if the env has no stamp. Default: env, else T1.

Exit: 0 pass, 1 major-only, 2 any blocker.
EOF
}

oort_doctor_sanitize() {
  printf '%s' "$1" | tr '\t\r\n' '   '
}

oort_doctor_trim() {
  printf '%s' "$1" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//'
}

oort_doctor_record() {
  local id="$1" severity="$2" status="$3" detail="$4" fix="$5"
  printf '%s\t%s\t%s\t%s\t%s\n' \
    "$id" "$severity" "$status" \
    "$(oort_doctor_sanitize "$detail")" \
    "$(oort_doctor_sanitize "$fix")" >>"$OORT_DOCTOR_CHECKS"
}

oort_doctor_generator_keys() {
  awk '
    /^cat >"\$ENV_FILE" <<EOF$/ { grab = 1; next }
    grab && /^EOF$/ { exit }
    grab && /^[A-Za-z_][A-Za-z0-9_]*=/ {
      key = $0
      sub(/=.*/, "", key)
      print key
    }
  ' "$OORT_ROOT/scripts/self_host_env.sh"
}

oort_doctor_file_mode() {
  if stat -f '%Lp' "$1" >/dev/null 2>&1; then
    stat -f '%Lp' "$1"
  else
    stat -c '%a' "$1"
  fi
}

oort_doctor_port_busy() {
  local port="$1"
  (exec 3<>"/dev/tcp/127.0.0.1/$port") >/dev/null 2>&1 && { exec 3>&- 3<&-; return 0; }
  return 1
}

oort_doctor_length_class() {
  local n="${#1}"
  if [ "$n" -eq 0 ]; then
    printf 'empty'
  elif [ "$n" -lt 12 ]; then
    printf 'short'
  elif [ "$n" -lt 32 ]; then
    printf 'medium'
  else
    printf 'long'
  fi
}

oort_doctor_hex_verdict() {
  local value="$1"
  if [ -z "$value" ]; then
    printf 'empty'
  elif printf '%s' "$value" | grep -Eq '^[0-9a-fA-F]+$' && [ $((${#value} % 2)) -eq 0 ]; then
    printf 'hex'
  else
    printf 'non-hex'
  fi
}

oort_doctor_has() {
  local key="$1"
  awk -v key="$key" 'index($0, key "=") == 1 { found = 1; exit } END { exit found ? 0 : 1 }' \
    "$OORT_DOCTOR_ENV_NORM"
}

oort_doctor_get() {
  local key="$1"
  awk -v key="$key" 'index($0, key "=") == 1 { print substr($0, length(key) + 2); exit }' \
    "$OORT_DOCTOR_ENV_NORM"
}

oort_doctor_count() {
  local key="$1"
  awk -v key="$key" 'index($0, key "=") == 1 { n += 1 } END { print n + 0 }' \
    "$OORT_DOCTOR_ENV_RAW"
}

oort_doctor_url_password() {
  local url="$1" rest userpass
  case "$url" in
    postgres://* | postgresql://*) ;;
    *) return 1 ;;
  esac
  rest="${url#*://}"
  case "$rest" in
    *@*) ;;
    *) return 1 ;;
  esac
  userpass="${rest%%@*}"
  case "$userpass" in
    *:*) printf '%s' "${userpass#*:}" ;;
    *) return 1 ;;
  esac
}

oort_doctor_url_user() {
  local url="$1" rest userpass
  case "$url" in
    postgres://* | postgresql://*) ;;
    *) return 1 ;;
  esac
  rest="${url#*://}"
  userpass="${rest%%@*}"
  printf '%s' "${userpass%%:*}"
}

oort_doctor_load_env() {
  local src="$1"
  : >"$OORT_DOCTOR_ENV_NORM"
  awk '
    /^[[:space:]]*$/ { next }
    /^[[:space:]]*#/ { next }
    /^[A-Za-z_][A-Za-z0-9_]*=/ { print; next }
  ' "$src" >"$OORT_DOCTOR_ENV_NORM"
}

oort_doctor_skip_stack() {
  local why="$1"
  local fix="스택이 기동 중이 아니다. scripts/self_host_env.sh --compose up -d --wait 로 올린 뒤 다시 실행하라."
  oort_doctor_record stack.compose_ps major skip "$why" "$fix"
  oort_doctor_record stack.healthz blocker skip "$why" "$fix"
  oort_doctor_record stack.agent_port major skip "$why" "$fix"
  oort_doctor_record stack.join_page minor skip "$why" "$fix"
  oort_doctor_record stack.outbox major skip "$why" "$fix"
  oort_doctor_record stack.scheduler major skip "$why" "$fix"
  oort_doctor_record stack.work_item_follow minor skip "$why" "$fix"
  oort_doctor_record stack.migrate_idempotency major skip "$why" "$fix"
  oort_doctor_record roles.momo_notifier blocker skip "$why" "$fix"
}

oort_doctor_skip_public() {
  local why="$1"
  oort_doctor_record public.healthz minor skip "$why" ""
  oort_doctor_record public.join_page minor skip "$why" ""
  oort_doctor_record public.websocket minor skip "$why" ""
}

oort_doctor_skip_env_rest() {
  local why="$1"
  local id
  for id in \
    env.mode env.duplicate_keys env.scalars env.required_keys \
    env.bool.doorbell env.bool.hosted_delivery env.bool.work_item_handoff \
    env.bool.work_item_from_run env.bool.sticker_sets env.bool.unfurl env.stickers_blocked \
    env.platform_admin_emails env.provider_link_master_key env.model_vault_internal_auth_key \
    env.github_app_master_key \
    env.drive_archive_backend env.centrifugo_ws_url env.role_passwords \
    env.digest env.attestation \
    port.web port.api port.centrifugo
  do
    oort_doctor_record "$id" major skip "$why" \
      "scripts/self_host_env.sh --local-build 또는 --published-image 로 env를 생성하라."
  done
  oort_doctor_skip_stack "$why"
  oort_doctor_skip_public "$why"
}

oort_doctor_check_tools() {
  local out
  if command -v docker >/dev/null 2>&1; then
    out="$(docker --version 2>/dev/null || true)"
    oort_doctor_record tool.docker blocker pass "${out:-docker present}" ""
  else
    oort_doctor_record tool.docker blocker fail "docker 없음" \
      "https://docs.docker.com/get-docker/ 에서 Docker Engine + Compose v2를 설치하라."
  fi

  if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
    out="$(docker compose version 2>/dev/null || true)"
    oort_doctor_record tool.compose blocker pass "${out:-docker compose v2}" ""
  else
    oort_doctor_record tool.compose blocker fail "docker compose v2 없음" \
      "Compose v2 플러그인(docker compose)이 필요하다. hyphen docker-compose v1은 불가."
  fi

  if command -v jq >/dev/null 2>&1; then
    out="$(jq --version 2>/dev/null || true)"
    oort_doctor_record tool.jq blocker pass "${out:-jq present}" ""
  else
    oort_doctor_record tool.jq blocker fail "jq 없음" "jq를 설치하라 (JSON 판정·매니페스트)."
  fi

  if command -v openssl >/dev/null 2>&1; then
    out="$(openssl version 2>/dev/null || true)"
    oort_doctor_record tool.openssl blocker pass "${out:-openssl present}" ""
  else
    oort_doctor_record tool.openssl blocker fail "openssl 없음" "openssl를 설치하라."
  fi

  local avail
  avail="$(df -Pk "$OORT_ROOT" 2>/dev/null | awk 'NR == 2 { print $4 }')"
  if [ -z "$avail" ]; then
    oort_doctor_record tool.disk major skip "df 로 디스크 여유를 읽지 못했다" ""
  elif [ "$avail" -lt 1048576 ]; then
    oort_doctor_record tool.disk blocker fail "디스크 여유 ${avail} KiB (< 1 GiB)" \
      "이미지 pull·볼륨을 위해 최소 1 GiB를 비우라."
  elif [ "$avail" -lt 2097152 ]; then
    oort_doctor_record tool.disk major fail "디스크 여유 ${avail} KiB (< 2 GiB)" \
      "이미지 pull을 위해 2 GiB 이상을 권장한다."
  else
    oort_doctor_record tool.disk minor pass "디스크 여유 ${avail} KiB" ""
  fi
}

oort_doctor_check_true_gate() {
  local id="$1" key="$2" value trimmed
  if ! oort_doctor_has "$key"; then
    oort_doctor_record "$id" major pass \
      "$key unset (닫힘). 소문자 true 만 연다." ""
    return
  fi
  value="$(oort_doctor_get "$key")"
  trimmed="$(oort_doctor_trim "$value")"
  if [ "$trimmed" = "true" ]; then
    oort_doctor_record "$id" major pass "$key 게이트 열림 (소문자 true)" ""
  elif [ -z "$trimmed" ]; then
    oort_doctor_record "$id" major pass "$key empty (닫힘)" ""
  else
    oort_doctor_record "$id" major fail \
      "$key 가 소문자 true 가 아니라 조용히 닫힌다" \
      "소문자 true 만 게이트를 연다. True/1/yes 는 조용히 닫힌다. 값을 true 로 고쳐라."
  fi
}

oort_doctor_check_unfurl() {
  local value trimmed
  if ! oort_doctor_has MOMO_UNFURL_ENABLED; then
    oort_doctor_record env.bool.unfurl major pass \
      "MOMO_UNFURL_ENABLED unset (닫힘). 문자 1 만 연다." ""
    return
  fi
  value="$(oort_doctor_get MOMO_UNFURL_ENABLED)"
  trimmed="$(oort_doctor_trim "$value")"
  if [ "$trimmed" = "1" ]; then
    oort_doctor_record env.bool.unfurl major pass \
      "MOMO_UNFURL_ENABLED 게이트 열림 (문자 1)" ""
  elif [ -z "$trimmed" ] || [ "$trimmed" = "0" ]; then
    oort_doctor_record env.bool.unfurl major pass \
      "MOMO_UNFURL_ENABLED 닫힘 (0 또는 empty)" ""
  else
    oort_doctor_record env.bool.unfurl major fail \
      "MOMO_UNFURL_ENABLED 가 문자 1 이 아니라 조용히 닫힌다" \
      "언퍼얼은 문자 1 만 연다 (true/yes/True 는 닫힘). 값을 1 로 고치거나 끄려면 0."
  fi
}

# ADR-0218 §23.4: an entry the server cannot read blocks nothing, so it is a failure here.
oort_doctor_check_stickers_blocked() {
  local bad
  bad="$(oort_doctor_get MOMO_STICKERS_BLOCKED | tr ', \t' '\n\n\n' | grep -v '^$' | \
    grep -Evc '^[a-z0-9-]{2,30}/[1-9][0-9]{0,8}$' || true)"
  if [ "${bad:-0}" -eq 0 ]; then
    oort_doctor_record env.stickers_blocked major pass "MOMO_STICKERS_BLOCKED 항목을 모두 읽을 수 있음" ""
  else
    oort_doctor_record env.stickers_blocked major fail \
      "MOMO_STICKERS_BLOCKED 항목 ${bad}개를 읽을 수 없어 막지 못한다" \
      "세트/번호를 쉼표로 이어 적어라. 보기: cats/3,cats/12"
  fi
}

oort_doctor_check_env() {
  local mode dup key missing="" claim="" value trimmed
  local class verdict lowered local_on=0

  mode="$(oort_doctor_file_mode "$OORT_DOCTOR_ENV")"
  if [ "$mode" -eq 600 ]; then
    oort_doctor_record env.mode major pass "권한 ${mode}" ""
  else
    oort_doctor_record env.mode major fail "권한 ${mode} (0600 아님)" \
      "chmod 600 $OORT_DOCTOR_ENV"
  fi

  dup="$(awk -F= '
    /^[A-Za-z_][A-Za-z0-9_]*=/ {
      if (++seen[$1] == 2) { print $1; exit }
    }
  ' "$OORT_DOCTOR_ENV_RAW")"
  if [ -z "$dup" ]; then
    oort_doctor_record env.duplicate_keys blocker pass "중복 키 없음" ""
  else
    oort_doctor_record env.duplicate_keys blocker fail "중복 키 $dup" \
      "env 파일에서 그 키를 한 줄만 남기라."
  fi

  if awk -F= '
    /^[A-Za-z_][A-Za-z0-9_]*=/ {
      val = substr($0, length($1) + 2)
      if (val ~ /\r/) { print $1; exit }
    }
  ' "$OORT_DOCTOR_ENV_RAW" | grep -q .; then
    key="$(awk -F= '
      /^[A-Za-z_][A-Za-z0-9_]*=/ {
        val = substr($0, length($1) + 2)
        if (val ~ /\r/) { print $1; exit }
      }
    ' "$OORT_DOCTOR_ENV_RAW")"
    oort_doctor_record env.scalars blocker fail "$key 값에 CR 이 있다" \
      "Docker env는 단일행 스칼라다. 그 키를 한 줄로 고쳐라."
  else
    oort_doctor_record env.scalars blocker pass "단일행 스칼라" ""
  fi

  if oort_doctor_has MOMO_BOOTSTRAP_CLAIM && [ "$(oort_doctor_get MOMO_BOOTSTRAP_CLAIM)" = "1" ]; then
    claim=1
  fi
  while IFS= read -r key; do
    [ -n "$key" ] || continue
    # ADR-0166 / #2438: claim key stands in for the password key. Skip the
    # password requirement when MOMO_BOOTSTRAP_CLAIM=1. Both keys together
    # are refused below, not here.
    if [ "$key" = "MOMO_INITIAL_OWNER_PASSWORD" ] && [ "$claim" = "1" ]; then
      continue
    fi
    # #1856: generator writes this on create only and will not backfill an
    # existing env (auto-detect stays). Missing is not a silent-failure key.
    if [ "$key" = "MOMO_LIVEKIT_NODE_IP" ]; then
      continue
    fi
    # ADR-0205 D1 / #3947: absent means only the GitHub 알림 surface is 503, so
    # it is judged (as minor) by env.github_app_master_key, not as a missing key.
    if [ "$key" = "GITHUB_APP_MASTER_KEY" ]; then
      continue
    fi
    # ADR-0146 / ADR-0228 D4 / #6552: generated on new installs and backfilled
    # by `--ensure-managed-keys`; existing env files without it still boot while
    # new-envelope write and signed controls stay off.
    if [ "$key" = "MOMO_INSTANCE_ID" ]; then
      continue
    fi
    # ADR-0228 D4 금1 ②-1 / #6665: generated on new installs and backfilled by
    # `--ensure-managed-keys`; existing env files without it boot fail-closed on
    # model key registration until backfilled.
    if [ "$key" = "MODEL_VAULT_INTERNAL_AUTH_KEY" ]; then
      continue
    fi
    if ! oort_doctor_has "$key"; then
      missing="${missing} ${key}"
    fi
  done <<EOF
$(oort_doctor_generator_keys)
EOF
  missing="$(oort_doctor_trim "$missing")"
  if [ "$claim" = "1" ] && oort_doctor_has MOMO_INITIAL_OWNER_PASSWORD; then
    oort_doctor_record env.required_keys blocker fail \
      "ADR-0166: MOMO_INITIAL_OWNER_PASSWORD 와 MOMO_BOOTSTRAP_CLAIM=1 은 상호 배타" \
      "비밀번호 키를 지우거나 claim 키를 지워 하나만 남겨라."
  elif [ -z "$missing" ]; then
    if [ "$claim" = "1" ]; then
      oort_doctor_record env.required_keys blocker pass \
        "생성기 키 전수 존재 (claim 키가 비밀번호 키 자리)" ""
    else
      oort_doctor_record env.required_keys blocker pass \
        "생성기 키 전수 존재 (scripts/self_host_env.sh 파생)" ""
    fi
  else
    oort_doctor_record env.required_keys blocker fail \
      "생성기 키 누락:${missing}" \
      "scripts/self_host_env.sh 로 생성한 env를 쓰거나 빠진 키를 채워라."
  fi

  if oort_doctor_has MOMO_LIVEKIT_NODE_IP; then
    oort_doctor_record env.livekit_node_ip minor pass \
      "MOMO_LIVEKIT_NODE_IP present" ""
  else
    oort_doctor_record env.livekit_node_ip minor skip \
      "MOMO_LIVEKIT_NODE_IP 없음 — 생성기는 기존 env에 소급 주입하지 않는다 (huddle 자동 감지)" \
      "LAN/원격이면 클라가 닿는 IP 로 넣고 api를 재시작하라."
  fi

  oort_doctor_check_true_gate env.bool.doorbell MOMO_DOORBELL_ENABLED
  oort_doctor_check_true_gate env.bool.hosted_delivery MOMO_HOSTED_DELIVERY_ENABLED
  oort_doctor_check_true_gate env.bool.work_item_handoff MOMO_WORK_ITEM_HANDOFF_NOTIFICATIONS_ENABLED
  oort_doctor_check_true_gate env.bool.work_item_from_run MOMO_WORK_ITEM_FROM_RUN_ENABLED
  oort_doctor_check_true_gate env.bool.sticker_sets MOMO_STICKER_SETS_ENABLED
  oort_doctor_check_unfurl
  oort_doctor_check_stickers_blocked

  if ! oort_doctor_has PLATFORM_ADMIN_EMAILS; then
    oort_doctor_record env.platform_admin_emails blocker fail \
      "PLATFORM_ADMIN_EMAILS 없음 — AI 연결 403" \
      "scripts/self_host_env.sh 를 다시 실행하면 그 줄만 덧붙는다. 그 뒤 api 재시작."
  else
    value="$(oort_doctor_get PLATFORM_ADMIN_EMAILS)"
    trimmed="$(oort_doctor_trim "$value")"
    if [ -z "$trimmed" ]; then
      oort_doctor_record env.platform_admin_emails blocker fail \
        "PLATFORM_ADMIN_EMAILS empty — AI 연결 403" \
        "운영자 이메일을 넣고 api를 재시작하라."
    else
      oort_doctor_record env.platform_admin_emails blocker pass \
        "PLATFORM_ADMIN_EMAILS present (length $(oort_doctor_length_class "$trimmed"))" ""
    fi
  fi

  if ! oort_doctor_has PROVIDER_LINK_MASTER_KEY; then
    local worker_path
    worker_path="$(SELF_HOST_ENV_FILE="$OORT_DOCTOR_ENV" "$OORT_ROOT/scripts/self_host_env.sh" --worker-env-path 2>/dev/null)" || worker_path=""
    if [ -n "$worker_path" ]; then
      oort_doctor_record env.provider_link_master_key minor pass \
        "agent-worker 전용 파일 확인 — 키 품질은 시작할 때 검사" ""
    else
      oort_doctor_record env.provider_link_master_key minor info \
        "agent-worker 전용 파일을 쓸 수 없으면 모델 기능만 닫힌다" \
        "전용 파일의 권한과 원본 보관본을 확인하라. 공용 env에 키를 넣지 않는다."
    fi
  else
    value="$(oort_doctor_get PROVIDER_LINK_MASTER_KEY)"
    class="$(oort_doctor_length_class "$value")"
    verdict="$(oort_doctor_hex_verdict "$value")"
    if [ -z "$value" ]; then
      oort_doctor_record env.provider_link_master_key blocker fail \
        "PROVIDER_LINK_MASTER_KEY empty — AI 연결 503" \
        "전용 파일 원본을 복구하고 agent-worker를 재시작하라."
    else
      oort_doctor_record env.provider_link_master_key blocker pass \
        "PROVIDER_LINK_MASTER_KEY present (${class}, ${verdict})" ""
    fi
  fi

  # ADR-0228 D4 금1 ②-1 · ②-2b / #6665 · #7223 — api 와 agent-worker 가 안쪽 모델 금고 문에서
  # 서로를 확인하는 키. 없거나 비어도 나머지는 뜨지만 모델 키 등록 · 사진 이모티콘은 503 이다.
  if ! oort_doctor_has MODEL_VAULT_INTERNAL_AUTH_KEY ||
    [ -z "$(oort_doctor_get MODEL_VAULT_INTERNAL_AUTH_KEY)" ]; then
    oort_doctor_record env.model_vault_internal_auth_key minor info \
      "MODEL_VAULT_INTERNAL_AUTH_KEY 없음 또는 빈 값 — 모델 키 등록 · 사진 이모티콘 503 (나머지는 정상)" \
      "scripts/oort upgrade (또는 scripts/self_host_env.sh --ensure-managed-keys) 로 키를 넣고 api · agent-worker 를 재시작하라."
  elif oort_doctor_has PROVIDER_LINK_MASTER_KEY &&
    [ "$(oort_doctor_get MODEL_VAULT_INTERNAL_AUTH_KEY)" = "$(oort_doctor_get PROVIDER_LINK_MASTER_KEY)" ]; then
    oort_doctor_record env.model_vault_internal_auth_key blocker fail \
      "MODEL_VAULT_INTERNAL_AUTH_KEY 가 PROVIDER_LINK_MASTER_KEY 를 재사용한다 — 모델 기능 닫힘" \
      "MODEL_VAULT_INTERNAL_AUTH_KEY 줄을 지우고 scripts/self_host_env.sh --ensure-managed-keys 로 새로 만든 뒤 api · agent-worker 를 재시작하라."
  else
    oort_doctor_record env.model_vault_internal_auth_key minor pass \
      "MODEL_VAULT_INTERNAL_AUTH_KEY present ($(oort_doctor_length_class "$(oort_doctor_get MODEL_VAULT_INTERNAL_AUTH_KEY)"))" ""
  fi

  # ADR-0004 증보 4 / #2066 — 웹훅 마스터키 2종.
  #
  # blocker: 서버가 미설정으로는 기동하지 않는다(폴백 삭제). 여기서 fail 로
  #   드러나는 상태는 api 가 부팅에 실패하는 상태와 같다.
  # minor info: 두 키 중 하나라도 JWT_HMAC 과 같으면 D2(a) 이행 창이다 —
  #   정상 경로이므로 판정은 PASS 로 두고 회전만 권고한다.
  # blocker: 두 키가 서로 같고 JWT 와도 다르면 회전이 두 방향을 한 값으로
  #   합친 것이다. 서버도 이 조합은 기동을 거부한다.
  # blocker: PROVIDER_LINK_MASTER_KEY 가 JWT_HMAC 이나 웹훅 키 둘 중 하나를
  #   재사용한 종전 설치는 모델 기능이 닫힌다.
  oort_doctor_check_webhook_master_keys

  # ADR-0205 D1 / #3947 — GitHub 앱 봉인 키 + 공개 HTTPS 주소.
  oort_doctor_check_github_app_master_key

  if ! oort_doctor_has MOMO_DRIVE_ARCHIVE_BACKEND; then
    oort_doctor_record env.drive_archive_backend blocker fail \
      "MOMO_DRIVE_ARCHIVE_BACKEND 없음 — 첨부 503" \
      "셀프호스트 기본은 local. scripts/self_host_env.sh 를 다시 실행하면 덧붙는다."
  else
    value="$(oort_doctor_trim "$(oort_doctor_get MOMO_DRIVE_ARCHIVE_BACKEND)")"
    if [ -z "$value" ]; then
      oort_doctor_record env.drive_archive_backend blocker fail \
        "MOMO_DRIVE_ARCHIVE_BACKEND empty — 첨부 503" \
        "MOMO_DRIVE_ARCHIVE_BACKEND=local 로 채우고 api를 재시작하라."
    elif [ "$value" = "stub" ]; then
      oort_doctor_record env.drive_archive_backend major fail \
        "MOMO_DRIVE_ARCHIVE_BACKEND=stub 는 staging 에서 부팅 거부" \
        "local 로 바꾸라."
    else
      oort_doctor_record env.drive_archive_backend blocker pass \
        "MOMO_DRIVE_ARCHIVE_BACKEND present (non-empty)" ""
    fi
  fi

  if ! oort_doctor_has MOMO_CENTRIFUGO_WS_URL; then
    oort_doctor_record env.centrifugo_ws_url blocker fail \
      "MOMO_CENTRIFUGO_WS_URL 없음 — 실시간 주소 권위 없음" \
      "MOMO_CENTRIFUGO_WS_URL=same-origin 을 넣어라 (ADR-0167)."
  else
    value="$(oort_doctor_trim "$(oort_doctor_get MOMO_CENTRIFUGO_WS_URL)")"
    lowered="$(printf '%s' "$value" | tr '[:upper:]' '[:lower:]')"
    if [ -z "$value" ]; then
      oort_doctor_record env.centrifugo_ws_url blocker fail \
        "MOMO_CENTRIFUGO_WS_URL empty" \
        "MOMO_CENTRIFUGO_WS_URL=same-origin 으로 채워라."
    elif [ "$lowered" = "same-origin" ]; then
      oort_doctor_record env.centrifugo_ws_url major pass \
        "MOMO_CENTRIFUGO_WS_URL=same-origin" ""
    else
      case "$lowered" in
        ws://localhost:* | wss://localhost:* | ws://127.0.0.1:* | wss://127.0.0.1:*)
          oort_doctor_record env.centrifugo_ws_url major fail \
            "MOMO_CENTRIFUGO_WS_URL 이 루프백이라 터널 뒤에서 실시간이 죽는다" \
            "MOMO_CENTRIFUGO_WS_URL=same-origin 으로 고치고 api를 재시작하라."
          ;;
        ws://* | wss://*)
          oort_doctor_record env.centrifugo_ws_url major pass \
            "MOMO_CENTRIFUGO_WS_URL present (ws/wss, non-loopback)" ""
          ;;
        *)
          oort_doctor_record env.centrifugo_ws_url major fail \
            "MOMO_CENTRIFUGO_WS_URL 형식이 same-origin/ws/wss 가 아니다" \
            "MOMO_CENTRIFUGO_WS_URL=same-origin 을 써라."
          ;;
      esac
    fi
  fi

  # SH-6a-e / #2215 — one row. Off = informational pass. On = warn. On +
  # public origin = major (local provider is for local installs).
  local_on=0
  if oort_doctor_has AGENT_PROVIDER_ALLOW_LOCAL_LOOPBACK; then
    value="$(oort_doctor_trim "$(oort_doctor_get AGENT_PROVIDER_ALLOW_LOCAL_LOOPBACK)")"
    lowered="$(printf '%s' "$value" | tr '[:upper:]' '[:lower:]')"
    case "$lowered" in
      1|true|yes|on) local_on=1 ;;
    esac
  fi
  if [ "$local_on" -eq 0 ]; then
    oort_doctor_record env.local_provider minor pass \
      "로컬 provider 꺼짐 (기본 거부)" ""
  elif oort_doctor_has OORT_SITE_ADDRESS \
    && [ -n "$(oort_doctor_trim "$(oort_doctor_get OORT_SITE_ADDRESS)")" ]; then
    oort_doctor_record env.local_provider major fail \
      "공개 오리진에서 로컬 provider 허용은 권장하지 않는다" \
      "AGENT_PROVIDER_ALLOW_LOCAL_LOOPBACK 과 AGENT_PROVIDER_LOCAL_HOSTS 를 지우고 api·agent-worker 를 재시작하라."
  else
    oort_doctor_record env.local_provider major pass \
      "로컬 provider 허용 — 같은 머신의 provider만" \
      "끄려면 두 키를 지우고 api·agent-worker 를 재시작하라."
  fi

  oort_doctor_check_role_passwords
  oort_doctor_check_digest
}

# #2066 — the two webhook master keys, checked as one contract.
#
# Values are compared, never printed: a detail string that carried a master key
# would put it in every doctor transcript and every gate artifact.
#
# Exactly one `env.webhook_master_keys` record leaves this function, whichever
# branch fires — `oort doctor --json` check ids are counted by the harness.
oort_doctor_check_webhook_master_keys() {
  local key value jwt ingress outbound plink missing=""

  for key in WEBHOOK_INGRESS_MASTER_KEY OUTBOUND_WEBHOOK_MASTER_KEY; do
    if ! oort_doctor_has "$key"; then
      missing="${missing} ${key}"
      continue
    fi
    value="$(oort_doctor_get "$key")"
    [ -n "$value" ] || missing="${missing} ${key}"
  done
  missing="$(oort_doctor_trim "$missing")"
  if [ -n "$missing" ]; then
    oort_doctor_record env.webhook_master_keys blocker fail \
      "$missing 없음 — api 기동 거부 (ADR-0004 증보 4: JWT_HMAC 폴백 삭제)" \
      "scripts/oort upgrade (또는 scripts/self_host_env.sh --ensure-managed-keys) 가 지금 쓰이는 값을 그대로 넣는다. 발급된 webhook secret 은 재발급 0."
    return 0
  fi

  ingress="$(oort_doctor_get WEBHOOK_INGRESS_MASTER_KEY)"
  outbound="$(oort_doctor_get OUTBOUND_WEBHOOK_MASTER_KEY)"
  jwt=""
  if oort_doctor_has JWT_HMAC; then
    jwt="$(oort_doctor_get JWT_HMAC)"
  fi

  if [ "$ingress" = "$outbound" ] && [ "$ingress" != "$jwt" ]; then
    oort_doctor_record env.webhook_master_keys blocker fail \
      "웹훅 마스터키 2종이 같은 값이다 — api 기동 거부" \
      "인바운드와 아웃바운드의 폭발 반경을 하나로 합치지 마라. 한쪽을 openssl rand -hex 24 로 새로 회전하고 그 방향의 발급 secret 을 재발급하라."
    return 0
  fi

  # Before upgrade, also diagnose reuse in the legacy shared file.
  plink=""
  if oort_doctor_has PROVIDER_LINK_MASTER_KEY; then
    plink="$(oort_doctor_get PROVIDER_LINK_MASTER_KEY)"
  fi
  if [ -n "$plink" ]; then
    if [ -n "$jwt" ] && [ "$plink" = "$jwt" ]; then
      oort_doctor_record env.webhook_master_keys blocker fail \
        "PROVIDER_LINK_MASTER_KEY 가 JWT_HMAC 을 재사용한다 — 모델 기능 닫힘" \
        "공용 env에 새 마스터를 넣지 않는다. 원본을 보존하고 전용 파일 및 키 분리를 확인하라."
      return 0
    fi
    if [ "$plink" = "$ingress" ] || [ "$plink" = "$outbound" ]; then
      oort_doctor_record env.webhook_master_keys blocker fail \
        "PROVIDER_LINK_MASTER_KEY 가 웹훅 마스터키를 재사용한다 — 모델 기능 닫힘" \
        "공용 env에 새 마스터를 넣지 않는다. 원본을 보존하고 전용 파일 및 키 분리를 확인하라."
      return 0
    fi
  fi

  if [ -n "$jwt" ] && { [ "$ingress" = "$jwt" ] || [ "$outbound" = "$jwt" ]; }; then
    oort_doctor_record env.webhook_master_keys minor info \
      "webhook 마스터키가 JWT 시크릿과 같다 — 회전 권고 (ADR-0004 증보 4 D2(a) 이행 창)" \
      "지금은 정상이다(기동·서명 모두 성립). 회전하면 그 방향의 발급 webhook secret 을 전부 재발급해야 한다 — 절차는 docs/SELF_HOST.md §시크릿 회전."
    return 0
  fi

  oort_doctor_record env.webhook_master_keys blocker pass \
    "웹훅 마스터키 2종 present ($(oort_doctor_length_class "$ingress") / $(oort_doctor_length_class "$outbound")), JWT 와 분리됨" ""
}

# ADR-0205 D1·D2 / #3947 — GITHUB_APP_MASTER_KEY.
#
# Exactly one `env.github_app_master_key` record. The key is optional: absent
# means only the GitHub 알림 surface answers 503, so that is `minor`, not a
# blocker. Reusing another master key is a boot refusal (`SettingsConfig::
# boot_error`), so that arm is a blocker. A present key without a public HTTPS
# origin still cannot receive GitHub deliveries (ADR-0205 D2) — said plainly,
# as info. Values are never printed, only length classes.
oort_doctor_github_public_https_origin() {
  # Same rule as the api (`T3Settings::ready_public_base_url`): MOMO_PUBLIC_BASE_URL must be an
  # absolute https URL with a host. Anything else leaves the manifest flow at 409.
  local url host
  oort_doctor_has MOMO_PUBLIC_BASE_URL || return 1
  url="$(oort_doctor_get MOMO_PUBLIC_BASE_URL)"
  case "$url" in
    https://?*) ;;
    *) return 1 ;;
  esac
  host="${url#https://}"
  host="${host%%/*}"
  [ -n "$host" ]
}

oort_doctor_check_github_app_master_key() {
  local value other other_key public=1
  oort_doctor_github_public_https_origin || public=0

  value=""
  if oort_doctor_has GITHUB_APP_MASTER_KEY; then
    value="$(oort_doctor_get GITHUB_APP_MASTER_KEY)"
  fi
  if [ -z "$value" ]; then
    if [ "$public" -eq 0 ]; then
      oort_doctor_record env.github_app_master_key minor info \
        "GITHUB_APP_MASTER_KEY 없음 — GitHub 알림 표면 503. 공개 주소가 없어 GitHub 알림을 받을 수 없어요" \
        "GitHub 알림이 필요하면 공개 HTTPS 주소를 먼저 붙이고(--public-origin) MOMO_PUBLIC_BASE_URL=https://<호스트> 를 env 에 정한 뒤, scripts/oort upgrade 로 키를 백필하라. 없어도 나머지 기능은 정상이다."
    else
      oort_doctor_record env.github_app_master_key minor info \
        "GITHUB_APP_MASTER_KEY 없음 — GitHub 알림 표면 503 (나머지는 정상)" \
        "GitHub 알림이 필요하면 scripts/oort upgrade (또는 scripts/self_host_env.sh --ensure-managed-keys) 로 키를 넣고 api 를 재시작하라."
    fi
    return 0
  fi

  for other_key in JWT_HMAC WEBHOOK_INGRESS_MASTER_KEY OUTBOUND_WEBHOOK_MASTER_KEY PROVIDER_LINK_MASTER_KEY; do
    oort_doctor_has "$other_key" || continue
    other="$(oort_doctor_get "$other_key")"
    if [ -n "$other" ] && [ "$value" = "$other" ]; then
      oort_doctor_record env.github_app_master_key blocker fail \
        "GITHUB_APP_MASTER_KEY 가 ${other_key} 를 재사용한다" \
        "GitHub 마스터키는 다른 마스터키와 같을 수 없다(한 키 유출이 GitHub 자격증명 유출이 된다). GITHUB_APP_MASTER_KEY 만 openssl rand -hex 24 로 새로 만들고 api 를 재시작하라. 이미 봉인해 둔 GitHub 앱 자격증명은 다시 등록해야 한다."
      return 0
    fi
  done

  if [ "$public" -eq 0 ]; then
    oort_doctor_record env.github_app_master_key minor info \
      "GITHUB_APP_MASTER_KEY present ($(oort_doctor_length_class "$value")) — 공개 주소가 없어 GitHub 알림을 받을 수 없어요" \
      "GitHub 는 공개 HTTPS 웹훅 주소로만 알림을 보낸다. 로컬·NAT 설치는 받을 수 없다. 공개 주소가 있다면 MOMO_PUBLIC_BASE_URL=https://<호스트> 를 env 에 정하고 api 를 재시작하라(docs/SELF_HOST.md §GitHub 알림)."
    return 0
  fi
  oort_doctor_record env.github_app_master_key minor pass \
    "GITHUB_APP_MASTER_KEY present ($(oort_doctor_length_class "$value")), 공개 HTTPS 주소(MOMO_PUBLIC_BASE_URL) 있음" ""
}

oort_doctor_pair_password() {
  # Sets OORT_DOCTOR_PAIR_PROBLEM to a token or empty. Never prints values.
  local role_key="$1" url_key="$2" expect_user="$3"
  local rp up uu
  OORT_DOCTOR_PAIR_PROBLEM=""
  if ! oort_doctor_has "$role_key" || ! oort_doctor_has "$url_key"; then
    OORT_DOCTOR_PAIR_PROBLEM="${role_key}/${url_key} missing"
    return
  fi
  rp="$(oort_doctor_get "$role_key")"
  up="$(oort_doctor_url_password "$(oort_doctor_get "$url_key")")" || up=""
  uu="$(oort_doctor_url_user "$(oort_doctor_get "$url_key")")" || uu=""
  if [ -z "$rp" ]; then
    OORT_DOCTOR_PAIR_PROBLEM="${role_key} empty"
    return
  fi
  if [ "$rp" != "$up" ]; then
    OORT_DOCTOR_PAIR_PROBLEM="${role_key}≠${url_key}"
    return
  fi
  if [ -n "$expect_user" ] && [ "$uu" != "$expect_user" ]; then
    OORT_DOCTOR_PAIR_PROBLEM="${url_key} user"
  fi
}

oort_doctor_check_role_passwords() {
  local problems="" worker url_pw
  local expect_user

  expect_user="$(oort_doctor_get POSTGRES_USER)"
  [ -n "$expect_user" ] || expect_user=momo
  oort_doctor_pair_password POSTGRES_PASSWORD MIGRATE_DATABASE_URL "$expect_user"
  [ -z "$OORT_DOCTOR_PAIR_PROBLEM" ] || problems="${problems} ${OORT_DOCTOR_PAIR_PROBLEM}"

  oort_doctor_pair_password MOMO_APP_POSTGRES_PASSWORD MOMO_APP_DATABASE_URL momo_app
  [ -z "$OORT_DOCTOR_PAIR_PROBLEM" ] || problems="${problems} ${OORT_DOCTOR_PAIR_PROBLEM}"

  oort_doctor_pair_password RELAY_POSTGRES_PASSWORD RELAY_DATABASE_URL momo_relay
  [ -z "$OORT_DOCTOR_PAIR_PROBLEM" ] || problems="${problems} ${OORT_DOCTOR_PAIR_PROBLEM}"

  oort_doctor_pair_password NOTIFIER_POSTGRES_PASSWORD NOTIFIER_DATABASE_URL momo_notifier
  [ -z "$OORT_DOCTOR_PAIR_PROBLEM" ] || problems="${problems} ${OORT_DOCTOR_PAIR_PROBLEM}"

  if ! oort_doctor_has WORKER_POSTGRES_PASSWORD; then
    problems="${problems} WORKER_POSTGRES_PASSWORD missing"
  else
    worker="$(oort_doctor_get WORKER_POSTGRES_PASSWORD)"
    if [ -z "$worker" ]; then
      problems="${problems} WORKER_POSTGRES_PASSWORD empty"
    elif oort_doctor_has WORKER_DATABASE_URL; then
      url_pw="$(oort_doctor_url_password "$(oort_doctor_get WORKER_DATABASE_URL)")" || url_pw=""
      if [ "$worker" != "$url_pw" ]; then
        problems="${problems} WORKER_POSTGRES_PASSWORD≠WORKER_DATABASE_URL"
      fi
    fi
  fi

  problems="$(oort_doctor_trim "$problems")"
  if [ -z "$problems" ]; then
    oort_doctor_record env.role_passwords blocker pass \
      "role 비밀번호 ↔ DATABASE_URL 교차 일치 (값 미출력)" ""
  else
    oort_doctor_record env.role_passwords blocker fail \
      "role 비밀번호와 DATABASE_URL 불일치:${problems}" \
      "시크릿을 다시 만들지 마라. URL 안의 비밀번호를 해당 *_POSTGRES_PASSWORD 와 같게 맞추거나 env를 생성기로 다시 만들라 (볼륨 down -v 필요)."
  fi
}

# Tables named by `GRANT … ON TABLE <name> TO momo_notifier` in the bootstrap
# SQL. One list — doctor extra/DELETE checks and test_notifier_role_grants.sh.
oort_notifier_grant_tables() {
  local sql="${1:-$OORT_ROOT/infra/rust/sql/bootstrap_runtime_roles.sql}"
  awk '
    /GRANT / && / ON TABLE / && / TO momo_notifier/ {
      line = $0
      sub(/.*ON TABLE /, "", line)
      sub(/ TO momo_notifier.*/, "", line)
      gsub(/[[:space:]]/, "", line)
      if (line ~ /^[a-z][a-z0-9_]*$/) print line
    }
  ' "$sql" | LC_ALL=C sort -u
}

# Two lockdowns use dynamic GRANTs outside the literal table list. Match the exact
# verbs for lock_woken_job_facts_in_tx and the approval expiry follow trigger.
oort_doctor_notifier_role_sql() {
  local tables sql_list t
  tables="$(oort_notifier_grant_tables)"
  sql_list=""
  while IFS= read -r t; do
    [ -n "$t" ] || continue
    if [ -n "$sql_list" ]; then
      sql_list="${sql_list},"
    fi
    sql_list="${sql_list}'${t}'"
  done <<EOF
$tables
EOF
  [ -n "$sql_list" ] || sql_list="'outbox'"
  printf '%s' "SELECT CASE \
WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_notifier') THEN 'missing' \
WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'momo_notifier' \
  AND rolcanlogin AND NOT rolsuper AND rolbypassrls \
  AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolreplication) THEN 'unsafe' \
WHEN EXISTS ( \
  SELECT 1 FROM unnest(ARRAY[${sql_list}]::text[]) AS t(rel) \
  WHERE to_regclass('public.' || rel) IS NOT NULL \
    AND has_table_privilege('momo_notifier', 'public.' || rel, 'DELETE') \
) THEN 'delete' \
WHEN EXISTS ( \
  SELECT 1 FROM pg_attribute a \
  WHERE a.attrelid = to_regclass('public.work_tool_profile') AND a.attnum > 0 AND NOT a.attisdropped \
    AND has_column_privilege('momo_notifier', a.attrelid, a.attnum, 'SELECT') \
        IS DISTINCT FROM (a.attname IN ('workspace_id','tool_key','launch_template')) \
) THEN 'tool_profile' \
WHEN EXISTS ( \
  SELECT 1 FROM information_schema.role_table_grants g \
  WHERE g.grantee = 'momo_notifier' AND g.table_schema = 'public' \
    AND g.privilege_type IN ('SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER') \
    AND g.table_name <> ALL (ARRAY[${sql_list}]::text[]) \
    AND (g.table_name, g.privilege_type) NOT IN ( \
      ('hosted_channel_call_policy','SELECT'), ('work_item_follow_signal','INSERT')) \
) THEN 'extra' \
ELSE 'ok' END;"
}

oort_doctor_record_notifier_role() {
  local result="$1" rc="$2"
  if [ "$rc" -ne 0 ] || [ -z "$result" ]; then
    oort_doctor_record roles.momo_notifier blocker fail \
      "momo_notifier 롤을 확인하지 못했다" \
      "runtime-roles (MOMO_RUNTIME_ROLE_PROVISION=1 momo-migrate) 를 돌려라."
    return
  fi
  case "$result" in
    ok)
      oort_doctor_record roles.momo_notifier blocker pass \
        "momo_notifier LOGIN NOSUPERUSER BYPASSRLS" ""
      ;;
    missing)
      oort_doctor_record roles.momo_notifier blocker fail \
        "momo_notifier 롤 없음" \
        "infra/rust/sql/bootstrap_runtime_roles.sql 을 momo-migrate runtime-roles 로 적용하라."
      ;;
    delete)
      oort_doctor_record roles.momo_notifier blocker fail \
        "momo_notifier 에 DELETE 가 있다" \
        "bootstrap_runtime_roles.sql 은 SELECT/INSERT/UPDATE 만 허용한다. DELETE 를 REVOKE 하라."
      ;;
    tool_profile)
      oort_doctor_record roles.momo_notifier blocker fail \
        "momo_notifier의 work_tool_profile 읽기 권한이 맞지 않아요" \
        "bootstrap_runtime_roles.sql에 지정한 세 열만 읽을 수 있게 설정해 주세요."
      ;;
    extra)
      oort_doctor_record roles.momo_notifier blocker fail \
        "momo_notifier 허용목록 밖 테이블 GRANT" \
        "bootstrap_runtime_roles.sql 의 GRANT ON TABLE 목록만 남겨라."
      ;;
    *)
      oort_doctor_record roles.momo_notifier blocker fail \
        "momo_notifier 롤 자세가 안전하지 않다" \
        "LOGIN NOSUPERUSER BYPASSRLS 이어야 한다. runtime-roles 를 다시 돌려라."
      ;;
  esac
}

oort_doctor_check_digest() {
  local mode image latest digest_list verify_cmd env_digest
  latest="$OORT_ROOT/releases/latest.json"
  mode="$(oort_doctor_get MOMO_SELF_HOST_MODE)"
  image="$(oort_doctor_get MOMO_RUST_IMAGE)"

  if [ "$mode" != "published-digest" ]; then
    oort_doctor_record env.digest minor skip \
      "MOMO_SELF_HOST_MODE=${mode:-unset} — digest pin 해당 없음" ""
    oort_doctor_record env.attestation minor skip \
      "local-build/비발행 모드 — attestation 해당 없음" ""
    return
  fi

  env_digest=""
  case "$image" in
    ghcr.io/yeomyeonggeori/oort@sha256:[0-9a-f]*)
      env_digest="${image#*@}"
      ;;
  esac
  if ! printf '%s' "$env_digest" | grep -Eq '^sha256:[0-9a-f]{64}$'; then
    oort_doctor_record env.digest blocker fail \
      "공개 이미지는 ghcr.io/yeomyeonggeori/oort@sha256:<64 lowercase hex> 여야 한다" \
      "releases/latest.json 의 images.app.digest_list 로 pin 하라."
    oort_doctor_record env.attestation major skip "digest 형식 실패 — attestation 생략" ""
    return
  fi

  digest_list=""
  verify_cmd=""
  if [ -f "$latest" ] && command -v jq >/dev/null 2>&1; then
    digest_list="$(jq -r '.images.app.digest_list // empty' "$latest" 2>/dev/null || true)"
    verify_cmd="$(jq -r '.attestation.verify_cmd // empty' "$latest" 2>/dev/null || true)"
  fi

  if [ -n "$digest_list" ] && [ "$env_digest" = "$digest_list" ]; then
    oort_doctor_record env.digest blocker pass \
      "MOMO_RUST_IMAGE digest 형식 ok, releases/latest.json 과 일치" ""
  elif [ -n "$digest_list" ]; then
    oort_doctor_record env.digest major fail \
      "env digest 가 releases/latest.json images.app.digest_list 와 다르다" \
      "최신 pin은 releases/latest.json 이다. 업그레이드 절차로 맞추라 (시크릿 재생성 금지)."
  else
    oort_doctor_record env.digest blocker pass \
      "MOMO_RUST_IMAGE digest 형식 ok (latest.json 대조 생략)" ""
  fi

  if [ -n "$verify_cmd" ]; then
    oort_doctor_record env.attestation minor pass \
      "releases/latest.json attestation.verify_cmd 존재 (미실행)" \
      "운영자가 직접 gh attestation verify 를 실행한다."
  else
    oort_doctor_record env.attestation minor skip \
      "latest.json 에 attestation.verify_cmd 가 없다" ""
  fi
}

oort_doctor_check_ports() {
  local key port stack_up="$1"
  for key in MOMO_WEB_PORT MOMO_RUST_API_PORT CENT_HOST_PORT; do
    local id
    case "$key" in
      MOMO_WEB_PORT) id=port.web ;;
      MOMO_RUST_API_PORT) id=port.api ;;
      CENT_HOST_PORT) id=port.centrifugo ;;
    esac
    if ! oort_doctor_has "$key"; then
      oort_doctor_record "$id" major skip "$key 없음" ""
      continue
    fi
    port="$(oort_doctor_get "$key")"
    if ! printf '%s' "$port" | grep -Eq '^[0-9]+$' || [ "$port" -lt 1 ] || [ "$port" -gt 65535 ]; then
      oort_doctor_record "$id" major fail "$key 가 1..65535 가 아니다" \
        "env 의 $key 를 유효한 포트로 고쳐라."
      continue
    fi
    if oort_doctor_port_busy "$port"; then
      if [ "$stack_up" = "1" ]; then
        oort_doctor_record "$id" minor pass \
          "$key 포트 ${port} in use (스택이 바인딩한 것으로 본다)" ""
      else
        oort_doctor_record "$id" major fail \
          "$key 포트 ${port} 가 이미 사용 중이다" \
          "점유 프로세스를 끄거나 $key 를 비어 있는 포트로 바꾸고 up 하라."
      fi
    else
      oort_doctor_record "$id" minor pass "$key 포트 ${port} 비어 있음" ""
    fi
  done
}

oort_doctor_stack_running() {
  local project="$1" line
  [ -n "$project" ] || return 1
  command -v docker >/dev/null 2>&1 || return 1
  docker info >/dev/null 2>&1 || return 1
  while IFS= read -r line; do
    [ "$line" = "running" ] && return 0
  done <<EOF
$(docker compose -p "$project" ps --format '{{.State}}' 2>/dev/null || true)
EOF
  return 1
}

# Push drain exists only with the ADR-0120 overlay (infra/rust/docker-compose.push.yml
# + keys in push-relay.env.example). Self-host compose does not attach that file.
# "Configured" = overlay env key present, drain enabled, or compose ps lists
# push-relay / notifier. NOTIFIER_DATABASE_URL is a canonical runtime-role URL
# (#2193), not an overlay signal. The messaging service named `relay` is not a
# push relay.
oort_doctor_push_relay_configured() {
  local ps_out="${1:-}" key value trimmed
  if printf '%s\n' "$ps_out" | awk '
    $1 == "push-relay" || $1 == "notifier" { found = 1 }
    END { exit found ? 0 : 1 }
  '; then
    return 0
  fi
  for key in \
    PUSH_RELAY_URL MOMO_PUSH_RELAY_IMAGE MOMO_APNS_KEY_HOST_PATH \
    MOMO_RELAY_SIGNING_KEY_HOST_PATH MOMO_RELAY_SERVERS
  do
    oort_doctor_has "$key" || continue
    value="$(oort_doctor_trim "$(oort_doctor_get "$key")")"
    [ -n "$value" ] || continue
    return 0
  done
  if oort_doctor_has MOMO_PUSH_NOTIFIER_ENABLED; then
    trimmed="$(oort_doctor_trim "$(oort_doctor_get MOMO_PUSH_NOTIFIER_ENABLED)")"
    if [ "$trimmed" = "1" ] || [ "$trimmed" = "true" ]; then
      return 0
    fi
  fi
  return 1
}

# agent_job pending younger than this is info; this age and above is major.
OORT_DOCTOR_AGENT_JOB_STALE_SECS=300

oort_doctor_postgres_line() {
  printf '%s\n' "${1:-}" | awk '$1 == "postgres" { print; exit }'
}

# A pending push_candidate whose available_at is still in the future is not stuck: the notifier handed
# it back on purpose, to wait out a member's phone delay (ADR-0206 D4, at most 300 s) or a retry
# backoff, and the claim does not take it before then. It is reported under the label
# pending_deferred so the classifier can tell it from a pending row that is already due (a notifier
# that is not draining), which keeps its FAIL. Known limit (ADR-0206 D4): a row waiting out a retry
# backoff reads the same way, so a relay outage shows here once the row has failed, not while it
# retries.
oort_doctor_outbox_sql() {
  printf '%s' "SELECT kind::text, CASE WHEN kind::text = 'push_candidate' AND status::text = 'pending' AND available_at > now() THEN 'pending_deferred' ELSE status::text END AS status, count(*)::bigint, COALESCE(EXTRACT(EPOCH FROM (now() - min(COALESCE(lease_acquired_at, created_at))))::bigint, 0) FROM outbox GROUP BY 1, 2 ORDER BY 1, 2;"
}

oort_doctor_int_or_zero() {
  case "$1" in
    '' | *[!0-9]*) printf '0' ;;
    *) printf '%s' "$1" ;;
  esac
}

# stdin: kind<TAB>status<TAB>count[<TAB>max_age_seconds] from GROUP BY kind, status.
# $1 = 1 if push relay is configured, else 0.
# Sets OORT_DOCTOR_OUTBOX_STATUS / SEVERITY / DETAIL / FIX.
oort_doctor_classify_outbox() {
  local relay="${1:-0}"
  local line kind status count age row
  local fail_n=0 info_n=0 push_pending=0 webhook_fail=0 webhook_failed=0
  local fail_bits="" info_bits=""
  local stale_secs="${OORT_DOCTOR_AGENT_JOB_STALE_SECS:-300}"

  OORT_DOCTOR_OUTBOX_STATUS=pass
  OORT_DOCTOR_OUTBOX_SEVERITY=major
  OORT_DOCTOR_OUTBOX_DETAIL="outbox 잔량 없음 (broadcast|done 외 0)"
  OORT_DOCTOR_OUTBOX_FIX=""

  while IFS= read -r line || [ -n "$line" ]; do
    line="$(printf '%s' "$line" | tr -d '\r')"
    [ -n "$line" ] || continue
    kind="$(printf '%s' "$line" | awk -F '\t' '{ print $1 }')"
    status="$(printf '%s' "$line" | awk -F '\t' '{ print $2 }')"
    count="$(oort_doctor_int_or_zero "$(printf '%s' "$line" | awk -F '\t' '{ print $3 }')")"
    age="$(oort_doctor_int_or_zero "$(printf '%s' "$line" | awk -F '\t' '{ print $4 }')")"
    [ -n "$kind" ] || continue
    [ -n "$status" ] || continue
    [ "$status" = "done" ] && continue

    row="${kind}|${status}|${count}"
    if [ "$kind" = "agent_job" ] || [ "$kind" = "push_system" ] || { [ "$kind" = "webhook_delivery" ] && [ "$status" != "failed" ]; }; then
      row="${row} max_age=${age}s"
    fi

    # BEGIN oort-doctor-deferred-push
    if [ "$kind" = "push_candidate" ] && [ "$status" = "pending_deferred" ]; then
      # ADR-0206 D4 (#5353): a candidate the notifier handed back until a later available_at (the
      # phone delay of a person whose desktop is in use) is healthy whether or not a push relay is
      # configured, so it is info, never FAIL, and it is not counted in push_pending (that count
      # names rows that should already have been taken). A pending row that is due stays below.
      info_n=$((info_n + 1))
      if [ -n "$info_bits" ]; then
        info_bits="${info_bits}; ${row}"
      else
        info_bits="$row"
      fi
      continue
    fi
    # END oort-doctor-deferred-push

    if [ "$kind" = "push_candidate" ]; then
      push_pending=$((push_pending + count))
      # BEGIN oort-doctor-unconfigured-push
      if [ "$relay" = "0" ]; then
        info_n=$((info_n + 1))
        if [ -n "$info_bits" ]; then
          info_bits="${info_bits}; ${row}"
        else
          info_bits="$row"
        fi
        continue
      fi
      # END oort-doctor-unconfigured-push
      fail_n=$((fail_n + 1))
      if [ -n "$fail_bits" ]; then
        fail_bits="${fail_bits}; ${row}"
      else
        fail_bits="$row"
      fi
      continue
    fi

    # BEGIN oort-doctor-push-system
    if [ "$kind" = "push_system" ]; then
      # ADR-0206 D15 (#4341): a push that names no message (today the test push), drained by the
      # notifier's second loop. A mix of the two rules around it: with no push relay configured
      # nothing can drain it, so it is info (like push_candidate); with one configured, a row
      # younger than the stale threshold is in flight (info) and an older one is FAIL (like
      # agent_job), because the notifier should have taken it by then. It is not counted in
      # push_pending: that count names push_candidate rows in the no-relay explanation.
      if [ "$relay" = "0" ] || [ "$age" -lt "$stale_secs" ]; then
        info_n=$((info_n + 1))
        if [ -n "$info_bits" ]; then
          info_bits="${info_bits}; ${row}"
        else
          info_bits="$row"
        fi
      else
        fail_n=$((fail_n + 1))
        if [ -n "$fail_bits" ]; then
          fail_bits="${fail_bits}; ${row}"
        else
          fail_bits="$row"
        fi
      fi
      continue
    fi
    # END oort-doctor-push-system

    # BEGIN oort-doctor-webhook-delivery
    if [ "$kind" = "webhook_delivery" ]; then
      # #6691: outbound webhook deliveries are drained by webhook-sender, not relay.
      # Permanently failed rows remain in outbox for postmortem and indicate a broken
      # subscriber rather than a whole-outbox outage, so they are info pointing to
      # webhook-sender logs. Pending/processing rows younger than stale_secs are in
      # flight or retrying (info); older ones mean webhook-sender is not draining (fail).
      if [ "$status" = "failed" ]; then
        webhook_failed=$((webhook_failed + count))
        info_n=$((info_n + 1))
        if [ -n "$info_bits" ]; then
          info_bits="${info_bits}; ${row}"
        else
          info_bits="$row"
        fi
      elif { [ "$status" = "pending" ] || [ "$status" = "processing" ]; } && [ "$age" -lt "$stale_secs" ]; then
        info_n=$((info_n + 1))
        if [ -n "$info_bits" ]; then
          info_bits="${info_bits}; ${row}"
        else
          info_bits="$row"
        fi
      else
        fail_n=$((fail_n + 1))
        webhook_fail=$((webhook_fail + 1))
        if [ -n "$fail_bits" ]; then
          fail_bits="${fail_bits}; ${row}"
        else
          fail_bits="$row"
        fi
      fi
      continue
    fi
    # END oort-doctor-webhook-delivery

    if [ "$kind" = "agent_job" ]; then
      if [ "$age" -lt "$stale_secs" ]; then
        info_n=$((info_n + 1))
        if [ -n "$info_bits" ]; then
          info_bits="${info_bits}; ${row}"
        else
          info_bits="$row"
        fi
      else
        fail_n=$((fail_n + 1))
        if [ -n "$fail_bits" ]; then
          fail_bits="${fail_bits}; ${row}"
        else
          fail_bits="$row"
        fi
      fi
      continue
    fi

    fail_n=$((fail_n + 1))
    if [ -n "$fail_bits" ]; then
      fail_bits="${fail_bits}; ${row}"
    else
      fail_bits="$row"
    fi
  done

  if [ "$fail_n" -gt 0 ]; then
    OORT_DOCTOR_OUTBOX_STATUS=fail
    OORT_DOCTOR_OUTBOX_SEVERITY=major
    if [ "$relay" = "1" ] && [ "$push_pending" -gt 0 ]; then
      OORT_DOCTOR_OUTBOX_DETAIL="outbox 에 done 아닌 행이 있다 (${fail_bits}; push_candidate pending=${push_pending}; push relay configured: docker-compose.push.yml / PUSH_RELAY_URL or compose push-relay/notifier)"
    else
      OORT_DOCTOR_OUTBOX_DETAIL="outbox 에 done 아닌 행이 있다 (${fail_bits}${info_bits:+; info: ${info_bits}})"
    fi
    if [ "$webhook_fail" -gt 0 ] && [ "$webhook_fail" -eq "$fail_n" ]; then
      OORT_DOCTOR_OUTBOX_FIX="webhook_delivery 정체 — webhook-sender 로그: scripts/self_host_env.sh --compose logs webhook-sender"
    elif [ "$webhook_fail" -gt 0 ]; then
      OORT_DOCTOR_OUTBOX_FIX="pending/failed 면 relay·webhook-sender 로그: scripts/self_host_env.sh --compose logs relay webhook-sender"
    else
      OORT_DOCTOR_OUTBOX_FIX="pending/failed 면 relay 로그: scripts/self_host_env.sh --compose logs relay"
    fi
    return
  fi

  if [ "$info_n" -gt 0 ]; then
    OORT_DOCTOR_OUTBOX_STATUS=info
    OORT_DOCTOR_OUTBOX_SEVERITY=minor
    if [ "$push_pending" -gt 0 ] && [ "$relay" = "0" ]; then
      OORT_DOCTOR_OUTBOX_DETAIL="push_candidate pending=${push_pending} info (no push relay configured: compose has no push-relay/notifier; overlay keys PUSH_RELAY_URL/MOMO_PUSH_RELAY_IMAGE/MOMO_APNS_KEY_HOST_PATH unset; infra/rust/docker-compose.push.yml)"
      if [ -n "$info_bits" ]; then
        OORT_DOCTOR_OUTBOX_DETAIL="${OORT_DOCTOR_OUTBOX_DETAIL}; ${info_bits}"
      fi
      if [ "$webhook_failed" -gt 0 ]; then
        OORT_DOCTOR_OUTBOX_DETAIL="${OORT_DOCTOR_OUTBOX_DETAIL} (webhook_delivery failed=${webhook_failed}: 해당 구독 문제 — outbox 전체 장애 아님)"
        OORT_DOCTOR_OUTBOX_FIX="끝내 실패한 전달 줄은 해당 구독의 문제다. 구독 상태와 webhook-sender 로그를 확인하라: scripts/self_host_env.sh --compose logs webhook-sender"
      fi
    elif [ "$webhook_failed" -gt 0 ]; then
      OORT_DOCTOR_OUTBOX_DETAIL="외부 알림 구독 전달 실패 webhook_delivery failed=${webhook_failed} (해당 구독 문제 — outbox 전체 장애 아님; ${info_bits})"
      OORT_DOCTOR_OUTBOX_FIX="끝내 실패한 전달 줄은 해당 구독의 문제다. 구독 상태와 webhook-sender 로그를 확인하라: scripts/self_host_env.sh --compose logs webhook-sender"
    else
      OORT_DOCTOR_OUTBOX_DETAIL="outbox 정보 (${info_bits})"
    fi
    return
  fi
}

# Map a psql exec result onto classify_outbox or an accurate skip.
# $1=relay 0/1  $2=psql rc  $3=postgres state  $4=postgres health  $5=stderr
# stdin = psql stdout (possibly empty).
oort_doctor_apply_outbox_query() {
  local relay="${1:-0}" rc="${2:-1}" state="${3:-}" health="${4:-}" err="${5:-}"
  local tsv
  tsv="$(cat)"
  err="$(printf '%s' "$err" | tr '\t\r\n' '   ')"

  if [ "$rc" = "0" ]; then
    oort_doctor_classify_outbox "$relay" <<EOF
$tsv
EOF
    return
  fi

  OORT_DOCTOR_OUTBOX_STATUS=skip
  OORT_DOCTOR_OUTBOX_SEVERITY=minor
  OORT_DOCTOR_OUTBOX_FIX="스택이 기동 중이면 잠시 후 다시 실행하라 (재시도)."

  if [ "$state" != "running" ] || [ "$health" = "starting" ] || [ "$health" = "unhealthy" ]; then
    OORT_DOCTOR_OUTBOX_DETAIL="postgres 컨테이너가 아직 준비되지 않음(재시도) (state=${state:-unknown} health=${health:-none})"
    return
  fi
  if printf '%s' "$err" | grep -Eqi 'No such file or directory|the database system is starting|connection refused|not running|is not running'; then
    OORT_DOCTOR_OUTBOX_DETAIL="postgres 컨테이너가 아직 준비되지 않음(재시도) (state=${state:-unknown} health=${health:-none})"
    return
  fi
  if printf '%s' "$err" | grep -Fq 'does not exist'; then
    OORT_DOCTOR_OUTBOX_DETAIL="outbox 테이블이 아직 없다 (migrate 대기, 재시도)"
    return
  fi
  if [ -n "$err" ]; then
    OORT_DOCTOR_OUTBOX_DETAIL="outbox 오라클을 실행하지 못했다 (${err})"
  else
    OORT_DOCTOR_OUTBOX_DETAIL="outbox 오라클을 실행하지 못했다 (postgres exec)"
  fi
}

# ADR-0208 D15 — scheduled messages. The tick lives in the api process and stops without a sound, so the
# doctor reads the rows the tick should already have sent. `scheduled_message` is FORCE RLS: only a role that
# skips RLS (the owner / compose superuser, which is the connection stack.outbox already needs) can count
# across tenants. A role that does not skip it would count zero without an error, so the query reports that
# fact and the check answers "unknown" (skip) instead of a false pass.
oort_doctor_scheduler_grace_seconds() {
  local raw
  raw="$(oort_doctor_int_or_zero "$(oort_doctor_trim "$(oort_doctor_get MOMO_SCHEDULER_GRACE_SECONDS)")")"
  [ "$raw" -ne 0 ] || raw=3600
  [ "$raw" -ge 300 ] || raw=300
  [ "$raw" -le 86400 ] || raw=86400
  printf '%s' "$raw"
}

# One row: sees_all<TAB>overdue<TAB>past_grace<TAB>failed_24h. Rows of a deleted workspace do not count (the
# tick closes those as cancelled). $1 = grace seconds (digits only, validated by the caller).
oort_doctor_scheduler_sql() {
  local grace="${1:-3600}"
  printf '%s' "SELECT (r.rolsuper OR r.rolbypassrls)::int, count(*) FILTER (WHERE s.status = 'pending' AND s.send_at < now() - interval '5 minutes' AND w.deleted_at IS NULL), count(*) FILTER (WHERE s.status = 'pending' AND s.send_at < now() - make_interval(secs => ${grace}) AND w.deleted_at IS NULL), count(*) FILTER (WHERE s.status = 'failed' AND s.failure_reason IN ('missed', 'send_error') AND s.updated_at > now() - interval '24 hours' AND w.deleted_at IS NULL) FROM pg_roles r LEFT JOIN scheduled_message s ON true LEFT JOIN workspace w ON w.id = s.workspace_id WHERE r.rolname = current_user GROUP BY r.rolsuper, r.rolbypassrls;"
}

# stdin: the one row above. $1 = grace seconds. Sets OORT_DOCTOR_SCHEDULER_STATUS / SEVERITY / DETAIL / FIX.
oort_doctor_classify_scheduler() {
  local grace="${1:-3600}"
  local line sees overdue past failed
  line="$(cat | tr -d '\r' | awk 'NF { print; exit }')"
  OORT_DOCTOR_SCHEDULER_STATUS=pass
  OORT_DOCTOR_SCHEDULER_SEVERITY=major
  OORT_DOCTOR_SCHEDULER_DETAIL="마감이 5분 넘게 지난 예약 0건, 최근 24시간 missed/send_error 0건"
  OORT_DOCTOR_SCHEDULER_FIX=""
  if [ -z "$line" ]; then
    OORT_DOCTOR_SCHEDULER_STATUS=skip
    OORT_DOCTOR_SCHEDULER_SEVERITY=minor
    OORT_DOCTOR_SCHEDULER_DETAIL="예약 질의가 아무 행도 돌려주지 않았다"
    OORT_DOCTOR_SCHEDULER_FIX="잠시 뒤 다시 실행하라."
    return
  fi
  sees="$(oort_doctor_int_or_zero "$(printf '%s' "$line" | awk -F '\t' '{ print $1 }')")"
  overdue="$(oort_doctor_int_or_zero "$(printf '%s' "$line" | awk -F '\t' '{ print $2 }')")"
  past="$(oort_doctor_int_or_zero "$(printf '%s' "$line" | awk -F '\t' '{ print $3 }')")"
  failed="$(oort_doctor_int_or_zero "$(printf '%s' "$line" | awk -F '\t' '{ print $4 }')")"
  if [ "$sees" != "1" ]; then
    OORT_DOCTOR_SCHEDULER_STATUS=skip
    OORT_DOCTOR_SCHEDULER_SEVERITY=minor
    OORT_DOCTOR_SCHEDULER_DETAIL="연결 역할이 슈퍼유저도 BYPASSRLS도 아니라 예약 개수를 셀 수 없다 (알 수 없음)"
    OORT_DOCTOR_SCHEDULER_FIX="MIGRATE_DATABASE_URL 은 소유자(슈퍼유저) URL 이어야 한다. stack.outbox 와 같은 연결이다."
    return
  fi
  if [ "$past" -gt 0 ]; then
    OORT_DOCTOR_SCHEDULER_STATUS=fail
    OORT_DOCTOR_SCHEDULER_SEVERITY=major
    OORT_DOCTOR_SCHEDULER_DETAIL="유예(${grace}초)를 넘긴 pending 예약 ${past}건 — 틱이 닫지 못하는 행이다 (마감이 5분 넘게 지난 pending ${overdue}건)"
    OORT_DOCTOR_SCHEDULER_FIX="api 로그의 'scheduled messages tick' 줄을 보라: scripts/self_host_env.sh --compose logs api. MOMO_SCHEDULER_ENABLED=0 이면 켜거나 예약을 지워라."
    return
  fi
  if [ "$overdue" -gt 0 ]; then
    OORT_DOCTOR_SCHEDULER_STATUS=fail
    OORT_DOCTOR_SCHEDULER_SEVERITY=major
    OORT_DOCTOR_SCHEDULER_DETAIL="마감이 5분 넘게 지난 pending 예약 ${overdue}건 (정상 백오프 중인 행도 걸린다; 유예 ${grace}초 안)"
    OORT_DOCTOR_SCHEDULER_FIX="api 가 떠 있는지, MOMO_SCHEDULER_ENABLED 가 꺼져 있지 않은지 확인하라: scripts/self_host_env.sh --compose logs api"
    return
  fi
  if [ "$failed" -gt 0 ]; then
    OORT_DOCTOR_SCHEDULER_STATUS=info
    OORT_DOCTOR_SCHEDULER_SEVERITY=minor
    OORT_DOCTOR_SCHEDULER_DETAIL="최근 24시간에 missed/send_error 로 닫힌 예약 ${failed}건 (서버가 쉬었거나 일시 오류가 이어졌다; 작성자가 지금 보내기·다시 예약·삭제를 정한다)"
    return
  fi
}

# Map a psql result onto classify_scheduler or an accurate skip/fail.
# $1=grace  $2=psql rc  $3=stderr  $4=1 when a failed query is a failure (T2), 0 when it is a retryable skip
# stdin = psql stdout.
oort_doctor_apply_scheduler_query() {
  local grace="${1:-3600}" rc="${2:-1}" err="${3:-}" hard="${4:-0}"
  local tsv
  tsv="$(cat)"
  err="$(printf '%s' "$err" | tr '\t\r\n' '   ')"
  if [ "$rc" = "0" ]; then
    oort_doctor_classify_scheduler "$grace" <<EOF
$tsv
EOF
    return
  fi
  OORT_DOCTOR_SCHEDULER_STATUS=skip
  OORT_DOCTOR_SCHEDULER_SEVERITY=minor
  OORT_DOCTOR_SCHEDULER_FIX="스택이 기동 중이면 잠시 후 다시 실행하라 (재시도)."
  if printf '%s' "$err" | grep -Fq 'does not exist'; then
    OORT_DOCTOR_SCHEDULER_DETAIL="scheduled_message 테이블이 아직 없다 (migrate 대기, 재시도)"
    return
  fi
  if [ "$hard" = "1" ]; then
    OORT_DOCTOR_SCHEDULER_STATUS=fail
    OORT_DOCTOR_SCHEDULER_SEVERITY=major
    OORT_DOCTOR_SCHEDULER_DETAIL="MIGRATE_DATABASE_URL 로 예약 질의가 실패했다${err:+ (${err})}"
    OORT_DOCTOR_SCHEDULER_FIX="MIGRATE_DATABASE_URL 과 scheduled_message 테이블 상태를 확인하라."
    return
  fi
  OORT_DOCTOR_SCHEDULER_DETAIL="예약 점검을 실행하지 못했다${err:+ (${err})}"
}

# ADR-0222 증보 K7 (#8071) — work items made from runs. The api works a list of runs; a row that failed five
# times is left alone (it blocks nobody) and only this check says so. The table is FORCE RLS like
# scheduled_message, so the same connection rule applies: a role that cannot skip RLS answers "unknown".
# One row: sees_all<TAB>stopped.
oort_doctor_work_item_follow_sql() {
  printf '%s' "SELECT (r.rolsuper OR r.rolbypassrls)::int, count(s.seq) FROM pg_roles r LEFT JOIN work_item_follow_signal s ON s.attempts >= 5 WHERE r.rolname = current_user GROUP BY r.rolsuper, r.rolbypassrls;"
}

# $1=psql rc  $2=stderr; stdin = psql stdout. Records stack.work_item_follow.
oort_doctor_record_work_item_follow() {
  local rc="${1:-1}" err="${2:-}" line sees stopped
  line="$(cat | tr -d '\r' | awk 'NF { print; exit }')"
  err="$(printf '%s' "$err" | tr '\t\r\n' '   ')"
  if [ "$rc" != "0" ] || [ -z "$line" ]; then
    oort_doctor_record stack.work_item_follow minor skip \
      "업무 따라가기 점검을 실행하지 못했다${err:+ (${err})}" \
      "migrate 가 끝났는지 확인하고 다시 실행하라."
    return
  fi
  sees="$(oort_doctor_int_or_zero "$(printf '%s' "$line" | awk -F '\t' '{ print $1 }')")"
  stopped="$(oort_doctor_int_or_zero "$(printf '%s' "$line" | awk -F '\t' '{ print $2 }')")"
  if [ "$sees" != "1" ]; then
    oort_doctor_record stack.work_item_follow minor skip \
      "연결 역할이 슈퍼유저도 BYPASSRLS도 아니라 멈춘 줄을 셀 수 없다 (알 수 없음)" \
      "MIGRATE_DATABASE_URL 은 소유자(슈퍼유저) URL 이어야 한다."
  elif [ "$stopped" -gt 0 ]; then
    oort_doctor_record stack.work_item_follow minor info \
      "다섯 번 실패해 멈춘 업무 따라가기 줄 ${stopped}건 (다른 줄은 막지 않는다)" \
      "api 로그의 'work item follow failed' 줄에서 sqlstate 를 보라: scripts/self_host_env.sh --compose logs api"
  else
    oort_doctor_record stack.work_item_follow minor pass "멈춘 업무 따라가기 줄 0건" ""
  fi
}

# schema_migrations.version is the migration filename (momo-db::migrate / momo-migrate).
oort_doctor_expected_migration_count() {
  local dir=""
  if [ -n "${OORT_ROOT:-}" ] && [ -d "$OORT_ROOT/server/Migrations" ]; then
    dir="$OORT_ROOT/server/Migrations"
  elif [ -d /opt/momo/migrations ]; then
    dir=/opt/momo/migrations
  else
    if [ -n "${OORT_DOCTOR_CHECKS:-}" ]; then
      oort_doctor_record stack.migrate_files minor info \
        "migrations dir 없음 (server/Migrations 또는 /opt/momo/migrations)" \
        "이미지에 /opt/momo/migrations 가 있는지, 또는 체크아웃에 server/Migrations 가 있는지 확인하라."
    fi
    printf '0'
    return 0
  fi
  find "$dir" -maxdepth 1 -name '[0-9][0-9][0-9]_*.sql' | wc -l | tr -d '[:space:]'
}

# Must observe schema_migrations. A tautology (`SELECT 1`) is a defect.
oort_doctor_migrate_idempotency_sql() {
  local expected
  expected="${1:-}"
  if [ -z "$expected" ]; then
    expected="$(oort_doctor_expected_migration_count)"
  fi
  if ! printf '%s' "$expected" | grep -Eq '^[0-9]+$'; then
    expected=0
  fi
  printf "SELECT CASE WHEN to_regclass('public.schema_migrations') IS NULL THEN 'MISSING_TABLE' WHEN (SELECT count(*) FROM schema_migrations) = %s THEN 'IDEMPOTENCY_OK' ELSE 'INCOMPLETE' END;" "$expected"
}

# Loopback/tauri skip-list shared with public.* (oort_doctor_check_public).
# T2 additionally never selects wss://. Loopback (including 127.0.0.1) is
# never a T2 /healthz origin — a loopback-only env stays fail-closed.
# Fixture mocks that need a reachable origin must use a non-skip-list host
# and rewrite it on the test PATH; production has no mock branch.
oort_doctor_origin_is_loopback_or_tauri() {
  case "$1" in
    http://localhost* | https://localhost* | http://127.0.0.1* | https://127.0.0.1* | \
    tauri://* | http://tauri.localhost* | https://tauri.localhost*)
      return 0
      ;;
  esac
  return 1
}

oort_doctor_t2_http_origin() {
  local origins origin="" tok domain http_fallback="" candidate
  if oort_doctor_has CENTRIFUGO_ALLOWED_ORIGINS; then
    origins="$(oort_doctor_get CENTRIFUGO_ALLOWED_ORIGINS)"
    for tok in $origins; do
      case "$tok" in
        http://* | https://*) ;;
        *) continue ;;
      esac
      oort_doctor_origin_is_loopback_or_tauri "$tok" && continue
      case "$tok" in
        https://*)
          origin="$tok"
          break
          ;;
        http://*)
          [ -n "$http_fallback" ] || http_fallback="$tok"
          ;;
      esac
    done
    [ -n "$origin" ] || origin="$http_fallback"
  fi
  if [ -z "$origin" ]; then
    domain="${RAILWAY_PUBLIC_DOMAIN:-}"
    if [ -z "$domain" ] && oort_doctor_has RAILWAY_PUBLIC_DOMAIN; then
      domain="$(oort_doctor_trim "$(oort_doctor_get RAILWAY_PUBLIC_DOMAIN)")"
    fi
    if [ -n "$domain" ]; then
      candidate="https://${domain}"
      if ! oort_doctor_origin_is_loopback_or_tauri "$candidate"; then
        origin="$candidate"
      fi
    fi
  fi
  printf '%s' "$origin"
}

# ADR-0243 D15 (#4253) — what <base>/join answers with, and why when it is not the page. Two questions,
# because with the switch off the web app answers on an old edge and on a new one alike: a picture that does
# not exist is the api's 404 once the edge hands /join/* over, and the web app's 200 before that. So the
# operator can see the edge is ready before switching the page on. The address asked for holds no code.
# Nothing here is a failure, not even a switch that is on (or misspelt) without its page: the web app takes
# the invite from the same address. `oort upgrade` would answer a failure with how to go back.
oort_doctor_check_join_page() {
  local id="$1" base="$2" body code art switch
  local ready="엣지가 /join 을 api 로 넘긴다"
  if ! command -v curl >/dev/null 2>&1; then
    oort_doctor_record "$id" minor skip "curl 없음 — /join 생략" "curl을 설치하라."
    return
  fi
  body="$(mktemp "${TMPDIR:-/tmp}/oort-doctor-join.XXXXXX")"
  code="$(curl -sS -m 5 -o "$body" -w '%{http_code}' "${base}/join" 2>/dev/null || true)"
  if [ "$code" = "200" ] && grep -Fq '/join/art/' "$body" 2>/dev/null; then
    rm -f "$body"
    oort_doctor_record "$id" minor pass "이 서버의 /join이 초대 페이지로 답해요 (${base}/join)" ""
    return
  fi
  rm -f "$body"
  art="$(curl -sS -m 5 -o /dev/null -w '%{http_code}' "${base}/join/art/oort-doctor" 2>/dev/null || true)"
  switch="$(oort_doctor_trim "$(oort_doctor_get MOMO_JOIN_PAGE_ENABLED)")"
  if [ "$code" != "200" ] || { [ "$art" != "404" ] && [ "$art" != "200" ]; }; then
    oort_doctor_record "$id" minor skip \
      "${base}/join HTTP ${code:-000}, 그림 자리 HTTP ${art:-000} — 초대 페이지를 확인하지 못했다" \
      "healthz 항목을 먼저 보라."
  elif [ "$art" = "200" ]; then
    oort_doctor_record "$id" minor info \
      "/join이 아직 앱 화면으로 답해요 — 엣지가 /join 을 api 로 넘기지 않는다 (${base})" \
      "/join 을 api 로 넘기는 설정으로 엣지를 다시 띄워라 (docs/SELF_HOST.md §The invite page)."
  elif [ "$switch" = "true" ]; then
    oort_doctor_record "$id" minor info \
      "/join이 아직 앱 화면으로 답해요 — ${ready}. MOMO_JOIN_PAGE_ENABLED=true 인데 api 가 페이지를 주지 않는다 (${base})" \
      "api 를 이 env 로 다시 띄워라. 이미지가 초대 페이지 이전 판이면 먼저 upgrade 하라."
  elif [ -n "$switch" ] && [ "$switch" != "false" ]; then
    oort_doctor_record "$id" minor info \
      "/join이 아직 앱 화면으로 답해요 — ${ready}. MOMO_JOIN_PAGE_ENABLED 가 소문자 true 가 아니라 꺼져 있다 (${base})" \
      "값을 true 로 고치고 api 를 다시 띄워라. 끄려면 줄을 지워라."
  else
    oort_doctor_record "$id" minor info \
      "/join이 아직 앱 화면으로 답해요 — ${ready}. 스위치가 꺼져 있다 (${base})" \
      "켜려면 MOMO_JOIN_PAGE_ENABLED=true 로 api 를 다시 띄워라. 꺼진 채로도 초대 링크는 앱 화면에서 열린다."
  fi
}

oort_doctor_check_stack_t2() {
  local origin body hdr code db auth_line
  local outbox outbox_rc outbox_err errf
  local expected sql result applied_health
  local url_present=0 push_relay=0

  oort_doctor_record stack.compose_ps major skip \
    "T2: compose 없음, 플랫폼 서비스 상태는 레시피 CLI 소관" \
    "플랫폼 레시피 CLI/MCP 로 서비스 상태를 확인하라."

  origin="$(oort_doctor_t2_http_origin)"
  if ! command -v curl >/dev/null 2>&1; then
    oort_doctor_record stack.healthz blocker fail "curl 없음 — /healthz 를 확인하지 못했다" "curl을 설치하라."
    oort_doctor_record stack.agent_port major fail "curl 없음 — agent-port 를 확인하지 못했다" "curl을 설치하라."
    oort_doctor_record stack.join_page minor skip "curl 없음 — /join 생략" "curl을 설치하라."
  elif [ -z "$origin" ]; then
    oort_doctor_record stack.healthz blocker fail \
      "T2 공개 오리진 없음 (CENTRIFUGO_ALLOWED_ORIGINS / RAILWAY_PUBLIC_DOMAIN)" \
      "scripts/self_host_env.sh --platform railway 로 공개 Origin 을 설정하라."
    oort_doctor_record stack.agent_port major fail \
      "T2 공개 오리진 없음 — agent-port 생략 금지" \
      "공개 Origin 을 설정하라."
    oort_doctor_record stack.join_page minor skip "T2 공개 오리진 없음 — /join 생략" "공개 Origin 을 설정하라."
  else
    body="$(mktemp "${TMPDIR:-/tmp}/oort-doctor-t2-healthz.XXXXXX")"
    code="$(curl -sS -m 5 -o "$body" -w '%{http_code}' "${origin}/healthz" 2>/dev/null || true)"
    [ -n "$code" ] || code="000"
    db=""
    if grep -Eq '"database"[[:space:]]*:[[:space:]]*"ok"' "$body" 2>/dev/null; then
      db=ok
    fi
    if [ "$code" = "200" ] && [ "$db" = "ok" ]; then
      oort_doctor_record stack.healthz blocker pass \
        "${origin}/healthz 200 database:ok" ""
    else
      oort_doctor_record stack.healthz blocker fail \
        "${origin}/healthz HTTP ${code} (database:ok 필요)" \
        "플랫폼 서비스 /healthz 를 확인하라."
    fi
    applied_health="$(python3 -c 'import json,sys
try:
  doc=json.load(open(sys.argv[1],encoding="utf-8"))
  schema=doc.get("schema") or {}
  print(schema.get("applied",""))
except Exception:
  print("")
' "$body" 2>/dev/null || true)"
    rm -f "$body"

    hdr="$(mktemp "${TMPDIR:-/tmp}/oort-doctor-t2-agentport.XXXXXX")"
    code="$(curl -sS -m 5 -D "$hdr" -o /dev/null -w '%{http_code}' \
      -X POST "${origin}/v1/mcp/agent-port" 2>/dev/null || true)"
    [ -n "$code" ] || code="000"
    auth_line="$(tr -d '\r' <"$hdr" | grep -i '^WWW-Authenticate:' || true)"
    rm -f "$hdr"
    if [ "$code" = "401" ] && printf '%s' "$auth_line" | grep -Fq 'Bearer scope="agent:port:connect"'; then
      oort_doctor_record stack.agent_port major pass \
        "POST /v1/mcp/agent-port 401 + WWW-Authenticate Bearer scope=\"agent:port:connect\"" ""
    else
      oort_doctor_record stack.agent_port major fail \
        "agent-port HTTP ${code} (401 + Bearer scope=\"agent:port:connect\" 필요)" \
        "합류 표면이 없는 이미지일 수 있다. 발행 digest를 확인하라."
    fi
    oort_doctor_check_join_page stack.join_page "$origin"
  fi

  if oort_doctor_has MIGRATE_DATABASE_URL && [ -n "$(oort_doctor_trim "$(oort_doctor_get MIGRATE_DATABASE_URL)")" ]; then
    url_present=1
  fi
  if [ "$url_present" -ne 1 ]; then
    oort_doctor_record stack.outbox major fail \
      "MIGRATE_DATABASE_URL 없음 — outbox SQL-over-URL 실패" \
      "슈퍼유저 URL (MIGRATE_DATABASE_URL) 을 env 에 넣어라. DATABASE_URL 로 질의하지 않는다."
    oort_doctor_record stack.scheduler major fail \
      "MIGRATE_DATABASE_URL 없음 — 예약 질의를 하지 못했다" \
      "슈퍼유저 URL (MIGRATE_DATABASE_URL) 을 env 에 넣어라."
    oort_doctor_record stack.work_item_follow minor fail \
      "MIGRATE_DATABASE_URL 없음 — 멈춘 업무 따라가기 줄을 세지 못했다" \
      "슈퍼유저 URL (MIGRATE_DATABASE_URL) 을 env 에 넣어라."
    oort_doctor_record stack.migrate_idempotency major fail \
      "MIGRATE_DATABASE_URL 없음 — migrate 원장을 읽지 못했다" \
      "슈퍼유저 URL 을 env 에 넣어라."
    oort_doctor_record roles.momo_notifier blocker fail \
      "MIGRATE_DATABASE_URL 없음 — momo_notifier 롤을 확인하지 못했다" \
      "슈퍼유저 URL (MIGRATE_DATABASE_URL) 을 env 에 넣어라."
    return
  fi

  errf="$(mktemp "${TMPDIR:-/tmp}/oort-doctor-t2-outbox.XXXXXX")"
  set +e
  outbox="$(oort_psql_migrate_all "$(oort_doctor_outbox_sql)" 2>"$errf")"
  outbox_rc=$?
  set -e
  outbox_err="$(cat "$errf" 2>/dev/null || true)"
  rm -f "$errf"
  if [ "$outbox_rc" -ne 0 ]; then
    oort_doctor_record stack.outbox major fail \
      "MIGRATE_DATABASE_URL 로 outbox 질의가 실패했다${outbox_err:+ (${outbox_err})}" \
      "MIGRATE_DATABASE_URL 과 outbox 원장 상태를 확인하라."
  else
    push_relay=0
    if oort_doctor_push_relay_configured ""; then
      push_relay=1
    fi
    oort_doctor_classify_outbox "$push_relay" <<EOF
$outbox
EOF
    oort_doctor_record stack.outbox \
      "${OORT_DOCTOR_OUTBOX_SEVERITY:-major}" \
      "$OORT_DOCTOR_OUTBOX_STATUS" \
      "$OORT_DOCTOR_OUTBOX_DETAIL" \
      "$OORT_DOCTOR_OUTBOX_FIX"
  fi

  sched_grace="$(oort_doctor_scheduler_grace_seconds)"
  errf="$(mktemp "${TMPDIR:-/tmp}/oort-doctor-t2-scheduler.XXXXXX")"
  set +e
  sched="$(oort_psql_migrate_all "$(oort_doctor_scheduler_sql "$sched_grace")" 2>"$errf")"
  sched_rc=$?
  set -e
  sched_err="$(cat "$errf" 2>/dev/null || true)"
  rm -f "$errf"
  oort_doctor_apply_scheduler_query "$sched_grace" "$sched_rc" "$sched_err" 1 <<EOF
$sched
EOF
  oort_doctor_record stack.scheduler \
    "${OORT_DOCTOR_SCHEDULER_SEVERITY:-major}" \
    "$OORT_DOCTOR_SCHEDULER_STATUS" \
    "$OORT_DOCTOR_SCHEDULER_DETAIL" \
    "$OORT_DOCTOR_SCHEDULER_FIX"

  errf="$(mktemp "${TMPDIR:-/tmp}/oort-doctor-t2-follow.XXXXXX")"
  set +e
  sched="$(oort_psql_migrate_all "$(oort_doctor_work_item_follow_sql)" 2>"$errf")"
  sched_rc=$?
  set -e
  sched_err="$(cat "$errf" 2>/dev/null || true)"
  rm -f "$errf"
  oort_doctor_record_work_item_follow "$sched_rc" "$sched_err" <<EOF
$sched
EOF

  expected="$(oort_doctor_expected_migration_count)"
  sql="$(oort_doctor_migrate_idempotency_sql "$expected")"
  errf="$(mktemp "${TMPDIR:-/tmp}/oort-doctor-t2-migrate.XXXXXX")"
  set +e
  result="$(oort_psql_migrate "$sql" 2>"$errf")"
  outbox_rc=$?
  set -e
  rm -f "$errf"
  if [ "$outbox_rc" -ne 0 ]; then
    oort_doctor_record stack.migrate_idempotency major fail \
      "schema_migrations 질의 실패" \
      "MIGRATE_DATABASE_URL 로 원장 테이블을 읽을 수 있어야 한다."
  elif [ "$result" = "IDEMPOTENCY_OK" ]; then
    if [ -n "${applied_health:-}" ] && [ "$applied_health" != "$expected" ]; then
      oort_doctor_record stack.migrate_idempotency major fail \
        "/healthz schema.applied=${applied_health} 가 원장 ${expected} 과 다르다" \
        "migrate 원장과 /healthz schema 필드를 확인하라."
    else
      oort_doctor_record stack.migrate_idempotency major pass \
        "schema_migrations count=${expected} IDEMPOTENCY_OK" ""
    fi
  else
    oort_doctor_record stack.migrate_idempotency major fail \
      "schema_migrations 원장 ${result:-empty} (expected count=${expected})" \
      "플랫폼 preDeploy(momo-migrate) 가 모든 NNN_*.sql 을 적용했는지 확인하라."
  fi

  errf="$(mktemp "${TMPDIR:-/tmp}/oort-doctor-t2-notifier-role.XXXXXX")"
  set +e
  result="$(oort_psql_migrate "$(oort_doctor_notifier_role_sql)" 2>"$errf")"
  outbox_rc=$?
  set -e
  rm -f "$errf"
  oort_doctor_record_notifier_role "$result" "$outbox_rc"
}

oort_doctor_check_stack() {
  local project="$1"
  local ps_out svc state health line missing="" unhealthy="" report=""
  local web_port api_port base body hdr code db auth_line
  local pg_user pg_db outbox push_relay pg_line pg_state pg_health
  local outbox_rc outbox_err errf attempt
  local logs result

  ps_out="$(docker compose -p "$project" ps --format '{{.Service}} {{.State}} {{.Health}}' 2>/dev/null || true)"
  if [ -z "$ps_out" ]; then
    oort_doctor_skip_stack "프로젝트 ${project} 의 compose ps 가 비어 있다 (스택 미기동)"
    return
  fi

  for svc in postgres centrifugo api relay webhook-sender agent-worker web; do
    line="$(printf '%s\n' "$ps_out" | awk -v s="$svc" '$1 == s { print; exit }')"
    if [ -z "$line" ]; then
      missing="${missing} ${svc}"
      continue
    fi
    state="$(printf '%s' "$line" | awk '{ print $2 }')"
    health="$(printf '%s' "$line" | awk '{ print $3 }')"
    report="${report} ${svc}=${state}${health:+/$health}"
    if [ "$state" != "running" ]; then
      missing="${missing} ${svc}"
    elif [ -n "$health" ] && [ "$health" != "healthy" ]; then
      unhealthy="${unhealthy} ${svc}:${health}"
    fi
  done
  missing="$(oort_doctor_trim "$missing")"
  unhealthy="$(oort_doctor_trim "$unhealthy")"
  report="$(oort_doctor_trim "$report")"
  if [ -z "$missing" ] && [ -z "$unhealthy" ]; then
    oort_doctor_record stack.compose_ps major pass "$report" ""
  else
    oort_doctor_record stack.compose_ps major fail \
      "서비스 이상 missing=${missing:-none} unhealthy=${unhealthy:-none} (${report})" \
      "scripts/self_host_env.sh --compose ps / logs 로 해당 서비스를 보라."
  fi

  web_port="$(oort_doctor_get MOMO_WEB_PORT)"
  api_port="$(oort_doctor_get MOMO_RUST_API_PORT)"
  if [ -n "$web_port" ]; then
    base="http://127.0.0.1:${web_port}"
  elif [ -n "$api_port" ]; then
    base="http://127.0.0.1:${api_port}"
  else
    oort_doctor_record stack.healthz blocker skip "웹/API 포트 키 없음" ""
    oort_doctor_record stack.agent_port major skip "웹/API 포트 키 없음" ""
    oort_doctor_record stack.join_page minor skip "웹/API 포트 키 없음" ""
    base=""
  fi

  if [ -n "$base" ]; then
    if ! command -v curl >/dev/null 2>&1; then
      oort_doctor_record stack.healthz blocker skip "curl 없음 — /healthz 생략" "curl을 설치하라."
      oort_doctor_record stack.agent_port major skip "curl 없음 — agent-port 생략" "curl을 설치하라."
      oort_doctor_record stack.join_page minor skip "curl 없음 — /join 생략" "curl을 설치하라."
    else
      body="$(mktemp "${TMPDIR:-/tmp}/oort-doctor-healthz.XXXXXX")"
      code="$(curl -sS -m 3 -o "$body" -w '%{http_code}' "${base}/healthz" 2>/dev/null || true)"
      [ -n "$code" ] || code="000"
      db=""
      if grep -Eq '"database"[[:space:]]*:[[:space:]]*"ok"' "$body" 2>/dev/null; then
        db=ok
      fi
      rm -f "$body"
      if [ "$code" = "200" ] && [ "$db" = "ok" ]; then
        oort_doctor_record stack.healthz blocker pass \
          "${base}/healthz 200 database:ok" ""
      else
        oort_doctor_record stack.healthz blocker fail \
          "${base}/healthz HTTP ${code} (database:ok 필요)" \
          "api 로그: scripts/self_host_env.sh --compose logs api"
      fi

      hdr="$(mktemp "${TMPDIR:-/tmp}/oort-doctor-agentport.XXXXXX")"
      code="$(curl -sS -m 3 -D "$hdr" -o /dev/null -w '%{http_code}' \
        -X POST "${base}/v1/mcp/agent-port" 2>/dev/null || true)"
      [ -n "$code" ] || code="000"
      auth_line="$(tr -d '\r' <"$hdr" | grep -i '^WWW-Authenticate:' || true)"
      rm -f "$hdr"
      if [ "$code" = "401" ] && printf '%s' "$auth_line" | grep -Fq 'Bearer scope="agent:port:connect"'; then
        oort_doctor_record stack.agent_port major pass \
          "POST /v1/mcp/agent-port 401 + WWW-Authenticate Bearer scope=\"agent:port:connect\"" ""
      else
        oort_doctor_record stack.agent_port major fail \
          "agent-port HTTP ${code} (401 + Bearer scope=\"agent:port:connect\" 필요)" \
          "합류 표면이 없는 이미지일 수 있다. 발행 digest를 확인하라."
      fi
      oort_doctor_check_join_page stack.join_page "$base"
    fi
  fi

  pg_user="$(oort_doctor_get POSTGRES_USER)"
  pg_db="$(oort_doctor_get POSTGRES_DB)"
  [ -n "$pg_user" ] || pg_user=momo
  [ -n "$pg_db" ] || pg_db=momo
  pg_line="$(oort_doctor_postgres_line "$ps_out")"
  pg_state="$(printf '%s' "$pg_line" | awk '{ print $2 }')"
  pg_health="$(printf '%s' "$pg_line" | awk '{ print $3 }')"
  outbox=""
  outbox_rc=1
  outbox_err=""
  attempt=0
  while [ "$attempt" -lt 3 ]; do
    errf="$(mktemp "${TMPDIR:-/tmp}/oort-doctor-outbox.XXXXXX")"
    set +e
    outbox="$(docker compose -p "$project" exec -T postgres \
      psql -U "$pg_user" -d "$pg_db" -At -F $'\t' \
      -c "$(oort_doctor_outbox_sql)" 2>"$errf")"
    outbox_rc=$?
    set -e
    outbox_err="$(cat "$errf" 2>/dev/null || true)"
    rm -f "$errf"
    if [ "$outbox_rc" -eq 0 ]; then
      break
    fi
    attempt=$((attempt + 1))
    [ "$attempt" -lt 3 ] && sleep 1
  done
  push_relay=0
  if oort_doctor_push_relay_configured "$ps_out"; then
    push_relay=1
  fi
  oort_doctor_apply_outbox_query "$push_relay" "$outbox_rc" "$pg_state" "$pg_health" "$outbox_err" <<EOF
$outbox
EOF
  oort_doctor_record stack.outbox \
    "${OORT_DOCTOR_OUTBOX_SEVERITY:-major}" \
    "$OORT_DOCTOR_OUTBOX_STATUS" \
    "$OORT_DOCTOR_OUTBOX_DETAIL" \
    "$OORT_DOCTOR_OUTBOX_FIX"

  # ADR-0208 D15 — the compose superuser skips RLS, so it can count every tenant's schedules.
  sched_grace="$(oort_doctor_scheduler_grace_seconds)"
  errf="$(mktemp "${TMPDIR:-/tmp}/oort-doctor-scheduler.XXXXXX")"
  set +e
  sched="$(docker compose -p "$project" exec -T postgres \
    psql -U "$pg_user" -d "$pg_db" -At -F $'\t' \
    -c "$(oort_doctor_scheduler_sql "$sched_grace")" 2>"$errf")"
  sched_rc=$?
  set -e
  sched_err="$(cat "$errf" 2>/dev/null || true)"
  rm -f "$errf"
  if [ "$sched_rc" -ne 0 ] && { [ "$pg_state" != "running" ] || [ "$pg_health" = "starting" ] || [ "$pg_health" = "unhealthy" ]; }; then
    sched_err="postgres 컨테이너가 아직 준비되지 않음 (state=${pg_state:-unknown} health=${pg_health:-none})"
  fi
  oort_doctor_apply_scheduler_query "$sched_grace" "$sched_rc" "$sched_err" 0 <<EOF
$sched
EOF
  oort_doctor_record stack.scheduler \
    "${OORT_DOCTOR_SCHEDULER_SEVERITY:-major}" \
    "$OORT_DOCTOR_SCHEDULER_STATUS" \
    "$OORT_DOCTOR_SCHEDULER_DETAIL" \
    "$OORT_DOCTOR_SCHEDULER_FIX"

  errf="$(mktemp "${TMPDIR:-/tmp}/oort-doctor-follow.XXXXXX")"
  set +e
  sched="$(docker compose -p "$project" exec -T postgres \
    psql -U "$pg_user" -d "$pg_db" -At -F $'\t' \
    -c "$(oort_doctor_work_item_follow_sql)" 2>"$errf")"
  sched_rc=$?
  set -e
  sched_err="$(cat "$errf" 2>/dev/null || true)"
  rm -f "$errf"
  oort_doctor_record_work_item_follow "$sched_rc" "$sched_err" <<EOF
$sched
EOF

  logs="$(docker compose -p "$project" logs migrate 2>/dev/null || true)"
  if [ -z "$logs" ]; then
    oort_doctor_record stack.migrate_idempotency major skip \
      "migrate 로그 없음" \
      "스택을 up 한 뒤 다시 실행하라."
  elif printf '%s' "$logs" | grep -Fq 'IDEMPOTENCY_OK'; then
    oort_doctor_record stack.migrate_idempotency major pass \
      "migrate 로그에 IDEMPOTENCY_OK" ""
  else
    oort_doctor_record stack.migrate_idempotency major fail \
      "migrate 로그에 IDEMPOTENCY_OK 없음" \
      "scripts/self_host_env.sh --compose logs migrate 를 보라."
  fi

  errf="$(mktemp "${TMPDIR:-/tmp}/oort-doctor-notifier-role.XXXXXX")"
  set +e
  result="$(docker compose -p "$project" exec -T postgres \
    psql -U "$pg_user" -d "$pg_db" -At --no-psqlrc -v ON_ERROR_STOP=1 \
    -c "$(oort_doctor_notifier_role_sql)" 2>"$errf")"
  outbox_rc=$?
  set -e
  rm -f "$errf"
  result="$(printf '%s' "$result" | tr -d '\r' | awk 'NF { print; exit }')"
  oort_doctor_record_notifier_role "$result" "$outbox_rc"
}

oort_doctor_check_public() {
  local origins origin tok ws_url ws_key code body
  if [ -n "${RAILWAY_ENVIRONMENT:-}${RAILWAY_PUBLIC_DOMAIN:-}" ] && ! oort_doctor_has CENTRIFUGO_ALLOWED_ORIGINS; then oort_doctor_record public.healthz major fail "Railway 형상인데 CENTRIFUGO_ALLOWED_ORIGINS 없음 (skip 금지)" "scripts/self_host_env.sh --railway"; oort_doctor_record public.join_page minor skip "Railway 형상인데 공개 Origin 없음" ""; oort_doctor_record public.websocket major fail "Railway 형상인데 공개 Origin 없음" ""; return; fi
  if ! oort_doctor_has CENTRIFUGO_ALLOWED_ORIGINS; then
    oort_doctor_skip_public "--public-origin 흔적 없음 (CENTRIFUGO_ALLOWED_ORIGINS 없음)"
    return
  fi
  origins="$(oort_doctor_get CENTRIFUGO_ALLOWED_ORIGINS)"
  origin=""
  for tok in $origins; do
    oort_doctor_origin_is_loopback_or_tauri "$tok" && continue
    case "$tok" in
      http://* | https://*)
        origin="$tok"
        break
        ;;
    esac
  done
  if [ -z "$origin" ]; then
    oort_doctor_skip_public "--public-origin 흔적 없음 (루프백/tauri Origin 만)"
    return
  fi
  if ! command -v curl >/dev/null 2>&1; then
    oort_doctor_skip_public "curl 없음 — 공개 오리진 검사 생략"
    return
  fi
  # #2205: a bare 200 is not the api. A Caddy site that does not match the Host
  # (OORT_SITE_ADDRESS ≠ the public domain; Railway's own healthcheck Host)
  # answers an EMPTY 200, so the body must be the api's /healthz JSON.
  body="$(mktemp "${TMPDIR:-/tmp}/oort-doctor-public-healthz.XXXXXX")"
  code="$(curl -sS -m 5 -o "$body" -w '%{http_code}' "${origin}/healthz" 2>/dev/null || true)"
  [ -n "$code" ] || code="000"
  if [ "$code" = "200" ] && grep -Eq '"service"[[:space:]]*:[[:space:]]*"momo-server"' "$body" 2>/dev/null; then
    oort_doctor_record public.healthz major pass "공개 ${origin}/healthz 200 (momo-server)" ""
  elif [ "$code" = "200" ]; then
    oort_doctor_record public.healthz major fail \
      "공개 Origin /healthz 200 이지만 api 응답이 아니다 (momo-server JSON 없음 — Caddy 사이트 불일치의 빈 200)" \
      "OORT_SITE_ADDRESS 가 공개 도메인과 같은지, /healthz 가 api 로 가는지 확인하라."
  else
    oort_doctor_record public.healthz major fail \
      "공개 Origin /healthz HTTP ${code}" \
      "터널/Caddy 와 CENTRIFUGO_ALLOWED_ORIGINS 를 확인하라."
  fi
  rm -f "$body"
  # The public edge is not the loopback one: a stack behind caddy.override.yml runs both, each on its own file.
  oort_doctor_check_join_page public.join_page "$origin"
  # #2205: the upgrade a browser, the desktop app and the phone actually make.
  #   * Origin is sent. Centrifugo lets an upgrade WITHOUT Origin through even
  #     when allowed_origins is empty (measured: 101), and answers 403 to every
  #     real client — without the header this check could not fail.
  #   * http(s):// + Upgrade headers, not ws(s)://. curl builds without
  #     WebSocket support (macOS curl 8.7, the image's Debian curl 7.88) answer
  #     `Protocol "wss" not supported` = 000 before any request is made.
  #   * --http1.1: HTTP/2 has no Connection: Upgrade, and a TLS edge would
  #     otherwise negotiate h2.
  # After a real 101 curl keeps reading until -m expires (exit 28); the status
  # line was already recorded in %{http_code}, so the `|| true` keeps it. -m 2
  # bounds that wait; a handshake to a remote TLS edge fits well inside it.
  ws_url="${origin}/connection/websocket"
  ws_key="$(openssl rand -base64 16 | tr -d '\n')"
  code="$(curl -sS --http1.1 -m 2 -o /dev/null -w '%{http_code}' \
    -H 'Connection: Upgrade' \
    -H 'Upgrade: websocket' \
    -H 'Sec-WebSocket-Version: 13' \
    -H "Sec-WebSocket-Key: ${ws_key}" \
    -H "Origin: ${origin}" \
    "$ws_url" 2>/dev/null || true)"
  [ -n "$code" ] || code="000"
  if [ "$code" = "101" ]; then
    oort_doctor_record public.websocket major pass "공개 WS upgrade 101 (Origin ${origin})" ""
  elif [ "$code" = "403" ]; then
    oort_doctor_record public.websocket major fail \
      "공개 WS upgrade 403 — Centrifugo 가 Origin ${origin} 을 거절했다" \
      "Centrifugo 허용목록(v6 이름 CENTRIFUGO_CLIENT_ALLOWED_ORIGINS)에 공개 Origin 이 있는지 확인하라."
  else
    oort_doctor_record public.websocket major fail \
      "공개 WS upgrade HTTP ${code} (101 필요, Origin ${origin})" \
      "Centrifugo Origin 허용목록과 터널 WSS 를 확인하라."
  fi
}

oort_doctor_emit_human() {
  local id sev status detail fix
  printf '%s\n' "oort doctor"
  printf 'env: %s\n\n' "${OORT_DOCTOR_ENV:-"(none)"}"
  printf '%-6s %-8s %-32s %s\n' "STATUS" "SEV" "ID" "DETAIL"
  while IFS= read -r line || [ -n "$line" ]; do
    [ -n "$line" ] || continue
    id="${line%%	*}"
    rest="${line#*	}"
    sev="${rest%%	*}"
    rest="${rest#*	}"
    status="${rest%%	*}"
    rest="${rest#*	}"
    detail="${rest%%	*}"
    fix="${rest#*	}"
    printf '%-6s %-8s %-32s %s\n' "$status" "$sev" "$id" "$detail"
    if [ "$status" = "fail" ] && [ -n "$fix" ]; then
      printf '       fix: %s\n' "$fix"
    fi
    if [ "$status" = "skip" ] && [ -n "$fix" ]; then
      printf '       next: %s\n' "$fix"
    fi
    if [ "$status" = "info" ] && [ -n "$fix" ]; then
      printf '       note: %s\n' "$fix"
    fi
  done <"$OORT_DOCTOR_CHECKS"
}

oort_doctor_summarize() {
  OORT_DOCTOR_PASS="$(awk -F '\t' '$3 == "pass" { n += 1 } END { print n + 0 }' "$OORT_DOCTOR_CHECKS")"
  OORT_DOCTOR_FAIL="$(awk -F '\t' '$3 == "fail" { n += 1 } END { print n + 0 }' "$OORT_DOCTOR_CHECKS")"
  OORT_DOCTOR_SKIP="$(awk -F '\t' '$3 == "skip" { n += 1 } END { print n + 0 }' "$OORT_DOCTOR_CHECKS")"
  OORT_DOCTOR_INFO="$(awk -F '\t' '$3 == "info" { n += 1 } END { print n + 0 }' "$OORT_DOCTOR_CHECKS")"
  OORT_DOCTOR_BLOCKER_FAIL="$(awk -F '\t' '$2 == "blocker" && $3 == "fail" { n += 1 } END { print n + 0 }' "$OORT_DOCTOR_CHECKS")"
  OORT_DOCTOR_MAJOR_FAIL="$(awk -F '\t' '$2 == "major" && $3 == "fail" { n += 1 } END { print n + 0 }' "$OORT_DOCTOR_CHECKS")"
  if [ "$OORT_DOCTOR_BLOCKER_FAIL" -gt 0 ] || [ "$OORT_DOCTOR_MAJOR_FAIL" -gt 0 ]; then
    OORT_DOCTOR_VERDICT=FAIL
  else
    OORT_DOCTOR_VERDICT=PASS
  fi
}

oort_doctor_emit_json() {
  python3 - "$OORT_DOCTOR_CHECKS" <<'PY'
import json
import sys

path = sys.argv[1]
checks = []
pass_n = fail_n = skip_n = info_n = 0
blocker_fail = major_fail = False
with open(path, encoding="utf-8") as fh:
    for raw in fh:
        line = raw.rstrip("\n")
        if not line:
            continue
        parts = line.split("\t", 4)
        while len(parts) < 5:
            parts.append("")
        cid, sev, status, detail, fix = parts
        checks.append(
            {
                "id": cid,
                "severity": sev,
                "status": status,
                "detail": detail,
                "fix": fix,
            }
        )
        if status == "pass":
            pass_n += 1
        elif status == "fail":
            fail_n += 1
            if sev == "blocker":
                blocker_fail = True
            elif sev == "major":
                major_fail = True
        elif status == "skip":
            skip_n += 1
        elif status == "info":
            info_n += 1
verdict = "FAIL" if (blocker_fail or major_fail) else "PASS"
json.dump(
    {
        "summary": {
            "pass": pass_n,
            "fail": fail_n,
            "skip": skip_n,
            "info": info_n,
            "verdict": verdict,
        },
        "checks": checks,
    },
    sys.stdout,
    ensure_ascii=False,
    indent=2,
)
sys.stdout.write("\n")
PY
}

oort_doctor_exit_code() {
  if [ "$OORT_DOCTOR_BLOCKER_FAIL" -gt 0 ]; then
    printf '2'
  elif [ "$OORT_DOCTOR_MAJOR_FAIL" -gt 0 ]; then
    if [ "$OORT_DOCTOR_STRICT" = "1" ]; then
      printf '2'
    else
      printf '1'
    fi
  else
    printf '0'
  fi
}

oort_doctor() {
  local env_given=0 json=0 project stack_up code
  OORT_DOCTOR_STRICT=0
  OORT_DOCTOR_ENV=""

  : "${OORT_ROOT:?oort doctor: OORT_ROOT unset}"
  if [ "${OORT_COMMON_SOURCED:-}" != "1" ]; then
    # shellcheck source=oort_common.sh
    # shellcheck disable=SC1091
    . "$OORT_ROOT/scripts/lib/oort_common.sh"
  fi

  while [ "$#" -gt 0 ]; do
    case "$1" in
      --env)
        [ "$#" -ge 2 ] || { oort_doctor_usage >&2; return 2; }
        OORT_DOCTOR_ENV="$2"
        env_given=1
        shift 2
        ;;
      --env=*)
        OORT_DOCTOR_ENV="${1#--env=}"
        env_given=1
        shift
        ;;
      --json)
        json=1
        shift
        ;;
      --strict)
        OORT_DOCTOR_STRICT=1
        shift
        ;;
      --tier)
        [ "$#" -ge 2 ] || { oort_doctor_usage >&2; return 2; }
        oort_set_tier_override "$2"
        shift 2
        ;;
      --tier=*)
        oort_set_tier_override "${1#--tier=}"
        shift
        ;;
      -h | --help)
        oort_doctor_usage
        return 0
        ;;
      *)
        printf 'oort doctor: 알 수 없는 인자: %s\n' "$1" >&2
        oort_doctor_usage >&2
        return 2
        ;;
    esac
  done

  : "${OORT_ROOT:?oort doctor: OORT_ROOT unset}"

  if [ -z "$OORT_DOCTOR_ENV" ]; then
    OORT_DOCTOR_ENV="$OORT_ROOT/infra/rust/local.secrets.env"
  fi

  OORT_DOCTOR_CHECKS="$(mktemp "${TMPDIR:-/tmp}/oort-doctor-checks.XXXXXX")"
  OORT_DOCTOR_ENV_NORM="$(mktemp "${TMPDIR:-/tmp}/oort-doctor-env.XXXXXX")"
  OORT_DOCTOR_ENV_RAW=""
  chmod 600 "$OORT_DOCTOR_CHECKS" "$OORT_DOCTOR_ENV_NORM" 2>/dev/null || true

  oort_doctor_check_tools

  if [ ! -f "$OORT_DOCTOR_ENV" ]; then
    if [ "$env_given" -eq 1 ]; then
      oort_doctor_record env.exists blocker fail "env 파일 없음" \
        "경로를 확인하거나 scripts/self_host_env.sh 로 생성하라."
      oort_doctor_skip_env_rest "env 파일 없음"
    else
      oort_doctor_record env.exists major skip \
        "기본 env 없음 (설치 전 preflight)" \
        "scripts/self_host_env.sh --local-build 또는 --published-image 로 생성하라."
      oort_doctor_skip_env_rest "설치 전 preflight — env 없음"
    fi
    oort_tier >/dev/null
  else
    oort_doctor_record env.exists blocker pass "env 파일 존재" ""
    OORT_DOCTOR_ENV_RAW="$OORT_DOCTOR_ENV"
    oort_doctor_load_env "$OORT_DOCTOR_ENV"
    oort_tier >/dev/null
    oort_doctor_check_env

    project=""
    stack_up=0
    if oort_doctor_has COMPOSE_PROJECT_NAME; then
      project="$(oort_doctor_get COMPOSE_PROJECT_NAME)"
    else
      project="momo-rust"
    fi
    if oort_doctor_stack_running "$project"; then
      stack_up=1
    fi
    oort_doctor_check_ports "$stack_up"
    if [ "$(oort_tier)" = "t2" ]; then
      oort_doctor_check_stack_t2
    elif [ "$stack_up" -eq 1 ]; then
      oort_doctor_check_stack "$project"
    else
      oort_doctor_skip_stack \
        "프로젝트 ${project} 에 실행 중인 컨테이너가 없다 (스택 미기동)"
    fi
    oort_doctor_check_public
  fi

  oort_doctor_summarize

  if [ "$json" -eq 1 ]; then
    oort_doctor_emit_json
  else
    oort_doctor_emit_human
    printf '\nsummary: pass=%s fail=%s skip=%s info=%s verdict=%s\n' \
      "$OORT_DOCTOR_PASS" "$OORT_DOCTOR_FAIL" "$OORT_DOCTOR_SKIP" \
      "${OORT_DOCTOR_INFO:-0}" "$OORT_DOCTOR_VERDICT"
  fi

  code="$(oort_doctor_exit_code)"
  rm -f "$OORT_DOCTOR_CHECKS" "$OORT_DOCTOR_ENV_NORM"
  return "$code"
}
