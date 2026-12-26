#!/usr/bin/env python3
"""기다리는 코메토(별 굴리기)의 그림을 떠내요 (#8097, 확정 시안 logo-motion B 「굴러와요」).

    python3 docs/brand/cometto/render-wait.py

필요: pillow. 손으로 고치지 않아요. 원본은 폰의 움직임 그림(clients/mobile/src/design/brand/cometto-motion/, 384 칸)이고, 칸의 차례와 시간은
packages/momo-core/src/features/cometto/motion.ts 에 있어요. 새로 그린 것은 없어요.

- 서 있는 두 장(stand: 뜬 눈 · 감은 눈)은 굴리는 그림의 두 칸에서 별을 지운 것이고, 별(ball)은 거기서 떼어 낸 것이에요.
- 폰의 큰 자리(156)는 384 칸을 그대로 써요. 지난 글과 당김의 띠(58)는 3배인 174 칸을 따로 떠요: 작은 자리에 큰 그림을 풀지 않으려는 거예요.
- 웹은 156의 2배인 312 칸이에요.
- 줄 안의 한 색 얼굴(cometto-mini)은 메뉴 막대의 얼굴(app-icon/menubar.svg)의 두건이에요. 눈과 방울은 폰이 따로 그려요: 눈은 감고, 방울은 늦게 따라와요.
  색은 폰이 입혀요(tintColor). 웹은 같은 선을 코드에 들고 있어요(clients/web/src/design/brand/ComettoMini.tsx).
- 켜는 화면(ComettoLaunch)은 앱의 첫 그림과 같은 장면이에요: 굴리기의 첫 칸과 바닥의 점선 셋. 앱이 늘리는 방법(이웃한 두 점 사이를 섞기)으로 늘려서,
  이어받는 순간에 자리도 선명한 정도도 바뀌지 않아요. 자리가 맞는지는 clients/mobile/__tests__/launchFrame.test.tsx 가 지켜요.
"""
import json
import os
import re
from PIL import Image, ImageDraw

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.normpath(os.path.join(HERE, "..", "..", ".."))
PHONE = os.path.join(ROOT, "clients", "mobile", "src", "design", "brand", "cometto-motion")
LAUNCH = os.path.join(ROOT, "clients", "mobile", "ios", "MomoMobile", "Images.xcassets", "ComettoLaunch.imageset")
WEB = os.path.join(ROOT, "clients", "web", "src", "assets", "brand", "cometto", "motion")
FACE = os.path.join(HERE, "app-icon", "menubar.svg")

COLUMNS, CELL = 4, 384
AWAKE, ASLEEP = 7, 8

# 켜는 화면: 로더의 한 변 · 그림을 담는 정사각형의 한 변(pt) · 굴리는 그림의 자리(칸 한 변에 견준 비율, motion.ts 의 COMETTO_ROLL_AT).
HERO, LAUNCH_SIDE = 156, 188
ROLL_AT = (-0.1, -0.035)
# 바닥의 점선 첫 장면(roller.ts 의 FLOOR · FLOOR_TRACKS): 가운데에서 옆으로(칸 한 변에 견준 비율) · 길이의 배수.
DASHES = ((-0.2625, 0.55), (0.0, 1.0), (0.2625, 0.55))
DASH, THICK, LIFT, INK = 18, 3, 1, 0.8
# 밝은 테마의 흐린 글자색. 켜는 화면은 늘 밝은 한 색이다.
INK_MUTED = (0x5A, 0x5C, 0x64)


def sheet(name):
    return Image.open(os.path.join(PHONE, name + ".webp")).convert("RGBA")


def cell(picture, index):
    x, y = index % COLUMNS * CELL, index // COLUMNS * CELL
    return picture.crop((x, y, x + CELL, y + CELL))


def cells(picture):
    return [cell(picture, index) for index in range(picture.size[0] // CELL * (picture.size[1] // CELL))]


def fit(picture, side):
    if picture.size == (side, side):
        return picture
    return picture.convert("RGBa").resize((side, side), Image.LANCZOS).convert("RGBA")


def grid(all_cells, side, columns=COLUMNS):
    rows = -(-len(all_cells) // columns)
    page = Image.new("RGBA", (columns * side, rows * side), (0, 0, 0, 0))
    for index, one in enumerate(all_cells):
        page.paste(fit(one, side), (index % columns * side, index // columns * side))
    return page


def star(roll):
    """굴리는 그림에서 별이 선 자리(칸 안의 가운데와 반지름)."""
    alpha = cell(roll, AWAKE).getchannel("A").point(lambda value: 255 if value > 30 else 0)
    left, top, right, bottom = alpha.crop((0, 262, 116, CELL)).getbbox()
    return (left + right) / 2, (top + bottom) / 2 + 262, max(right - left, bottom - top) / 2


def ball(roll):
    cx, cy, r = star(roll)
    big = 4
    mask = Image.new("L", (CELL * big, CELL * big), 0)
    around = [(cx - r - 0.6) * big, (cy - r - 0.6) * big, (cx + r + 0.6) * big, (cy + r + 0.6) * big]
    ImageDraw.Draw(mask).ellipse(around, fill=255)
    alone = Image.new("RGBA", (CELL, CELL), (0, 0, 0, 0))
    alone.paste(cell(roll, AWAKE), (0, 0), mask.resize((CELL, CELL), Image.LANCZOS))
    x, y, side = int(cx - r - 2), int(cy - r - 2), int(2 * r + 4)
    return alone.crop((x, y, x + side, y + side))


def stand(roll):
    cx, cy, r = star(roll)
    both = []
    for index in (AWAKE, ASLEEP):
        one = cell(roll, index)
        dots = one.load()
        for y in range(int(cy - r) - 4, CELL):
            for x in range(0, int(cx + r) + 6):
                if (x - cx) ** 2 + (y - cy) ** 2 < (r + 2.4) ** 2:
                    dots[x, y] = (0, 0, 0, 0)
        both.append(one)
    return both


def launch(roll, scale):
    """앱의 첫 그림과 같은 점. 그림의 자리는 앱처럼 기기의 점에 맞춘다."""
    side, pane = LAUNCH_SIDE * scale, HERO * scale
    edge = (side - pane) // 2
    left, top = edge + round(ROLL_AT[0] * pane), edge + round(ROLL_AT[1] * pane)
    first = Image.new("RGBA", (CELL + 2, CELL + 2), (0, 0, 0, 0))
    first.paste(cell(roll, 0), (1, 1))
    ratio = CELL / pane
    place = (ratio, 0, 1 - left * ratio, 0, ratio, 1 - top * ratio)
    body = first.convert("RGBa").transform((side, side), Image.AFFINE, place, resample=Image.BILINEAR).convert("RGBA")
    big = 8
    floor = Image.new("L", (side * big, side * big), 0)
    for at, wide in DASHES:
        middle = edge + (0.5 + at) * pane
        half, bottom = DASH * wide * scale / 2, edge + pane - LIFT * scale
        # 앱은 토막을 가로로만 줄인다: 둥근 끝도 함께 눌린다. 두 타원과 네모 하나로 그린다.
        end = THICK / 2 * wide * scale
        draw = ImageDraw.Draw(floor)
        up, down = (bottom - THICK * scale) * big, bottom * big - 1
        for near, far in ((middle - half, middle - half + 2 * end), (middle + half - 2 * end, middle + half)):
            draw.ellipse([near * big, up, far * big - 1, down], fill=round(255 * INK))
        draw.rectangle([(middle - half + end) * big, up, (middle + half - end) * big - 1, down], fill=round(255 * INK))
    dashes = Image.new("RGBA", (side, side), INK_MUTED + (0,))
    dashes.putalpha(floor.resize((side, side), Image.BOX))
    return Image.alpha_composite(dashes, body)


def mini(side):
    """두건만. 얼굴의 둥근 창과 방울이 앉는 자리는 비운다(방울이 흔들려도 닿지 않게 메뉴 막대 판보다 0.33칸 비켜 둔다)."""
    line = re.search(r'<path fill-rule="evenodd" d="([^"]+)"', open(FACE, encoding="utf-8").read()).group(1)
    big = 16
    scale = side * big / 24
    outline, pen = [], (0.0, 0.0)
    for command, args in re.findall(r"([MC])([^MCAZ]*)", line.split("Z")[0]):
        n = [float(value) for value in re.findall(r"-?\d+\.?\d*", args)]
        if command == "M":
            pen = (n[0], n[1])
            outline.append(pen)
            continue
        a, b, c = (n[0], n[1]), (n[2], n[3]), (n[4], n[5])
        for step in range(1, 9):
            t = step / 8
            weights = ((1 - t) ** 3, 3 * (1 - t) ** 2 * t, 3 * (1 - t) * t * t, t**3)
            outline.append(tuple(sum(w * p[k] for w, p in zip(weights, (pen, a, b, c))) for k in (0, 1)))
        pen = c
    page = Image.new("L", (side * big, side * big), 0)
    draw = ImageDraw.Draw(page)
    draw.polygon([(x * scale, y * scale) for x, y in outline], fill=255)
    for cx, cy, r in ((9.375, 14.84, 5.485), (21.3333, 4, 2.75)):
        draw.ellipse([(cx - r) * scale, (cy - r) * scale, (cx + r) * scale, (cy + r) * scale], fill=0)
    face = Image.new("RGBA", (side, side), (0, 0, 0, 0))
    face.putalpha(page.resize((side, side), Image.BOX))
    return face


def write(picture, *path, quality=84):
    where = os.path.join(*path)
    if where.endswith(".webp"):
        picture.save(where, quality=quality, method=6, alpha_quality=95 if quality == 84 else 100)
    else:
        picture.save(where, optimize=True)
    print(os.path.relpath(where, ROOT), picture.size, os.path.getsize(where))


def main():
    roll = sheet("roll")
    rolling, two, one = cells(roll), stand(roll), ball(roll)
    for folder in (LAUNCH, WEB):
        os.makedirs(folder, exist_ok=True)
    write(grid(two, CELL, 2), PHONE, "stand.webp", quality=88)
    write(one, PHONE, "ball.webp", quality=92)
    write(grid(rolling, 174), PHONE, "roll-band.webp")
    write(grid(two, 174, 2), PHONE, "stand-band.webp", quality=88)
    write(fit(one, 50), PHONE, "ball-band.webp", quality=92)
    write(grid(rolling, 312), WEB, "roll.webp")
    for name in ("curious", "tap"):
        write(grid(cells(sheet(name)), 312), WEB, name + ".webp")
    write(grid(two, 312, 2), WEB, "stand.webp", quality=88)
    write(fit(one, 88), WEB, "ball.webp", quality=92)
    for scale, suffix in ((1, ""), (2, "@2x"), (3, "@3x")):
        write(mini(24 * scale), PHONE, "..", f"cometto-mini{suffix}.png")
    images = []
    for scale in (2, 3):
        name = f"cometto-launch@{scale}x.png"
        write(launch(roll, scale), LAUNCH, name)
        images.append({"filename": name, "idiom": "universal", "scale": f"{scale}x"})
    images.insert(0, {"idiom": "universal", "scale": "1x"})
    with open(os.path.join(LAUNCH, "Contents.json"), "w", encoding="utf-8") as contents:
        json.dump({"images": images, "info": {"author": "xcode", "version": 1}}, contents, indent=2, separators=(",", " : "))
        contents.write("\n")


if __name__ == "__main__":
    main()
