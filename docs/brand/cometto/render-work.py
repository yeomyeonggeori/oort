#!/usr/bin/env python3
"""일하는 코메토의 작은 그림을 묶어요 (#8097, 확정 시안 「일하는 코메토」 A 톡톡 + C 굴리기).

    python3 docs/brand/cometto/render-work.py <그림 폴더> [<그림 폴더> …]

필요: pillow. 손으로 고치지 않아요. 새로 그린 것도 없어요.

- 그림 폴더에는 스킬 `cometto-sprite`의 `tools/small.py`가 낸 시트가 있어요: `<이름>-48@2x.png`처럼 자리의 크기마다 선과 눈을 굵게 한 판이에요.
  큰 그림을 그냥 줄이면 48에서 바깥선이 사라져서, 시안과 같은 이 판을 써요. 톡톡과 굴리기의 이름은 시안의 A · C예요.
- 웹 · 데스크탑은 두 벌이에요: 48 자리와 1:1 목록이 함께 쓰는 96칸(48의 2배), 업무의 96 자리가 쓰는 192칸(96의 2배).
- 폰은 한 벌이에요: 대화의 48과 홈의 62가 함께 쓰는 144칸(48의 3배, 62의 2.3배). 업무의 96은 「시키기」의 384칸을 그대로 써요.
- 칸의 차례와 시간은 packages/momo-core/src/features/cometto/motion.ts 예요.
"""
import os
import sys
from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.normpath(os.path.join(HERE, "..", "..", ".."))
PHONE = os.path.join(ROOT, "clients", "mobile", "src", "design", "brand", "cometto-motion", "small")
WEB = os.path.join(ROOT, "clients", "web", "src", "assets", "brand", "cometto", "motion", "work")

# 일하는 자리에서 하는 움직임. 인사는 부르는 자리가 없어 넣지 않아요.
MOVES = {"tap": "A", "roll": "C", "idle": "idle", "curious": "curious", "excited": "excited", "surprised": "surprised"}
COLUMNS = 4


def find(folders, name):
    for folder in folders:
        path = os.path.join(folder, name)
        if os.path.exists(path):
            return Image.open(path).convert("RGBA")
    sys.exit(f"{name} 이 없어요")


def write(picture, folder, name, cell):
    assert picture.size[0] == COLUMNS * cell, (name, picture.size)
    os.makedirs(folder, exist_ok=True)
    where = os.path.join(folder, name)
    picture.save(where, quality=84, method=6, alpha_quality=95)
    size = os.path.getsize(where)
    print(os.path.relpath(where, ROOT), picture.size, size)
    return size


def main():
    folders = sys.argv[1:]
    if not folders:
        sys.exit(__doc__)
    total = {"폰": 0, "웹 96칸": 0, "웹 192칸": 0}
    for move, source in MOVES.items():
        total["폰"] += write(find(folders, f"{source}-48@3x.png"), PHONE, f"{move}.webp", 144)
        total["웹 96칸"] += write(find(folders, f"{source}-48@2x.png"), WEB, f"{move}-96.webp", 96)
        total["웹 192칸"] += write(find(folders, f"{source}-96@2x.png"), WEB, f"{move}-192.webp", 192)
    print(total)


if __name__ == "__main__":
    main()
