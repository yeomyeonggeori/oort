#!/usr/bin/env bash
# PR 검사에서 크로미엄이 쓰는 글꼴 · 라이브러리의 설치 파일만 미리 받는다. 설치는 바로 다음 단계의 `playwright install --with-deps chromium` 이 그대로 한다.
#
# 실행기의 기본 저장소가 22MB를 14분에 준 날, 시험을 하나도 돌리지 못하고 잡이 시간 제한에 끊겼다(#8031). apt 는 멈춘 연결은 버리지만 느린 연결은
# 끝까지 기다린다. 그래서 받는 시간에 제한을 두고, 넘으면 다른 저장소에서 이어 받는다. 여기서 못 받아도 실패로 보지 않는다: 다음 단계가 지금처럼 받는다.
set -uo pipefail

MIRRORS="${APT_MIRRORS_FILE:-/etc/apt/apt-mirrors.txt}"

packages="$(npx playwright install-deps --dry-run chromium 2>&1 | sed -nE 's/^  ([a-z0-9][a-z0-9.+-]*)$/\1/p' | tr '\n' ' ')"
if [ -z "${packages// /}" ]; then
  echo "미리 받을 것이 없어요."
  exit 0
fi

fetch() { # <초>
  # shellcheck disable=SC2086
  sudo timeout -k 10 "$1" apt-get install -y -qq --download-only --no-install-recommends $packages
}

fetch "${PREFETCH_SECONDS:-60}" && exit 0
echo "::notice::기본 저장소가 느리거나 답하지 않아 다른 저장소에서 이어 받아요."
if grep -Ev 'azure\.archive|^[[:space:]]*(#|$)' "$MIRRORS" >/dev/null 2>&1; then
  sudo sed -i.bak '/azure\.archive/d' "$MIRRORS"
fi
sudo timeout -k 10 60 apt-get update -qq
fetch "${PREFETCH_RETRY_SECONDS:-150}" || echo "::warning::미리 받지 못했어요. 다음 단계가 받아요."
exit 0
