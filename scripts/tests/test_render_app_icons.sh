#!/usr/bin/env bash
# scripts/desktop/render_app_icons.sh 의 정본 일치·형식·기하·변조 탐지를 검증한다(#7642).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$ROOT/scripts/desktop/render_app_icons.sh"

pass() { printf 'PASS: %s\n' "$1"; }
fail() { printf 'FAIL: %s\n' "$1" >&2; exit 1; }

# 1. 실제 저장소에서 --check 통과 + 트레이 아이콘 무변경 확인
bash "$SCRIPT" --check >/dev/null || fail "실제 저장소에서 render_app_icons.sh --check 가 실패했어요"
pass "실제 저장소 render_app_icons.sh --check 통과"

bash "$ROOT/scripts/desktop/render_tray_icons.sh" --check >/dev/null || fail "트레이 아이콘 check 가 실패했어요"
pass "메뉴 막대(트레이) 아이콘 무변경 확인"

# 2. 픽셀·기하·형식 실측(1024 데스크탑·iOS, 32/16 광학 보정판, icns/ico 내부 슬롯)
python3 - "$ROOT" <<'PY'
import os, struct, sys, zlib

root = sys.argv[1]

def decode_png(path):
    data = open(path, "rb").read()
    assert data[:8] == b"\x89PNG\r\n\x1a\n", f"{path}: bad sig"
    pos = 8
    chunks = []
    idat = bytearray()
    while pos < len(data):
        ln = struct.unpack(">I", data[pos:pos+4])[0]
        ct = data[pos+4:pos+8]
        body = data[pos+8:pos+8+ln]
        chunks.append(ct)
        if ct == b"IHDR":
            w, h, bd, color_type, comp, filt, interlace = struct.unpack(">IIBBBBB", body)
        elif ct == b"IDAT":
            idat.extend(body)
        pos += 12 + ln
    raw = zlib.decompress(bytes(idat))
    bpp = {2: 3, 6: 4}[color_type]
    stride = w * bpp
    prev = bytes(stride)
    rows = []
    i = 0
    for _y in range(h):
        ft = raw[i]; i += 1
        row = bytearray(raw[i:i+stride]); i += stride
        if ft == 1:
            for x in range(bpp, stride): row[x] = (row[x] + row[x-bpp]) & 0xFF
        elif ft == 2:
            for x in range(stride): row[x] = (row[x] + prev[x]) & 0xFF
        elif ft == 3:
            for x in range(stride):
                a = row[x-bpp] if x >= bpp else 0
                row[x] = (row[x] + ((a + prev[x]) >> 1)) & 0xFF
        elif ft == 4:
            for x in range(stride):
                a = row[x-bpp] if x >= bpp else 0
                b = prev[x]
                c = prev[x-bpp] if x >= bpp else 0
                p = a + b - c
                pa, pb, pc = abs(p-a), abs(p-b), abs(p-c)
                row[x] = (row[x] + (a if pa <= pb and pa <= pc else (b if pb <= pc else c))) & 0xFF
        prev = bytes(row)
        rows.append(prev)
    return w, h, color_type, chunks, rows

BG = (0x1B, 0x1E, 0x25)
WHITE = (0xFF, 0xFF, 0xFF)
SIGNAL = (0xFF, 0x8A, 0x4C)

def px(rows, ct, x, y):
    bpp = 4 if ct == 6 else 3
    o = x * bpp
    return (rows[y][o], rows[y][o+1], rows[y][o+2], rows[y][o+3] if ct == 6 else 255)

def mark_bbox(w, h, ct, rows, tile_lo, tile_hi):
    minx, miny, maxx, maxy = w, h, -1, -1
    has_white = False
    has_signal = False
    for y in range(tile_lo, tile_hi):
        for x in range(tile_lo, tile_hi):
            r, g, b, a = px(rows, ct, x, y)
            if a < 255:
                continue
            if (r, g, b) == WHITE:
                has_white = True
            if (r, g, b) == SIGNAL:
                has_signal = True
            if abs(r - BG[0]) + abs(g - BG[1]) + abs(b - BG[2]) > 30:
                if x < minx: minx = x
                if x > maxx: maxx = x
                if y < miny: miny = y
                if y > maxy: maxy = y
    return minx, miny, maxx, maxy, has_white, has_signal

# 데스크탑 1024 원본 검증
mac_path = os.path.join(root, "clients/desktop/src-tauri/app-icon.png")
w, h, ct, chunks, rows = decode_png(mac_path)
assert (w, h, ct) == (1024, 1024, 6), f"app-icon 형식 오류: {(w, h, ct)}"
assert b"sRGB" in chunks, "app-icon sRGB 청크 누락"
aminx, aminy, amaxx, amaxy = w, h, -1, -1
for y in range(h):
    row = rows[y]
    for x in range(w):
        if row[x*4+3] > 0:
            if x < aminx: aminx = x
            if x > amaxx: amaxx = x
            if y < aminy: aminy = y
            if y > amaxy: amaxy = y
assert (aminx, aminy, amaxx, amaxy) == (100, 100, 923, 923), f"macOS 824 격자 벗어남: {(aminx, aminy, amaxx, amaxy)}"
assert px(rows, ct, 150, 512)[:3] == BG, f"바탕 색 불일치: {px(rows, ct, 150, 512)}"
mx0, my0, mx1, my1, hw, hs = mark_bbox(w, h, ct, rows, 100, 924)
assert hw and hs, "데스크탑 마크에 흰색 고리 또는 신호 주황 칩이 없어요"
mw = mx1 - mx0 + 1
mh = my1 - my0 + 1
ratio = mw / 824.0
assert 0.59 <= ratio <= 0.61, f"데스크탑 마크 폭 비율이 60%에서 벗어남: {ratio:.4f}"
assert abs((mx0 + mx1) / 2.0 - 511.5) <= 1.5 and abs((my0 + my1) / 2.0 - 511.5) <= 1.5, "데스크탑 마크 중앙 정렬 벗어남"

# iOS 1024 원본 검증
ios_path = os.path.join(root, "clients/mobile/ios/MomoMobile/Images.xcassets/AppIcon.appiconset/AppIcon-1024.png")
w, h, ct, chunks, rows = decode_png(ios_path)
assert (w, h, ct) == (1024, 1024, 2), f"iOS 아이콘 형식 오류: {(w, h, ct)}"
assert b"sRGB" in chunks and b"tRNS" not in chunks, "iOS 아이콘 sRGB/tRNS 오류"
assert px(rows, ct, 0, 0)[:3] == BG and px(rows, ct, 1023, 1023)[:3] == BG, "iOS 모서리 바탕 색 불일치"
mx0, my0, mx1, my1, hw, hs = mark_bbox(w, h, ct, rows, 0, 1024)
assert hw and hs, "iOS 마크에 흰색 고리 또는 신호 주황 칩이 없어요"
ratio_ios = (mx1 - mx0 + 1) / 1024.0
assert 0.59 <= ratio_ios <= 0.61, f"iOS 마크 폭 비율이 60%에서 벗어남: {ratio_ios:.4f}"
assert abs((mx0 + mx1) / 2.0 - 511.5) <= 1.5 and abs((my0 + my1) / 2.0 - 511.5) <= 1.5, "iOS 마크 중앙 정렬 벗어남"

# icon.icns 내부 슬롯·크기·실제 디코드 픽셀 검증(16·32 is32/il32 포함 오차 0)
icns_path = os.path.join(root, "clients/desktop/src-tauri/icons/icon.icns")
icns_data = open(icns_path, "rb").read()
assert icns_data[:4] == b"icns"
pos = 8
icns_chunks = {}
while pos < len(icns_data):
    tag, ln = struct.unpack(">4sI", icns_data[pos:pos+8])
    icns_chunks[tag] = icns_data[pos+8:pos+ln]
    pos += ln
expected_png_icns = {
    b"ic11": 32, b"ic12": 64,
    b"ic07": 128, b"ic13": 256, b"ic08": 256, b"ic14": 512,
    b"ic09": 512, b"ic10": 1024,
}
assert set(icns_chunks.keys()) == set(expected_png_icns.keys()) | {b"is32", b"s8mk", b"il32", b"l8mk"}, f"icns 슬롯 목록 불일치: {icns_chunks.keys()}"
for tag, sz in expected_png_icns.items():
    blob = icns_chunks[tag]
    assert blob[:8] == b"\x89PNG\r\n\x1a\n"
    bw, bh = struct.unpack(">II", blob[16:24])
    assert (bw, bh) == (sz, sz), f"icns {tag} 크기 오류: {(bw, bh)}"
assert icns_chunks[b"ic10"] == open(mac_path, "rb").read(), "icns 1024 슬롯이 app-icon.png 와 달라요"
assert icns_chunks[b"ic11"] == open(os.path.join(root, "clients/desktop/src-tauri/icons/32x32.png"), "rb").read()

# icon.ico 6층 확인
ico_data = open(os.path.join(root, "clients/desktop/src-tauri/icons/icon.ico"), "rb").read()
res, typ, count = struct.unpack("<HHH", ico_data[:6])
assert (res, typ, count) == (0, 1, 6), f"ico 헤더 오류: {(res, typ, count)}"
ico_sizes = []
ico_blobs = {}
for i in range(count):
    dw, dh, _, _, _, bpp, sz_b, off = struct.unpack("<BBBBHHII", ico_data[6+i*16:6+(i+1)*16])
    dim = dw or 256
    ico_sizes.append(dim)
    blob = ico_data[off:off+sz_b]
    assert blob[:8] == b"\x89PNG\r\n\x1a\n"
    bw, bh = struct.unpack(">II", blob[16:24])
    assert (bw, bh) == (dim, dim)
    ico_blobs[dim] = blob
assert ico_sizes == [32, 16, 24, 48, 64, 256], f"ico 층 구성 불일치: {ico_sizes}"

# macOS iconutil 로 실제 icon.icns 를 풀어 16·32 포함 전 슬롯의 픽셀이 원본과 0 오차로 일치하는지 검증
import shutil, subprocess, tempfile
if shutil.which("iconutil"):
    tmp_icns = tempfile.mkdtemp()
    try:
        out_set = os.path.join(tmp_icns, "chk.iconset")
        subprocess.run(["iconutil", "-c", "iconset", icns_path, "-o", out_set], check=True)
        open(os.path.join(tmp_icns, "ref16.png"), "wb").write(ico_blobs[16])
        slot_refs = {
            "icon_16x16.png": os.path.join(tmp_icns, "ref16.png"),
            "icon_16x16@2x.png": os.path.join(root, "clients/desktop/src-tauri/icons/32x32.png"),
            "icon_32x32.png": os.path.join(root, "clients/desktop/src-tauri/icons/32x32.png"),
            "icon_32x32@2x.png": os.path.join(root, "clients/desktop/src-tauri/icons/64x64.png"),
            "icon_128x128.png": os.path.join(root, "clients/desktop/src-tauri/icons/128x128.png"),
            "icon_128x128@2x.png": os.path.join(root, "clients/desktop/src-tauri/icons/128x128@2x.png"),
            "icon_256x256.png": os.path.join(root, "clients/desktop/src-tauri/icons/128x128@2x.png"),
            "icon_256x256@2x.png": os.path.join(root, "clients/desktop/src-tauri/icons/icon.png"),
            "icon_512x512.png": os.path.join(root, "clients/desktop/src-tauri/icons/icon.png"),
            "icon_512x512@2x.png": mac_path,
        }
        for slot_name, ref_path in slot_refs.items():
            sw, sh, sct, _, srows = decode_png(os.path.join(out_set, slot_name))
            rw, rh, rct, _, rrows = decode_png(ref_path)
            assert (sw, sh, sct) == (rw, rh, rct), f"icns 추출 {slot_name} 형식 불일치"
            diff = max(abs(a - b) for r1, r2 in zip(srows, rrows) for a, b in zip(r1, r2))
            assert diff == 0, f"icns 추출 {slot_name} 픽셀 손상 감지: max_diff={diff}"
    finally:
        shutil.rmtree(tmp_icns)

print(f"metrics: desktop_mark={mw}x{mh} ({ratio*100:.2f}% of 824), ios_mark={mx1-mx0+1}x{my1-my0+1} ({ratio_ios*100:.2f}% of 1024)")
PY
pass "픽셀·기하·icns/ico 컨테이너 실측 통과"

# 2-b. 16·32px 아이콘이 작은 마크 정본(oort-mark-small-black.svg)으로 그려졌는지 정본과 직접 대조
verify_small_canonical() {
  local target_root="$1"
  python3 - "$target_root" <<'PY'
import json, os, re, shutil, struct, subprocess, sys, tempfile, zlib

root = sys.argv[1]
small_svg_path = os.path.join(root, "docs/brand/mark/oort-mark-small-black.svg")
reg_svg_path = os.path.join(root, "docs/brand/mark/oort-mark-black.svg")
mark_script = os.path.join(root, "clients/web/scripts/brand-mark.mjs")

def extract_paths(path):
    return re.findall(r'<path\b[^>]*\sd="([^"]+)"', open(path, encoding="utf-8").read())

small_paths = extract_paths(small_svg_path)
reg_paths = extract_paths(reg_svg_path)
assert len(small_paths) == 2 and len(reg_paths) == 2, "마크 SVG 정본 path 수가 2개가 아니에요"
assert small_paths != reg_paths, "small 정본과 regular 정본 path가 같아요"

meta = json.loads(subprocess.check_output([
    "node", "--input-type=module", "-e",
    'import { pathToFileURL } from "node:url";'
    'const mod = await import(pathToFileURL(process.argv[2]).href);'
    'const s = (b) => ({ w: b.right - b.left, cx: (b.left + b.right)/2, cy: (b.top + b.bottom)/2 });'
    'console.log(JSON.stringify({ small: s(mod.buildMark(mod.PARAMS.small).dims.bbox), reg: s(mod.buildMark(mod.PARAMS.regular).dims.bbox) }));',
    "--", "meta", mark_script,
], text=True))

def decode_rgba_bytes(data):
    assert data[:8] == b"\x89PNG\r\n\x1a\n", "PNG 시그니처 오류"
    pos, idat, ihdr = 8, bytearray(), None
    while pos < len(data):
        ln = struct.unpack(">I", data[pos:pos+4])[0]
        ct, body = data[pos+4:pos+8], data[pos+8:pos+8+ln]
        if ct == b"IHDR":
            ihdr = struct.unpack(">IIBBBBB", body)
        elif ct == b"IDAT":
            idat.extend(body)
        pos += 12 + ln
    w, h, bd, ct, _, _, _ = ihdr
    assert bd == 8 and ct == 6, f"RGBA PNG가 아니에요: depth={bd} ct={ct}"
    raw = zlib.decompress(bytes(idat))
    bpp, stride = 4, w * 4
    prev, out, i = bytes(stride), bytearray(), 0
    for _ in range(h):
        ft = raw[i]; i += 1
        row = bytearray(raw[i:i+stride]); i += stride
        if ft == 1:
            for x in range(bpp, stride): row[x] = (row[x] + row[x-bpp]) & 0xFF
        elif ft == 2:
            for x in range(stride): row[x] = (row[x] + prev[x]) & 0xFF
        elif ft == 3:
            for x in range(stride):
                a = row[x-bpp] if x >= bpp else 0
                row[x] = (row[x] + ((a + prev[x]) >> 1)) & 0xFF
        elif ft == 4:
            for x in range(stride):
                a = row[x-bpp] if x >= bpp else 0
                b = prev[x]
                c = prev[x-bpp] if x >= bpp else 0
                p = a + b - c
                pa, pb, pc = abs(p-a), abs(p-b), abs(p-c)
                row[x] = (row[x] + (a if pa <= pb and pa <= pc else (b if pb <= pc else c))) & 0xFF
        prev = bytes(row)
        out.extend(prev)
    return w, h, bytes(out)

def render_canonical(sz, inset, side, mark_paths, bbox, work_dir, tag):
    radius = side * (185.4 / 824.0)
    scale = (side * 0.60) / bbox["w"]
    tx = (sz / 2.0) - bbox["cx"] * scale
    ty = (sz / 2.0) - bbox["cy"] * scale
    svg = (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {sz} {sz}" width="{sz}" height="{sz}">\n'
        f'  <rect x="{inset}" y="{inset}" width="{side}" height="{side}" rx="{radius:.4f}" ry="{radius:.4f}" fill="#1b1e25"/>\n'
        f'  <g transform="translate({tx:.6f} {ty:.6f}) scale({scale:.8f})" fill-rule="evenodd">\n'
        f'    <path fill="#ffffff" d="{mark_paths[0]}"/>\n'
        f'    <path fill="#ff8a4c" d="{mark_paths[1]}"/>\n'
        f'  </g>\n'
        f'</svg>\n'
    )
    sp = os.path.join(work_dir, f"{tag}-{sz}.svg")
    pp = os.path.join(work_dir, f"{tag}-{sz}.png")
    open(sp, "w", encoding="utf-8").write(svg)
    subprocess.run(["rsvg-convert", "-w", str(sz), "-h", str(sz), sp, "-o", pp], check=True)
    return decode_rgba_bytes(open(pp, "rb").read())[2]

def diff_stats(a, b):
    diffs = [abs(x - y) for x, y in zip(a, b)]
    return max(diffs), sum(diffs) / len(diffs)

tmp = tempfile.mkdtemp()
try:
    ref_small = {}
    ref_reg = {}
    for sz, inset, side in [(16, 1, 14), (32, 2, 28)]:
        ref_small[sz] = render_canonical(sz, inset, side, small_paths, meta["small"], tmp, "small")
        ref_reg[sz] = render_canonical(sz, inset, side, reg_paths, meta["reg"], tmp, "reg")
        mx, mn = diff_stats(ref_small[sz], ref_reg[sz])
        assert mx >= 100 and mn >= 5.0, f"{sz}px small/regular 정본 렌더 구분이 부족해요: max={mx} mean={mn:.2f}"

    def assert_is_small(label, sz, png_bytes):
        w, h, rgba = decode_rgba_bytes(png_bytes)
        assert (w, h) == (sz, sz), f"{label}: 크기 {(w, h)} != {(sz, sz)}"
        mx_s, mn_s = diff_stats(rgba, ref_small[sz])
        mx_r, mn_r = diff_stats(rgba, ref_reg[sz])
        assert mx_s == 0, f"{label}: 작은 마크 정본(oort-mark-small-black.svg)과 달라요 (vs_small max={mx_s} mean={mn_s:.2f}, vs_regular max={mx_r} mean={mn_r:.2f})"
        assert mn_r >= 5.0, f"{label}: 일반 마크와 구분되지 않아요 (vs_regular mean={mn_r:.2f})"

    # 32x32.png
    assert_is_small("icons/32x32.png", 32, open(os.path.join(root, "clients/desktop/src-tauri/icons/32x32.png"), "rb").read())

    # icon.ico 16·32층
    ico_data = open(os.path.join(root, "clients/desktop/src-tauri/icons/icon.ico"), "rb").read()
    count = struct.unpack("<HHH", ico_data[:6])[2]
    ico_blobs = {}
    for i in range(count):
        dw, _, _, _, _, _, sz_b, off = struct.unpack("<BBBBHHII", ico_data[6+i*16:6+(i+1)*16])
        ico_blobs[dw or 256] = ico_data[off:off+sz_b]
    assert_is_small("icon.ico 16px", 16, ico_blobs[16])
    assert_is_small("icon.ico 32px", 32, ico_blobs[32])

    # icon.icns ic11(32px PNG) 및 macOS iconutil 추출 16·32 슬롯
    icns_path = os.path.join(root, "clients/desktop/src-tauri/icons/icon.icns")
    icns_data = open(icns_path, "rb").read()
    pos, icns_chunks = 8, {}
    while pos < len(icns_data):
        tag, ln = struct.unpack(">4sI", icns_data[pos:pos+8])
        icns_chunks[tag] = icns_data[pos+8:pos+ln]
        pos += ln
    assert_is_small("icon.icns ic11(32px)", 32, icns_chunks[b"ic11"])

    if shutil.which("iconutil"):
        out_set = os.path.join(tmp, "small.iconset")
        subprocess.run(["iconutil", "-c", "iconset", icns_path, "-o", out_set], check=True)
        for slot_name, sz in [("icon_16x16.png", 16), ("icon_16x16@2x.png", 32), ("icon_32x32.png", 32)]:
            assert_is_small(f"icon.icns {slot_name}", sz, open(os.path.join(out_set, slot_name), "rb").read())
finally:
    shutil.rmtree(tmp)
PY
}

verify_small_canonical "$ROOT" || fail "16·32px 아이콘이 작은 마크 정본(oort-mark-small-black.svg)과 일치하지 않아요"
pass "16·32px 작은 마크 정본(oort-mark-small-black.svg) 직접 대조 통과"

# 3. 음성 대조(격리된 임시 복제본에서 변조 시 --check 가 반드시 실패해야 함)
SANDBOX=$(mktemp -d)
cleanup() {
  python3 -c 'import shutil, sys; shutil.rmtree(sys.argv[1], ignore_errors=True)' "$SANDBOX"
}
trap cleanup EXIT

make_copy() {
  local dst="$1"
  mkdir -p \
    "$dst/docs/brand/mark" \
    "$dst/clients/web/scripts" \
    "$dst/clients/web/src/design" \
    "$dst/clients/desktop/src-tauri/icons" \
    "$dst/clients/mobile/ios/MomoMobile/Images.xcassets/AppIcon.appiconset"
  cp "$ROOT/docs/brand/mark/oort-mark-black.svg" "$dst/docs/brand/mark/"
  cp "$ROOT/docs/brand/mark/oort-mark-small-black.svg" "$dst/docs/brand/mark/"
  cp "$ROOT/docs/brand/mark/oort-mark-white.svg" "$dst/docs/brand/mark/"
  cp "$ROOT/clients/web/scripts/brand-mark.mjs" "$dst/clients/web/scripts/"
  cp "$ROOT/clients/web/src/design/tokens.css" "$dst/clients/web/src/design/"
  cp "$ROOT/clients/desktop/src-tauri/app-icon.png" "$dst/clients/desktop/src-tauri/"
  cp "$ROOT/clients/desktop/src-tauri/icons/"*.png \
     "$ROOT/clients/desktop/src-tauri/icons/icon.icns" \
     "$ROOT/clients/desktop/src-tauri/icons/icon.ico" \
     "$dst/clients/desktop/src-tauri/icons/"
  cp "$ROOT/clients/mobile/ios/MomoMobile/Images.xcassets/AppIcon.appiconset/AppIcon-1024.png" \
     "$dst/clients/mobile/ios/MomoMobile/Images.xcassets/AppIcon.appiconset/"
}

expect_check_fail() {
  local label="$1"
  local dir="$2"
  if OORT_APP_ICON_ROOT="$dir" bash "$SCRIPT" --check >/dev/null 2>&1; then
    fail "변조를 놓쳤어요: $label"
  fi
  pass "변조 탐지: $label"
}

# 기준 복제본은 통과해야 함
BASE="$SANDBOX/base"
make_copy "$BASE"
OORT_APP_ICON_ROOT="$BASE" bash "$SCRIPT" --check >/dev/null || fail "격리 복제본 기준선이 실패했어요"
pass "격리 복제본 기준선 통과"

# 변조 A: tokens.css 의 --signal 다크 값 변경
C1="$SANDBOX/c1"; make_copy "$C1"
python3 -c 'p=open(__import__("sys").argv[1]).read().replace("#ff8a4c","#00ff00"); open(__import__("sys").argv[1],"w").write(p)' "$C1/clients/web/src/design/tokens.css"
expect_check_fail "tokens.css --signal 다크 값 변조" "$C1"

# 변조 B: tokens.css 의 --surface 다크 값 변경
C2="$SANDBOX/c2"; make_copy "$C2"
python3 -c 'p=open(__import__("sys").argv[1]).read().replace("#1b1e25","#000000"); open(__import__("sys").argv[1],"w").write(p)' "$C2/clients/web/src/design/tokens.css"
expect_check_fail "tokens.css --surface 다크 값 변조" "$C2"

# 변조 C: 데스크탑 app-icon.png 바이트 변조
C3="$SANDBOX/c3"; make_copy "$C3"
printf 'x' >> "$C3/clients/desktop/src-tauri/app-icon.png"
expect_check_fail "app-icon.png 바이트 변조" "$C3"

# 변조 D: iOS AppIcon-1024.png 바이트 변조
C4="$SANDBOX/c4"; make_copy "$C4"
printf 'x' >> "$C4/clients/mobile/ios/MomoMobile/Images.xcassets/AppIcon.appiconset/AppIcon-1024.png"
expect_check_fail "AppIcon-1024.png 바이트 변조" "$C4"

# 변조 E: icon.icns 변조
C5="$SANDBOX/c5"; make_copy "$C5"
printf 'x' >> "$C5/clients/desktop/src-tauri/icons/icon.icns"
expect_check_fail "icon.icns 변조" "$C5"

# 변조 F: icon.ico 변조
C6="$SANDBOX/c6"; make_copy "$C6"
printf 'x' >> "$C6/clients/desktop/src-tauri/icons/icon.ico"
expect_check_fail "icon.ico 변조" "$C6"

# 변조 G: Windows 로고 PNG 변조
C7="$SANDBOX/c7"; make_copy "$C7"
printf 'x' >> "$C7/clients/desktop/src-tauri/icons/Square150x150Logo.png"
expect_check_fail "Square150x150Logo.png 변조" "$C7"

# 변조 H: 마크 SVG 정본 변조
C8="$SANDBOX/c8"; make_copy "$C8"
python3 -c 'p=open(__import__("sys").argv[1]).read().replace("A6 6","A5 5"); open(__import__("sys").argv[1],"w").write(p)' "$C8/docs/brand/mark/oort-mark-black.svg"
expect_check_fail "oort-mark-black.svg path 변조" "$C8"

# 변조 I: 작은 마크 SVG 정본 변조
C9="$SANDBOX/c9"; make_copy "$C9"
python3 -c 'p=open(__import__("sys").argv[1]).read().replace("A3 3","A2 2"); open(__import__("sys").argv[1],"w").write(p)' "$C9/docs/brand/mark/oort-mark-small-black.svg"
expect_check_fail "oort-mark-small-black.svg path 변조" "$C9"

# 변조 J: 16·32 크기를 일반 마크(oort-mark-black.svg)로 잘못 생성해 모두 함께 갱신한 경우 직접 대조가 잡아야 함
C10="$SANDBOX/c10"; make_copy "$C10"
BAD_SCRIPT="$SANDBOX/render_app_icons_regular_for_small.sh"
python3 -c '
import sys
src = open(sys.argv[1], encoding="utf-8").read()
target = "write_svg(svg_p, sz, inset, side, side * RADIUS_RATIO, small)"
assert target in src, "small write_svg target not found"
open(sys.argv[2], "w", encoding="utf-8").write(src.replace(target, target.replace(", small)", ", reg)"), 1))
' "$SCRIPT" "$BAD_SCRIPT"
OORT_APP_ICON_ROOT="$C10" bash "$BAD_SCRIPT" >/dev/null
if verify_small_canonical "$C10" >/dev/null 2>&1; then
  fail "변조를 놓쳤어요: 16·32 크기를 일반 마크(regular)로 잘못 생성한 세트"
fi
pass "변조 탐지: 16·32 크기를 일반 마크(regular)로 잘못 생성한 세트"

echo "ALL PASS"
