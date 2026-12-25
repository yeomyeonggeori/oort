#!/usr/bin/env bash
# 앱 아이콘(render_app_icons.sh)과 메뉴 막대(render_tray_icons.sh)가 원본에서 나온 그대로인지 본다(#7642, #8158).
#   - 커밋된 파일 = 원본에서 다시 만든 파일
#   - 크기마다 별 수가 다르고, 작은 크기는 얼굴을 당긴 그림이다
#   - 맥 타일 격자 · 폰 세 판 · maskable 안전 원 · icns/ico 안의 그림
#   - 맥에서 고르는 아이콘: 독에 입히는 그림은 앱 아이콘과 같은 자리, 화면의 작은 그림은 여섯
#   - 원본이나 결과가 바뀌면 --check가 잡는다
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$ROOT/scripts/desktop/render_app_icons.sh"

pass() { printf 'PASS: %s\n' "$1"; }
fail() { printf 'FAIL: %s\n' "$1" >&2; exit 1; }

bash "$SCRIPT" --check >/dev/null || fail "앱 아이콘이 원본에서 나온 것과 달라요"
bash "$ROOT/scripts/desktop/render_tray_icons.sh" --check >/dev/null || fail "메뉴 막대 아이콘이 원본에서 나온 것과 달라요"
pass "커밋된 아이콘이 원본에서 나온 그대로"

python3 - "$ROOT" <<'PY'
import os, shutil, struct, subprocess, sys, tempfile, zlib

root = sys.argv[1]
ICONS = os.path.join(root, "clients/desktop/src-tauri/icons")
IOS = os.path.join(root, "clients/mobile/ios/MomoMobile/Images.xcassets/AppIcon.appiconset")
WEB = os.path.join(root, "clients/web/public")


def decode(data):
    """PNG 바이트 → (한 변, 색 유형, [(r, g, b, a)])."""
    pos, idat = 8, bytearray()
    while pos < len(data):
        ln, tag = struct.unpack(">I4s", data[pos : pos + 8])
        body = data[pos + 8 : pos + 8 + ln]
        if tag == b"IHDR":
            w, h, depth, ct = struct.unpack(">IIBB", body[:10])
        elif tag == b"IDAT":
            idat += body
        pos += 12 + ln
    assert w == h and depth == 8 and ct in (2, 6), (w, h, depth, ct)
    bpp, raw, i, prev, px = {2: 3, 6: 4}[ct], zlib.decompress(bytes(idat)), 0, None, []
    stride = w * bpp
    prev = bytes(stride)
    for _ in range(h):
        ft, row = raw[i], bytearray(raw[i + 1 : i + 1 + stride])
        i += 1 + stride
        for x in range(stride if ft else 0):
            a = row[x - bpp] if x >= bpp else 0
            b = prev[x]
            c = prev[x - bpp] if x >= bpp else 0
            if ft == 4:
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                a = a if pa <= pb and pa <= pc else (b if pb <= pc else c)
            row[x] = (row[x] + {1: a, 2: b, 3: (a + b) >> 1, 4: a}[ft]) & 0xFF
        prev = bytes(row)
        px += [(row[x], row[x + 1], row[x + 2], row[x + 3] if bpp == 4 else 255) for x in range(0, stride, bpp)]
    return w, ct, px


read = lambda *p: open(os.path.join(*p), "rb").read()


def blobs(n, px, test):
    """test를 만족하는 이어진 덩어리들."""
    left = {i for i, p in enumerate(px) if test(p)}
    out = []
    while left:
        stack, blob = [left.pop()], []
        while stack:
            i = stack.pop()
            blob.append(i)
            for j in (i - 1, i + 1, i - n, i + n):
                if j in left:
                    left.discard(j)
                    stack.append(j)
        out.append(blob)
    return out


def stars(n, px):
    """위쪽 하늘의 밝은 점. 거기 하늘은 붉은 기가 거의 없고, 후드와 방울은 이어진 큰 덩어리다."""
    warm = blobs(n, px, lambda p: p[3] == 255 and p[0] > 60)
    return [b for b in warm if max(b) // n < n * 0.45 and len(b) < (n / 1024) ** 2 * 1600 + 9]


# 별: 256부터 여덟, 96부터 넷, 48부터 둘, 그 아래는 없음
for name, want in (("icon.png", 8), ("128x128.png", 4), ("64x64.png", 2), ("32x32.png", 0)):
    n, ct, px = decode(read(ICONS, name))
    got = len(stars(n, px))
    assert ct == 6 and got == want, f"{name}: 별 {got}개(기대 {want})"

# 작은 크기는 얼굴을 당긴다: 어두운 얼굴 창이 타일에서 차지하는 몫이 큰 판보다 크다
def window(data):
    n, _, px = decode(data)
    tile = sum(p[3] > 127 for p in px)
    return max(map(len, blobs(n, px, lambda p: p[3] == 255 and max(p[:3]) < 60))) / tile

wide, close = window(read(ICONS, "64x64.png")), window(read(ICONS, "32x32.png"))
assert close > wide * 1.4, f"32px 얼굴 창 {close:.3f} 이 64px {wide:.3f} 보다 충분히 크지 않아요"

# 맥 격자: 1024 캔버스 가운데 824 타일
mac = read(root, "clients/desktop/src-tauri/app-icon.png")
n, ct, px = decode(mac)
ys = [i // n for i, p in enumerate(px) if p[3] > 0]
xs = [i % n for i, p in enumerate(px) if p[3] > 0]
assert (n, min(xs), min(ys), max(xs), max(ys)) == (1024, 100, 100, 923, 923), (n, min(xs), min(ys), max(xs), max(ys))

# 맥에서 고르는 아이콘(설정 › 모양): 독에 입히는 다섯은 앱 아이콘 512와 같은 자리에 앉고, 화면의 그림은 여섯이 두 크기다
CHOICES = os.path.join(ICONS, "choices")
THUMBS = os.path.join(root, "clients/web/src/assets/brand/app-icons")
names = ["clear", "dark", "light", "ring", "ring2"]
assert sorted(os.listdir(CHOICES)) == [f"mac-{k}.png" for k in names], sorted(os.listdir(CHOICES))
assert sorted(os.listdir(THUMBS)) == sorted(f"app-icon-{k}{s}.png" for k in names + ["night"] for s in ("", "-256")), sorted(os.listdir(THUMBS))
_, _, bundled = decode(read(ICONS, "icon.png"))
seen = set()
for k in names:
    n, ct, px = decode(read(CHOICES, f"mac-{k}.png"))
    assert (n, ct) == (512, 6) and all((p[3] > 0) == (q[3] > 0) for p, q in zip(px, bundled)), f"mac-{k}: 앱 아이콘과 타일 자리가 달라요"
    seen.add(tuple(px))
assert len(seen) == len(names), "고르는 아이콘 가운데 같은 그림이 있어요"
for name, size in [(k + s, z) for k in names + ["night"] for s, z in (("", 108), ("-256", 256))]:
    n, ct, px = decode(read(THUMBS, f"app-icon-{name}.png"))
    assert (n, ct, px[0][3], px[n // 2][3]) == (size, 6, 0, 255), f"app-icon-{name}: {(n, ct, px[0], px[n // 2])}"

# 폰: 보통은 알파 없음, 어둡게는 모서리가 투명, 색조는 회색
n, ct, px = decode(read(IOS, "AppIcon-1024.png"))
assert (n, ct, len(stars(n, px))) == (1024, 2, 4), (n, ct, len(stars(n, px)))
n, ct, px = decode(read(IOS, "AppIcon-1024-dark.png"))
assert (n, ct, px[0][3]) == (1024, 6, 0), (n, ct, px[0])
n, ct, px = decode(read(IOS, "AppIcon-1024-tinted.png"))
assert (n, ct) == (1024, 2) and all(p[0] == p[1] == p[2] for p in px), "색조 판에 색이 있어요"

# maskable: 얼굴 창이 지름 80% 원 안, 몸과 꼬리는 아래·오른쪽 끝까지
n, ct, px = decode(read(WEB, "icon-maskable-512.png"))
face = max(blobs(n, px, lambda p: max(p[:3]) < 60), key=len)
reach = max(((i % n + 0.5 - n / 2) ** 2 + (i // n + 0.5 - n / 2) ** 2) ** 0.5 for i in face) / n
assert ct == 2 and reach <= 0.4, f"얼굴 창이 안전 원 밖이에요: {reach:.4f}"
blue = lambda p: p[2] > 200 and p[2] > p[0] + 40
orange = lambda p: p[0] > 220 and p[0] > p[2] + 60
assert any(map(blue, px[-n:])) and orange(px[-1]), "몸이나 꼬리가 가장자리에 닿지 않아요"

# icns · ico 안의 그림이 낱장 PNG와 같다
icns, pos, chunk = read(ICONS, "icon.icns"), 8, {}
while pos < len(icns):
    tag, ln = struct.unpack(">4sI", icns[pos : pos + 8])
    chunk[tag] = icns[pos + 8 : pos + ln]
    pos += ln
for tag, want in {b"ic10": mac, b"ic11": read(ICONS, "32x32.png"), b"ic12": read(ICONS, "64x64.png"),
                  b"ic07": read(ICONS, "128x128.png"), b"ic08": read(ICONS, "128x128@2x.png"), b"ic09": read(ICONS, "icon.png")}.items():
    assert chunk[tag] == want, f"icns {tag} 그림이 낱장과 달라요"
ico = read(ICONS, "icon.ico")
layer = {}
for i in range(struct.unpack("<HHH", ico[:6])[2]):
    w, _, _, _, _, _, size, off = struct.unpack("<BBBBHHII", ico[6 + i * 16 : 22 + i * 16])
    layer[w or 256] = ico[off : off + size]
assert sorted(layer) == [16, 24, 32, 48, 64, 256] and layer[32] == read(ICONS, "32x32.png"), sorted(layer)
if shutil.which("iconutil"):  # 16·32px 칸은 압축 방식이 달라서 맥이 읽는 결과로 견준다
    tmp = tempfile.mkdtemp()
    try:
        out = os.path.join(tmp, "x.iconset")
        subprocess.run(["iconutil", "-c", "iconset", os.path.join(ICONS, "icon.icns"), "-o", out], check=True)
        assert len(os.listdir(out)) == 10, os.listdir(out)
        for name, want in (("icon_16x16.png", layer[16]), ("icon_32x32.png", layer[32])):
            assert decode(read(out, name))[2] == decode(want)[2], f"{name} 픽셀이 달라요"
    finally:
        shutil.rmtree(tmp)
PY
pass "별 수 · 작은 크기 · 맥 격자 · 고르는 아이콘 · 폰 세 판 · maskable · icns/ico"

# 사본에서 바꿔 보면 --check가 잡아야 한다
SANDBOX=$(mktemp -d)
trap 'python3 -c "import shutil, sys; shutil.rmtree(sys.argv[1], ignore_errors=True)" "$SANDBOX"' EXIT
copy() {
  mkdir -p "$1"
  (cd "$ROOT" && tar cf - docs/brand/cometto/app-icon clients/desktop/src-tauri/app-icon.png clients/desktop/src-tauri/icons \
    clients/mobile/ios/MomoMobile/Images.xcassets/AppIcon.appiconset clients/mobile/src/design/brand/app-icon-notify.png \
    clients/web/public/*.png clients/web/src/assets/brand/app-icons) | tar xf - -C "$1"
}
expect_fail() {
  if OORT_APP_ICON_ROOT="$2" bash "$SCRIPT" --check >/dev/null 2>&1; then fail "바뀐 것을 놓쳤어요: $1"; fi
  pass "바뀐 것을 잡아요: $1"
}
copy "$SANDBOX/base"
OORT_APP_ICON_ROOT="$SANDBOX/base" bash "$SCRIPT" --check >/dev/null || fail "그대로 베낀 사본이 실패했어요"
copy "$SANDBOX/art"
cp "$ROOT/docs/brand/cometto/K6-flat-dark.png" "$SANDBOX/art/docs/brand/cometto/app-icon/cometto.png"
expect_fail "원본 그림" "$SANDBOX/art"
copy "$SANDBOX/choice"
cp "$ROOT/docs/brand/cometto/app-icon/choices/ring2.png" "$SANDBOX/choice/docs/brand/cometto/app-icon/choices/ring.png"
expect_fail "고르는 아이콘의 원본" "$SANDBOX/choice"
copy "$SANDBOX/thumb"
printf 'x' >> "$SANDBOX/thumb/clients/web/src/assets/brand/app-icons/app-icon-clear.png"
expect_fail "화면의 작은 그림" "$SANDBOX/thumb"
copy "$SANDBOX/out"
printf 'x' >> "$SANDBOX/out/clients/mobile/ios/MomoMobile/Images.xcassets/AppIcon.appiconset/AppIcon-1024-tinted.png"
expect_fail "나온 그림" "$SANDBOX/out"

echo "ALL PASS"
