#!/usr/bin/env python3
"""코메토 층 그림(layers/)에서 폰이 쓰는 멈춘 그림 둘을 떠내요 (#8125).

    python3 docs/brand/cometto/render-phone.py

필요: pillow. 결과는 clients/mobile/src/design/brand/ 에 써요. 손으로 고치지 않아요. 자르는 자리는 웹(render-web.py)과 같아요.

- 얼굴(cometto-face)은 칸 안을 채우는 자리예요: 아바타 · 홈 머리 · 코메토 단추. 56pt 의 1 · 2 · 3배.
- 가슴 위(cometto-portrait)는 큰 얼굴(프로필 시트 112pt)이에요. 336px 한 장.
밝은 바탕 그림 하나만 써요: 이 크기에서는 어두운 바탕 그림과 눈으로 구별되지 않아요.
"""
import importlib.util
import os
from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "..", "..", "..", "clients", "mobile", "src", "design", "brand")
spec = importlib.util.spec_from_file_location("render_web", os.path.join(HERE, "render-web.py"))
web = importlib.util.module_from_spec(spec)
spec.loader.exec_module(web)


def main():
    base = web.layer("base-light")
    eyes = web.layer("eyes-idle")
    face = web.cut(Image.alpha_composite(base, eyes), web.FACE)
    for scale, suffix in ((1, ""), (2, "@2x"), (3, "@3x")):
        side = 56 * scale
        face.resize((side, side), Image.LANCZOS).save(os.path.join(OUT, f"cometto-face{suffix}.png"), optimize=True)
    dust = Image.composite(web.layer("dust-still"), Image.new("RGBA", base.size), base.getchannel("A"))
    whole = Image.alpha_composite(Image.alpha_composite(base, dust), eyes)
    web.fade_bust(web.cut(whole, web.BUST)).resize((336, 336), Image.LANCZOS).save(os.path.join(OUT, "cometto-portrait.png"), optimize=True)
    for name in sorted(os.listdir(OUT)):
        if name.startswith(("cometto-face", "cometto-portrait")) and name.endswith(".png"):
            print(name, os.path.getsize(os.path.join(OUT, name)))


if __name__ == "__main__":
    main()
