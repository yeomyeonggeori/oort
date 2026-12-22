#!/usr/bin/env python3
"""승격이 끝났는지 묻는 점검: 맥 피드 · 내려받기 사이트 · 폰 안내가 같은 판을 말하는지 대조한다 (#8118).

읽기만 한다. 셋 가운데 하나라도 다르거나 읽지 못하면 1로 끝난다. 폰 빌드를 아직 팀에 열지 않았으면
`--phone-not-open`으로 돌리고, 그때는 폰 안내가 새 빌드를 **미리 약속하지 않는지**를 본다.

  scripts/check_release_surfaces.py --version 0.1.48 --phone-build 3112
  scripts/check_release_surfaces.py --version 0.1.49 --phone-build 3150 --phone-not-open
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import urllib.request

FEED = "https://yeomyeonggeori.github.io/momo-alpha/update-next.json"
PHONE = "https://yeomyeonggeori.github.io/momo-alpha/ios-latest.json"
SITE = "https://app.oor7.com/"
PLATFORMS = ("darwin-aarch64", "darwin-x86_64")


def judge(version: str, phone_build: int, phone_open: bool, feed: str, site: str, phone: str) -> list[str]:
    """어긋난 것의 목록. 비어 있으면 모두 같은 판이다."""
    problems: list[str] = []
    try:
        data = json.loads(feed)
        if data.get("version") != version:
            problems.append(f"맥 피드가 {data.get('version')}이에요(기대 {version})")
        missing = [p for p in PLATFORMS if f"mac-v{version}/" not in str((data.get("platforms") or {}).get(p, {}).get("url"))]
        if missing:
            problems.append(f"맥 피드의 내려받기 주소가 {version}이 아니에요: {', '.join(missing)}")
    except (ValueError, AttributeError):
        problems.append("맥 피드를 읽을 수 없어요")

    links = set(re.findall(r"/mac-v([0-9][0-9A-Za-z.-]*)/", site))
    if links != {version}:
        problems.append(f"사이트의 내려받기 주소가 {sorted(links) or '없음'}이에요(기대 {version})")

    try:
        ios = json.loads(phone)["ios"]
        build = ios["latest_build"]
        if type(build) is not int:
            raise TypeError
        if phone_open and (build != phone_build or ios.get("version") != version):
            problems.append(f"폰 안내가 {ios.get('version')} ({build})이에요(기대 {version} ({phone_build}))")
        if not phone_open and build >= phone_build:
            problems.append(f"폰 안내가 아직 팀에 열지 않은 빌드 {build}을 약속해요")
    except (ValueError, KeyError, TypeError):
        problems.append("폰 안내를 읽을 수 없어요")
    return problems


def read(url: str) -> str:
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers={"Cache-Control": "no-cache"}), timeout=15) as r:
            return r.read(2_000_000).decode("utf-8", "replace")
    except OSError as error:
        print(f"  읽지 못했어요: {url} ({type(error).__name__})", file=sys.stderr)
        return ""


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--version", required=True)
    parser.add_argument("--phone-build", required=True, type=int)
    parser.add_argument("--phone-not-open", action="store_true", help="폰 빌드를 아직 팀 그룹에 열지 않았다")
    args = parser.parse_args()
    if not re.fullmatch(r"0\.1\.[1-9][0-9]*", args.version):
        parser.error("판 번호는 0.1.N이에요")
    problems = judge(args.version, args.phone_build, not args.phone_not_open, read(FEED), read(SITE), read(PHONE))
    for problem in problems:
        print(f"[release-surfaces] FAIL: {problem}")
    if not problems:
        phone = "아직 열지 않음" if args.phone_not_open else f"폰 {args.phone_build}"
        print(f"[release-surfaces] PASS: 맥 피드 · 사이트 · 폰 안내가 {args.version}과 맞아요({phone})")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
