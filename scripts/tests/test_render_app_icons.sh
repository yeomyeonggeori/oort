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

echo "ALL PASS"
