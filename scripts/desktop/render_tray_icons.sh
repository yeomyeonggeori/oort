#!/usr/bin/env bash
# oort 메뉴 막대 아이콘(macOS PNG 여덟 장)을 코메토 얼굴 원본에서 다시 만든다(#5193, #5358, #8158).
#   scripts/desktop/render_tray_icons.sh          # 다시 만들기
#   scripts/desktop/render_tray_icons.sh --check  # 커밋된 PNG가 원본에서 나온 것과 같은지만 본다
# 쓰는 도구: rsvg-convert(brew librsvg 2.63.2로 만든 값). 새 의존성 없음.
#
# 원본은 24 격자의 코메토 얼굴이다. 얼굴과 후드 끝 방울은 늘 한 색이다.
# 알림이 있으면 오른쪽 아래에 지름 6pt의 점을 찍고 둘레를 비운다. 얼굴 자리와 크기는 그대로다.
#   oort-tray                  알림 없음. AppKit이 막대에 맞춰 칠하는 검정 + 알파 템플릿
#   oort-tray-unread           막대 밝기를 모를 때. 점까지 한 색인 템플릿
#   oort-tray-unread-on-light  밝은 막대용 어두운 얼굴과 빨간 점
#   oort-tray-unread-on-dark   어두운 막대용 흰 얼굴과 빨간 점
# @1x 18x18 · @2x 36x36, RGBA 8비트. tray.rs는 @2x 네 장을 내장하고 tray-icon은 높이를 18pt로 고정한다.
set -euo pipefail
cd "$(dirname "$0")/../.."
SRC=docs/brand/cometto/app-icon/menubar.svg
OUT=clients/desktop/src-tauri/icons/tray
DOT_X=20
DOT_Y=20
DOT_RADIUS=4
CUTOUT_RADIUS=5.2
DOT_LIGHT='#ff3b30'
DOT_DARK='#ff453a'
INK='#17161a'
WHITE='#ffffff'
NAMES="oort-tray oort-tray@2x oort-tray-unread oort-tray-unread@2x oort-tray-unread-on-light oort-tray-unread-on-light@2x oort-tray-unread-on-dark oort-tray-unread-on-dark@2x"
command -v rsvg-convert >/dev/null || { echo "rsvg-convert 가 필요해요(brew install librsvg)" >&2; exit 1; }
[ -f "$SRC" ] || { echo "원본이 없어요: $SRC" >&2; exit 1; }
# 색을 바꾸고 마스크를 끼울 원본 구조가 달라지면 렌더링 전에 멈춘다.
for part in 'viewBox="0 0 24 24"' '</defs>' "<g fill=\"$INK\"" "<circle id=\"ball\".*fill=\"$INK\"" '</svg>'; do
  [ "$(grep -c "$part" "$SRC")" = 1 ] || { echo "원본 모양이 달라요: $part" >&2; exit 1; }
done

# 임시 폴더는 이 스크립트가 만든 것이고 안에는 PNG·SVG 몇 장뿐이다: 파일만 지우고 빈 폴더를 걷는다(재귀 삭제 없음).
WORK=$(mktemp -d); trap 'rm -f "$WORK"/*.svg "$WORK"/*.png; rmdir "$WORK"' EXIT
sed -e "s/$INK/#000000/g" "$SRC" > "$WORK/plain.svg"

# 기존 후드 마스크를 보존하고 얼굴 전체를 한 번 더 감싸 점과 얼굴 사이를 비운다.
unread() { # <얼굴 색> <점 색>
  local center="cx=\"$DOT_X\" cy=\"$DOT_Y\""
  local mask='<mask id="dotgap" maskUnits="userSpaceOnUse" x="0" y="0" width="24" height="24">'
  mask+='<rect width="24" height="24" fill="#fff"/>'
  mask+="<circle $center r=\"$CUTOUT_RADIUS\" fill=\"#000\"/></mask>"
  local dot="<circle $center r=\"$DOT_RADIUS\" fill=\"$2\"/>"
  sed -e "s/$INK/$1/g" \
      -e "s|</defs>|$mask</defs><g mask=\"url(#dotgap)\">|" \
      -e "s|</svg>|</g>$dot</svg>|" "$SRC"
}
unread '#000000' '#000000' > "$WORK/unread.svg"
unread "$INK" "$DOT_LIGHT" > "$WORK/on-light.svg"
unread "$WHITE" "$DOT_DARK" > "$WORK/on-dark.svg"

render() { # <이름> <svg>
  rsvg-convert -w 18 -h 18 "$2" -o "$WORK/$1.png"
  rsvg-convert -w 36 -h 36 "$2" -o "$WORK/$1@2x.png"
}
render oort-tray "$WORK/plain.svg"
render oort-tray-unread "$WORK/unread.svg"
render oort-tray-unread-on-light "$WORK/on-light.svg"
render oort-tray-unread-on-dark "$WORK/on-dark.svg"

# Rust 쪽 디코더가 읽는 모양(RGBA 8비트)과 크기를 확인한다.
for f in oort-tray oort-tray-unread oort-tray-unread-on-light oort-tray-unread-on-dark; do
  file "$WORK/$f.png" | grep -q '18 x 18, 8-bit/color RGBA' || { echo "$f.png 모양이 달라요" >&2; exit 1; }
  file "$WORK/$f@2x.png" | grep -q '36 x 36, 8-bit/color RGBA' || { echo "$f@2x.png 모양이 달라요" >&2; exit 1; }
done

if [ "${1:-}" = "--check" ]; then
  for f in $NAMES; do
    cmp -s "$WORK/$f.png" "$OUT/$f.png" || { echo "$OUT/$f.png 가 원본에서 나온 것과 달라요 — 다시 만들어 주세요" >&2; exit 1; }
  done
  echo "ok"; exit 0
fi
mkdir -p "$OUT"
for f in $NAMES; do
  cp "$WORK/$f.png" "$OUT/$f.png"
done
echo "wrote $OUT (dot light=$DOT_LIGHT dark=$DOT_DARK)"
