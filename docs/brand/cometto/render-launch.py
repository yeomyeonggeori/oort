#!/usr/bin/env python3
"""앱을 켤 때의 밤하늘을 떠내요 (#8097, 확정 시안 「혜성이 하늘을 가르고 코메토 자리에 앉아요」).

    python3 docs/brand/cometto/render-launch.py

필요: pillow. 손으로 고치지 않아요. 쓰는 것은 셋이에요(모두 clients/mobile/ios/MomoMobile).

- LaunchSky: 위가 짙은 남색이고 아래가 노을인 하늘. 색이 아래로만 바뀌므로(기울기 3도) 화면에 맞춰 늘여도 어느 폭에서나 하늘이 이어져요. 별은 여기에 없어요.
- LaunchStar: 별 하나. 하늘과 따로 놓여서 폭이 다른 폰과 아이패드에서도 둥글고, 앱이 켜지면 하나씩 흘러요.
- LaunchScreen.storyboard: 하늘 한 장과 별 열여덟. 자리는 화면의 너비와 높이에 견준 비율이에요. 켤 때의 네이티브 층(modules/momo-launch-native)이 바로 이
  화면을 꺼내 쓰므로, 켜는 화면에서 앱의 첫 장으로 넘어갈 때 자리와 색이 같아요. 별의 깊이(1이 가장 가까워요)는 tag에 100배로 적어요.
- 두 그림은 그림 묶음(Images.xcassets)에 넣지 않고 파일로 둬요. iOS는 앱을 올린 직후 켜는 화면을 그릴 때 옛 앱의 그림 묶음을 들고 있을 수 있어서, 묶음 안의 새
  그림을 못 찾고 단색으로 그려 둬요(그 그림은 다음 켜기에도 남아요). 바탕색(LaunchNight)의 이름을 새로 지은 것도 같은 까닭이에요: 옛 이름이면 옛 색이 나와요.
"""
import math
import os
from PIL import Image, ImageDraw

HERE = os.path.dirname(os.path.abspath(__file__))
APP = os.path.normpath(os.path.join(HERE, "..", "..", "..", "clients", "mobile", "ios", "MomoMobile"))

WIDE, TALL = 402, 874
TILT = 183
SKY = (
    (0, 0x11163A), (12, 0x161C44), (26, 0x1B224F), (42, 0x232A60), (55, 0x33366F), (68, 0x48437F),
    (80, 0x6A5590), (90, 0x96688F), (98, 0xC98088), (100, 0xD58884),
)
STAR = (0xF6, 0xED, 0xDC)
# 가운데의 x · y · 반지름(402 x 874에서의 pt) · 깊이.
STARS = (
    (62, 118, 1.5, 0.35), (330, 176, 1.9, 0.6), (112, 262, 1.1, 0.2), (356, 338, 1.3, 0.3), (38, 402, 1.6, 0.5), (250, 96, 1, 0.15),
    (292, 266, 0.9, 0.12), (176, 186, 1.3, 0.4), (82, 560, 1.2, 0.3), (334, 520, 2.3, 1), (44, 214, 2.2, 0.9), (372, 74, 1, 0.2),
    (214, 306, 0.8, 0.1), (146, 640, 1, 0.2), (300, 628, 1.1, 0.25), (24, 690, 1.5, 0.55), (370, 700, 1, 0.2), (18, 56, 1, 0.2),
)


def parts(color):
    return color >> 16, color >> 8 & 255, color & 255


def sky(at):
    at = min(100, max(0, at * 100))
    for (a, one), (b, two) in zip(SKY, SKY[1:]):
        if at <= b:
            p = (at - a) / (b - a)
            return tuple(round(x + (y - x) * p) for x, y in zip(parts(one), parts(two)))
    return parts(SKY[-1][1])


def picture(name, image):
    image.save(os.path.join(APP, name + ".png"), optimize=True)


def draw_sky():
    side, tall = 64, 1024
    page = Image.new("RGB", (side, tall))
    turn = math.radians(TILT)
    right, down = math.sin(turn), -math.cos(turn)
    long = abs(WIDE * right) + abs(TALL * down)
    dots = page.load()
    for x in range(side):
        for y in range(tall):
            dx, dy = ((x + 0.5) / side - 0.5) * WIDE, ((y + 0.5) / tall - 0.5) * TALL
            dots[x, y] = sky((dx * right + dy * down) / long + 0.5)
    picture("LaunchSky", page)


def draw_star():
    side, big = 16, 16
    page = Image.new("L", (side * big, side * big), 0)
    ImageDraw.Draw(page).ellipse([0, 0, side * big - 1, side * big - 1], fill=255)
    star = Image.new("RGBA", (side, side), STAR + (0,))
    star.putalpha(page.resize((side, side), Image.BOX))
    picture("LaunchStar", star)


def number(value):
    return f"{value:.6f}".rstrip("0").rstrip(".")


def storyboard():
    root, base_w, base_h = "Ze5-6b-2t3", 375, 667
    views, places = [], []
    for order, (x, y, r, depth) in enumerate(STARS):
        key = f"sTr-{order:02d}"
        left, top = x / WIDE * base_w - r, y / TALL * base_h - r
        views.append(f"""                            <imageView userInteractionEnabled="NO" alpha="{number(0.42 + 0.5 * depth)}" tag="{round(depth * 100)}" contentMode="scaleToFill" image="LaunchStar" translatesAutoresizingMaskIntoConstraints="NO" id="{key}-img">
                                <rect key="frame" x="{number(left)}" y="{number(top)}" width="{number(2 * r)}" height="{number(2 * r)}"/>
                                <constraints>
                                    <constraint firstAttribute="width" constant="{number(2 * r)}" id="{key}-wid"/>
                                    <constraint firstAttribute="height" constant="{number(2 * r)}" id="{key}-hei"/>
                                </constraints>
                            </imageView>""")
        places.append(f"""                            <constraint firstItem="{key}-img" firstAttribute="centerX" secondItem="{root}" secondAttribute="trailing" multiplier="{number(x / WIDE)}" id="{key}-ctx"/>
                            <constraint firstItem="{key}-img" firstAttribute="centerY" secondItem="{root}" secondAttribute="bottom" multiplier="{number(y / TALL)}" id="{key}-cty"/>""")
    edges = "\n".join(
        f"""                            <constraint firstItem="sKy-im-000" firstAttribute="{edge}" secondItem="{root}" secondAttribute="{edge}" id="sKy-{edge[:2]}-000"/>"""
        for edge in ("leading", "trailing", "top", "bottom")
    )
    red, green, blue = (number(each / 255) for each in (0x21, 0x29, 0x5E))
    text = f"""<?xml version="1.0" encoding="UTF-8"?>
<document type="com.apple.InterfaceBuilder3.CocoaTouch.Storyboard.XIB" version="3.0" toolsVersion="15702" targetRuntime="iOS.CocoaTouch" propertyAccessControl="none" useAutolayout="YES" launchScreen="YES" useTraitCollections="YES" useSafeAreas="YES" colorMatched="YES" initialViewController="01J-lp-oVM">
    <device id="retina4_7" orientation="portrait" appearance="light"/>
    <dependencies>
        <deployment identifier="iOS"/>
        <plugIn identifier="com.apple.InterfaceBuilder.IBCocoaTouchPlugin" version="15704"/>
        <capability name="Named colors" minToolsVersion="9.0"/>
        <capability name="Safe area layout guides" minToolsVersion="9.0"/>
        <capability name="documents saved in the Xcode 8 format" minToolsVersion="8.0"/>
    </dependencies>
    <scenes>
        <!--View Controller-->
        <scene sceneID="EHf-IW-A2E">
            <objects>
                <viewController id="01J-lp-oVM" sceneMemberID="viewController">
                    <view key="view" contentMode="scaleToFill" id="{root}">
                        <rect key="frame" x="0.0" y="0.0" width="{base_w}" height="{base_h}"/>
                        <autoresizingMask key="autoresizingMask" widthSizable="YES" heightSizable="YES"/>
                        <subviews>
                            <imageView userInteractionEnabled="NO" contentMode="scaleToFill" image="LaunchSky" translatesAutoresizingMaskIntoConstraints="NO" id="sKy-im-000">
                                <rect key="frame" x="0.0" y="0.0" width="{base_w}" height="{base_h}"/>
                            </imageView>
{chr(10).join(views)}
                        </subviews>
                        <color key="backgroundColor" name="LaunchNight"/>
                        <constraints>
{edges}
{chr(10).join(places)}
                        </constraints>
                        <viewLayoutGuide key="safeArea" id="Bcu-3y-fUS"/>
                    </view>
                </viewController>
                <placeholder placeholderIdentifier="IBFirstResponder" id="iYj-Kq-Ea1" userLabel="First Responder" sceneMemberID="firstResponder"/>
            </objects>
            <point key="canvasLocation" x="52.173913043478265" y="375"/>
        </scene>
    </scenes>
    <resources>
        <image name="LaunchSky" width="64" height="1024"/>
        <image name="LaunchStar" width="16" height="16"/>
        <namedColor name="LaunchNight">
            <color red="{red}" green="{green}" blue="{blue}" alpha="1" colorSpace="custom" customColorSpace="sRGB"/>
        </namedColor>
    </resources>
</document>
"""
    with open(os.path.join(APP, "LaunchScreen.storyboard"), "w", encoding="utf-8") as file:
        file.write(text)


if __name__ == "__main__":
    draw_sky()
    draw_star()
    storyboard()
