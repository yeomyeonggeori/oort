#!/usr/bin/env python3
"""승격 묶음의 진척 세기 · 끝난 일 훑기 · 이슈 머리 줄 검사 (#6750). 읽기 전용.

GitHub만 정본으로 읽는다. 칸 = 마일스톤 안의 이슈 가운데 본문 머리(첫 12줄)에 `Cell:` 줄이 있는 것.
쓰는 것은 표준 라이브러리와 `gh api --method GET` 뿐이다. 어떤 하위 명령도 GitHub에 쓰지 않는다
(닫기 · 라벨 · 마일스톤 넣기는 다른 도구와 사람이 한다).

머리 줄(본문 첫 12줄 안, 한 줄에 하나):
  Base: <main | track/engine | track/uxui>
  Cell: <열쇠>; lane: <갈래>; size: <수>      lane · size는 빠져도 된다(갈래 「미정」 · 크기 1)
  Followup-of: #<이슈>; when: <pre-promotion | later>
  After: #<이슈> #<이슈>
  Roots: <자유 글>

칸의 상태(위에서부터 먼저 맞는 것):
  닫힘(완료)                                     = 착륙
  닫힘(계획 없음)                                = 계획 없음(전체에서 빼고 따로 센다)
  열림 + main · track/* 에 머지된 PR이 이어짐      = 일부 착륙
         (닫는 낱말 · Refs · 이슈 브랜치 이름 <종류>/<번호>-… 가운데 무엇이든. 닫는 낱말이면 「닫아야 할 것」 표시)
  열림 + 열린 PR이 이어짐                         = PR 열림
  열림 + 원격 작업 브랜치(<종류>/<번호>-…)만 있음  = 작업 중
  그 밖의 열림                                    = 이슈만
  계획 표(--plan)에만 있음                        = 미발행

사용:
  scripts/goal_ledger.py progress --milestone <이름> [--plan <파일>] [--json]
  scripts/goal_ledger.py sweep [--milestone <이름>] [--since <YYYY-MM-DD>] [--json] [--strict]
  scripts/goal_ledger.py lint <이슈 번호> | lint --file <초안>
  공통: --repo ORG/REPO (기본은 ORG_REPO 환경 변수, 없으면 yeomyeonggeori/oort), --limit N(목록 하나의 한도)

목록 하나가 한도(--limit)에 닿으면 「잘렸을 수 있음」으로 멈춘다(덜 센 숫자를 내지 않는다).
종료 코드: 0 정상 · 1 검사 실패(lint 오류, sweep --strict에서 닫아야 할 것 · 남은 상태 라벨) · 2 사용 오류 · gh 실패 · 잘림
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from typing import Dict, Iterable, List, Optional, Sequence, Tuple
from urllib.parse import quote, urlencode

DEFAULT_REPO = "yeomyeonggeori/oort"
HEAD_LINES = 12
DEFAULT_LIMIT = 20000
PAGE_SIZE = 100
BASES = ("main", "track/engine", "track/uxui")
DEFAULT_LANE = "미정"

LANDED = "landed"
PARTIAL = "partial"
PR_OPEN = "pr-open"
WORKING = "working"
ISSUE_ONLY = "issue-only"
UNPUBLISHED = "unpublished"
NOT_PLANNED = "not-planned"
STATES = (LANDED, PARTIAL, PR_OPEN, WORKING, ISSUE_ONLY, UNPUBLISHED)
STATE_LABEL = {
    LANDED: "착륙",
    PARTIAL: "일부 착륙",
    PR_OPEN: "PR 열림",
    WORKING: "작업 중",
    ISSUE_ONLY: "이슈만",
    UNPUBLISHED: "미발행",
    NOT_PLANNED: "계획 없음",
}

CLOSING = "closing"
REFS = "refs"
BRANCH = "branch"


class ToolError(Exception):
    """사람이 고쳐야 하는 문제 · gh 실패 · 잘림(종료 코드 2)."""


class Truncated(ToolError):
    pass


# ---------------------------------------------------------------------------
# 1. 읽기 전용 gh
# ---------------------------------------------------------------------------


def gh_get(path: str):
    """`gh api --method GET <path>` 한 번. 이 도구가 gh를 부르는 길은 이것 하나다."""
    cmd = ["gh", "api", "--method", "GET", path]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=180)
    except FileNotFoundError as exc:
        raise ToolError("gh를 찾지 못했어요") from exc
    except subprocess.TimeoutExpired as exc:
        raise ToolError("gh 응답이 180초 안에 오지 않았어요: %s" % path) from exc
    if proc.returncode != 0:
        raise ToolError("gh api 실패(%s): %s" % (path, (proc.stderr or proc.stdout).strip()[:500]))
    try:
        return json.loads(proc.stdout or "null")
    except json.JSONDecodeError as exc:
        raise ToolError("gh api가 JSON이 아닌 것을 돌려줬어요: %s" % path) from exc


def fetch_list(path: str, params: Dict[str, str], limit: int, what: str, stop=None) -> List[dict]:
    """쪽마다 PAGE_SIZE개씩 끝까지 읽는다. 짧은 쪽이 오면 끝. 받은 수가 한도에 닿으면 잘림으로 멈춘다.

    stop(item)이 참이면 거기서 읽기를 그친다(정렬된 목록에서 범위 밖으로 넘어간 때만 쓴다).
    """
    items: List[dict] = []
    page = 1
    while True:
        query = dict(params, per_page=str(PAGE_SIZE), page=str(page))
        batch = gh_get("%s?%s" % (path, urlencode(query)))
        if not isinstance(batch, list):
            raise ToolError("gh api가 목록이 아닌 것을 돌려줬어요: %s" % path)
        for item in batch:
            if stop is not None and stop(item):
                return items
            items.append(item)
        if len(items) >= limit:
            raise Truncated(
                "잘렸을 수 있음: %s 목록이 한도 %d건에 닿았어요(받은 %d건). --limit를 올려 다시 세요." % (what, limit, len(items))
            )
        if len(batch) < PAGE_SIZE:
            return items
        page += 1


class Repo:
    def __init__(self, name: str, limit: int):
        if not re.fullmatch(r"[\w.-]+/[\w.-]+", name or ""):
            raise ToolError("--repo는 ORG/REPO 꼴이어야 해요: %r" % name)
        self.name = name
        self.limit = limit
        self.base = "repos/%s" % name

    def milestone(self, title: str) -> dict:
        found = fetch_list(self.base + "/milestones", {"state": "all"}, self.limit, "마일스톤")
        for ms in found:
            if ms.get("title") == title:
                return ms
        names = ", ".join(sorted(ms.get("title", "") for ms in found)) or "없음"
        raise ToolError("마일스톤을 찾지 못했어요: %r (있는 것: %s)" % (title, names))

    def issues(self, state: str = "all", milestone: Optional[int] = None) -> List[dict]:
        params = {"state": state, "sort": "created", "direction": "asc"}
        what = "이슈(%s)" % state
        if milestone is not None:
            params["milestone"] = str(milestone)
            what = "마일스톤 %s의 이슈" % milestone
        raw = fetch_list(self.base + "/issues", params, self.limit, what)
        return [item for item in raw if "pull_request" not in item]  # 이 목록에는 PR도 섞여 온다

    def issue(self, number: int) -> dict:
        item = gh_get("%s/issues/%d" % (self.base, number))
        if not isinstance(item, dict) or "number" not in item:
            raise ToolError("이슈 #%d를 읽지 못했어요" % number)
        if "pull_request" in item:
            raise ToolError("#%d는 이슈가 아니라 PR이에요" % number)
        return item

    def merged_pulls(self, since: Optional[str]) -> List[dict]:
        """main · track/* 에 머지된 PR. since(YYYY-MM-DD)가 있으면 그날 0시(UTC) 뒤에 머지된 것만."""
        if since:
            # 머지된 때 <= 마지막으로 바뀐 때. 바뀐 때 내림차순으로 읽다가 since 앞으로 넘어가면 그친다.
            cut = since + "T00:00:00Z"
            raw = fetch_list(
                self.base + "/pulls",
                {"state": "closed", "sort": "updated", "direction": "desc"},
                self.limit,
                "닫힌 PR",
                stop=lambda pr: (pr.get("updated_at") or "") < cut,
            )
            raw = [pr for pr in raw if (pr.get("merged_at") or "") >= cut]
        else:
            raw = fetch_list(self.base + "/pulls", {"state": "closed", "sort": "created", "direction": "asc"}, self.limit, "닫힌 PR")
        return [pr for pr in raw if pr.get("merged_at") and landing_base(pr_base(pr))]

    def open_pulls(self) -> List[dict]:
        return fetch_list(self.base + "/pulls", {"state": "open", "sort": "created", "direction": "asc"}, self.limit, "열린 PR")

    def branches(self) -> Dict[str, str]:
        raw = fetch_list(self.base + "/branches", {}, self.limit, "원격 브랜치")
        return {b.get("name", ""): ((b.get("commit") or {}).get("sha") or "") for b in raw}


def landing_base(base: str) -> bool:
    return base == "main" or base.startswith("track/")


def pr_base(pr: dict) -> str:
    return ((pr.get("base") or {}).get("ref")) or ""


def pr_head(pr: dict) -> str:
    return ((pr.get("head") or {}).get("ref")) or ""


def pr_head_sha(pr: dict) -> str:
    return ((pr.get("head") or {}).get("sha")) or ""


# ---------------------------------------------------------------------------
# 2. 읽기 — 머리 줄 · PR 본문의 이음
# ---------------------------------------------------------------------------


def body_lines(body: Optional[str]) -> List[str]:
    return (body or "").replace("\r\n", "\n").replace("\r", "\n").split("\n")


HEADER_RE = re.compile(r"^\s*(?:[-*+]\s+)?(Base(?:\s+branch)?|Cell|After|Followup-of|Roots)\s*:\s*(.*?)\s*$", re.IGNORECASE)
CANON = {"base": "Base", "base branch": "Base", "cell": "Cell", "after": "After", "followup-of": "Followup-of", "roots": "Roots"}


def header_fields(body: Optional[str], head: int = HEAD_LINES) -> Dict[str, List[Tuple[int, str]]]:
    """머리 줄 읽기. {이름: [(줄 번호, 값)]}. head=None이면 본문 전체에서 찾는다(lint가 12줄 밖을 잡을 때)."""
    lines = body_lines(body)
    if head is not None:
        lines = lines[:head]
    found: Dict[str, List[Tuple[int, str]]] = {}
    for idx, line in enumerate(lines, start=1):
        m = HEADER_RE.match(line)
        if not m:
            continue
        name = CANON[re.sub(r"\s+", " ", m.group(1).lower())]
        value = m.group(2).strip()
        if len(value) >= 2 and value.startswith("`") and value.endswith("`"):
            value = value[1:-1].strip()
        found.setdefault(name, []).append((idx, value))
    return found


KEY_RE = re.compile(r"[^\s;#`]+")
SIZE_RE = re.compile(r"\d+(?:\.\d+)?")


def parse_cell(value: str) -> Tuple[Optional[dict], List[str]]:
    """`<열쇠>; lane: <갈래>; size: <수>` → ({key, lane, size}, 오류들)."""
    errors: List[str] = []
    parts = [p.strip() for p in value.split(";")]
    key = parts[0]
    if not KEY_RE.fullmatch(key or ""):
        errors.append("Cell 열쇠는 빈칸 없는 한 낱말이어야 해요: %r" % key)
        key = None
    lane, size, seen = DEFAULT_LANE, 1.0, set()
    for part in parts[1:]:
        if not part:
            continue
        m = re.fullmatch(r"(lane|size)\s*:\s*(.*)", part)
        if not m:
            errors.append("Cell 줄에 모르는 칸이 있어요: %r (lane · size만)" % part)
            continue
        name, val = m.group(1), m.group(2).strip()
        if name in seen:
            errors.append("Cell 줄에 %s가 두 번 있어요" % name)
        seen.add(name)
        if name == "lane":
            if not KEY_RE.fullmatch(val):
                errors.append("lane은 빈칸 없는 한 낱말이어야 해요: %r" % val)
            else:
                lane = val
        else:
            if not SIZE_RE.fullmatch(val):
                errors.append("size는 수여야 해요: %r" % val)
            else:
                size = float(val)
    if key is None:
        return None, errors
    return {"key": key, "lane": lane, "size": size, "lane_given": "lane" in seen, "size_given": "size" in seen}, errors


FOLLOWUP_RE = re.compile(r"#(\d+)\s*(?:;\s*when\s*:\s*(\S+)\s*)?")


def parse_followup(value: str) -> Tuple[Optional[dict], List[str]]:
    m = FOLLOWUP_RE.fullmatch(value)
    if not m:
        return None, ["Followup-of 꼴은 `#<이슈>; when: <pre-promotion 또는 later>`예요: %r" % value]
    when = m.group(2)
    errors = []
    if when is None:
        errors.append("Followup-of에 when이 없어요(pre-promotion 또는 later)")
    elif when not in ("pre-promotion", "later"):
        errors.append("when은 pre-promotion 또는 later예요: %r" % when)
        when = None
    return {"of": int(m.group(1)), "when": when}, errors


def parse_after(value: str) -> Tuple[List[int], List[str]]:
    tokens = [t for t in re.split(r"[\s,]+", value) if t]
    bad = [t for t in tokens if not re.fullmatch(r"#\d+", t)]
    if not tokens:
        return [], ["After에 #번호가 없어요"]
    if bad:
        return [], ["After에는 #번호만 와요: %s" % " ".join(bad)]
    return [int(t[1:]) for t in tokens], []


def cell_of(issue: dict) -> Optional[dict]:
    fields = header_fields(issue.get("body"))
    if "Cell" not in fields:
        return None
    cell, errors = parse_cell(fields["Cell"][0][1])
    if cell is None:
        return {"key": None, "lane": DEFAULT_LANE, "size": 1.0, "lane_given": False, "size_given": False, "errors": errors}
    cell["errors"] = errors
    return cell


def followup_of(issue: dict) -> Optional[dict]:
    fields = header_fields(issue.get("body"))
    if "Followup-of" not in fields:
        return None
    parsed, _ = parse_followup(fields["Followup-of"][0][1])
    return parsed or {"of": None, "when": None}


NOISE_RES = (
    re.compile(r"<!--.*?-->", re.DOTALL),
    re.compile(r"^\s*(```|~~~).*?^\s*\1[^\n]*$", re.DOTALL | re.MULTILINE),
    re.compile(r"`[^`\n]*`"),
)
REF_PATTERN = r"(?:(?:[\w.-]+/[\w.-]+)?#\d+|https?://github\.com/[\w.-]+/[\w.-]+/issues/\d+)"
LINK_RE = re.compile(
    r"(?<![\w-])(?P<kw>close[sd]?|fix(?:e[sd])?|resolve[sd]?|refs?|references?)\s*:?\s*"
    r"(?P<refs>" + REF_PATTERN + r"(?:[ \t]*(?:,|·|&|\band\b|및)?[ \t]*" + REF_PATTERN + r")*)",
    re.IGNORECASE,
)
ONE_REF_RE = re.compile(r"(?:(?P<qual>[\w.-]+/[\w.-]+)?#(?P<n1>\d+))|(?:https?://github\.com/(?P<urlrepo>[\w.-]+/[\w.-]+)/issues/(?P<n2>\d+))")
BRANCH_ISSUE_RE = re.compile(r"^[A-Za-z0-9._-]+/(\d+)-")


def body_links(body: Optional[str], repo: str) -> Dict[int, str]:
    """PR 본문에서 이 저장소 이슈로의 이음 {번호: closing|refs}. 같은 이슈에 둘 다 있으면 closing.

    닫는 낱말: close · closes · closed · fix · fixes · fixed · resolve · resolves · resolved.
    Refs: ref · refs · reference · references. 낱말 하나 뒤에 쉼표 · 「·」 · and · 및으로 이은 번호는 같은 낱말을 따른다.
    주석(<!-- -->) · 코드 블록 · 인라인 코드 안은 읽지 않는다. 다른 저장소를 가리키는 번호는 버린다.
    """
    text = (body or "").replace("\r\n", "\n")
    for noise in NOISE_RES:
        text = noise.sub(" ", text)
    links: Dict[int, str] = {}
    for m in LINK_RE.finditer(text):
        kind = REFS if m.group("kw").lower().startswith("ref") else CLOSING
        for ref in ONE_REF_RE.finditer(m.group("refs")):
            other = ref.group("qual") or ref.group("urlrepo")
            if other and other.lower() != repo.lower():
                continue
            number = int(ref.group("n1") or ref.group("n2"))
            if links.get(number) != CLOSING:
                links[number] = kind
    return links


def branch_issue(name: str) -> Optional[int]:
    m = BRANCH_ISSUE_RE.match(name or "")
    return int(m.group(1)) if m else None


class Links:
    """이슈 번호 → 이어진 머지 PR · 열린 PR · 원격 작업 브랜치."""

    def __init__(self, repo: str, merged: Sequence[dict], open_prs: Sequence[dict], branches: Dict[str, str]):
        self.merged: Dict[int, List[Tuple[int, str]]] = {}
        self.open: Dict[int, List[int]] = {}
        self.branches: Dict[int, List[str]] = {}
        open_heads = set()
        for pr in merged:
            for number, kind in self._pr_links(pr, repo).items():
                self.merged.setdefault(number, []).append((pr["number"], kind))
        for pr in open_prs:
            open_heads.add(pr_head(pr))
            for number in self._pr_links(pr, repo):
                self.open.setdefault(number, []).append(pr["number"])
        for name in sorted(branches):
            number = branch_issue(name)
            if number is not None and name not in open_heads:
                self.branches.setdefault(number, []).append(name)

    @staticmethod
    def _pr_links(pr: dict, repo: str) -> Dict[int, str]:
        links = body_links(pr.get("body"), repo)
        number = branch_issue(pr_head(pr))
        if number is not None and number not in links:
            links[number] = BRANCH  # 이 저장소의 이슈 브랜치 이름 <종류>/<번호>-… (goal_claim.sh가 만드는 꼴)
        return links

    def closing_prs(self, number: int) -> List[int]:
        return [pr for pr, kind in self.merged.get(number, []) if kind == CLOSING]


def classify(issue: dict, links: Links) -> str:
    """상태 판정. 차례가 곧 규칙이다 — 닫힘만 착륙이고, 이어진 머지 PR이 있어도 열려 있으면 일부 착륙."""
    if (issue.get("state") or "").lower() == "closed":
        if (issue.get("state_reason") or "").lower() == "not_planned":
            return NOT_PLANNED
        return LANDED
    number = issue["number"]
    if links.merged.get(number):
        return PARTIAL
    if links.open.get(number):
        return PR_OPEN
    if links.branches.get(number):
        return WORKING
    return ISSUE_ONLY


# ---------------------------------------------------------------------------
# 3. progress
# ---------------------------------------------------------------------------


def now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def planned_from_description(desc: Optional[str]) -> Optional[dict]:
    for line in body_lines(desc):
        m = re.match(r"^\s*cells-planned\s*:\s*(\d+)\s*(?:;\s*as-of\s*:\s*(\S+))?", line, re.IGNORECASE)
        if m:
            return {"cells": int(m.group(1)), "as_of": m.group(2)}
    return None


def load_plan(path: str) -> Dict[str, dict]:
    try:
        with open(path, encoding="utf-8") as fh:
            doc = json.load(fh)
    except (OSError, json.JSONDecodeError) as exc:
        raise ToolError("계획 표를 읽지 못했어요: %s (%s)" % (path, exc)) from exc
    cells = doc.get("cells") if isinstance(doc, dict) else None
    if not isinstance(cells, dict):
        raise ToolError("계획 표에 cells 객체가 없어요: %s" % path)
    plan: Dict[str, dict] = {}
    for key, entry in cells.items():
        entry = entry if isinstance(entry, dict) else {}
        issue = entry.get("issue")
        if isinstance(issue, str) and re.fullmatch(r"#?\d+", issue.strip()):
            issue = int(issue.strip().lstrip("#"))
        elif not isinstance(issue, int) or isinstance(issue, bool):
            issue = None
        size = entry.get("size")
        if isinstance(size, str) and SIZE_RE.fullmatch(size.strip()):
            size = float(size)
        elif not isinstance(size, (int, float)) or isinstance(size, bool):
            size = None
        lane = entry.get("lane") if isinstance(entry.get("lane"), str) and entry.get("lane").strip() else None
        plan[str(key)] = {"issue": issue, "lane": lane, "size": size}
    return plan


def run_progress(args) -> int:
    started = time.monotonic()
    repo = Repo(args.repo, args.limit)
    ms = repo.milestone(args.milestone)
    plan = load_plan(args.plan) if args.plan else None
    issues = {i["number"]: i for i in repo.issues("all", ms["number"])}
    extra: Dict[int, dict] = {}
    if plan:
        for entry in plan.values():
            n = entry["issue"]
            if n is not None and n not in issues and n not in extra:
                extra[n] = repo.issue(n)
    pool = list(issues.values()) + list(extra.values())
    created = [i.get("created_at") or "" for i in pool if i.get("created_at")]
    # 이슈보다 먼저 머지된 PR은 그 이슈를 가리킬 수 없다(번호가 아직 없다). 하루 앞에서부터 읽는다.
    since = None
    if created:
        since = (datetime.strptime(min(created)[:10], "%Y-%m-%d") - timedelta(days=1)).strftime("%Y-%m-%d")
    with ThreadPoolExecutor(max_workers=3) as ex:
        f_merged = ex.submit(repo.merged_pulls, since)
        f_open = ex.submit(repo.open_pulls)
        f_branches = ex.submit(repo.branches)
        links = Links(repo.name, f_merged.result(), f_open.result(), f_branches.result())

    rows: List[dict] = []
    header_errors: List[dict] = []
    by_key: Dict[str, List[int]] = {}
    issue_cells: Dict[int, dict] = {}
    for number in sorted(issues):
        cell = cell_of(issues[number])
        if cell is None:
            continue
        issue_cells[number] = cell
        if cell["errors"]:
            header_errors.append({"issue": number, "errors": cell["errors"]})
        if cell["key"]:
            by_key.setdefault(cell["key"], []).append(number)
    for key, numbers in by_key.items():
        if len(numbers) > 1:
            header_errors.append({"issue": numbers[0], "errors": ["같은 열쇠 %r를 가진 이슈가 여럿이에요: %s" % (key, ", ".join("#%d" % n for n in numbers))]})

    def row_for(number: int, key: Optional[str], plan_entry: Optional[dict], source: str) -> dict:
        issue = issues.get(number) or extra.get(number)
        cell = issue_cells.get(number) or cell_of(issue) or {}
        lane = cell.get("lane") if cell.get("lane_given") else ((plan_entry or {}).get("lane") or cell.get("lane") or DEFAULT_LANE)
        size = cell.get("size") if cell.get("size_given") else ((plan_entry or {}).get("size") or 1.0)
        state = classify(issue, links)
        return {
            "key": key or cell.get("key"),
            "issue": number,
            "title": issue.get("title", ""),
            "state": state,
            "lane": lane,
            "size": size,
            "source": source,
            "in_milestone": number in issues,
            "closing_merged_prs": links.closing_prs(number) if state == PARTIAL else [],
            "merged_prs": [{"pr": p, "via": k} for p, k in links.merged.get(number, [])],
        }

    joined_by_key: List[str] = []
    outside_plan: List[dict] = []
    if plan is None:
        for number in sorted(issue_cells):
            rows.append(row_for(number, None, None, "issue"))
    else:
        used = set()
        for key in plan:
            entry = plan[key]
            number = entry["issue"]
            if number is None and len(by_key.get(key, [])) == 1:
                number = by_key[key][0]
                joined_by_key.append(key)
            if number is None:
                rows.append({"key": key, "issue": None, "title": "", "state": UNPUBLISHED, "lane": entry["lane"] or DEFAULT_LANE,
                             "size": entry["size"] or 1.0, "source": "plan", "in_milestone": False, "closing_merged_prs": [], "merged_prs": []})
                continue
            used.add(number)
            rows.append(row_for(number, key, entry, "plan"))
        for number in sorted(issue_cells):
            if number not in used:
                row = row_for(number, None, None, "issue")
                rows.append(row)
                outside_plan.append({"key": row["key"], "issue": number, "title": row["title"], "state": row["state"]})

    counted = [r for r in rows if r["state"] != NOT_PLANNED]
    not_planned = [r for r in rows if r["state"] == NOT_PLANNED]
    by_state = {s: sum(1 for r in counted if r["state"] == s) for s in STATES}
    size_by_state = {s: sum(r["size"] for r in counted if r["state"] == s) for s in STATES}
    lanes: Dict[str, Dict[str, int]] = {}
    for r in counted:
        lane = lanes.setdefault(r["lane"], dict({s: 0 for s in STATES}, total=0))
        lane[r["state"]] += 1
        lane["total"] += 1
    planned = planned_from_description(ms.get("description"))
    result = {
        "repo": repo.name,
        "milestone": ms.get("title"),
        "counted_at": now_iso(),
        "elapsed_seconds": round(time.monotonic() - started, 1),
        "total": len(counted),
        "total_size": sum(r["size"] for r in counted),
        "by_state": by_state,
        "size_by_state": size_by_state,
        "not_planned": len(not_planned),
        "not_planned_cells": [{"key": r["key"], "issue": r["issue"]} for r in not_planned],
        "lanes": lanes,
        "cells_planned": planned,
        "planned_minus_total": (planned["cells"] - len(counted)) if planned else None,
        "plan_used": bool(plan is not None),
        "joined_by_key": sorted(joined_by_key),
        "outside_plan": outside_plan,
        "not_in_milestone": [{"key": r["key"], "issue": r["issue"]} for r in rows if r["issue"] is not None and not r["in_milestone"]],
        "should_close": [{"key": r["key"], "issue": r["issue"], "prs": r["closing_merged_prs"]} for r in rows if r["closing_merged_prs"]],
        "header_errors": header_errors,
        "cells": rows,
    }
    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        print_progress(result)
    return 0


def fmt_size(value: float) -> str:
    return ("%g" % value)


def print_progress(r: dict) -> None:
    print("진척 — 마일스톤 %s · 저장소 %s · 센 시각 %s (%.1f초)" % (r["milestone"], r["repo"], r["counted_at"], r["elapsed_seconds"]))
    print("전체 %d칸 (크기 합 %s) · 계획 없음 %d칸은 전체에서 뺌" % (r["total"], fmt_size(r["total_size"]), r["not_planned"]))
    print("  " + " · ".join("%s %d" % (STATE_LABEL[s], r["by_state"][s]) for s in STATES))
    if r["cells_planned"]:
        cp = r["cells_planned"]
        print("마일스톤 설명 cells-planned: %d%s → 센 전체와의 차이 %+d" % (cp["cells"], " (as-of %s)" % cp["as_of"] if cp["as_of"] else "", r["planned_minus_total"]))
    else:
        print("마일스톤 설명에 cells-planned: 줄이 없어요")
    if not r["plan_used"]:
        print("(계획 표 없이 셌어요 — 미발행은 cells-planned와의 차이로 보세요)")
    print("")
    print("갈래별:")
    print("  %-14s %4s  %s" % ("갈래", "전체", "  ".join(STATE_LABEL[s] for s in STATES)))
    for lane in sorted(r["lanes"]):
        row = r["lanes"][lane]
        print("  %-14s %4d  %s" % (lane, row["total"], "  ".join("%*d" % (len(STATE_LABEL[s]), row[s]) for s in STATES)))
    if r["should_close"]:
        print("")
        print("일부 착륙 가운데 닫는 낱말로 머지된 PR이 있는 것(sweep의 「닫아야 할 것」):")
        for item in r["should_close"]:
            print("  #%d %s ← PR %s" % (item["issue"], item["key"] or "", ", ".join("#%d" % p for p in item["prs"])))
    if r["plan_used"]:
        if r["joined_by_key"]:
            print("")
            print("표에 번호가 없어 열쇠로 이은 칸: %s" % ", ".join(r["joined_by_key"]))
        if r["outside_plan"]:
            print("")
            print("표 밖(이슈에만 있는 칸):")
            for item in r["outside_plan"]:
                print("  #%d %s — %s" % (item["issue"], item["key"] or "", STATE_LABEL[item["state"]]))
        if r["not_in_milestone"]:
            print("")
            print("표가 가리키지만 이 마일스톤에 없는 이슈: %s" % ", ".join("#%d(%s)" % (i["issue"], i["key"]) for i in r["not_in_milestone"]))
    if r["header_errors"]:
        print("")
        print("머리 줄 오류:")
        for item in r["header_errors"]:
            print("  #%d: %s" % (item["issue"], "; ".join(item["errors"])))


# ---------------------------------------------------------------------------
# 4. sweep
# ---------------------------------------------------------------------------


def valid_date(value: str) -> str:
    try:
        datetime.strptime(value, "%Y-%m-%d")
    except ValueError as exc:
        raise argparse.ArgumentTypeError("날짜는 YYYY-MM-DD 꼴이에요: %r" % value) from exc
    return value


def run_sweep(args) -> int:
    started = time.monotonic()
    repo = Repo(args.repo, args.limit)
    ms = repo.milestone(args.milestone) if args.milestone else None
    with ThreadPoolExecutor(max_workers=4) as ex:
        f_issues = ex.submit(repo.issues, "all", ms["number"] if ms else None)
        f_merged = ex.submit(repo.merged_pulls, args.since)
        f_open = ex.submit(repo.open_pulls)
        f_branches = ex.submit(repo.branches)
        issues, merged, open_prs, branches = f_issues.result(), f_merged.result(), f_open.result(), f_branches.result()
    links = Links(repo.name, merged, open_prs, branches)
    issues = sorted(issues, key=lambda i: i["number"])
    open_issues = [i for i in issues if (i.get("state") or "").lower() == "open"]
    closed_issues = [i for i in issues if (i.get("state") or "").lower() == "closed"]

    should_close, partial = [], []
    for issue in open_issues:
        n = issue["number"]
        found = links.merged.get(n, [])
        closing = [p for p, k in found if k == CLOSING]
        if closing:
            should_close.append({"issue": n, "title": issue.get("title", ""), "prs": closing})
        elif found:
            partial.append({"issue": n, "title": issue.get("title", ""), "prs": [{"pr": p, "via": k} for p, k in found]})

    stale_labels = []
    for issue in closed_issues:
        names = sorted(l.get("name", "") for l in issue.get("labels") or [] if (l.get("name") or "").startswith("status:"))
        if names:
            stale_labels.append({"issue": issue["number"], "labels": names})
    label_counts: Dict[str, int] = {}
    for item in stale_labels:
        for name in item["labels"]:
            label_counts[name] = label_counts.get(name, 0) + 1

    open_heads = {pr_head(pr) for pr in open_prs}
    leftover, seen = [], set()
    for pr in sorted(merged, key=lambda p: p["number"]):
        head = pr_head(pr)
        if not head or head in seen or head in open_heads or head == "main" or head.startswith("track/") or head not in branches:
            continue
        seen.add(head)
        leftover.append({"branch": head, "pr": pr["number"], "same_tip": branches[head] == pr_head_sha(pr)})

    no_header, pre_promotion = [], []
    for issue in open_issues:
        fu = followup_of(issue)
        if fu and fu.get("when") == "pre-promotion":
            pre_promotion.append({"issue": issue["number"], "title": issue.get("title", ""), "of": fu.get("of")})
        has_ms = ms is not None or bool(issue.get("milestone"))
        if has_ms and cell_of(issue) is None and fu is None:
            no_header.append({"issue": issue["number"], "title": issue.get("title", ""),
                              "milestone": (issue.get("milestone") or {}).get("title")})

    result = {
        "repo": repo.name,
        "milestone": ms.get("title") if ms else None,
        "since": args.since,
        "counted_at": now_iso(),
        "elapsed_seconds": round(time.monotonic() - started, 1),
        "read": {"issues": len(issues), "merged_prs": len(merged), "open_prs": len(open_prs), "remote_branches": len(branches)},
        "groups": {
            "should_close": should_close,
            "partial": partial,
            "closed_with_status_labels": stale_labels,
            "merged_branches_left": leftover,
            "milestone_without_header": no_header,
            "pre_promotion_followups": pre_promotion,
        },
        "counts": {
            "should_close": len(should_close),
            "partial": len(partial),
            "closed_with_status_labels": len(stale_labels),
            "status_label_counts": label_counts,
            "merged_branches_left": len(leftover),
            "merged_branches_left_same_tip": sum(1 for b in leftover if b["same_tip"]),
            "milestone_without_header": len(no_header),
            "pre_promotion_followups": len(pre_promotion),
        },
    }
    failed = bool(args.strict and (should_close or stale_labels))
    result["strict_failed"] = failed
    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        print_sweep(result)
    return 1 if failed else 0


def print_sweep(r: dict) -> None:
    scope = "마일스톤 %s" % r["milestone"] if r["milestone"] else "저장소 전체"
    since = "%s 뒤 머지된 PR" % r["since"] if r["since"] else "머지된 PR 전부"
    print("훑기 — %s · %s · 저장소 %s · 센 시각 %s (%.1f초)" % (scope, since, r["repo"], r["counted_at"], r["elapsed_seconds"]))
    rd = r["read"]
    print("읽은 것: 이슈 %d · 머지된 PR(main · track/*) %d · 열린 PR %d · 원격 브랜치 %d" % (rd["issues"], rd["merged_prs"], rd["open_prs"], rd["remote_branches"]))
    g, c = r["groups"], r["counts"]

    def section(title: str, items: list, fmt) -> None:
        print("")
        print("%s: %d" % (title, len(items)))
        for item in items[:50]:
            print("  " + fmt(item))
        if len(items) > 50:
            print("  … 그리고 %d건 더(--json으로 전부)" % (len(items) - 50))

    section("1. 닫아야 할 것(닫는 낱말로 가리킨 PR이 머지된 열린 이슈)", g["should_close"],
            lambda i: "#%d %s ← PR %s" % (i["issue"], i["title"], ", ".join("#%d" % p for p in i["prs"])))
    section("2. 일부 착륙(Refs · 이슈 브랜치로 이어진 머지 PR이 있는 열린 이슈)", g["partial"],
            lambda i: "#%d %s ← %s" % (i["issue"], i["title"], ", ".join("#%d(%s)" % (p["pr"], p["via"]) for p in i["prs"])))
    section("3. 닫힌 이슈에 남은 status:* 라벨", g["closed_with_status_labels"],
            lambda i: "#%d %s" % (i["issue"], ", ".join(i["labels"])))
    if c["status_label_counts"]:
        print("  라벨별: " + " · ".join("%s %d" % kv for kv in sorted(c["status_label_counts"].items())))
    section("4. 머지된 PR의 원격 브랜치가 남은 수(끝이 PR 끝과 같은 것 %d)" % c["merged_branches_left_same_tip"], g["merged_branches_left"],
            lambda b: "%s ← PR #%d%s" % (b["branch"], b["pr"], "" if b["same_tip"] else " (PR 뒤에 커밋이 더 있음)"))
    section("5. 마일스톤 안에서 Cell:도 Followup-of:도 없는 열린 이슈", g["milestone_without_header"],
            lambda i: "#%d %s%s" % (i["issue"], i["title"], "" if r["milestone"] else " [%s]" % i["milestone"]))
    section("6. Followup-of …; when: pre-promotion 인 열린 이슈", g["pre_promotion_followups"],
            lambda i: "#%d %s (← #%s)" % (i["issue"], i["title"], i["of"]))
    if r["strict_failed"]:
        print("")
        print("--strict: 1번 또는 3번이 0이 아니에요")


# ---------------------------------------------------------------------------
# 5. lint
# ---------------------------------------------------------------------------

HOME_PATH_RE = re.compile(r"(?<![\w.~-])(?:/Users/[^/\s`'\")]+|/home/[^/\s`'\")]+|[A-Za-z]:\\Users\\[^\\\s]+)")
LATER_WORDS = ("뒤 칸", "후속", "나중에")


def lint_text(title: str, body: str) -> Tuple[List[str], List[str]]:
    errors: List[str] = []
    warnings: List[str] = []
    head = header_fields(body)
    every = header_fields(body, head=None)

    bases = head.get("Base", [])
    if not bases:
        errors.append("Base: 줄이 머리 %d줄 안에 없어요(main · track/engine · track/uxui)" % HEAD_LINES)
    for line, value in bases:
        if value not in BASES:
            errors.append("%d줄: Base 값은 main · track/engine · track/uxui 가운데 하나예요: %r" % (line, value))

    for name in ("Cell", "Followup-of", "After"):
        outside = [ln for ln, _ in every.get(name, []) if ln > HEAD_LINES]
        if outside:
            errors.append("%s: 줄이 머리 %d줄 밖(%s줄)에 있어 도구가 읽지 못해요" % (name, HEAD_LINES, ", ".join(map(str, outside))))
    cells = head.get("Cell", [])
    if len(cells) > 1:
        errors.append("Cell: 줄이 %d개예요(하나만)" % len(cells))
    for line, value in cells:
        _, errs = parse_cell(value)
        errors.extend("%d줄: %s" % (line, e) for e in errs)
    for line, value in head.get("Followup-of", []):
        _, errs = parse_followup(value)
        errors.extend("%d줄: %s" % (line, e) for e in errs)
    for line, value in head.get("After", []):
        _, errs = parse_after(value)
        errors.extend("%d줄: %s" % (line, e) for e in errs)

    for idx, line in enumerate(body_lines(title) + body_lines(body), start=0):
        for m in HOME_PATH_RE.finditer(line):
            where = "제목" if idx == 0 else "%d줄" % idx
            errors.append("%s: 기계 경로(사용자 홈 폴더)가 있어요: %s" % (where, m.group(0)))
    for idx, line in enumerate(body_lines(body), start=1):
        if any(w in line for w in LATER_WORDS) and not re.search(r"#\d+", line):
            warnings.append("%d줄: 「뒤 칸 · 후속 · 나중에」가 있는데 #번호가 없어요: %s" % (idx, line.strip()[:80]))
    return errors, warnings


def run_lint(args) -> int:
    if args.file and args.issue is not None:
        raise ToolError("lint는 이슈 번호와 --file 가운데 하나만 받아요")
    if args.file:
        try:
            with open(args.file, encoding="utf-8") as fh:
                text = fh.read()
        except OSError as exc:
            raise ToolError("초안을 읽지 못했어요: %s" % exc) from exc
        lines = body_lines(text)
        title = ""
        if lines and lines[0].startswith("TITLE:"):  # 초안의 첫 줄 제목은 이슈 본문에 들어가지 않는다
            title, lines = lines[0][len("TITLE:"):].strip(), lines[1:]
        body, source = "\n".join(lines), args.file
    elif args.issue is not None:
        issue = Repo(args.repo, args.limit).issue(args.issue)
        title, body, source = issue.get("title") or "", issue.get("body") or "", "#%d" % args.issue
    else:
        raise ToolError("lint에는 이슈 번호나 --file <초안>이 필요해요")
    errors, warnings = lint_text(title, body)
    if args.json:
        print(json.dumps({"source": source, "ok": not errors, "errors": errors, "warnings": warnings}, ensure_ascii=False, indent=2))
    else:
        for e in errors:
            print("오류 %s" % e)
        for w in warnings:
            print("경고 %s" % w)
        print("%s: %s (오류 %d · 경고 %d)" % (source, "통과" if not errors else "실패", len(errors), len(warnings)))
    return 1 if errors else 0


# ---------------------------------------------------------------------------
# 6. 진입
# ---------------------------------------------------------------------------


def build_parser() -> argparse.ArgumentParser:
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--repo", default=os.environ.get("ORG_REPO") or DEFAULT_REPO, help="ORG/REPO (기본: ORG_REPO 또는 %s)" % DEFAULT_REPO)
    common.add_argument("--limit", type=int, default=DEFAULT_LIMIT, help="목록 하나의 한도. 닿으면 잘림으로 멈춤 (기본 %d)" % DEFAULT_LIMIT)
    common.add_argument("--json", action="store_true", help="JSON으로 낸다")
    parser = argparse.ArgumentParser(prog="goal_ledger.py", description="승격 묶음의 진척 세기 · 끝난 일 훑기 · 이슈 머리 줄 검사(읽기 전용)")
    sub = parser.add_subparsers(dest="command", required=True)
    p = sub.add_parser("progress", parents=[common], help="마일스톤의 칸을 여섯 상태로 센다")
    p.add_argument("--milestone", required=True)
    p.add_argument("--plan", help="로컬 계획 표 JSON(cells.<열쇠>.issue · lane · size만 읽는다)")
    s = sub.add_parser("sweep", parents=[common], help="닫아야 할 것 · 회수할 것을 찾는다")
    s.add_argument("--milestone")
    s.add_argument("--since", type=valid_date, help="이날(UTC) 뒤에 머지된 PR만 읽는다. 없으면 전부")
    s.add_argument("--strict", action="store_true", help="닫아야 할 것 · 닫힌 이슈의 status 라벨이 있으면 종료 코드 1")
    l = sub.add_parser("lint", parents=[common], help="이슈 · 초안의 머리 줄을 검사한다")
    l.add_argument("issue", nargs="?", type=int)
    l.add_argument("--file")
    return parser


def main(argv: Optional[Sequence[str]] = None) -> int:
    args = build_parser().parse_args(argv)
    if args.limit < 1:
        print("--limit는 1 이상이에요", file=sys.stderr)
        return 2
    try:
        if args.command == "progress":
            return run_progress(args)
        if args.command == "sweep":
            return run_sweep(args)
        return run_lint(args)
    except ToolError as exc:
        print("goal_ledger: %s" % exc, file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
