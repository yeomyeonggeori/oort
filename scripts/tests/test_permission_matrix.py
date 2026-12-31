#!/usr/bin/env python3
"""Negative-control / sabotage self-tests for scripts/check_permission_matrix.py (#6645 · #6655).

Proves that every invariant of ADR-0229 D2 권1 turns red when violated:
  1. Baseline repo passes (exit 0).
  2. Flipping any single cell (e.g. R03.workspace_admin × -> ○) fails.
  3. Dropping a row or duplicating a row in the matrix JSON fails.
  4. Changing a row's ADR action/condition text fails.
  5. Emptying `conditions` on a ◐ row fails.
  6. Marking a row `verified` with a nonexistent test function fails.
  7. Marking a row `verified` with a test name that appears only in a comment fails.
  8. Giving a `verified` row an `ownerSlot` or an `unverified` row `tests` fails.
  9. Inflating `summary.verifiedRows` to count an `unverified` row as passing fails.
 10. Dropping the `messengerMapContract` header fails.
 11. ADR-0229 D2 side: extra row (R100 / non-R row), duplicate row ID (100 rows or 99 rows),
     or missing row (98 rows) fails.
 12. Verified test function body binding: pointing to another row's real test, mentioning the
     row ID only in a comment / message substring / sibling function, or referencing a file
     that never reads the matrix fails.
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


def run_checker(
    matrix_path: Path, root: Path = ROOT, adr_path: Path = ADR
) -> subprocess.CompletedProcess:
    return subprocess.run(
        [
            sys.executable,
            str(CHECKER),
            "--root",
            str(root),
            "--adr",
            str(adr_path),
            "--matrix",
            str(matrix_path),
        ],
        capture_output=True,
        text=True,
    )


def expect_red_adr(name: str, mutate_adr, expected_snippet: str) -> None:
    adr_text = ADR.read_text(encoding="utf-8")
    mutated_text = mutate_adr(adr_text)
    assert mutated_text != adr_text, f"[{name}] ADR mutation had no effect"
    with tempfile.TemporaryDirectory() as td:
        mutated_adr = Path(td) / "0229-mutated.md"
        mutated_adr.write_text(mutated_text, encoding="utf-8")
        proc = run_checker(MATRIX, adr_path=mutated_adr)
        if proc.returncode == 0:
            raise AssertionError(f"[{name}] expected FAIL (exit 1), got PASS: {proc.stdout}")
        combined = proc.stdout + proc.stderr
        if expected_snippet not in combined:
            raise AssertionError(
                f"[{name}] expected stderr containing {expected_snippet!r}, got:\n{combined}"
            )
    print(f"  OK (RED as expected): {name}")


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
        doc["rows"] = [r for r in doc["rows"] if r["id"] != "R95"]

    expect_red("missing-row", drop_row, "누락된 줄 ID가 있어요: R95")

    # 4. Duplicate one row (keeping length 95 by replacing R95 with R94)
    def dup_row(doc):
        r94 = copy.deepcopy(next(r for r in doc["rows"] if r["id"] == "R94"))
        doc["rows"][-1] = r94

    expect_red("duplicate-row", dup_row, "중복된 줄 ID가 있어요: R94")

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

    # 12. ADR-0229 D2 extra row (a reserved number, R100 -> 125 rows)
    def adr_extra_r100(text: str) -> str:
        target = "| R99 |"
        idx = text.index(target)
        end_of_line = text.index("\n", idx)
        extra = "\n| R100 | 여분 행동 | ○ | × | × | × | × | × | × | 여분 근거 |"
        return text[:end_of_line] + extra + text[end_of_line:]

    expect_red_adr("adr-extra-row-r100", adr_extra_r100, "예상 밖의 여분 줄이 있어요: R100")

    # 13. ADR-0229 D2 non-R extra table row
    def adr_extra_non_r(text: str) -> str:
        target = "| R95 |"
        idx = text.index(target)
        end_of_line = text.index("\n", idx)
        extra = "\n| X01 | 여분 비R 줄 | ○ | × | × | × | × | × | × | 근거 |"
        return text[:end_of_line] + extra + text[end_of_line:]

    expect_red_adr("adr-extra-non-r-row", adr_extra_non_r, "예상 밖의 여분 줄 ID가 있어요: 'X01'")

    # 14. ADR-0229 D2 duplicate row (adds a second R19 -> 125 rows)
    def adr_dup_r19(text: str) -> str:
        lines = text.splitlines(keepends=True)
        out = []
        for ln in lines:
            out.append(ln)
            if ln.startswith("| R19 |"):
                out.append(ln)
        return "".join(out)

    expect_red_adr("adr-duplicate-row-r19", adr_dup_r19, "ADR-0229 D2에 중복된 줄 ID가 있어요: R19")

    # 15. ADR-0229 D2 duplicate row keeping total count at 95 (replace R95 with second R94)
    def adr_dup_keeping_95(text: str) -> str:
        lines = text.splitlines(keepends=True)
        r94_line = next(ln for ln in lines if ln.startswith("| R94 |"))
        return "".join(r94_line if ln.startswith("| R95 |") else ln for ln in lines)

    expect_red_adr("adr-duplicate-row-same-count-95", adr_dup_keeping_95, "ADR-0229 D2에 중복된 줄 ID가 있어요: R94")

    # 16. ADR-0229 D2 missing row (drop R95 -> 123 rows)
    def adr_drop_r95(text: str) -> str:
        lines = text.splitlines(keepends=True)
        return "".join(ln for ln in lines if not ln.startswith("| R95 |"))

    expect_red_adr("adr-missing-row-r95", adr_drop_r95, "ADR-0229 D2에서 읽은 줄 수가 126개가 아니에요")

    # 17. Verified row pointing to another row's real test function (name exists, wrong row ID)
    def wrong_row_test_fn(doc):
        r19 = next(r for r in doc["rows"] if r["id"] == "R19")
        r19["ledger"]["tests"] = [
            "server-rust/bins/momo-server/tests/permission_matrix_pg.rs#r35_server_default_key_management_matrix"
        ]

    expect_red(
        "verified-wrong-row-id-test-fn",
        wrong_row_test_fn,
        "본문이 줄 ID 'R19'를 직접 읽지 않아요",
    )

    # 18. Verified test function mentions row ID only in comment, substring, or sibling fn,
    #     or in a file that never reads the permission matrix.
    with tempfile.TemporaryDirectory() as td:
        fake_repo = Path(td)
        # Copy the test files the verified rows name, so that the other rows stay valid
        rows = json.loads(MATRIX.read_text(encoding="utf-8"))["rows"]
        selectors = [sel for row in rows for sel in row["ledger"].get("tests", [])]
        for rel_path in sorted({sel.split("#", 1)[0] for sel in selectors}):
            copied = fake_repo / rel_path
            copied.parent.mkdir(parents=True, exist_ok=True)
            copied.write_text((ROOT / rel_path).read_text(encoding="utf-8"), encoding="utf-8")

        fake_rs = fake_repo / "server-rust/bins/momo-server/tests/row_binding_cases.rs"
        fake_rs.write_text(
            'const MATRIX_JSON: &str = include_str!("permission-matrix.golden.json");\n'
            '#[tokio::test]\n'
            'async fn only_comment_r19() {\n'
            '    // load_verified_row("R19", "only_comment_r19");\n'
            '    let _ = MATRIX_JSON;\n'
            '}\n'
            '#[tokio::test]\n'
            'async fn only_substring_r19() {\n'
            '    assert!(true, "R19 passed without reading row");\n'
            '}\n'
            'fn helper_with_r19() -> &\'static str { "R19" }\n'
            '#[tokio::test]\n'
            'async fn sibling_has_r19_not_me() {\n'
            '    let _ = helper_with_r19();\n'
            '}\n'
            '#[tokio::test]\n'
            'async fn valid_with_brace_char_literals() {\n'
            "    let _ = ('{', '}', '\"', '\\'');\n"
            '    let _ = "R19";\n'
            '}\n',
            encoding="utf-8",
        )
        no_matrix_rs = fake_repo / "server-rust/bins/momo-server/tests/no_matrix_ref.rs"
        no_matrix_rs.write_text(
            '#[test]\n'
            'fn unrelated_test_with_r19() {\n'
            '    assert_eq!("R19", "R19");\n'
            '}\n',
            encoding="utf-8",
        )

        for case_name, selector, snippet in [
            (
                "row-id-only-in-comment",
                "server-rust/bins/momo-server/tests/row_binding_cases.rs#only_comment_r19",
                "본문이 줄 ID 'R19'를 직접 읽지 않아요",
            ),
            (
                "row-id-only-in-message-substring",
                "server-rust/bins/momo-server/tests/row_binding_cases.rs#only_substring_r19",
                "본문이 줄 ID 'R19'를 직접 읽지 않아요",
            ),
            (
                "row-id-only-in-sibling-fn",
                "server-rust/bins/momo-server/tests/row_binding_cases.rs#sibling_has_r19_not_me",
                "본문이 줄 ID 'R19'를 직접 읽지 않아요",
            ),
            (
                "file-without-matrix-reference",
                "server-rust/bins/momo-server/tests/no_matrix_ref.rs#unrelated_test_with_r19",
                "권한 표 파일(permission-matrix.golden.json) 또는 load_verified_row를 읽지 않아요",
            ),
        ]:
            doc = json.loads(MATRIX.read_text(encoding="utf-8"))
            r19 = next(r for r in doc["rows"] if r["id"] == "R19")
            r19["ledger"]["tests"] = [selector]
            mutated = fake_repo / f"{case_name}.json"
            mutated.write_text(json.dumps(doc, ensure_ascii=False, indent=2), encoding="utf-8")
            proc = run_checker(mutated, root=fake_repo)
            combined = proc.stdout + proc.stderr
            if proc.returncode == 0 or snippet not in combined:
                raise AssertionError(
                    f"[{case_name}] expected RED with {snippet!r}, got rc={proc.returncode}:\n{combined}"
                )
            print(f"  OK (RED as expected): {case_name}")

        # Positive control: char literals ('{', '}', '"', '\'') do not break body extraction
        doc = json.loads(MATRIX.read_text(encoding="utf-8"))
        r19 = next(r for r in doc["rows"] if r["id"] == "R19")
        r19["ledger"]["tests"] = [
            "server-rust/bins/momo-server/tests/row_binding_cases.rs#valid_with_brace_char_literals"
        ]
        ok_json = fake_repo / "valid_char_literals.json"
        ok_json.write_text(json.dumps(doc, ensure_ascii=False, indent=2), encoding="utf-8")
        proc = run_checker(ok_json, root=fake_repo)
        if proc.returncode != 0:
            raise AssertionError(
                f"[positive-char-literals] expected GREEN, got rc={proc.returncode}:\n{proc.stderr}"
            )
        print("  OK (GREEN positive control): char-literal-safe-body-extraction")

    print("[test-permission-matrix] ALL 23 CHECKS PASSED")
    return 0


if __name__ == "__main__":
    sys.exit(main())
