#!/usr/bin/env python3
"""scripts/goal_ledger.py 시험 (#6750).

가짜 gh(REST 꼴로 고정 자료를 돌려주고 받은 호출을 모두 적는다)와 고정 자료
scripts/tests/fixtures/goal_ledger/ 만 쓴다. GitHub · 네트워크 없이 돌고 저장소 안에 파일을 쓰지 않는다.
실행: python3 scripts/tests/test_goal_ledger.py
"""

from __future__ import annotations

import importlib.util
import json
import os
import py_compile
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.dont_write_bytecode = True  # 작업 폴더에 __pycache__를 남기지 않는다

REPO = Path(__file__).resolve().parents[2]
SCRIPT = REPO / "scripts" / "goal_ledger.py"
FIXTURES = REPO / "scripts" / "tests" / "fixtures" / "goal_ledger"
FAKE_REPO = "fixture-org/fixture-repo"

_spec = importlib.util.spec_from_file_location("goal_ledger", SCRIPT)
gl = importlib.util.module_from_spec(_spec)
sys.modules["goal_ledger"] = gl
_spec.loader.exec_module(gl)

# ---- 가짜 gh --------------------------------------------------------------------------------------------
# 받은 argv를 calls.log에 한 줄씩 적는다. 「api --method GET <경로>」만 답하고, 그 밖의 호출은 적은 뒤 거절한다.

FAKE_GH = r'''#!/usr/bin/env python3
import json, os, sys
from urllib.parse import parse_qs, urlsplit

args = sys.argv[1:]
data = os.environ["FAKE_GH_DIR"]
with open(os.path.join(data, "calls.log"), "a", encoding="utf-8") as log:
    log.write(json.dumps(args) + "\n")
if not (len(args) == 4 and args[:3] == ["api", "--method", "GET"]):
    sys.stderr.write("fake gh: refused %s\n" % " ".join(args))
    sys.exit(1)
db = json.load(open(os.path.join(data, "repo.json"), encoding="utf-8"))
url = urlsplit(args[3])
q = {k: v[-1] for k, v in parse_qs(url.query).items()}
parts = url.path.split("/")
if parts[:3] != ["repos"] + os.environ["FAKE_GH_REPO"].split("/"):
    sys.stderr.write("HTTP 404: Not Found (%s)\n" % url.path)
    sys.exit(1)
rest = parts[3:]
ms_by_no = {m["number"]: m for m in db["milestones"]}


def ms_obj(no):
    if no is None:
        return None
    m = ms_by_no[no]
    return {"number": m["number"], "title": m["title"], "description": m["description"], "state": m["state"]}


def issue_obj(i):
    return {"number": i["number"], "title": i["title"], "state": i["state"], "state_reason": i.get("state_reason"),
            "body": i["body"], "labels": [{"name": n} for n in i.get("labels", [])], "milestone": ms_obj(i.get("milestone")),
            "created_at": i["created_at"]}


def pr_issue_obj(p):  # 이슈 목록에는 PR도 섞여 온다(진짜 REST처럼)
    return {"number": p["number"], "title": p["title"], "state": "closed" if p["state"] == "closed" else "open",
            "body": p["body"], "labels": [], "milestone": ms_obj(p.get("milestone")), "created_at": p["created_at"],
            "pull_request": {"url": "https://example.invalid/pulls/%d" % p["number"]}}


def pr_obj(p):
    return {"number": p["number"], "title": p["title"], "state": p["state"], "merged_at": p.get("merged_at"),
            "updated_at": p["updated_at"], "created_at": p["created_at"], "body": p["body"],
            "base": {"ref": p["base"]}, "head": {"ref": p["head"], "sha": p["head_sha"]}}


def page(items):
    per = int(q.get("per_page", "30"))
    if per > 100:
        sys.stderr.write("per_page > 100\n")
        sys.exit(1)
    start = (int(q.get("page", "1")) - 1) * per
    return items[start:start + per]


if rest == ["milestones"]:
    out = page([ms_obj(m["number"]) for m in db["milestones"]])
elif rest == ["issues"]:
    items = [issue_obj(i) for i in db["issues"]] + [pr_issue_obj(p) for p in db["pulls"]]
    if q.get("state", "open") != "all":
        items = [i for i in items if i["state"] == q.get("state", "open")]
    if "milestone" in q:
        items = [i for i in items if i["milestone"] and str(i["milestone"]["number"]) == q["milestone"]]
    items.sort(key=lambda i: (i["created_at"], i["number"]), reverse=q.get("direction") == "desc")
    out = page(items)
elif len(rest) == 2 and rest[0] == "issues":
    n = int(rest[1])
    found = [issue_obj(i) for i in db["issues"] if i["number"] == n] + [pr_issue_obj(p) for p in db["pulls"] if p["number"] == n]
    if not found:
        sys.stderr.write("HTTP 404: Not Found\n")
        sys.exit(1)
    out = found[0]
elif rest == ["pulls"]:
    items = [pr_obj(p) for p in db["pulls"]]
    state = q.get("state", "open")
    if state != "all":
        items = [p for p in items if p["state"] == state]
    key = "updated_at" if q.get("sort") == "updated" else "created_at"
    items.sort(key=lambda p: (p[key], p["number"]), reverse=q.get("direction") == "desc")
    out = page(items)
elif rest == ["branches"]:
    out = page([{"name": b["name"], "commit": {"sha": b["sha"]}} for b in db["branches"]])
else:
    sys.stderr.write("HTTP 404: Not Found (%s)\n" % url.path)
    sys.exit(1)
sys.stdout.write(json.dumps(out))
'''


def is_read_call(argv):
    """읽기로 확인되는 호출: api --method GET <경로> 하나뿐. 그 밖은 모두 쓰기로 본다."""
    if len(argv) != 4 or argv[:3] != ["api", "--method", "GET"]:
        return False
    return not argv[3].startswith("-")


class Fake:
    def __init__(self, tmp: Path, page_size: int = 100):
        self.tmp = tmp
        (tmp / "bin").mkdir()
        (tmp / "data").mkdir()
        gh = tmp / "bin" / "gh"
        gh.write_text(FAKE_GH, encoding="utf-8")
        gh.chmod(gh.stat().st_mode | stat.S_IXUSR)
        (tmp / "data" / "repo.json").write_text((FIXTURES / "repo.json").read_text(encoding="utf-8"), encoding="utf-8")
        self.env = dict(os.environ, PATH=str(tmp / "bin") + os.pathsep + os.environ["PATH"], FAKE_GH_DIR=str(tmp / "data"),
                        FAKE_GH_REPO=FAKE_REPO, ORG_REPO=FAKE_REPO, PYTHONDONTWRITEBYTECODE="1")

    def run(self, *args: str):
        proc = subprocess.run([sys.executable, str(SCRIPT), *args], capture_output=True, text=True, env=self.env, timeout=120)
        return proc

    def calls(self):
        path = self.tmp / "data" / "calls.log"
        if not path.exists():
            return []
        return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]

    def writes(self):
        return [c for c in self.calls() if not is_read_call(c)]


class FakeCase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.fake = Fake(Path(self._tmp.name))

    def tearDown(self):
        self._tmp.cleanup()

    def run_json(self, *args: str, code: int = 0):
        proc = self.fake.run(*args, "--json")
        self.assertEqual(proc.returncode, code, proc.stdout + proc.stderr)
        return json.loads(proc.stdout)

    def assert_no_writes(self):
        self.assertTrue(self.fake.calls(), "가짜 gh가 한 번도 불리지 않았어요")
        self.assertEqual(self.fake.writes(), [])


# ---- 0. 구문 · 쓰기 감지의 양성 대조 -------------------------------------------------------------------


class CompileAndDetectorTests(FakeCase):
    def test_script_and_test_compile(self):
        with tempfile.TemporaryDirectory() as out:
            for src in (SCRIPT, Path(__file__).resolve()):
                py_compile.compile(str(src), cfile=os.path.join(out, src.name + "c"), doraise=True)

    def test_write_detector_fires_on_write_calls(self):
        # 감지기가 실제로 쓰기를 잡는지(질 수 있는 단정인지) 먼저 본다.
        env = self.fake.env
        gh = str(self.fake.tmp / "bin" / "gh")
        for argv in (["issue", "close", "5"], ["api", "-X", "PATCH", "repos/%s/issues/5" % FAKE_REPO],
                     ["api", "--method", "POST", "repos/%s/issues/5/labels" % FAKE_REPO]):
            proc = subprocess.run([sys.executable, gh, *argv], capture_output=True, text=True, env=env)
            self.assertNotEqual(proc.returncode, 0)
        self.assertEqual(len(self.fake.writes()), 3)
        proc = subprocess.run([sys.executable, gh, "api", "--method", "GET", "repos/%s/branches?per_page=100&page=1" % FAKE_REPO],
                              capture_output=True, text=True, env=env)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(len(self.fake.writes()), 3)


# ---- 1. PR 본문의 이음 -------------------------------------------------------------------------------------


class BodyLinkTests(unittest.TestCase):
    R = "org/repo"

    def links(self, body):
        return gl.body_links(body, self.R)

    def test_closing_words_all_forms(self):
        for word in ("close", "closes", "closed", "Closes", "CLOSED", "fix", "fixes", "fixed", "Fixes:", "resolve", "resolves", "resolved"):
            with self.subTest(word):
                self.assertEqual(self.links("%s #12" % word), {12: gl.CLOSING})

    def test_refs_are_not_closing(self):
        for body in ("Refs #12", "refs: #12", "Ref #12", "References #12"):
            with self.subTest(body):
                self.assertEqual(self.links(body), {12: gl.REFS})

    def test_closing_beats_refs_either_order(self):
        self.assertEqual(self.links("Refs #5\nCloses #5"), {5: gl.CLOSING})
        self.assertEqual(self.links("Closes #5\nRefs #5"), {5: gl.CLOSING})

    def test_continuation_follows_its_word_and_stops_at_line_end(self):
        self.assertEqual(self.links("Closes #1, #2 · #3 및 #4"), {1: gl.CLOSING, 2: gl.CLOSING, 3: gl.CLOSING, 4: gl.CLOSING})
        self.assertEqual(self.links("Closes #1\n#2"), {1: gl.CLOSING})
        self.assertEqual(self.links("Refs #7 #8"), {7: gl.REFS, 8: gl.REFS})
        self.assertEqual(self.links("Closes #901 · 등급 0"), {901: gl.CLOSING})

    def test_word_boundaries_and_other_repos(self):
        for body in ("Encloses #9", "Prefs #9", "closest #9", "prefix #9", "other/thing#9 fixes other/thing#9",
                     "fixes https://github.com/other/thing/issues/9", "suffix-fixes #9"):
            with self.subTest(body):
                self.assertEqual(self.links(body), {})
        self.assertEqual(self.links("fixes org/repo#9"), {9: gl.CLOSING})
        self.assertEqual(self.links("Closes https://github.com/org/repo/issues/9"), {9: gl.CLOSING})

    def test_comments_and_code_are_ignored(self):
        self.assertEqual(self.links("<!-- Closes #1 -->\n```\nCloses #2\n```\n`fixes #3`\nRefs #4"), {4: gl.REFS})

    def test_branch_issue(self):
        self.assertEqual(gl.branch_issue("feat/6750-engine-ops"), 6750)
        self.assertIsNone(gl.branch_issue("track/engine"))
        self.assertIsNone(gl.branch_issue("feat/other-2"))


class HeaderTests(unittest.TestCase):
    def test_cell_defaults_and_crlf(self):
        cell = gl.cell_of({"body": "Base: track/engine\r\nCell: k1\r\n"})
        self.assertEqual((cell["key"], cell["lane"], cell["size"], cell["errors"]), ("k1", gl.DEFAULT_LANE, 1.0, []))

    def test_cell_must_be_in_first_twelve_lines(self):
        body = "\n" * 11 + "Cell: in"
        self.assertEqual(gl.cell_of({"body": body})["key"], "in")
        self.assertIsNone(gl.cell_of({"body": "\n" * 12 + "Cell: out"}))

    def test_parse_cell_errors(self):
        self.assertEqual(gl.parse_cell("k; lane: engine; size: 2")[0]["size"], 2.0)
        self.assertTrue(gl.parse_cell("two words")[1])
        self.assertTrue(gl.parse_cell("k; size: big")[1])
        self.assertTrue(gl.parse_cell("k; colour: red")[1])

    def test_followup_and_after(self):
        self.assertEqual(gl.parse_followup("#5; when: pre-promotion")[0], {"of": 5, "when": "pre-promotion"})
        self.assertTrue(gl.parse_followup("#5; when: soon")[1])
        self.assertEqual(gl.parse_after("#1 #2"), ([1, 2], []))
        self.assertTrue(gl.parse_after("#1, 앞 칸")[1])


# ---- 2. progress --------------------------------------------------------------------------------------------


class ProgressTests(FakeCase):
    def test_states_without_plan(self):
        r = self.run_json("progress", "--milestone", "v-test")
        states = {c["issue"]: c["state"] for c in r["cells"]}
        self.assertEqual(states, {101: gl.LANDED, 102: gl.LANDED, 103: gl.ISSUE_ONLY, 104: gl.PARTIAL, 105: gl.PR_OPEN,
                                  106: gl.WORKING, 107: gl.NOT_PLANNED, 108: gl.PARTIAL, 112: gl.PARTIAL})
        self.assertEqual(r["total"], 8)  # 계획 없음(#107)은 전체에서 뺀다
        self.assertEqual(r["not_planned"], 1)
        self.assertEqual(r["by_state"], {gl.LANDED: 2, gl.PARTIAL: 3, gl.PR_OPEN: 1, gl.WORKING: 1, gl.ISSUE_ONLY: 1, gl.UNPUBLISHED: 0})
        self.assertEqual(r["cells_planned"], {"cells": 12, "as_of": "2026-12-10"})
        self.assertEqual(r["planned_minus_total"], 4)
        self.assertTrue(r["counted_at"].endswith("Z"))
        self.assertEqual(r["lanes"]["engine"]["total"], 5)
        self.assertEqual(r["lanes"][gl.DEFAULT_LANE]["total"], 1)  # lane이 빠진 #103
        self.assertEqual(r["total_size"], 9.0)  # #101의 size 2 + 나머지 1씩
        self.assert_no_writes()

    def test_split_work_is_two_cells(self):
        r = self.run_json("progress", "--milestone", "v-test")
        by_key = {c["key"]: c for c in r["cells"]}
        self.assertEqual((by_key["split-1"]["state"], by_key["split-2"]["state"]), (gl.LANDED, gl.ISSUE_ONLY))

    def test_refs_only_merge_is_partial_not_landed(self):
        r = self.run_json("progress", "--milestone", "v-test")
        cell = [c for c in r["cells"] if c["issue"] == 104][0]
        self.assertEqual(cell["state"], gl.PARTIAL)
        self.assertEqual(cell["merged_prs"], [{"pr": 203, "via": "refs"}])
        branch = [c for c in r["cells"] if c["issue"] == 112][0]
        self.assertEqual(branch["merged_prs"], [{"pr": 206, "via": "branch"}])

    def test_open_issue_with_closing_merge_is_partial_and_flagged(self):
        r = self.run_json("progress", "--milestone", "v-test")
        self.assertEqual(r["should_close"], [{"key": "should-close", "issue": 108, "prs": [205]}])

    def test_pr_rows_and_deep_cell_lines_are_not_cells(self):
        r = self.run_json("progress", "--milestone", "v-test")
        numbers = {c["issue"] for c in r["cells"]}
        self.assertNotIn(201, numbers)  # PR 본문의 Cell 줄
        self.assertNotIn(113, numbers)  # 13줄째의 Cell 줄

    def test_plan_join_unpublished_and_outside(self):
        r = self.run_json("progress", "--milestone", "v-test", "--plan", str(FIXTURES / "plan.json"))
        by_key = {c["key"]: c for c in r["cells"]}
        self.assertEqual(r["joined_by_key"], ["split-2"])  # 표에 번호가 없어도 같은 열쇠의 이슈로 이음
        self.assertEqual(by_key["split-2"]["issue"], 103)
        self.assertEqual(by_key["split-2"]["lane"], "engine")  # 이슈에 lane이 없으면 표의 lane
        self.assertEqual(by_key["future-x"]["state"], gl.UNPUBLISHED)
        self.assertEqual(by_key["future-x"]["size"], 2)
        self.assertEqual([o["issue"] for o in r["outside_plan"]], [106])  # 표 밖
        self.assertEqual(r["not_in_milestone"], [{"key": "elsewhere", "issue": 121}])
        self.assertEqual(by_key["elsewhere"]["state"], gl.LANDED)
        self.assertEqual(r["by_state"], {gl.LANDED: 3, gl.PARTIAL: 3, gl.PR_OPEN: 1, gl.WORKING: 1, gl.ISSUE_ONLY: 1, gl.UNPUBLISHED: 1})
        self.assertEqual(r["total"], 10)
        self.assertEqual(r["not_planned"], 1)
        self.assertEqual(r["planned_minus_total"], 2)
        for state in gl.STATES:  # 상태 여섯이 모두 1건 이상
            self.assertGreaterEqual(r["by_state"][state], 1, state)
        self.assert_no_writes()

    def test_text_output(self):
        proc = self.fake.run("progress", "--milestone", "v-test", "--plan", str(FIXTURES / "plan.json"))
        self.assertEqual(proc.returncode, 0, proc.stderr)
        for text in ("전체 10칸", "착륙 3", "일부 착륙 3", "미발행 1", "계획 없음 1칸", "표 밖", "차이 +2", "센 시각"):
            self.assertIn(text, proc.stdout)

    def test_truncation_fails_loudly(self):
        proc = self.fake.run("progress", "--milestone", "v-test", "--limit", "5")
        self.assertEqual(proc.returncode, 2)
        self.assertIn("잘렸을 수 있음", proc.stderr)
        self.assertEqual(proc.stdout, "")
        self.assert_no_writes()

    def test_missing_milestone_is_an_error_not_zero(self):
        proc = self.fake.run("progress", "--milestone", "v-nope")
        self.assertEqual(proc.returncode, 2)
        self.assertIn("마일스톤을 찾지 못했어요", proc.stderr)

    def test_pagination_reads_every_page(self):
        # 한 쪽을 2건으로 줄이면 여러 쪽을 넘겨야 같은 답이 나온다.
        old = gl.PAGE_SIZE
        try:
            gl.PAGE_SIZE = 2
            seen = []

            def fake_get(path):
                seen.append(path)
                page = int(path.rsplit("page=", 1)[1])
                data = [{"n": i} for i in range(5)]
                return data[(page - 1) * 2:page * 2]

            real = gl.gh_get
            gl.gh_get = fake_get
            try:
                self.assertEqual(len(gl.fetch_list("x", {}, 100, "x")), 5)
                self.assertEqual(len(seen), 3)
                with self.assertRaises(gl.Truncated):  # 받은 수 == 한도
                    gl.fetch_list("x", {}, 5, "x")
            finally:
                gl.gh_get = real
        finally:
            gl.PAGE_SIZE = old


# ---- 3. sweep -----------------------------------------------------------------------------------------------


class SweepTests(FakeCase):
    def test_six_groups_repo_wide(self):
        r = self.run_json("sweep")
        g = r["groups"]
        self.assertEqual([i["issue"] for i in g["should_close"]], [108, 120])
        self.assertEqual({i["issue"]: [p["via"] for p in i["prs"]] for i in g["partial"]}, {104: ["refs"], 112: ["branch"]})
        self.assertEqual([i["issue"] for i in g["closed_with_status_labels"]], [101, 121])
        self.assertEqual(r["counts"]["status_label_counts"], {"status:needs-review": 1, "status:in-progress": 1})
        self.assertEqual([(b["branch"], b["same_tip"]) for b in g["merged_branches_left"]], [("feat/101-land", True), ("fix/112-thing", False)])
        self.assertEqual([i["issue"] for i in g["milestone_without_header"]], [110, 113, 120])
        self.assertEqual([i["issue"] for i in g["pre_promotion_followups"]], [109])
        self.assertFalse(r["strict_failed"])
        self.assert_no_writes()

    def test_milestone_scope(self):
        r = self.run_json("sweep", "--milestone", "v-test")
        g = r["groups"]
        self.assertEqual([i["issue"] for i in g["should_close"]], [108])  # #120은 다른 마일스톤
        self.assertEqual([i["issue"] for i in g["closed_with_status_labels"]], [101])
        self.assertEqual([i["issue"] for i in g["milestone_without_header"]], [110, 113])

    def test_since_drops_older_merges(self):
        r = self.run_json("sweep", "--since", "2026-12-01")
        self.assertEqual([i["issue"] for i in r["groups"]["should_close"]], [108])
        self.assertEqual(r["read"]["merged_prs"], 6)  # 201 202 203 205 206 210 (208은 트랙 밖, 207은 범위 밖)
        pulls = [c[3] for c in self.fake.calls() if "/pulls?" in c[3] and "state=closed" in c[3]]
        self.assertTrue(all("sort=updated" in p and "direction=desc" in p for p in pulls), pulls)

    def test_full_read_without_since(self):
        r = self.run_json("sweep")
        self.assertEqual(r["read"]["merged_prs"], 7)  # 207까지
        self.assertIsNone(r["since"])

    def test_strict_exit_code(self):
        proc = self.fake.run("sweep", "--strict")
        self.assertEqual(proc.returncode, 1, proc.stderr)
        self.assertIn("1. 닫아야 할 것", proc.stdout)
        self.assertIn("6. Followup-of", proc.stdout)
        self.assert_no_writes()

    def test_repo_flag_and_env(self):
        # --repo가 ORG_REPO보다 앞서고, 둘 다 같은 저장소 이름을 gh 경로에 그대로 쓴다.
        self.fake.env["ORG_REPO"] = "wrong-org/wrong-repo"
        proc = self.fake.run("sweep", "--json")
        self.assertEqual(proc.returncode, 2)
        self.assertIn("404", proc.stderr)
        r = self.run_json("sweep", "--repo", FAKE_REPO)
        self.assertEqual(r["repo"], FAKE_REPO)
        proc = self.fake.run("sweep", "--repo", "not a repo")
        self.assertEqual(proc.returncode, 2)
        self.assertIn("ORG/REPO", proc.stderr)
        self.assert_no_writes()

    def test_truncation_in_sweep(self):
        proc = self.fake.run("sweep", "--limit", "7")
        self.assertEqual(proc.returncode, 2)
        self.assertIn("잘렸을 수 있음", proc.stderr)


# ---- 4. lint -------------------------------------------------------------------------------------------------


class LintTests(FakeCase):
    def test_pass(self):
        r = self.run_json("lint", "--file", str(FIXTURES / "lint-pass.md"))
        self.assertEqual((r["ok"], r["errors"], r["warnings"]), (True, [], []))

    def test_failures(self):
        cases = {
            "lint-bad-base.md": "Base 값은",
            "lint-bad-cell.md": "빈칸 없는 한 낱말",
            "lint-bad-after.md": "After에는 #번호만",
            "lint-machine-path.md": "기계 경로",
        }
        for name, needle in cases.items():
            with self.subTest(name):
                r = self.run_json("lint", "--file", str(FIXTURES / name), code=1)
                self.assertFalse(r["ok"])
                self.assertTrue(any(needle in e for e in r["errors"]), r["errors"])
        r = self.run_json("lint", "--file", str(FIXTURES / "lint-bad-cell.md"), code=1)
        self.assertTrue(any("size는 수" in e for e in r["errors"]), r["errors"])

    def test_issue_number_and_deep_cell(self):
        r = self.run_json("lint", "103")
        self.assertTrue(r["ok"], r["errors"])
        r = self.run_json("lint", "113", code=1)
        self.assertTrue(any("머리 12줄 밖" in e for e in r["errors"]), r["errors"])
        self.assert_no_writes()

    def test_later_words_without_number_warn(self):
        errors, warnings = gl.lint_text("", "Base: main\n\n이건 후속에서 해요.\n둘째 조각은 뒤 칸 #7에서.\n")
        self.assertEqual(errors, [])
        self.assertEqual(len(warnings), 1)
        self.assertIn("3줄", warnings[0])

    def test_missing_base_and_home_paths(self):
        errors, _ = gl.lint_text("", "Cell: k\n")
        self.assertTrue(any("Base: 줄이" in e for e in errors))
        errors, _ = gl.lint_text("", "Base: main\n" + "/Us" + "ers/someone/x\n")
        self.assertTrue(errors)
        errors, _ = gl.lint_text("", "Base: main\nhttps://example.com/Users/x 와 ~/ 는 괜찮아요\n")
        self.assertEqual(errors, [])


if __name__ == "__main__":
    unittest.main(verbosity=1)
