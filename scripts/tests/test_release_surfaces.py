#!/usr/bin/env python3
"""check_release_surfaces.py의 판정 시험 (#8118). 망에 나가지 않는다."""

import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from check_release_surfaces import judge  # noqa: E402


def feed(version, links=None):
    links = links or version
    return json.dumps({"version": version, "platforms": {p: {"url": f"https://x.example/mac-v{links}/oort.tar.gz"} for p in ("darwin-aarch64", "darwin-x86_64")}})


def phone(version, build):
    return json.dumps({"ios": {"latest_build": build, "version": version, "testflight": True}})


SITE = '<a href="https://x.example/mac-v0.1.48/oort_aarch64.dmg"></a><a href="https://x.example/mac-v0.1.48/oort_x64.dmg"></a>'


class Judge(unittest.TestCase):
    def test_all_three_agree(self):
        self.assertEqual(judge("0.1.48", 3112, True, feed("0.1.48"), SITE, phone("0.1.48", 3112)), [])

    def test_each_surface_left_behind_is_named(self):
        cases = {
            "맥 피드가": (feed("0.1.47"), SITE, phone("0.1.48", 3112)),
            "맥 피드의 내려받기": (feed("0.1.48", "0.1.47"), SITE, phone("0.1.48", 3112)),
            "사이트의": (feed("0.1.48"), SITE.replace("0.1.48", "0.1.47", 1), phone("0.1.48", 3112)),
            # 2026-12-22에 실제로 난 일: 폰 안내만 두 판 앞에 멈춰 있었다.
            "폰 안내가": (feed("0.1.48"), SITE, phone("0.1.46", 3063)),
        }
        for word, surfaces in cases.items():
            with self.subTest(word):
                problems = judge("0.1.48", 3112, True, *surfaces)
                self.assertTrue(any(p.startswith(word) for p in problems), problems)

    def test_unreadable_is_not_a_pass(self):
        self.assertEqual(len(judge("0.1.48", 3112, True, "", "", "")), 3)
        self.assertEqual(judge("0.1.48", 3112, True, feed("0.1.48"), SITE, '{"ios": {"latest_build": "3112"}}'), ["폰 안내를 읽을 수 없어요"])

    def test_a_build_not_opened_to_the_team_must_not_be_promised(self):
        self.assertEqual(judge("0.1.48", 3112, False, feed("0.1.48"), SITE, phone("0.1.47", 3080)), [])
        self.assertTrue(judge("0.1.48", 3112, False, feed("0.1.48"), SITE, phone("0.1.48", 3112)))


if __name__ == "__main__":
    unittest.main()
