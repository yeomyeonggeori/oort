#!/usr/bin/env bash
# oort 데스크탑(macOS·Windows)과 폰(iOS) 앱 아이콘을 브랜드 마크 정본에서 생성·검증한다(#7642).
#   scripts/desktop/render_app_icons.sh          # 1024 원본 PNG 2종 + 데스크탑 icons/* 전부 다시 만들기
#   scripts/desktop/render_app_icons.sh --check  # 커밋된 파일이 정본에서 나온 것과 같은지만 본다
# 쓰는 도구: rsvg-convert(brew librsvg), node, python3(표준 라이브러리), 선택적으로 iconutil(macOS). 새 의존성 없음.
#
# 정본:
#   - 큰 크기(> 32px): docs/brand/mark/oort-mark-black.svg (64 격자 regular, clients/web/scripts/brand-mark.mjs 생성물)
#   - 작은 크기(16·24·30·32px): docs/brand/mark/oort-mark-small-black.svg (24 격자 광학 보정판)
#   - 색(새 색 없음):
#       바탕   clients/web/src/design/tokens.css 의 `--surface` 다크 값(#1b1e25)
#       고리   clients/web/scripts/brand-mark.mjs 의 `COLORS.white`(#ffffff, oort-mark-white.svg 대조)
#       칩     clients/web/src/design/tokens.css 의 `--signal` 다크 값(#ff8a4c)
#
# 비율·배치(확정 시안 「어두운 칩」):
#   - 마크 경계 상자 폭 = 바탕 타일 한 변의 60%, 가운데 정렬.
#   - 데스크탑 1024 원본(clients/desktop/src-tauri/app-icon.png): RGBA + sRGB, 1024 캔버스 가운데 824×824 둥근 타일
#     (여백 100 투명, 모서리 반지름 185.4, 그림자 없음 — 기존 macOS 아이콘 격자 관례와 동일).
#   - 데스크탑 작은 크기(16·24·30·32px): 정수 픽셀 정렬 타일(16→14/여백1, 24→20/여백2, 30→26/여백2, 32→28/여백2,
#     모서리 비율 185.4/824 유지) 위에 small 광학 보정 마크를 타일 폭의 60%로 올린다.
#   - 폰 1024 원본(clients/mobile/ios/MomoMobile/Images.xcassets/AppIcon.appiconset/AppIcon-1024.png):
#     RGB(색 유형 2, 알파·tRNS 없음) + sRGB, 가장자리까지 채운 1024×1024 사각형(둥근 모서리는 iOS가 자른다).
#   - 메뉴 막대 아이콘(clients/desktop/src-tauri/icons/tray/*)은 건드리지 않는다.
set -euo pipefail

ROOT="${OORT_APP_ICON_ROOT:-$(cd "$(dirname "$0")/../.." && pwd)}"
cd "$ROOT"

REG_SRC=docs/brand/mark/oort-mark-black.svg
SMALL_SRC=docs/brand/mark/oort-mark-small-black.svg
WHITE_SRC=docs/brand/mark/oort-mark-white.svg
MARK_SCRIPT=clients/web/scripts/brand-mark.mjs
TOKENS=clients/web/src/design/tokens.css

DESKTOP_MASTER=clients/desktop/src-tauri/app-icon.png
DESKTOP_ICONS=clients/desktop/src-tauri/icons
IOS_ICON=clients/mobile/ios/MomoMobile/Images.xcassets/AppIcon.appiconset/AppIcon-1024.png

CHECK=0
if [ "${1:-}" = "--check" ]; then
  CHECK=1
elif [ -n "${1:-}" ]; then
  echo "사용법: $0 [--check]" >&2
  exit 2
fi

command -v rsvg-convert >/dev/null || { echo "rsvg-convert 가 필요해요(brew install librsvg)" >&2; exit 1; }
command -v node >/dev/null || { echo "node 가 필요해요" >&2; exit 1; }
command -v python3 >/dev/null || { echo "python3 이 필요해요" >&2; exit 1; }

for req in "$REG_SRC" "$SMALL_SRC" "$WHITE_SRC" "$MARK_SCRIPT" "$TOKENS"; do
  [ -f "$req" ] || { echo "정본 파일이 없어요: $req" >&2; exit 1; }
done

# 정본 SVG가 brand-mark.mjs 기하와 일치하는지 확인한다.
# 테스트용 임시 루트(OORT_APP_ICON_ROOT 지정)에서는 실제 저장소 경로와 다르므로 아래 path 대조로 검증한다.
if [ -z "${OORT_APP_ICON_ROOT:-}" ]; then
  node "$MARK_SCRIPT" --check >/dev/null || { echo "$MARK_SCRIPT --check 가 실패했어요 — 마크 정본이 어긋났어요" >&2; exit 1; }
fi

# 색 읽기: tokens.css 에서 --surface 다크 값(바탕)과 --signal 다크 값(칩)을 읽는다(render_tray_icons.sh 와 같은 방식).
read_token_dark() {
  local name="$1"
  local lines
  lines=$(grep -E "^[[:space:]]*--${name}:[[:space:]]*light-dark\\(#[0-9a-fA-F]{6},[[:space:]]*#[0-9a-fA-F]{6}\\);" "$TOKENS" | sed -E 's/^[[:space:]]*//' | sort -u)
  [ -n "$lines" ] || { echo "$TOKENS 에서 --${name} 값을 못 찾았어요" >&2; exit 1; }
  [ "$(printf '%s\n' "$lines" | wc -l | tr -d ' ')" = 1 ] || { echo "--${name} 값이 한 가지가 아니에요" >&2; exit 1; }
  printf '%s' "$lines" | sed -E "s/^--${name}:[[:space:]]*light-dark\\(#[0-9a-fA-F]{6},[[:space:]]*(#[0-9a-fA-F]{6})\\);.*/\\1/"
}

BG=$(read_token_dark "surface")
SIGNAL_DARK=$(read_token_dark "signal")

# 고리 색과 기하 경계 상자(bbox)·path 는 brand-mark.mjs 정본에서 읽고 docs/brand/mark/*.svg 와 1:1 대조한다.
MARK_META=$(node --input-type=module -e '
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [markScript, regSvgPath, smallSvgPath, whiteSvgPath] = process.argv.slice(2);
const mod = await import(pathToFileURL(resolve(markScript)).href);
const reg = mod.buildMark(mod.PARAMS.regular);
const small = mod.buildMark(mod.PARAMS.small);
const white = mod.COLORS.white;

const extractPaths = (p) => [...readFileSync(p, "utf8").matchAll(/<path\b[^>]*\sd="([^"]+)"/g)].map((m) => m[1]);
const regPaths = extractPaths(regSvgPath);
const smallPaths = extractPaths(smallSvgPath);
const whiteSvg = readFileSync(whiteSvgPath, "utf8");

if (regPaths.length !== 2 || regPaths[0] !== reg.ring || regPaths[1] !== reg.satellite) {
  console.error("regular SVG path 가 brand-mark.mjs 정본과 달라요");
  process.exit(1);
}
if (smallPaths.length !== 2 || smallPaths[0] !== small.ring || smallPaths[1] !== small.satellite) {
  console.error("small SVG path 가 brand-mark.mjs 정본과 달라요");
  process.exit(1);
}
if (!whiteSvg.includes(`fill="${white}"`)) {
  console.error(`oort-mark-white.svg 의 fill 이 COLORS.white(${white})와 달라요`);
  process.exit(1);
}

const stats = (b) => ({
  w: b.right - b.left,
  cx: (b.left + b.right) / 2,
  cy: (b.top + b.bottom) / 2,
});
console.log(JSON.stringify({
  white,
  regular: { ring: regPaths[0], satellite: regPaths[1], ...stats(reg.dims.bbox) },
  small: { ring: smallPaths[0], satellite: smallPaths[1], ...stats(small.dims.bbox) },
}));
' -- meta "$MARK_SCRIPT" "$REG_SRC" "$SMALL_SRC" "$WHITE_SRC")

WORK=$(mktemp -d)
trap 'rm -f "$WORK"/*.svg "$WORK"/*.png "$WORK"/*.icns "$WORK"/*.ico; rmdir "$WORK"' EXIT

# SVG 조합 + rsvg-convert 렌더 + sRGB 청크 삽입 + iOS RGB 변환 + icns/ico 패키징을 결정론적으로 수행한다.
python3 - "$WORK" "$BG" "$SIGNAL_DARK" "$MARK_META" <<'PY'
import json
import os
import struct
import subprocess
import sys
import zlib

work, bg, signal_dark, meta_json = sys.argv[1:5]
meta = json.loads(meta_json)
white = meta["white"]
reg = meta["regular"]
small = meta["small"]

# macOS 아이콘 격자 상수(기존 clients/desktop/src-tauri/app-icon.png 실측값과 동일)
MAC_CANVAS = 1024
MAC_INSET = 100
MAC_SIDE = 824
MAC_RADIUS = 185.4
RADIUS_RATIO = MAC_RADIUS / MAC_SIDE
MARK_RATIO = 0.60


def write_svg(path, canvas, inset, side, radius, mark):
    scale = (side * MARK_RATIO) / mark["w"]
    tx = (canvas / 2.0) - mark["cx"] * scale
    ty = (canvas / 2.0) - mark["cy"] * scale
    if radius > 0:
        rect = (
            f'<rect x="{inset}" y="{inset}" width="{side}" height="{side}" '
            f'rx="{radius:.4f}" ry="{radius:.4f}" fill="{bg}"/>'
        )
    else:
        rect = f'<rect width="{canvas}" height="{canvas}" fill="{bg}"/>'
    svg = (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {canvas} {canvas}" '
        f'width="{canvas}" height="{canvas}">\n'
        f"  {rect}\n"
        f'  <g transform="translate({tx:.6f} {ty:.6f}) scale({scale:.8f})" fill-rule="evenodd">\n'
        f'    <path fill="{white}" d="{mark["ring"]}"/>\n'
        f'    <path fill="{signal_dark}" d="{mark["satellite"]}"/>\n'
        f"  </g>\n"
        f"</svg>\n"
    )
    with open(path, "w", encoding="utf-8") as f:
        f.write(svg)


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


def rgba_png_to_opaque_rgb_srgb(png_bytes):
    chunks = parse_png_chunks(png_bytes)
    idat = bytearray()
    ihdr = None
    has_trns = False
    for ctype, body in chunks:
        if ctype == b"IHDR":
            ihdr = struct.unpack(">IIBBBBB", body)
        elif ctype == b"IDAT":
            idat.extend(body)
        elif ctype == b"tRNS":
            has_trns = True
    w, h, bit_depth, color_type, comp, filt, interlace = ihdr
    if bit_depth == 8 and color_type == 2 and interlace == 0 and not has_trns:
        return ensure_srgb(png_bytes)
    if bit_depth != 8 or color_type != 6 or interlace != 0:
        raise ValueError(f"예상치 못한 PNG 형식이에요: depth={bit_depth} ct={color_type} interlace={interlace}")
    raw = zlib.decompress(bytes(idat))
    bpp = 4
    stride = w * bpp
    prev = bytes(stride)
    rgb_raw = bytearray()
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
        rgb_row = bytearray(1 + w * 3)
        rgb_row[0] = 0  # filter None (결정론적)
        dst = 1
        for x in range(0, stride, 4):
            if row[x + 3] != 255:
                raise ValueError(f"iOS 아이콘에 투명 픽셀이 있어요: alpha={row[x + 3]}")
            rgb_row[dst] = row[x]
            rgb_row[dst + 1] = row[x + 1]
            rgb_row[dst + 2] = row[x + 2]
            dst += 3
        rgb_raw.extend(rgb_row)
    new_ihdr = struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)
    compressed = zlib.compress(bytes(rgb_raw), 9)
    return (
        b"\x89PNG\r\n\x1a\n"
        + png_chunk(b"IHDR", new_ihdr)
        + png_chunk(b"sRGB", b"\x00")
        + png_chunk(b"IDAT", compressed)
        + png_chunk(b"IEND", b"")
    )


def render_svg(svg_path, size, out_path, rgb_only=False):
    tmp_png = out_path + ".raw.png"
    subprocess.run(
        ["rsvg-convert", "-w", str(size), "-h", str(size), svg_path, "-o", tmp_png],
        check=True,
    )
    raw = open(tmp_png, "rb").read()
    os.remove(tmp_png)
    final = rgba_png_to_opaque_rgb_srgb(raw) if rgb_only else ensure_srgb(raw)
    with open(out_path, "wb") as f:
        f.write(final)


# 1. 큰 크기 SVG 2종 (macOS 824 둥근 타일 / iOS 1024 전면 사각형)
mac_svg = os.path.join(work, "mac-regular.svg")
ios_svg = os.path.join(work, "ios-regular.svg")
write_svg(mac_svg, MAC_CANVAS, MAC_INSET, MAC_SIDE, MAC_RADIUS, reg)
write_svg(ios_svg, MAC_CANVAS, 0, MAC_CANVAS, 0, reg)

# 2. 1024 원본 PNG 2종
render_svg(mac_svg, 1024, os.path.join(work, "app-icon.png"), rgb_only=False)
render_svg(ios_svg, 1024, os.path.join(work, "AppIcon-1024.png"), rgb_only=True)

# 3. 작은 크기(16·24·30·32px) 광학 보정판 (정수 픽셀 여백으로 1px 번짐 방지 + 60% 마크 비율 유지)
small_specs = {
    16: (1, 14),
    24: (2, 20),
    30: (2, 26),
    32: (2, 28),
}
for sz, (inset, side) in small_specs.items():
    svg_p = os.path.join(work, f"small-{sz}.svg")
    write_svg(svg_p, sz, inset, side, side * RADIUS_RATIO, small)
    render_svg(svg_p, sz, os.path.join(work, f"px-{sz}.png"), rgb_only=False)

# 4. 큰 크기(> 32px) 데스크탑 PNG 전부
regular_sizes = [44, 48, 50, 64, 71, 89, 107, 128, 142, 150, 256, 284, 310, 512]
for sz in regular_sizes:
    render_svg(mac_svg, sz, os.path.join(work, f"px-{sz}.png"), rgb_only=False)

# 5. 이름별 데스크탑 PNG 사본
named_pngs = {
    "32x32.png": "px-32.png",
    "64x64.png": "px-64.png",
    "128x128.png": "px-128.png",
    "128x128@2x.png": "px-256.png",
    "icon.png": "px-512.png",
    "StoreLogo.png": "px-50.png",
    "Square30x30Logo.png": "px-30.png",
    "Square44x44Logo.png": "px-44.png",
    "Square71x71Logo.png": "px-71.png",
    "Square89x89Logo.png": "px-89.png",
    "Square107x107Logo.png": "px-107.png",
    "Square142x142Logo.png": "px-142.png",
    "Square150x150Logo.png": "px-150.png",
    "Square284x284Logo.png": "px-284.png",
    "Square310x310Logo.png": "px-310.png",
}
for out_name, src_name in named_pngs.items():
    data = open(os.path.join(work, src_name), "rb").read()
    with open(os.path.join(work, out_name), "wb") as f:
        f.write(data)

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


# 6. macOS icon.icns (결정론적 10슬롯: 16·32 1x는 macOS/tauri 표준 is32+s8mk · il32+l8mk, 나머지는 PNG)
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

# 7. Windows icon.ico (6층 PNG 컨테이너: 16·24·32는 small, 48·64·256은 regular)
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

DESKTOP_FILES="32x32.png 64x64.png 128x128.png 128x128@2x.png icon.png StoreLogo.png Square30x30Logo.png Square44x44Logo.png Square71x71Logo.png Square89x89Logo.png Square107x107Logo.png Square142x142Logo.png Square150x150Logo.png Square284x284Logo.png Square310x310Logo.png icon.icns icon.ico"

# 형식·알파·sRGB 기본 검증(생성 결과 자체를 먼저 검사한다).
python3 - "$WORK" <<'PY'
import os, struct, sys

work = sys.argv[1]

def check_png(path, expected_size, expected_ct):
    data = open(path, "rb").read()
    assert data[:8] == b"\x89PNG\r\n\x1a\n", f"{path}: PNG 시그니처 오류"
    w, h, bd, ct = struct.unpack(">IIBB", data[16:26])
    assert (w, h) == (expected_size, expected_size), f"{path}: 크기 {w}x{h} != {expected_size}"
    assert bd == 8 and ct == expected_ct, f"{path}: 형식 depth={bd} ct={ct} (기대 ct={expected_ct})"
    pos = 8
    types = []
    while pos < len(data):
        ln = struct.unpack(">I", data[pos : pos + 4])[0]
        types.append(data[pos + 4 : pos + 8])
        pos += 12 + ln
    assert b"sRGB" in types, f"{path}: sRGB 청크 없음"
    if expected_ct == 2:
        assert b"tRNS" not in types, f"{path}: RGB PNG에 tRNS 있음"

check_png(os.path.join(work, "app-icon.png"), 1024, 6)
check_png(os.path.join(work, "AppIcon-1024.png"), 1024, 2)
assert open(os.path.join(work, "icon.icns"), "rb").read(4) == b"icns", "icon.icns 헤더 오류"
res, typ, count = struct.unpack("<HHH", open(os.path.join(work, "icon.ico"), "rb").read(6))
assert (res, typ, count) == (0, 1, 6), f"icon.ico 헤더 오류: {(res, typ, count)}"
PY

if [ "$CHECK" = 1 ]; then
  cmp -s "$WORK/app-icon.png" "$DESKTOP_MASTER" || { echo "$DESKTOP_MASTER 가 정본에서 나온 것과 달라요 — 다시 만들어 주세요" >&2; exit 1; }
  cmp -s "$WORK/AppIcon-1024.png" "$IOS_ICON" || { echo "$IOS_ICON 가 정본에서 나온 것과 달라요 — 다시 만들어 주세요" >&2; exit 1; }
  for f in $DESKTOP_FILES; do
    cmp -s "$WORK/$f" "$DESKTOP_ICONS/$f" || { echo "$DESKTOP_ICONS/$f 가 정본에서 나온 것과 달라요 — 다시 만들어 주세요" >&2; exit 1; }
  done
  if command -v iconutil >/dev/null 2>&1; then
    ICONSET_CHK=$(mktemp -d)
    trap 'rm -f "$ICONSET_CHK"/check.iconset/*.png; rmdir "$ICONSET_CHK"/check.iconset 2>/dev/null || true; rmdir "$ICONSET_CHK" 2>/dev/null || true; rm -f "$WORK"/*.svg "$WORK"/*.png "$WORK"/*.icns "$WORK"/*.ico; rmdir "$WORK"' EXIT
    iconutil -c iconset "$DESKTOP_ICONS/icon.icns" -o "$ICONSET_CHK/check.iconset" || { echo "$DESKTOP_ICONS/icon.icns 를 iconutil 로 풀지 못했어요" >&2; exit 1; }
    [ "$(ls "$ICONSET_CHK/check.iconset"/*.png | wc -l | tr -d ' ')" = 10 ] || { echo "icon.icns 슬롯 수가 10개가 아니에요" >&2; exit 1; }
  fi
  echo "ok"
  exit 0
fi

mkdir -p "$(dirname "$DESKTOP_MASTER")" "$DESKTOP_ICONS" "$(dirname "$IOS_ICON")"
cp "$WORK/app-icon.png" "$DESKTOP_MASTER"
cp "$WORK/AppIcon-1024.png" "$IOS_ICON"
for f in $DESKTOP_FILES; do
  cp "$WORK/$f" "$DESKTOP_ICONS/$f"
done

WHITE=$(node --input-type=module -e 'console.log(JSON.parse(process.argv[1]).white)' "$MARK_META")
echo "wrote $DESKTOP_MASTER, $DESKTOP_ICONS/* (17 files), $IOS_ICON (bg=$BG ring=$WHITE signal=$SIGNAL_DARK)"
