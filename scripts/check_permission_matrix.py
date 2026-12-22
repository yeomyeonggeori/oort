#!/usr/bin/env python3
"""ADR-0229 D2 (#6645 권1) permission matrix & verification ledger checker.

Verifies `docs/api/permission-matrix.golden.json` against `docs/adr/0229-who-can-do-what.md`:
  - Exactly 108 rows (R01..R99 and R107..R115), 7 fixed roles, 756 cells in BOTH ADR-0229 D2 and the
    golden matrix file; 0 missing, 0 extra rows, 0 duplicates on either side.
  - Every row's section, ADR action/condition text, and all 7 role verdicts (○ / ◐ / ×)
    match ADR-0229 D2 verbatim. Changing any single cell turns this check red.
  - Every row containing ◐ declares at least one non-empty condition (0 blank ◐ rows).
  - Every row is strictly either `verified` (with real existing test function selector(s)
    whose body directly reads that row ID from the matrix, and no `ownerSlot`) or
    `unverified` (with non-empty `ownerSlot` and no `tests`).
  - Pass aggregation counts only `verified` rows (0 `unverified` rows counted as passing),
    and at least 5 rows are verified.
  - File header includes `messengerMapContract` (rowId, role, conditions, expectation).

Usage:
  python3 scripts/check_permission_matrix.py [--root DIR] [--adr FILE] [--matrix FILE]
Exit 0 on pass, 1 on any violation.
"""
import argparse
import json
import os
import re
import sys
from pathlib import Path

EXPECTED_ROLE_KEYS = [
    "workspace_admin",
    "channel_admin",
    "member",
    "guest",
    "owner",
    "self_agent",
    "operator",
]

EXPECTED_ROLE_LABELS_KO = [
    "공간 관리자",
    "채널 관리자",
    "멤버",
    "게스트",
    "주인",
    "자신",
    "운영자",
]

VALID_VERDICTS = ("○", "◐", "×")
# R100..R105 are held by the ADR-0196 amendment (agent memo) and R106 by #8080 until their own cells
# add them, so a row there is an extra row. Take a number out of RESERVED_ROW_NUMBERS in the PR that
# adds it.
LAST_ROW_NUMBER = 115
RESERVED_ROW_NUMBERS = frozenset(range(100, 107))
EXPECTED_ROW_IDS = [
    f"R{i:02d}" for i in range(1, LAST_ROW_NUMBER + 1) if i not in RESERVED_ROW_NUMBERS
]
EXPECTED_ROW_COUNT = len(EXPECTED_ROW_IDS)
EXPECTED_ROLE_COUNT = 7
EXPECTED_CELL_COUNT = EXPECTED_ROW_COUNT * EXPECTED_ROLE_COUNT
MIN_VERIFIED_ROWS = 5

RUST_TEST_ATTR_RE = re.compile(r"#\[\s*(?:tokio::|sqlx::|async_std::)?test\b")
RUST_FN_RE = re.compile(r"\b(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(")
RUST_LOAD_HELPER_RE = re.compile(r"\bload_verified_row\b")
MATRIX_FILENAME_SUFFIX = "permission-matrix.golden.json"


def _is_ident_char(ch: str) -> bool:
    return ch.isalnum() or ch == "_"


def scan_rust_source(source: str) -> tuple[str, list[tuple[int, int, str]]]:
    """Return (code_masked, string_tokens) from Rust source.

    `code_masked` has the exact same length and line offsets as `source`, with
    comments, string literals, and char/byte literals replaced by spaces (keeping
    newlines). `string_tokens` lists `(start, end, value)` for every non-comment
    string literal in the file.
    """
    out: list[str] = []
    strings: list[tuple[int, int, str]] = []
    i = 0
    n = len(source)
    while i < n:
        ch = source[i]
        nxt = source[i + 1] if i + 1 < n else ""
        prev = source[i - 1] if i > 0 else ""

        # Line comment
        if ch == "/" and nxt == "/":
            while i < n and source[i] != "\n":
                out.append(" ")
                i += 1
            continue

        # Block comment (nested in Rust)
        if ch == "/" and nxt == "*":
            depth = 1
            out.append("  ")
            i += 2
            while i < n and depth > 0:
                if source[i] == "/" and i + 1 < n and source[i + 1] == "*":
                    depth += 1
                    out.append("  ")
                    i += 2
                elif source[i] == "*" and i + 1 < n and source[i + 1] == "/":
                    depth -= 1
                    out.append("  ")
                    i += 2
                else:
                    out.append("\n" if source[i] == "\n" else " ")
                    i += 1
            continue

        # Raw string r#"..."#, br#"..."#, cr#"..."#
        if not _is_ident_char(prev) and (
            ch == "r" or (ch in ("b", "c") and nxt == "r")
        ):
            start = i
            j = i + (2 if ch in ("b", "c") else 1)
            hashes = 0
            while j < n and source[j] == "#":
                hashes += 1
                j += 1
            if j < n and source[j] == '"':
                out.append(" " * (j - start + 1))
                content_start = j + 1
                i = content_start
                end_marker = '"' + ("#" * hashes)
                while i < n:
                    if source.startswith(end_marker, i):
                        val = source[content_start:i]
                        out.append(" " * len(end_marker))
                        i += len(end_marker)
                        strings.append((start, i, val))
                        break
                    out.append("\n" if source[i] == "\n" else " ")
                    i += 1
                continue

        # Regular / byte / c string literal: "...", b"...", c"..."
        if ch == '"' or (not _is_ident_char(prev) and ch in ("b", "c") and nxt == '"'):
            start = i
            if ch in ("b", "c"):
                out.append(" ")
                i += 1
            out.append(" ")
            i += 1
            val_chars: list[str] = []
            while i < n:
                if source[i] == "\\" and i + 1 < n:
                    esc = source[i + 1]
                    if esc == "\n":
                        out.append("\n")
                    else:
                        out.append("  ")
                        escape_map = {
                            "n": "\n",
                            "r": "\r",
                            "t": "\t",
                            "0": "\0",
                            '"': '"',
                            "\\": "\\",
                        }
                        val_chars.append(escape_map.get(esc, "\\" + esc))
                    i += 2
                elif source[i] == '"':
                    out.append(" ")
                    i += 1
                    strings.append((start, i, "".join(val_chars)))
                    break
                else:
                    val_chars.append(source[i])
                    out.append("\n" if source[i] == "\n" else " ")
                    i += 1
            continue

        # Char or byte char literal ('x', '\'', '{', b'"'), without confusing lifetimes ('a, 'static)
        if ch == "'" or (not _is_ident_char(prev) and ch == "b" and nxt == "'"):
            q = i + 1 if ch == "b" else i
            if q + 1 < n and source[q + 1] == "\\":
                # Escaped char literal: scan to closing quote on same line
                k = q + 2
                found_close = False
                while k < n and source[k] != "\n":
                    if source[k] == "'":
                        found_close = True
                        k += 1
                        break
                    k += 1
                if found_close:
                    out.append(" " * (k - i))
                    i = k
                    continue
            elif (
                q + 2 < n
                and source[q + 1] not in ("'", "\\", "\n")
                and source[q + 2] == "'"
            ):
                k = q + 3
                out.append(" " * (k - i))
                i = k
                continue

        out.append(ch)
        i += 1
    return "".join(out), strings


def _extract_fn_body_span(code_masked: str, search_from: int) -> tuple[int, int] | None:
    """Find the `{ ... }` body span of a Rust function starting after its `fn name(` match."""
    n = len(code_masked)
    i = search_from
    paren_depth = 1  # We start right after the `(` matched by RUST_FN_RE
    bracket_depth = 0
    body_start = -1
    while i < n:
        ch = code_masked[i]
        if ch == "(":
            paren_depth += 1
        elif ch == ")":
            if paren_depth > 0:
                paren_depth -= 1
        elif ch == "[":
            bracket_depth += 1
        elif ch == "]":
            if bracket_depth > 0:
                bracket_depth -= 1
        elif paren_depth == 0 and bracket_depth == 0:
            if ch == "{":
                body_start = i
                break
            if ch == ";":
                return None
        i += 1
    if body_start < 0:
        return None

    depth = 0
    k = body_start
    while k < n:
        ch = code_masked[k]
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return (body_start, k + 1)
        k += 1
    return None


def analyze_rust_test_file(path: Path) -> tuple[dict[str, set[str]], bool]:
    """Return `(test_fn_to_string_literals, file_reads_matrix)` for a Rust file.

    Only real `#[test]` / `#[tokio::test]` / `#[sqlx::test]` / `#[async_std::test]`
    functions (not in comments/strings and not disabled by `#[cfg(any())]`) are
    included, mapped to the set of non-comment string literals inside their body.
    """
    source = path.read_text(encoding="utf-8")
    code_masked, string_tokens = scan_rust_source(source)
    file_reads_matrix = any(
        val.endswith(MATRIX_FILENAME_SUFFIX) for _, _, val in string_tokens
    ) or bool(RUST_LOAD_HELPER_RE.search(code_masked))

    found: dict[str, set[str]] = {}
    pending_test_attr = False
    disabled_cfg = False
    offset = 0
    for line in code_masked.splitlines(keepends=True):
        stripped = line.strip()
        if not stripped:
            offset += len(line)
            continue
        if "#[" in stripped:
            if RUST_TEST_ATTR_RE.search(stripped):
                pending_test_attr = True
            if re.search(r"#\[\s*cfg\s*\(\s*any\s*\(\s*\)\s*\)\s*\]", stripped):
                disabled_cfg = True
        if pending_test_attr:
            m = RUST_FN_RE.search(line)
            if m:
                if not disabled_cfg:
                    span = _extract_fn_body_span(code_masked, offset + m.end())
                    if span is not None:
                        body_start, body_end = span
                        body_strings = {
                            val
                            for s, e, val in string_tokens
                            if s >= body_start and e <= body_end
                        }
                        found.setdefault(m.group(1), set()).update(body_strings)
                pending_test_attr = False
                disabled_cfg = False
            elif not stripped.startswith("#[") and (
                stripped.endswith(";") or "{" in stripped
            ):
                pending_test_attr = False
                disabled_cfg = False
        elif not stripped.startswith("#["):
            disabled_cfg = False
        offset += len(line)
    return found, file_reads_matrix


def parse_adr_d2(adr_text: str) -> tuple[list[dict], list[str]]:
    errors: list[str] = []
    m = re.search(
        r"^## D2\. 누가 무엇을 할 수 있나\s*$(.*?)^## D3\.",
        adr_text,
        re.M | re.S,
    )
    if not m:
        return [], ["ADR-0229에서 '## D2. 누가 무엇을 할 수 있나' ~ '## D3.' 구간을 찾지 못했어요."]

    d2 = m.group(1)
    section = None
    rows = []
    seen_headers = 0
    seen_adr_ids: set[str] = set()
    expected_ids = EXPECTED_ROW_IDS
    expected_id_set = set(expected_ids)

    for line in d2.splitlines():
        sm = re.match(r"^###\s+(.+?)\s*$", line)
        if sm:
            section = sm.group(1).strip()
            continue
        if line.startswith("| 줄 |"):
            cols = [c.strip() for c in line.strip().strip("|").split("|")]
            if len(cols) != 10 or cols[2:9] != EXPECTED_ROLE_LABELS_KO:
                errors.append(f"ADR-0229 D2 표 헤더 열 구성이 예상과 달라요: {cols}")
            seen_headers += 1
            continue
        if re.match(r"^\|\s*:?-{2,}:?\s*\|", line):
            continue
        if line.startswith("|"):
            cols = [c.strip() for c in line.strip().strip("|").split("|")]
            if len(cols) != 10:
                errors.append(f"ADR-0229 D2 줄의 열 수가 10개가 아니에요: {line}")
                continue
            rid = cols[0]
            if not re.fullmatch(r"R\d{2,3}", rid):
                errors.append(f"ADR-0229 D2에 예상 밖의 여분 줄 ID가 있어요: {rid!r}")
                continue
            if rid in seen_adr_ids:
                errors.append(f"ADR-0229 D2에 중복된 줄 ID가 있어요: {rid}")
            else:
                seen_adr_ids.add(rid)
            action_cond = cols[1]
            verdicts = cols[2:9]
            for role_label, verdict in zip(EXPECTED_ROLE_LABELS_KO, verdicts):
                if verdict not in VALID_VERDICTS:
                    errors.append(f"ADR-0229 {rid} ({role_label})에 허용되지 않은 기호: {verdict!r}")
            rows.append(
                {
                    "id": rid,
                    "section": section,
                    "adrActionAndCondition": action_cond,
                    "roles": dict(zip(EXPECTED_ROLE_KEYS, verdicts)),
                }
            )
    if seen_headers == 0:
        errors.append("ADR-0229 D2에서 표 헤더('| 줄 |')를 찾지 못했어요.")
    if len(rows) != EXPECTED_ROW_COUNT:
        errors.append(
            f"ADR-0229 D2에서 읽은 줄 수가 {EXPECTED_ROW_COUNT}개가 아니에요 (현재: {len(rows)})."
        )
    extra_adr_ids = [r["id"] for r in rows if r["id"] not in expected_id_set]
    if extra_adr_ids:
        errors.append(
            f"ADR-0229 D2에 예상 밖의 여분 줄이 있어요: {', '.join(extra_adr_ids)}"
        )
    missing_adr_ids = [rid for rid in expected_ids if rid not in seen_adr_ids]
    if missing_adr_ids:
        errors.append(
            f"ADR-0229 D2에서 누락된 줄 ID가 있어요: {', '.join(missing_adr_ids)}"
        )
    return rows, errors


def count_passing_rows(rows: list[dict]) -> int:
    """Count passing rows strictly from verified entries (never unverified)."""
    return sum(1 for row in rows if row.get("status") == "verified")


def validate_matrix(root: Path, adr_path: Path, matrix_path: Path) -> tuple[list[str], dict]:
    errors: list[str] = []
    stats = {
        "rows": 0,
        "cells": 0,
        "verified": 0,
        "unverified": 0,
        "conditional_rows": 0,
    }

    if not adr_path.is_file():
        return [f"ADR 파일이 없어요: {adr_path}"], stats
    if not matrix_path.is_file():
        return [f"표 파일이 없어요: {matrix_path}"], stats

    adr_rows, adr_errors = parse_adr_d2(adr_path.read_text(encoding="utf-8"))
    errors.extend(adr_errors)

    try:
        doc = json.loads(matrix_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        return [f"표 파일 JSON 파싱 실패: {exc}"], stats

    if not isinstance(doc, dict):
        return ["표 파일 최상위는 JSON 객체여야 해요."], stats

    if doc.get("schemaVersion") != 1:
        errors.append(f"schemaVersion은 1이어야 해요 (현재: {doc.get('schemaVersion')!r}).")

    # 1. Messenger map contract header check (AC7)
    contract = doc.get("messengerMapContract")
    if not isinstance(contract, dict):
        errors.append("파일 머리에 messengerMapContract 객체가 없어요.")
    else:
        for key in ("description", "includePredicate", "rowSchema", "verdictSymbols", "excludedFields"):
            if not contract.get(key):
                errors.append(f"messengerMapContract.{key}가 비어 있거나 없어요.")
        row_schema = contract.get("rowSchema")
        if isinstance(row_schema, dict):
            for field in ("rowId", "role", "conditions", "expectation"):
                val = row_schema.get(field)
                if not isinstance(val, str) or not val.strip():
                    errors.append(f"messengerMapContract.rowSchema.{field}가 비어 있어요.")
        else:
            errors.append("messengerMapContract.rowSchema는 객체여야 해요.")
        symbols = contract.get("verdictSymbols")
        if not isinstance(symbols, dict) or set(symbols.keys()) != set(VALID_VERDICTS):
            errors.append("messengerMapContract.verdictSymbols는 ○, ◐, × 세 기호를 모두 설명해야 해요.")

    # 2. Roles metadata check
    roles_meta = doc.get("roles")
    if not isinstance(roles_meta, list) or len(roles_meta) != EXPECTED_ROLE_COUNT:
        errors.append(f"roles는 정확히 {EXPECTED_ROLE_COUNT}개여야 해요.")
    else:
        keys = [r.get("key") for r in roles_meta if isinstance(r, dict)]
        labels = [r.get("labelKo") for r in roles_meta if isinstance(r, dict)]
        if keys != EXPECTED_ROLE_KEYS:
            errors.append(f"roles 키 순서가 일치하지 않아요: {keys} != {EXPECTED_ROLE_KEYS}")
        if labels != EXPECTED_ROLE_LABELS_KO:
            errors.append(f"roles 한국어 이름이 일치하지 않아요: {labels} != {EXPECTED_ROLE_LABELS_KO}")

    # 3. Rows check against ADR-0229 D2
    rows = doc.get("rows")
    if not isinstance(rows, list):
        return errors + ["rows는 배열이어야 해요."], stats

    stats["rows"] = len(rows)
    if len(rows) != EXPECTED_ROW_COUNT:
        errors.append(f"표 파일 줄 수가 {EXPECTED_ROW_COUNT}개가 아니에요 (현재: {len(rows)}).")

    seen_ids: dict[str, int] = {}
    file_fn_cache: dict[Path, tuple[dict[str, set[str]], bool]] = {}
    total_cells = 0
    verified_rows = 0
    unverified_rows = 0
    conditional_rows = 0

    adr_by_id = {r["id"]: r for r in adr_rows}
    expected_ids = EXPECTED_ROW_IDS

    actual_ids = []
    for idx, row in enumerate(rows):
        if not isinstance(row, dict):
            errors.append(f"rows[{idx}]가 객체가 아니에요.")
            continue
        rid = row.get("id")
        if not isinstance(rid, str) or not re.fullmatch(r"R\d{2,3}", rid):
            errors.append(f"rows[{idx}].id 형식이 잘못됐어요: {rid!r}")
            continue
        actual_ids.append(rid)
        if rid in seen_ids:
            errors.append(f"중복된 줄 ID가 있어요: {rid} (위치 {seen_ids[rid]}, {idx})")
        else:
            seen_ids[rid] = idx

        # Action & conditions
        action = row.get("action")
        if not isinstance(action, str) or not action.strip():
            errors.append(f"{rid}: action이 비어 있어요.")

        role_map = row.get("roles")
        if not isinstance(role_map, dict):
            errors.append(f"{rid}: roles가 객체가 아니에요.")
            continue

        if list(role_map.keys()) != EXPECTED_ROLE_KEYS and set(role_map.keys()) != set(EXPECTED_ROLE_KEYS):
            errors.append(
                f"{rid}: roles 키 집합이 일곱 역할과 달라요: {sorted(role_map.keys())}"
            )
        else:
            total_cells += len(role_map)

        has_conditional = False
        for rk in EXPECTED_ROLE_KEYS:
            v = role_map.get(rk)
            if v not in VALID_VERDICTS:
                errors.append(f"{rid}.{rk}: 기대값이 ○/◐/×가 아니에요: {v!r}")
            if v == "◐":
                has_conditional = True

        conditions = row.get("conditions")
        if not isinstance(conditions, list) or any(
            not isinstance(c, str) or not c.strip() for c in conditions
        ):
            errors.append(f"{rid}: conditions는 비어 있지 않은 문자열 배열이어야 해요.")
        elif has_conditional:
            conditional_rows += 1
            if len(conditions) == 0:
                errors.append(f"{rid}: ◐ 칸이 있는데 conditions가 비어 있어요.")

        # Compare verbatim with ADR-0229 D2
        adr_row = adr_by_id.get(rid)
        if adr_row is None:
            errors.append(f"{rid}: ADR-0229 D2에 없는 줄 ID예요.")
        else:
            if row.get("section") != adr_row["section"]:
                errors.append(
                    f"{rid}: section 불일치 (표={row.get('section')!r} != ADR={adr_row['section']!r})"
                )
            if row.get("adrActionAndCondition") != adr_row["adrActionAndCondition"]:
                errors.append(
                    f"{rid}: 행동과 조건 원문 불일치\n"
                    f"  표 : {row.get('adrActionAndCondition')!r}\n"
                    f"  ADR: {adr_row['adrActionAndCondition']!r}"
                )
            for rk in EXPECTED_ROLE_KEYS:
                got = role_map.get(rk)
                want = adr_row["roles"][rk]
                if got != want:
                    errors.append(
                        f"{rid}.{rk}: 기대값 불일치 (표={got!r} != ADR={want!r})"
                    )

        # Ledger status check (AC3)
        status = row.get("status")
        ledger = row.get("ledger")
        if status not in ("verified", "unverified"):
            errors.append(f"{rid}: status는 'verified' 또는 'unverified' 정확히 하나여야 해요 (현재: {status!r}).")
            continue
        if not isinstance(ledger, dict):
            errors.append(f"{rid}: ledger가 객체가 아니에요.")
            continue

        if status == "verified":
            verified_rows += 1
            if ledger.get("ownerSlot") is not None:
                errors.append(f"{rid}: verified 줄에 ownerSlot이 남아 있어요.")
            tests = ledger.get("tests")
            if not isinstance(tests, list) or len(tests) == 0:
                errors.append(f"{rid}: verified 줄에는 실제 시험 선택자(ledger.tests)가 1개 이상 필요해요.")
            else:
                for sel in tests:
                    if not isinstance(sel, str) or "#" not in sel:
                        errors.append(f"{rid}: 시험 선택자 형식이 'path.rs#fn_name'이 아니에요: {sel!r}")
                        continue
                    rel_path, fn_name = sel.split("#", 1)
                    if not rel_path.endswith(".rs") or not fn_name.strip():
                        errors.append(f"{rid}: 잘못된 시험 선택자예요: {sel!r}")
                        continue
                    abs_test_path = (root / rel_path).resolve()
                    try:
                        abs_test_path.relative_to(root.resolve())
                    except ValueError:
                        errors.append(f"{rid}: 시험 파일 경로가 저장소 밖을 가리켜요: {sel!r}")
                        continue
                    if not abs_test_path.is_file():
                        errors.append(f"{rid}: verified 시험 파일이 실제로 없어요: {rel_path}")
                        continue
                    if abs_test_path not in file_fn_cache:
                        file_fn_cache[abs_test_path] = analyze_rust_test_file(abs_test_path)
                    fn_map, file_reads_matrix = file_fn_cache[abs_test_path]
                    if fn_name not in fn_map:
                        errors.append(
                            f"{rid}: verified 시험 함수 '{fn_name}'이(가) {rel_path}에 실제로 없어요."
                        )
                    else:
                        if not file_reads_matrix:
                            errors.append(
                                f"{rid}: verified 시험 파일 '{rel_path}'이(가) 권한 표 파일(permission-matrix.golden.json) 또는 load_verified_row를 읽지 않아요."
                            )
                        if rid not in fn_map[fn_name]:
                            errors.append(
                                f"{rid}: verified 시험 함수 '{fn_name}' 본문이 줄 ID '{rid}'를 직접 읽지 않아요 ({rel_path})."
                            )
        else:
            unverified_rows += 1
            if ledger.get("tests"):
                errors.append(f"{rid}: unverified 줄에 ledger.tests가 들어 있어요.")
            owner_slot = ledger.get("ownerSlot")
            if not isinstance(owner_slot, str) or not owner_slot.strip():
                errors.append(f"{rid}: unverified 줄에는 맡을 구현 칸 이름(ledger.ownerSlot)이 필요해요.")

    # Missing / ordering check
    missing_ids = [rid for rid in expected_ids if rid not in seen_ids]
    if missing_ids:
        errors.append(f"누락된 줄 ID가 있어요: {', '.join(missing_ids)}")
    if len(actual_ids) == EXPECTED_ROW_COUNT and actual_ids != expected_ids:
        errors.append("줄 ID 순서가 R01..R99 · R107..R115와 달라요.")

    if total_cells != EXPECTED_CELL_COUNT:
        errors.append(f"전체 칸 수가 {EXPECTED_CELL_COUNT}개가 아니에요 (현재: {total_cells}).")

    # 4. Aggregation honesty check (AC5)
    passing = count_passing_rows(rows)
    if passing != verified_rows:
        errors.append(f"통과 집계({passing})가 verified 줄 수({verified_rows})와 달라요.")
    if verified_rows < MIN_VERIFIED_ROWS:
        errors.append(f"verified 줄 수가 최소 {MIN_VERIFIED_ROWS}줄보다 적어요 (현재: {verified_rows}).")
    if verified_rows + unverified_rows != EXPECTED_ROW_COUNT:
        errors.append(
            f"verified({verified_rows}) + unverified({unverified_rows}) != {EXPECTED_ROW_COUNT}"
        )

    summary = doc.get("summary")
    if not isinstance(summary, dict):
        errors.append("summary 객체가 없어요.")
    else:
        if summary.get("totalRows") != EXPECTED_ROW_COUNT:
            errors.append(f"summary.totalRows={summary.get('totalRows')!r} != {EXPECTED_ROW_COUNT}")
        if summary.get("roleCount") != EXPECTED_ROLE_COUNT:
            errors.append(f"summary.roleCount={summary.get('roleCount')!r} != {EXPECTED_ROLE_COUNT}")
        if summary.get("totalCells") != EXPECTED_CELL_COUNT:
            errors.append(f"summary.totalCells={summary.get('totalCells')!r} != {EXPECTED_CELL_COUNT}")
        if summary.get("verifiedRows") != passing:
            errors.append(
                f"summary.verifiedRows({summary.get('verifiedRows')!r}) != 실제 verified 줄 수({passing}) — 미검증 줄을 통과로 셀 수 없어요."
            )
        if summary.get("unverifiedRows") != unverified_rows:
            errors.append(
                f"summary.unverifiedRows({summary.get('unverifiedRows')!r}) != 실제 unverified 줄 수({unverified_rows})"
            )

    stats.update(
        {
            "cells": total_cells,
            "verified": verified_rows,
            "unverified": unverified_rows,
            "conditional_rows": conditional_rows,
            "passing": passing,
        }
    )
    return errors, stats


def main() -> int:
    ap = argparse.ArgumentParser(description="Verify ADR-0229 D2 permission matrix and ledger.")
    ap.add_argument("--root", default=".", help="Repository root path")
    ap.add_argument(
        "--adr",
        default="docs/adr/0229-who-can-do-what.md",
        help="Path to ADR-0229 markdown file (repo-relative or absolute)",
    )
    ap.add_argument(
        "--matrix",
        default="docs/api/permission-matrix.golden.json",
        help="Path to permission matrix JSON file (repo-relative or absolute)",
    )
    args = ap.parse_args()

    root = Path(args.root).resolve()
    adr_path = Path(args.adr) if os.path.isabs(args.adr) else root / args.adr
    matrix_path = Path(args.matrix) if os.path.isabs(args.matrix) else root / args.matrix

    errors, stats = validate_matrix(root, adr_path, matrix_path)
    if errors:
        print(f"[permission-matrix] FAIL ({len(errors)} finding(s)):", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        return 1

    print(
        f"[permission-matrix] PASS: {stats['rows']} rows, {stats['cells']} cells, "
        f"{stats['conditional_rows']} conditional rows with conditions, "
        f"passing={stats['passing']} (verified={stats['verified']}, unverified={stats['unverified']})"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
