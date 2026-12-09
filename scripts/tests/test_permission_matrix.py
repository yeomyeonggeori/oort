#!/usr/bin/env python3
"""Negative-control / sabotage self-tests for scripts/check_permission_matrix.py (#6645).

Proves that every invariant of ADR-0229 D2 권1 turns red when violated:
  1. Baseline repo passes (exit 0).
  2. Flipping any single cell (e.g. R03.workspace_admin × -> ○) fails.
  3. Dropping a row or duplicating a row fails.
  4. Changing a row's ADR action/condition text fails.
  5. Emptying `conditions` on a ◐ row fails.
  6. Marking a row `verified` with a nonexistent test function fails.
  7. Marking a row `verified` with a test name that appears only in a comment fails.
  8. Giving a `verified` row an `ownerSlot` or an `unverified` row `tests` fails.
  9. Inflating `summary.verifiedRows` to count an `unverified` row as passing fails.
 10. Dropping the `messengerMapContract` header fails.
"""
import copy
import json
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CHECKER = ROOT / "scripts/check_permission_matrix.py"
ADR = ROOT / "docs/adr/0229-who-can-do-what.md"
MATRIX = ROOT / "docs/api/permission-matrix.golden.json"


def run_checker(matrix_path: Path, root: Path = ROOT) -> subprocess.CompletedProcess:
    return subprocess.run(
        [
            sys.executable,
            str(CHECKER),
            "--root",
            str(root),
            "--adr",
            str(ADR),
            "--matrix",
            str(matrix_path),
        ],
        capture_output=True,
        text=True,
    )


def expect_red(name: str, mutate, expected_snippet: str) -> None:
    doc = json.loads(MATRIX.read_text(encoding="utf-8"))
    mutate(doc)
    with tempfile.TemporaryDirectory() as td:
        mutated = Path(td) / "mutated.json"
        mutated.write_text(json.dumps(doc, ensure_ascii=False, indent=2), encoding="utf-8")
        proc = run_checker(mutated)
        if proc.returncode == 0:
            raise AssertionError(f"[{name}] expected FAIL (exit 1), got PASS: {proc.stdout}")
        combined = proc.stdout + proc.stderr
        if expected_snippet not in combined:
            raise AssertionError(
                f"[{name}] expected stderr containing {expected_snippet!r}, got:\n{combined}"
            )
    print(f"  OK (RED as expected): {name}")


def main() -> int:
    # 1. Baseline green
    base = run_checker(MATRIX)
    if base.returncode != 0:
        print(f"Baseline failed unexpectedly:\n{base.stderr}", file=sys.stderr)
        return 1
    print(f"  OK (GREEN baseline): {base.stdout.strip()}")

    # 2. Flip a single cell
    def flip_cell(doc):
        r03 = next(r for r in doc["rows"] if r["id"] == "R03")
        r03["roles"]["workspace_admin"] = "○"

    expect_red("single-cell-flip", flip_cell, "R03.workspace_admin: 기대값 불일치")

    # 3. Drop one row
    def drop_row(doc):
        doc["rows"] = [r for r in doc["rows"] if r["id"] != "R78"]

    expect_red("missing-row", drop_row, "누락된 줄 ID가 있어요: R78")

    # 4. Duplicate one row (keeping length 78 by replacing R78 with R77)
    def dup_row(doc):
        r77 = copy.deepcopy(next(r for r in doc["rows"] if r["id"] == "R77"))
        doc["rows"][-1] = r77

    expect_red("duplicate-row", dup_row, "중복된 줄 ID가 있어요: R77")

    # 5. Mutate action/condition text
    def edit_condition_text(doc):
        r19 = next(r for r in doc["rows"] if r["id"] == "R19")
        r19["adrActionAndCondition"] = r19["adrActionAndCondition"] + " (변조)"

    expect_red("condition-text-drift", edit_condition_text, "R19: 행동과 조건 원문 불일치")

    # 6. Empty conditions on a ◐ row
    def blank_conditional(doc):
        r19 = next(r for r in doc["rows"] if r["id"] == "R19")
        r19["conditions"] = []

    expect_red("empty-conditional-row", blank_conditional, "R19: ◐ 칸이 있는데 conditions가 비어 있어요")

    # 7. Verified row pointing to nonexistent test function
    def fake_test_name(doc):
        r19 = next(r for r in doc["rows"] if r["id"] == "R19")
        r19["ledger"]["tests"] = [
            "server-rust/bins/momo-server/tests/permission_matrix_pg.rs#does_not_exist_999"
        ]

    expect_red("missing-verified-test-fn", fake_test_name, "실제로 없어요")

    # 8. Verified row pointing to a name that only exists inside a comment
    with tempfile.TemporaryDirectory() as td:
        fake_repo = Path(td)
        fake_rs = fake_repo / "server-rust/bins/momo-server/tests/comment_only.rs"
        fake_rs.parent.mkdir(parents=True)
        fake_rs.write_text(
            "// #[tokio::test]\n// async fn ghost_test() {}\n",
            encoding="utf-8",
        )
        doc = json.loads(MATRIX.read_text(encoding="utf-8"))
        r19 = next(r for r in doc["rows"] if r["id"] == "R19")
        r19["ledger"]["tests"] = [
            "server-rust/bins/momo-server/tests/comment_only.rs#ghost_test"
        ]
        mutated = fake_repo / "mutated.json"
        mutated.write_text(json.dumps(doc, ensure_ascii=False, indent=2), encoding="utf-8")
        proc = run_checker(mutated, root=fake_repo)
        if proc.returncode == 0 or "ghost_test" not in proc.stderr:
            raise AssertionError(f"[comment-only-test-fn] expected RED, got rc={proc.returncode} {proc.stderr}")
    print("  OK (RED as expected): comment-only-test-fn")

    # 9. Mixed ledger state (verified + ownerSlot, unverified + tests)
    def mixed_verified(doc):
        r19 = next(r for r in doc["rows"] if r["id"] == "R19")
        r19["ledger"]["ownerSlot"] = "채널 보관"

    expect_red("verified-with-owner-slot", mixed_verified, "verified 줄에 ownerSlot이 남아 있어요")

    def mixed_unverified(doc):
        r01 = next(r for r in doc["rows"] if r["id"] == "R01")
        r01["ledger"]["tests"] = [
            "server-rust/bins/momo-server/tests/permission_matrix_pg.rs#r19_channel_archive_and_unarchive_matrix"
        ]

    expect_red("unverified-with-tests", mixed_unverified, "unverified 줄에 ledger.tests가 들어 있어요")

    # 10. Inflate summary.verifiedRows to count unverified rows as passing
    def inflate_passing(doc):
        doc["summary"]["verifiedRows"] = doc["summary"]["verifiedRows"] + 1

    expect_red("unverified-counted-as-passing", inflate_passing, "미검증 줄을 통과로 셀 수 없어요")

    # 11. Remove messengerMapContract header
    def drop_header(doc):
        del doc["messengerMapContract"]

    expect_red("missing-messenger-map-header", drop_header, "messengerMapContract 객체가 없어요")

    print("[test-permission-matrix] ALL 12 CHECKS PASSED")
    return 0


if __name__ == "__main__":
    sys.exit(main())
