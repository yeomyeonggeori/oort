#!/usr/bin/env python3
"""코메토 층 그림(layers/)에서 폰이 쓰는 멈춘 그림을 떠내요 (#8125).

    python3 docs/brand/cometto/render-phone.py

필요: pillow. 결과는 clients/mobile/src/design/brand/ 에 써요. 손으로 고치지 않아요. 자르는 자리는 웹(render-web.py)과 같아요.

- 얼굴(cometto-face)은 칸 안을 채우는 자리예요: 아바타 · 홈 머리 · 부르기 탭. 56pt 의 1 · 2 · 3배.
- 큰 얼굴(cometto-portrait)은 같은 그림의 336px 한 장이에요. 작은 얼굴이 카드 · 프로필의 큰 얼굴로 자라도 그림이 바뀌지 않아요.
- 잠금 화면의 실시간 현황(cometto-badge)은 같은 얼굴의 44pt 1 · 2 · 3배예요. 위젯이 원으로 잘라요. 결과는 clients/mobile/ios/LiveActivity/ 의 그림 묶음에 써요.
밝은 바탕 그림 하나만 써요: 이 크기에서는 어두운 바탕 그림과 눈으로 구별되지 않아요.
"""
import importlib.util
import os

HERE = os.path.dirname(os.path.abspath(__file__))
PHONE = os.path.join(HERE, "..", "..", "..", "clients", "mobile")
OUT = os.path.join(PHONE, "src", "design", "brand")
LOCK = os.path.join(PHONE, "ios", "LiveActivity", "Assets.xcassets", "cometto-badge.imageset")
spec = importlib.util.spec_from_file_location("render_web", os.path.join(HERE, "render-web.py"))
web = importlib.util.module_from_spec(spec)
spec.loader.exec_module(web)


def main():
    base = web.layer("base-light")
    for scale, suffix in ((1, ""), (2, "@2x"), (3, "@3x")):
        side = 56 * scale
        web.face(base, side).save(os.path.join(OUT, f"cometto-face{suffix}.png"), optimize=True)
        web.face(base, 44 * scale).save(os.path.join(LOCK, f"cometto-badge{suffix}.png"), optimize=True)
    web.face(base, 336).save(os.path.join(OUT, "cometto-portrait.png"), optimize=True)
    for name in sorted(os.listdir(OUT)):
        if name.startswith(("cometto-face", "cometto-portrait")) and name.endswith(".png"):
            print(name, os.path.getsize(os.path.join(OUT, name)))


if __name__ == "__main__":
    main()
