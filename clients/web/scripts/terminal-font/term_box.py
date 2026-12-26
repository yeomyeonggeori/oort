"""터미널의 상자 글꼴(Term Box)을 그린다: 상자 그림 글자(U+2500-259F)와 파워라인 네 글자(U+E0B0-E0B3). 외곽선은 모두 여기서 셈한 네모와 호다.

다시 만들기: python3 term_box.py TermBox.ttf && node woff2.mjs TermBox.ttf ../../src/features/workbench/local/fonts/TermBox.woff2
fontTools(4.62.1로 만들었다)는 그릴 때만 쓰고 제품에는 들어가지 않는다. 그림을 고치지 않으면 다시 만든 파일은 바이트까지 같다.

세로로 가는 선과 채운 칸은 줄 밖까지 길게 그린다. xterm이 줄마다 넘친 것을 자르므로 줄 높이가 얼마든 위아래 줄과 끊기지 않는다.
"""
import math
import re
import sys
import unicodedata

from fontTools.fontBuilder import FontBuilder
from fontTools.pens.ttGlyphPen import TTGlyphPen

W, CX, MID, H = 500, 250, 310, 1400          # 칸의 폭 · 가운데 · 줄의 가운데(기준선에서) · 줄 높이
FAR, OVER = 1000, 20                          # 위아래로는 줄 밖까지(줄이 잘라 준다), 옆으로는 이웃과 살짝 겹친다
THIN, THICK, GAP, TWIN = 70, 150, 150, 60     # 가는 선 · 굵은 선 · 두 줄의 사이(가운데끼리) · 두 줄의 굵기
SIDES = {"UP": "u", "DOWN": "d", "LEFT": "l", "RIGHT": "r"}


def one_way(points):
    """외곽선을 모두 한 방향으로 돌린다. 겹친 곳이 비지 않는다."""
    area = sum(a[0] * b[1] - b[0] * a[1] for a, b in zip(points, points[1:] + points[:1]))
    return points if area < 0 else points[::-1]


class Shape:
    def __init__(self):
        self.pen = TTGlyphPen(None)
        self.empty = True

    def poly(self, points):
        points = one_way(points)
        self.pen.moveTo(points[0])
        for p in points[1:]:
            self.pen.lineTo(p)
        self.pen.closePath()
        self.empty = False

    def rect(self, x0, y0, x1, y1):
        if x1 > x0 and y1 > y0:
            self.poly([(round(x0), round(y0)), (round(x0), round(y1)), (round(x1), round(y1)), (round(x1), round(y0))])


def arms(name):
    """'DOWN LIGHT AND RIGHT HEAVY' → {'d': 'L', 'r': 'H'}. 굵기를 말하지 않은 쪽은 앞에서 말한 굵기다."""
    out, lead = {}, None
    kind = {"LIGHT": "L", "SINGLE": "L", "HEAVY": "H", "DOUBLE": "D"}
    for part in name.split(" AND "):
        words = part.split()
        found = [kind[w] for w in words if w in kind]
        style = found[0] if found else None
        lead = lead or style
        for word in words:
            for side in {"HORIZONTAL": "lr", "VERTICAL": "ud"}.get(word, SIDES.get(word, "")):
                out[side] = style
    return {side: style or lead for side, style in out.items()}


def box(s, a):
    thick = {"L": THIN, "H": THICK, "D": TWIN}
    for side, style in a.items():
        flat = side in "lr"                                   # 가로 팔
        sign = 1 if side in "ru" else -1
        cross = [x for x in ("ud" if flat else "lr") if x in a]    # 만나는 팔
        double = any(a[x] == "D" for x in cross)
        wide = max((thick[a[x]] for x in cross), default=0)
        near = CX if flat else MID
        far = (W + OVER if sign > 0 else -OVER) if flat else MID + sign * FAR
        for off in ((GAP / 2, -GAP / 2) if style == "D" else (0,)):
            if not cross:
                start = near
            elif not double:
                start = near - sign * wide / 2
            elif style == "D":
                beside = ("u" if off > 0 else "d") if flat else ("r" if off > 0 else "l")
                start = near + sign * (GAP / 2 - wide / 2 if beside in a else -(GAP / 2 + wide / 2))
            else:
                start = near + sign * (GAP / 2 - wide / 2 if len(cross) == 2 else -(GAP / 2 + wide / 2))
            t = thick[style] / 2
            lo, hi = sorted((start, far))
            if flat:
                s.rect(lo, MID + off - t, hi, MID + off + t)
            else:
                s.rect(CX + off - t, lo, CX + off + t, hi)


def arc(s, a):
    r, t = CX, THIN / 2
    sx, sy = (1 if "r" in a else -1), (1 if "u" in a else -1)
    ox, oy = CX + sx * r, MID + sy * r

    def quarter(radius):
        k = math.tan(math.pi / 8)
        curve = [(-1, 0), (-1, k), (-(0.5 ** 0.5), 0.5 ** 0.5), (-k, 1), (0, 1)]    # 점 · 당기는 점이 번갈아
        return [(round(ox + sx * radius * x), round(oy - sy * radius * y)) for x, y in curve]

    p = one_way(quarter(r + t) + quarter(r - t)[::-1])
    s.pen.moveTo(p[0])
    s.pen.qCurveTo(p[1], p[2])
    s.pen.qCurveTo(p[3], p[4])
    s.pen.lineTo(p[5])
    s.pen.qCurveTo(p[6], p[7])
    s.pen.qCurveTo(p[8], p[9])
    s.pen.closePath()
    s.empty = False
    ylo, yhi = sorted((oy, MID + sy * FAR))
    s.rect(CX - t, ylo, CX + t, yhi)
    xlo, xhi = sorted((ox, W + OVER if sx > 0 else -OVER))
    s.rect(xlo, MID - t, xhi, MID + t)


def dashes(s, name):
    n = {"DOUBLE": 2, "TRIPLE": 3, "QUADRUPLE": 4}[re.search(r"(\w+) DASH", name)[1]]
    t = (THICK if "HEAVY" in name else THIN) / 2
    flat = "HORIZONTAL" in name
    whole = W if flat else H
    for i in range(n):
        lo, hi = whole * (i + 0.2) / n, whole * (i + 0.8) / n
        s.rect(lo, MID - t, hi, MID + t) if flat else s.rect(CX - t, MID - H / 2 + lo, CX + t, MID - H / 2 + hi)


def diagonal(s, up):
    t, e = 46, 40
    y = lambda x: MID + (1 if up else -1) * (x - CX) * H / W
    x0, x1 = -e, W + e
    s.poly([(x0 - t, round(y(x0))), (x0 + t, round(y(x0))), (x1 + t, round(y(x1))), (x1 - t, round(y(x1)))])


def block(s, code):
    top, low, L, R = MID + FAR, MID - FAR, -10, W + 10
    full = lambda x0, x1: s.rect(x0, low, x1, top)
    if code == 0x2580:
        s.rect(L, MID, R, top)
    elif 0x2581 <= code <= 0x2587:
        s.rect(L, low, R, MID - H / 2 + H * (code - 0x2580) / 8)
    elif code == 0x2588:
        full(L, R)
    elif 0x2589 <= code <= 0x258F:
        full(L, W * (0x2590 - code) / 8)
    elif code == 0x2590:
        full(CX, R)
    elif code == 0x2594:
        s.rect(L, MID + H / 2 - H / 8, R, top)
    elif code == 0x2595:
        full(W * 7 / 8, R)
    elif 0x2596 <= code <= 0x259F:                            # 네 조각: a 왼쪽 위 · b 오른쪽 위 · c 왼쪽 아래 · d 오른쪽 아래
        for x in ("c", "d", "a", "acd", "ad", "abc", "abd", "b", "bc", "bcd")[code - 0x2596]:
            s.rect(L if x in "ac" else CX, MID if x in "ab" else low, CX if x in "ac" else R, top if x in "ab" else MID)
    else:                                                     # 음영: 고른 점무늬(4 × 11칸)
        px, py = W / 4, H / 11
        for i in range(4):
            for j in range(11):
                x, y = i * px, MID - H / 2 + j * py
                shift = px / 2 if j % 2 else 0
                if code == 0x2591:
                    s.rect(x + shift, y, x + shift + px / 2, y + py / 2)
                if code == 0x2592:
                    s.rect(x, y, x + px / 2, y + py / 2)
                    s.rect(x + px / 2, y + py / 2, x + px, y + py)
                if code == 0x2593:
                    s.rect(x, y, x + px, y + py / 2)
                    s.rect(x + shift, y + py / 2, x + shift + px / 2, y + py)


def powerline(s, code):
    top, low, t = MID + H / 2 + 20, MID - H / 2 - 20, 40
    right = code in (0xE0B0, 0xE0B1)
    x = lambda v: v if right else W - v
    if code in (0xE0B0, 0xE0B2):
        s.poly([(x(-10), top), (x(W), MID), (x(-10), low)])
    else:
        s.poly([(x(0), top), (x(t * 1.6), top), (x(W), MID), (x(t * 1.6), low), (x(0), low), (x(W - t * 1.6), MID)])


glyphs, cmap = {}, {}
for code in [*range(0x2500, 0x25A0), 0xE0B0, 0xE0B1, 0xE0B2, 0xE0B3]:
    s = Shape()
    if code >= 0xE000:
        powerline(s, code)
    elif code >= 0x2580:
        block(s, code)
    else:
        name = unicodedata.name(chr(code)).replace("BOX DRAWINGS ", "")
        if "DASH" in name:
            dashes(s, name)
        elif "DIAGONAL" in name:
            if "UPPER RIGHT" in name or "CROSS" in name:
                diagonal(s, True)
            if "UPPER LEFT" in name or "CROSS" in name:
                diagonal(s, False)
        elif "ARC" in name:
            arc(s, arms(name.replace("LIGHT ARC ", "")))
        else:
            box(s, arms(name))
    if s.empty:
        raise SystemExit("빈 글자 " + hex(code))
    glyphs[f"u{code:04X}"] = s.pen.glyph()
    cmap[code] = f"u{code:04X}"
blank = TTGlyphPen(None).glyph()
order = [".notdef", *glyphs]
fb = FontBuilder(1000, isTTF=True)
fb.setupGlyphOrder(order)
fb.setupCharacterMap(cmap)
fb.setupGlyf({".notdef": blank, **glyphs})
fb.setupHorizontalMetrics({n: (W, getattr(fb.font["glyf"][n], "xMin", 0)) for n in order})   # 왼쪽 여백이 외곽선과 다르면 글자가 밀린다
fb.setupHorizontalHeader(ascent=850, descent=-230)
fb.setupNameTable({"familyName": "Oort Term Box", "styleName": "Regular", "version": "1.0", "copyright": "Copyright (c) 2026 dawnkim. Apache-2.0."})
fb.setupOS2(sTypoAscender=850, sTypoDescender=-230, usWinAscent=850, usWinDescent=230)
fb.setupPost(isFixedPitch=1)
fb.font["head"].created = fb.font["head"].modified = 3849984000      # 다시 만들어도 같은 파일
fb.font.recalcTimestamp = False
fb.save(sys.argv[1])
print(len(glyphs), "글자")
