#!/usr/bin/env bash
# oort 앱 아이콘을 한 원본에서 생성·검증한다: 데스크탑(macOS·Windows) · 폰(iOS) · 웹(즐겨찾기·홈 화면·PWA) (#8158).
#   scripts/desktop/render_app_icons.sh          # 전부 다시 만들기
#   scripts/desktop/render_app_icons.sh --check  # 커밋된 파일이 원본에서 나온 것과 같은지만 본다
# 쓰는 도구: rsvg-convert(brew librsvg), python3(표준 라이브러리), 선택적으로 iconutil(macOS). 새 의존성 없음.
#
# 원본: docs/brand/cometto/app-icon/cometto.png — owner가 고른 코메토 얼굴(1024, 투명 배경). sha256을 아래에 고정한다.
# 밤하늘 바탕과 별은 그림이 아니라 이 스크립트의 값이다(SKY · STARS).
# 원본(고를 수 있는 아이콘): docs/brand/cometto/app-icon/choices/*.png — 밤하늘 말고 넷(1024, 가장자리까지 채운 그림).
# 「어두운 바탕」은 그림을 따로 두지 않는다: 같은 얼굴을 단색(INK) 위에 놓는다.
#
# 크기마다 다르게(실제 픽셀 기준). 작아질수록 별을 줄이고 하나씩 키운다. 작은 별은 먼지로 보인다.
#   256부터 별 여덟 · 96부터 넷 · 48부터 둘 · 그 아래는 별 없이 얼굴을 당겨 채운다
#
# 배치:
#   - 데스크탑: 1024 캔버스 가운데 824 둥근 타일(여백 100 투명, 모서리 185.4, 그림자 없음). 16·24·30·32px는
#     타일을 정수 픽셀에 맞춘다(16→14/여백1, 24→20/여백2, 30→26/여백2, 32→28/여백2).
#   - 폰: 가장자리까지 채운 1024 사각형(모서리는 iOS가 자른다). iOS가 한 장을 줄여 쓰므로 별 넷짜리다.
#       AppIcon-1024.png         보통. RGB, 알파 없음
#       AppIcon-1024-dark.png    어둡게. 바탕이 투명해야 시스템 바탕이 비친다
#       AppIcon-1024-tinted.png  색조. 회색
#   - 웹: favicon-16·32는 둥근 타일, apple-touch·icon-*은 전면. maskable은 얼굴이 안전 원(지름 80%)에 들도록
#     오른쪽 아래를 붙잡고 줄인다(몸과 꼬리가 그 두 변에서 잘리므로 가운데로 줄이면 잘린 자리가 드러난다).
#   - 폰의 화면이 보여 주는 앱 아이콘(app-icon-notify.png: 알림 안내 38pt · 새 버전 안내 80pt)도 여기서 나온다.
#   - 맥에서 고르는 아이콘(설정 › 모양): 셸이 독에 입히는 512 타일(icons/choices/)과 화면의 그림 둘: 고르는 줄의 108(54pt의 두 배)과
#     만들기 창이 지금 아이콘으로 보여 주는 256(128pt의 두 배). 「밤하늘」은 앱 묶음의 icon.icns 그대로라 셸 쪽 그림이 없다.
#   - 메뉴 막대 아이콘은 render_tray_icons.sh가 맡는다.
set -euo pipefail

ROOT="${OORT_APP_ICON_ROOT:-$(cd "$(dirname "$0")/../.." && pwd)}"
cd "$ROOT"

SRC=docs/brand/cometto/app-icon/cometto.png
SRC_SHA256=ccba0e4d524aebf87c6572db1829ede718cc24b701301cf97084cf0a7a77d1b3
CHOICES=docs/brand/cometto/app-icon/choices
CHOICES_SHA256="
light=57dce9f09d7f3dd314b1a0e22048bc80b71b799cd0f52359289e552e81670d38
ring=145cdb44bfea329d8ec4eb10cce2621f7e2e3445f977092600b22543e4e3c2ad
ring2=63d008b1bbed3d4b34dc396edcf50ef9adfe711e3d310c45acca96c7da9cd0d9
clear=1d54e3f2112ec80d979cc65244f8621053ca6364c412e9e76eb2e5a183243870
"

DESKTOP=clients/desktop/src-tauri
IOS=clients/mobile/ios/MomoMobile/Images.xcassets/AppIcon.appiconset
PHONE=clients/mobile/src/design/brand
WEB=clients/web/public
WEB_CHOICES=clients/web/src/assets/brand/app-icons
OUTPUTS="
$DESKTOP/app-icon.png
$DESKTOP/icons/32x32.png $DESKTOP/icons/64x64.png $DESKTOP/icons/128x128.png $DESKTOP/icons/128x128@2x.png $DESKTOP/icons/icon.png
$DESKTOP/icons/StoreLogo.png $DESKTOP/icons/Square30x30Logo.png $DESKTOP/icons/Square44x44Logo.png $DESKTOP/icons/Square71x71Logo.png
$DESKTOP/icons/Square89x89Logo.png $DESKTOP/icons/Square107x107Logo.png $DESKTOP/icons/Square142x142Logo.png
$DESKTOP/icons/Square150x150Logo.png $DESKTOP/icons/Square284x284Logo.png $DESKTOP/icons/Square310x310Logo.png
$DESKTOP/icons/icon.icns $DESKTOP/icons/icon.ico
$IOS/AppIcon-1024.png $IOS/AppIcon-1024-dark.png $IOS/AppIcon-1024-tinted.png
$PHONE/app-icon-notify.png
$WEB/favicon-16.png $WEB/favicon-32.png $WEB/apple-touch-icon.png $WEB/icon-192.png $WEB/icon-512.png $WEB/icon-maskable-512.png
$DESKTOP/icons/choices/mac-light.png $DESKTOP/icons/choices/mac-dark.png $DESKTOP/icons/choices/mac-ring.png
$DESKTOP/icons/choices/mac-ring2.png $DESKTOP/icons/choices/mac-clear.png
$WEB_CHOICES/app-icon-night.png $WEB_CHOICES/app-icon-light.png $WEB_CHOICES/app-icon-dark.png
$WEB_CHOICES/app-icon-ring.png $WEB_CHOICES/app-icon-ring2.png $WEB_CHOICES/app-icon-clear.png
$WEB_CHOICES/app-icon-night-256.png $WEB_CHOICES/app-icon-light-256.png $WEB_CHOICES/app-icon-dark-256.png
$WEB_CHOICES/app-icon-ring-256.png $WEB_CHOICES/app-icon-ring2-256.png $WEB_CHOICES/app-icon-clear-256.png
"

CHECK=0
if [ "${1:-}" = "--check" ]; then
  CHECK=1
elif [ -n "${1:-}" ]; then
  echo "사용법: $0 [--check]" >&2
  exit 2
fi

command -v rsvg-convert >/dev/null || { echo "rsvg-convert 가 필요해요(brew install librsvg)" >&2; exit 1; }
command -v python3 >/dev/null || { echo "python3 이 필요해요" >&2; exit 1; }
[ -f "$SRC" ] || { echo "원본이 없어요: $SRC" >&2; exit 1; }

WORK=$(mktemp -d)
trap 'rm -f "$WORK"/*; rmdir "$WORK"' EXIT

# SVG 조합 → rsvg-convert → sRGB 청크 → icns/ico 묶기. 결과 파일 이름은 OUTPUTS의 파일 이름과 같다.
# shellcheck disable=SC2086
python3 - "$WORK" "$SRC" "$SRC_SHA256" "$CHOICES" $CHOICES_SHA256 <<'PY'
import base64
import hashlib
import os
import struct
import subprocess
import sys
import zlib

work, src, src_sha256, choices_dir = sys.argv[1:5]


def picked(path, sha256):
    try:
        data = open(path, "rb").read()
    except OSError:
        sys.exit(f"원본이 없어요: {path}")
    if hashlib.sha256(data).hexdigest() != sha256:
        sys.exit(f"{path} 가 owner가 고른 그림이 아니에요(sha256이 달라요)")
    return "data:image/png;base64," + base64.b64encode(data).decode()


ART = picked(src, src_sha256)
CHOICE_ART = {
    name: picked(os.path.join(choices_dir, f"{name}.png"), sha256)
    for name, sha256 in (pair.split("=") for pair in sys.argv[5:])
}

# 값은 모두 1024 캔버스 좌표다.
SKY = [(0, "#0e122e"), (0.5, "#222a60"), (0.82, "#5c5096"), (1, "#d68884")]
STAR = "#fff4dc"
INK = "#181b24"  # 「어두운 바탕」
STARS = {  # 가장 작은 픽셀 크기: (x, y, 반지름)
    256: [(77.6, 98, 4.5), (189.4, 196, 2.9), (281.7, 75.1, 3.6), (469.5, 50.6, 2.8),
          (106.2, 303.8, 2.8), (963.6, 351.1, 3.9), (888.4, 273.6, 2.6), (367.5, 155.2, 2.4)],
    96: [(91.5, 104.5, 7.8), (281.7, 81.7, 5.7), (114.3, 294, 4.9), (957, 359.3, 6.5)],
    48: [(122.5, 122.5, 17.1), (951.3, 371.5, 13.9)],
}
CLOSE = (32.7, 204.1, 783.9)  # 48px 아래에서 당겨 쓰는 자리 (왼쪽, 위, 한 변)
# 16px 자리는 두 눈이 픽셀에 딱 앉도록 조금 옮긴다(안 그러면 눈이 번진다). 타일 한 변 → 자리
CLOSE_16 = {16: (36.0, 243.8, 746), 14: (46.4, 197.2, 797.7)}
MASKABLE = 0.93               # 얼굴 창이 안전 원(반지름 0.4)에 드는 가장 큰 배율
MAC = (100 / 1024, 824 / 1024)            # 여백, 타일 한 변 (캔버스 비율)
MAC_SNAPPED = {16: (1, 14), 24: (2, 20), 30: (2, 26), 32: (2, 28)}
RADIUS = 185.4 / 824


def scene(px, sky=True, stars=None, scale=1.0, tint=False):
    """1024 캔버스에 그린 그림. px는 바탕 타일이 실제로 그려지는 크기."""
    out = []
    if sky:
        out.append('<rect width="1024" height="1024" fill="url(#sky)"/>')
    tier = next((t for t in sorted(STARS, reverse=True) if px >= t), None) if stars is None else stars
    for x, y, r in STARS.get(tier, ()):
        if tier == 256:
            out.append(f'<circle cx="{x}" cy="{y}" r="{r * 4:.2f}" fill="url(#halo)"/>')
        out.append(f'<circle cx="{x}" cy="{y}" r="{r}" fill="{STAR}" fill-opacity="0.92"/>')
    side = 1024 * scale
    out.append(
        f'<image x="{1024 - side:.3f}" y="{1024 - side:.3f}" width="{side:.3f}" height="{side:.3f}" '
        f'href="{ART}"{" filter=" + chr(34) + "url(#tint)" + chr(34) if tint else ""}/>'
    )
    return "".join(out)


DEFS = (
    # 위에서 아래로, 오른쪽이 조금 먼저 밝아지게 기울인 하늘
    '<linearGradient id="sky" gradientUnits="userSpaceOnUse" x1="1024" y1="0" x2="835.17" y2="1159.99">'
    + "".join(f'<stop offset="{o}" stop-color="{c}"/>' for o, c in SKY)
    + "</linearGradient>"
    f'<radialGradient id="halo"><stop offset="0" stop-color="{STAR}" stop-opacity="0.3"/>'
    f'<stop offset="0.5" stop-color="{STAR}" stop-opacity="0.12"/>'
    f'<stop offset="1" stop-color="{STAR}" stop-opacity="0"/></radialGradient>'
    # 색조 판: 회색으로 바꾸고 밝고 어두운 곳을 벌린다(어두운 얼굴 창과 밝은 후드가 갈리게)
    '<filter id="tint" color-interpolation-filters="sRGB" x="0" y="0" width="1" height="1">'
    '<feColorMatrix type="matrix" values="' + (".37375 .73375 .1425 0 -.075 " * 3) + '0 0 0 1 0"/>'
    "<feComponentTransfer>"
    + "".join(f'<feFunc{c} type="gamma" amplitude="1" exponent="1.12" offset="0"/>' for c in "RGB")
    + "</feComponentTransfer></filter>"
)


def svg(size, tile, radius, body, view=(0, 0, 1024)):
    """size 캔버스의 tile(여백, 한 변)에 1024 그림의 view 자리를 앉힌다. radius는 타일 변에 대한 비율."""
    inset, side = tile
    k = side / view[2]
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {size} {size}" width="{size}" height="{size}">'
        f'<defs>{DEFS}<clipPath id="tile"><rect x="{inset}" y="{inset}" width="{side}" height="{side}" '
        f'rx="{side * radius:.4f}"/></clipPath></defs><g clip-path="url(#tile)">'
        f'<g transform="translate({inset - view[0] * k:.6f} {inset - view[1] * k:.6f}) scale({k:.8f})">{body}</g></g></svg>'
    )


def png_chunk(ctype, body):
    crc = zlib.crc32(ctype + body) & 0xFFFFFFFF
    return struct.pack(">I", len(body)) + ctype + body + struct.pack(">I", crc)


def parse_png_chunks(data):
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError("PNG 시그니처가 아니에요")
    pos = 8
    out = []
    while pos < len(data):
        length = struct.unpack(">I", data[pos : pos + 4])[0]
        ctype = data[pos + 4 : pos + 8]
        body = data[pos + 8 : pos + 8 + length]
        out.append((ctype, body))
        pos += 12 + length
    return out


def ensure_srgb(png_bytes):
    chunks = parse_png_chunks(png_bytes)
    if any(t == b"sRGB" for t, _ in chunks):
        return png_bytes
    out = bytearray(b"\x89PNG\r\n\x1a\n")
    for idx, (ctype, body) in enumerate(chunks):
        out += png_chunk(ctype, body)
        if idx == 0:
            out += png_chunk(b"sRGB", b"\x00")
    return bytes(out)


def expect_color(name, png_bytes, rgb):
    """rsvg-convert는 불투명한 그림을 RGB(2)로, 투명한 곳이 있으면 RGBA(6)로 쓴다. 기대와 다르면 멈춘다."""
    if png_bytes[25] != (2 if rgb else 6):
        sys.exit(f"{name}: 색 유형 {png_bytes[25]} — {'불투명해야' if rgb else '투명한 둘레가 있어야'} 해요")


def decode_rgba_pixels(png_bytes):
    chunks = parse_png_chunks(png_bytes)
    idat = bytearray()
    ihdr = None
    for ctype, body in chunks:
        if ctype == b"IHDR":
            ihdr = struct.unpack(">IIBBBBB", body)
        elif ctype == b"IDAT":
            idat.extend(body)
    w, h, bit_depth, color_type, comp, filt, interlace = ihdr
    if bit_depth != 8 or color_type != 6 or interlace != 0:
        raise ValueError(f"RGBA PNG가 아니에요: depth={bit_depth} ct={color_type} interlace={interlace}")
    raw = zlib.decompress(bytes(idat))
    bpp = 4
    stride = w * bpp
    prev = bytes(stride)
    out = bytearray()
    i = 0
    for _y in range(h):
        ft = raw[i]
        i += 1
        row = bytearray(raw[i : i + stride])
        i += stride
        if ft == 1:
            for x in range(bpp, stride):
                row[x] = (row[x] + row[x - bpp]) & 0xFF
        elif ft == 2:
            for x in range(stride):
                row[x] = (row[x] + prev[x]) & 0xFF
        elif ft == 3:
            for x in range(stride):
                a = row[x - bpp] if x >= bpp else 0
                row[x] = (row[x] + ((a + prev[x]) >> 1)) & 0xFF
        elif ft == 4:
            for x in range(stride):
                a = row[x - bpp] if x >= bpp else 0
                b = prev[x]
                c = prev[x - bpp] if x >= bpp else 0
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                pr = a if pa <= pb and pa <= pc else (b if pb <= pc else c)
                row[x] = (row[x] + pr) & 0xFF
        elif ft != 0:
            raise ValueError(f"지원하지 않는 PNG 필터예요: {ft}")
        prev = bytes(row)
        out.extend(prev)
    return w, h, bytes(out)


def packbits_icns(channel):
    out = bytearray()
    n = len(channel)
    i = 0
    while i < n:
        j = i + 1
        while j < n and channel[j] == channel[i] and (j - i) < 130:
            j += 1
        if j - i >= 3:
            out.append((j - i) + 125)
            out.append(channel[i])
            i = j
        else:
            start = i
            while i < n and (i - start) < 128:
                if i + 2 < n and channel[i] == channel[i + 1] == channel[i + 2]:
                    break
                i += 1
            out.append((i - start) - 1)
            out.extend(channel[start:i])
    return bytes(out)


def make_icns_rgb_mask_pair(png_path):
    _w, _h, rgba = decode_rgba_pixels(open(png_path, "rb").read())
    r = bytes(rgba[0::4])
    g = bytes(rgba[1::4])
    b = bytes(rgba[2::4])
    a = bytes(rgba[3::4])
    return packbits_icns(r) + packbits_icns(g) + packbits_icns(b), a


def render(name, size, source, rgb=False):
    path = os.path.join(work, name)
    with open(path + ".svg", "w", encoding="utf-8") as f:
        f.write(source)
    subprocess.run(["rsvg-convert", "--unlimited", "-w", str(size), "-h", str(size), path + ".svg", "-o", path], check=True)
    data = open(path, "rb").read()
    expect_color(name, data, rgb)
    with open(path, "wb") as f:
        f.write(ensure_srgb(data))


def view_for(px, side):
    return (0, 0, 1024) if px >= 48 else CLOSE_16.get(side, CLOSE)


# 1. 데스크탑: 둥근 타일
def mac(name, size):
    inset, side = MAC_SNAPPED.get(size, (size * MAC[0], size * MAC[1]))
    render(name, size, svg(size, (inset, side), RADIUS, scene(size), view_for(size, side)))


mac("app-icon.png", 1024)
for size in (16, 24, 30, 32, 44, 48, 50, 64, 71, 89, 107, 128, 142, 150, 256, 284, 310, 512):
    mac(f"px-{size}.png", size)
for name, size in {
    "32x32.png": 32, "64x64.png": 64, "128x128.png": 128, "128x128@2x.png": 256, "icon.png": 512, "StoreLogo.png": 50,
    **{f"Square{s}x{s}Logo.png": s for s in (30, 44, 71, 89, 107, 142, 150, 284, 310)},
}.items():
    with open(os.path.join(work, name), "wb") as f:
        f.write(open(os.path.join(work, f"px-{size}.png"), "rb").read())


# 2. 폰 · 웹: 가장자리까지 채운 사각형
def full(name, size, rgb=True, radius=0.0, **kw):
    px = kw.pop("px", size)
    render(name, size, svg(size, (0, size), radius, scene(px, **kw), view_for(size, size)), rgb)


full("AppIcon-1024.png", 1024, stars=96)
full("AppIcon-1024-dark.png", 1024, rgb=False, sky=False, stars=96)
black = '<rect width="1024" height="1024" fill="#000000"/>'
dim = "".join(f'<circle cx="{x}" cy="{y}" r="{r}" fill="#9c9c9c"/>' for x, y, r in STARS[96])
render("AppIcon-1024-tinted.png", 1024, svg(1024, (0, 1024), 0, black + dim + scene(0, sky=False, tint=True)), rgb=True)
full("app-icon-notify.png", 240)
full("favicon-16.png", 16, rgb=False, radius=RADIUS)
full("favicon-32.png", 32, rgb=False, radius=RADIUS)
full("apple-touch-icon.png", 180)
full("icon-192.png", 192)
full("icon-512.png", 512)
full("icon-maskable-512.png", 512, scale=MASKABLE, stars=0)

# 3. 맥에서 고르는 아이콘: 셸이 독에 입히는 512 타일 + 화면의 그림 둘
BLEED = '<rect width="1024" height="1024" fill="{}"/>'
CHOICE_BODY = {name: f'<image width="1024" height="1024" href="{art}"/>' for name, art in CHOICE_ART.items()}
CHOICE_BODY["dark"] = BLEED.format(INK) + scene(0, sky=False)
for name, body in CHOICE_BODY.items():
    render(f"mac-{name}.png", 512, svg(512, (512 * MAC[0], 512 * MAC[1]), RADIUS, body))
    render(f"app-icon-{name}.png", 108, svg(108, (0, 108), RADIUS, body))
    render(f"app-icon-{name}-256.png", 256, svg(256, (0, 256), RADIUS, body))
full("app-icon-night.png", 108, rgb=False, radius=RADIUS)
full("app-icon-night-256.png", 256, rgb=False, radius=RADIUS)

# 4. macOS icon.icns (결정론적 10슬롯: 16·32 1x는 macOS/tauri 표준 is32+s8mk · il32+l8mk, 나머지는 PNG)
# iconutil -c iconset 으로 풀 때 모든 슬롯이 원본 PNG 와 픽셀 오차 0 으로 복원된다.
rgb16, mask16 = make_icns_rgb_mask_pair(os.path.join(work, "px-16.png"))
rgb32, mask32 = make_icns_rgb_mask_pair(os.path.join(work, "px-32.png"))
icns_body = bytearray()
icns_body += struct.pack(">4sI", b"is32", 8 + len(rgb16)) + rgb16
icns_body += struct.pack(">4sI", b"s8mk", 8 + len(mask16)) + mask16
icns_body += struct.pack(">4sI", b"il32", 8 + len(rgb32)) + rgb32
icns_body += struct.pack(">4sI", b"l8mk", 8 + len(mask32)) + mask32
icns_png_slots = [
    (b"ic11", "px-32.png"),     # icon_16x16@2x.png
    (b"ic12", "px-64.png"),     # icon_32x32@2x.png
    (b"ic07", "px-128.png"),    # icon_128x128.png
    (b"ic13", "px-256.png"),    # icon_128x128@2x.png
    (b"ic08", "px-256.png"),    # icon_256x256.png
    (b"ic14", "px-512.png"),    # icon_256x256@2x.png
    (b"ic09", "px-512.png"),    # icon_512x512.png
    (b"ic10", "app-icon.png"),  # icon_512x512@2x.png
]
for tag, src_name in icns_png_slots:
    blob = open(os.path.join(work, src_name), "rb").read()
    icns_body += struct.pack(">4sI", tag, 8 + len(blob)) + blob
with open(os.path.join(work, "icon.icns"), "wb") as f:
    f.write(struct.pack(">4sI", b"icns", 8 + len(icns_body)) + bytes(icns_body))

# 5. Windows icon.ico (6층 PNG 컨테이너)
ico_sizes = [32, 16, 24, 48, 64, 256]
ico_blobs = [open(os.path.join(work, f"px-{sz}.png"), "rb").read() for sz in ico_sizes]
ico_header = struct.pack("<HHH", 0, 1, len(ico_sizes))
ico_dir = bytearray()
offset = 6 + 16 * len(ico_sizes)
for sz, blob in zip(ico_sizes, ico_blobs):
    dim = 0 if sz == 256 else sz
    ico_dir += struct.pack("<BBBBHHII", dim, dim, 0, 0, 1, 32, len(blob), offset)
    offset += len(blob)
with open(os.path.join(work, "icon.ico"), "wb") as f:
    f.write(ico_header + bytes(ico_dir) + b"".join(ico_blobs))
PY

for f in $OUTPUTS; do
  made="$WORK/$(basename "$f")"
  if [ "$CHECK" = 1 ]; then
    cmp -s "$made" "$f" || { echo "$f 가 원본에서 나온 것과 달라요 — 다시 만들어 주세요" >&2; exit 1; }
  else
    mkdir -p "$(dirname "$f")"
    cp "$made" "$f"
  fi
done

if [ "$CHECK" = 1 ]; then echo "ok"; else echo "wrote $(echo $OUTPUTS | wc -w | tr -d ' ') files"; fi
