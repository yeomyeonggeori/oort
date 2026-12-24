#!/usr/bin/env python3
"""코메토 층 그림(layers/, 1120 캔버스)에서 웹 · 데스크탑이 쓰는 그림을 떠내요 (#8179).

    python3 docs/brand/cometto/render-web.py

필요: pillow. 결과는 clients/web/src/assets/brand/cometto/ 에 써요. 손으로 고치지 않아요.
층의 자리(%)도 출력해요. 자리가 바뀌면 clients/web/src/design/styles/cometto.css 를 함께 고쳐요.

- 온몸(full)은 층으로 나눠서 움직여요: 바탕 · 꼬리 빛 넷 · 알갱이 여섯 · 멈춘 알갱이 · 눈 여섯.
- 가슴 위(bust · bust-plain)는 눈만 움직이므로 바탕 한 장에 눈 층을 얹어요. 아래와 꼬리 끝은 흐려져요.
- 칸 안을 채우는 멈춘 그림(face · portrait)은 대기 눈까지 그려 넣은 한 장이에요.
"""
import os
from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "..", "..", "..", "clients", "web", "src", "assets", "brand", "cometto")
CANVAS = 1120
EXPRESSIONS = ("idle", "thinking", "happy", "flustered", "working", "sleepy")
# 캔버스에서 잘라 내는 자리 (왼쪽, 위, 한 변). BUST 를 바꾸면 눈 자리도 함께 옮겨요:
# clients/web/src/design/styles/cometto.css 의 .cometto-gaze (왼쪽 16/880, 위 4/880, 크기 1120/880).
BUST = (-16, -4, 880)
# 얼굴은 모자 끝과 방울까지 담는 가장 작은 자리예요 (#8126, owner 2026-12-23 「꼭 맞게」). 캔버스 밖으로 나가는 곳은 바탕이 채워요.
FACE = (16, -78, 880)
# 얼굴 칸의 바탕, 위 → 아래. 앱 아이콘과 같은 밤하늘이라 하늘색 모자가 밝은 화면에서도 묻히지 않아요.
FACE_GROUND = ((24, 33, 74), (58, 49, 102))


def layer(name):
    return Image.open(os.path.join(HERE, "layers", name + ".png")).convert("RGBA")


def smooth(v, a, b):
    t = min(1.0, max(0.0, (v - a) / (b - a)))
    return t * t * (3 - 2 * t)


def save(im, name, quality):
    path = os.path.join(OUT, name + ".webp")
    im.save(path, quality=quality, method=6, alpha_quality=90)
    return os.path.getsize(path)


def trimmed(name, scale, quality, out=None):
    """빈 둘레를 걷고 줄여요. 층의 자리는 캔버스의 % 로 돌려줘요."""
    im = layer(name)
    x0, y0, x1, y1 = im.getchannel("A").point(lambda v: 255 if v > 3 else 0).getbbox()
    x0, y0, x1, y1 = max(0, x0 - 2), max(0, y0 - 2), min(CANVAS, x1 + 2), min(CANVAS, y1 + 2)
    im = im.crop((x0, y0, x1, y1))
    size = save(im.resize((round(im.width * scale), round(im.height * scale)), Image.LANCZOS), out or name, quality)
    place = [round(v / CANVAS * 100, 3) for v in (x0, y0, x1 - x0, y1 - y0)]
    print(f"{out or name:16} left {place[0]}%  top {place[1]}%  width {place[2]}%  height {place[3]}%  {size}B")


def cut(im, frame):
    x, y, side = frame
    return im.crop((x, y, x + side, y + side))


def ground(side):
    column = Image.new("RGB", (1, side))
    column.putdata([tuple(round(a + (b - a) * y / (side - 1)) for a, b in zip(*FACE_GROUND)) for y in range(side)])
    return column.resize((side, side)).convert("RGBA")


def face(base, side):
    """칸 안을 채우는 얼굴: 밤하늘 위에 꼭 맞게 자른 멈춘 그림."""
    figure = cut(Image.alpha_composite(base, layer("eyes-idle")), FACE).resize((side, side), Image.LANCZOS)
    return Image.alpha_composite(ground(side), figure)


def fade_bust(im):
    """가슴 위의 아래쪽과 꼬리 끝을 흐려요 (값은 캔버스 좌표)."""
    x0, y0, side = BUST
    rows = [1 - smooth(y0 + y, 758, 863) for y in range(side)]
    tail = [smooth(y0 + y, 518, 658) for y in range(side)]
    cols = [smooth(x0 + x, 759, 864) for x in range(side)]
    alpha = im.getchannel("A")
    mask = Image.new("L", im.size)
    mask.putdata([round(255 * rows[y] * (1 - cols[x] * tail[y])) for y in range(side) for x in range(side)])
    black = Image.new("L", im.size)
    im.putalpha(Image.composite(alpha, black, mask))
    return im


def main():
    os.makedirs(OUT, exist_ok=True)
    for theme in ("light", "dark"):
        base = layer("base-" + theme)
        trimmed("base-" + theme, 0.75, 86, "full-" + theme)
        dusty = Image.alpha_composite(base, Image.composite(layer("dust-still"), Image.new("RGBA", base.size), base.getchannel("A")))
        for name, body, px in (("bust", dusty, 336), ("bust-plain", base, 160)):
            im = fade_bust(cut(body, BUST)).resize((px, px), Image.LANCZOS)
            print(f"{name}-{theme:12} {save(im, f'{name}-{theme}', 88)}B")
        portrait = fade_bust(cut(Image.alpha_composite(dusty, layer("eyes-idle")), BUST)).resize((336, 336), Image.LANCZOS)
        print(f"portrait-{theme:12} {save(portrait, 'portrait-' + theme, 88)}B")
        print(f"face-{theme:12} {save(face(base, 168), 'face-' + theme, 90)}B")
    for e in EXPRESSIONS:
        trimmed("eyes-" + e, 0.75, 86)
    for i in range(1, 7):
        trimmed(f"dust-{i}", 0.75, 86)
    trimmed("dust-still", 0.75, 86)
    for i in range(1, 5):
        trimmed(f"glow-{i}", 0.375, 80)


if __name__ == "__main__":
    main()
