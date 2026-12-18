#!/usr/bin/env python3
"""Verify that a pre-implementation test run log shows a valid RED (assertion failure).

Rejects syntax/compile/import/transform/collection/environment errors and passing runs.
Supports JS/TS (Vitest, Jest, Playwright) and Rust (cargo test) logs.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import re
import sys

sys.dont_write_bytecode = True

ANSI_ESCAPE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]")

# Invalid failure patterns: compile, syntax, import/module resolution, transform,
# test collection, or harness/environment boot errors.
COMMON_INVALID_PATTERNS = (
    ("syntax_error", re.compile(r"(?:^|\s)SyntaxError:", re.M)),
    ("reference_error", re.compile(r"(?:^|\s)ReferenceError:", re.M)),
    ("module_not_found", re.compile(
        r"(?:Cannot find module|Failed to resolve import|ERR_MODULE_NOT_FOUND|"
        r"Module not found|Cannot find package|ERR_REQUIRE_ESM)", re.M)),
    ("ts_compile_error", re.compile(r"\berror TS\d{4}:|\bTS\d{4}:\s", re.M)),
    ("transform_error", re.compile(
        r"(?:Transform failed with \d+ error|Pre-transform error:|"
        r"Failed to load url|Parse failure:|Unexpected token\b|esbuild.*error)", re.M)),
    ("config_load_error", re.compile(
        r"(?:failed to load config|Failed to load config|Error: Failed to parse config)", re.M)),
    ("no_tests_found", re.compile(
        r"(?:No test files found|Error: No tests found|0 tests? found|"
        r"No tests found, exiting with code 1)", re.M)),
)

RUST_INVALID_PATTERNS = (
    ("rust_compile_error", re.compile(r"^error\[E\d{4}\]:", re.M)),
    ("rust_could_not_compile", re.compile(r"^error: could not compile `", re.M)),
    ("rust_syntax_or_resolve_error", re.compile(
        r"^error: (?:expected |cannot find |unresolved import|"
        r"failed to parse manifest|no test target named|linking with |"
        r"aborting due to \d+ previous error|mismatched types)", re.M)),
    ("rust_linker_error", re.compile(r"(?:ld: symbol\(s\) not found|undefined reference to )", re.M)),
)

JEST_INVALID_PATTERNS = (
    ("jest_suite_failed_to_run", re.compile(r"^\s*Test suite failed to run\b", re.M)),
)

PLAYWRIGHT_INVALID_PATTERNS = (
    ("playwright_browser_missing", re.compile(
        r"browserType\.launch: Executable doesn't exist|Please run the following command to download new browsers",
        re.M)),
    ("playwright_webserver_timeout", re.compile(
        r"Timed out waiting \d+ms from config\.webServer", re.M)),
)

# Runner detection patterns
CARGO_DETECT = re.compile(
    r"(?:^running \d+ tests?$|^test result: (?:ok|FAILED)\.|^test \S+ \.\.\. (?:ok|FAILED|ignored)$|"
    r"^\s*Compiling \S+ v\d|^error\[E\d{4}\]:|^error: could not compile `)", re.M)
# Unnamed projects start with the source location instead of a [project] label.
PLAYWRIGHT_CASE_PREFIX = r"(?:\[[^\]\n]+\]|[^›\n]+:\d+:\d+)[ \t]+›[ \t]+"
PLAYWRIGHT_DETECT = re.compile(
    rf"(?:Running \d+ tests? using \d+ workers?|^[ \t]*\d+\)[ \t]+{PLAYWRIGHT_CASE_PREFIX}|"
    r"Error: expect\(locator\)|browserType\.launch:|config\.webServer)", re.M)
VITEST_DETECT = re.compile(
    r"(?:^\s*RUN\s+v\d|^\s*Test Files\s+\d+|⎯+\s*Failed Tests\s+\d+|"
    r"^\s*FAIL\s+.+\[|\bVitest\b)", re.M)
JEST_DETECT = re.compile(
    r"(?:^\s*Test Suites:\s+\d+|^\s*Test suite failed to run\b|"
    r"^\s*FAIL\s+\S+\.(?:test|spec)\.[jt]sx?$)", re.M)

# Assertion / failure evidence patterns per runner
CODE_FRAME_LINE = re.compile(r"^\s*(?:>\s*)?\d+\s*\|.*$|^\s*\|\s*[\^~].*$|^\s*\|$")
JS_STACK_LINE = re.compile(r"^\s*(?:at\s+|❯\s+).*$")
NON_ASSERTION_JS_ERROR = re.compile(
    r"^\s*(?:(?:TypeError|RangeError|ReferenceError|SyntaxError|URIError|EvalError|AggregateError):"
    r"|Error:(?!\s*(?:expect\(|Timed out \d+ms waiting for expect\()))"
)

RUST_SUMMARY_FAILED = re.compile(
    r"^test result: FAILED\.\s+(\d+)\s+passed;\s+(\d+)\s+failed;", re.M)
RUST_SUMMARY_OK = re.compile(
    r"^test result: ok\.\s+(\d+)\s+passed;\s+0\s+failed;", re.M)
RUST_CASE_FAILED = re.compile(r"^test\s+(\S+)\s+\.\.\.\s+FAILED$", re.M)
RUST_FAILURE_BLOCK_HEADER = re.compile(r"^----\s+(\S+)\s+(?:stdout|stderr)\s+----$", re.M)
RUST_ASSERTION_PANIC = re.compile(
    r"^thread '([^'\n]+)'(?: \(\d+\))? panicked at (?:"
    r"[^\n]+:\n\s*assertion (?:`[^`\n]+` failed|failed:|(?:left\s*[!=]=\s*right)\s+failed)"
    r"|'assertion (?:`[^`\n]+` failed|failed:|(?:left\s*[!=]=\s*right)\s+failed)"
    r")",
    re.M,
)

VITEST_TESTS_FAILED = re.compile(r"^\s*Tests\s+(\d+)\s+failed\b", re.M)
VITEST_TESTS_PASSED = re.compile(r"^\s*Tests\s+(\d+)\s+passed\b", re.M)
VITEST_FILES_FAILED = re.compile(r"^\s*Test Files\s+(\d+)\s+failed\b", re.M)
VITEST_CASE_HEADER = re.compile(r"^\s*FAIL\s+(.+?\s+>\s+.+)$", re.M)
VITEST_ASSERTION_LINE = re.compile(
    r"(?:^\s*AssertionError:|^\s*expected\s+.+\s+to\s+(?:be|equal|strictly equal|deeply equal|"
    r"contain|match|have|throw|satisfy|exist|be\s+greater|be\s+less|be\s+defined|be\s+undefined|"
    r"be\s+truthy|be\s+falsy|be\s+null)\b)",
    re.M | re.I,
)

JEST_TESTS_FAILED = re.compile(r"^\s*Tests:\s+(?:.*,\s*)?(\d+)\s+failed\b", re.M)
JEST_TESTS_PASSED = re.compile(r"^\s*Tests:\s+(?:.*,\s*)?(\d+)\s+passed\b", re.M)
JEST_CASE_HEADER = re.compile(r"^\s*●\s+(.+)$", re.M)
JEST_ASSERTION_LINE = re.compile(
    r"(?:^\s*(?:Error:\s*)?expect\((?:received|jest\.fn\(\)|value)\)\.[A-Za-z0-9_]+|^\s*AssertionError:)",
    re.M,
)
JEST_MATCHER_ERROR = re.compile(r"^\s*(?:Error:\s*)?Matcher error:", re.M)

JS_DIFF_EXPECTED = re.compile(r"^\s*-\s*Expected\b", re.M)
JS_DIFF_RECEIVED = re.compile(r"^\s*\+\s*Received\b", re.M)
JS_LABEL_EXPECTED = re.compile(r"^\s*Expected(?: [A-Za-z ]+)?:\s*", re.M)
JS_LABEL_RECEIVED = re.compile(r"^\s*Received(?: [A-Za-z ]+)?:\s*", re.M)

PLAYWRIGHT_FAILED_COUNT = re.compile(r"^\s*(\d+)\s+failed(?:\s+\([^)]+\))?\s*$", re.M)
PLAYWRIGHT_PASSED_COUNT = re.compile(r"^\s*(\d+)\s+passed(?:\s+\([^)]+\))?\s*$", re.M)
PLAYWRIGHT_FLAKY_COUNT = re.compile(r"^\s*(\d+)\s+flaky(?:\s+\([^)]+\))?\s*$", re.M)
PLAYWRIGHT_SUMMARY_LINE = re.compile(
    r"^\s*(\d+)\s+(failed|passed|flaky|skipped|did not run)(?:\s+\([^)]+\))?\s*$"
)
PLAYWRIGHT_CASE = rf"({PLAYWRIGHT_CASE_PREFIX}.+?)(?:[ \t]+─+)?[ \t]*$"
PLAYWRIGHT_CASE_HEADER = re.compile(rf"^[ \t]*\d+\)[ \t]+{PLAYWRIGHT_CASE}", re.M)
PLAYWRIGHT_SUMMARY_CASE_LINE = re.compile(rf"^[ \t]+{PLAYWRIGHT_CASE}")
PLAYWRIGHT_RETRY_HEADER = re.compile(r"^\s*Retry #\d+\b", re.M)
PLAYWRIGHT_ASSERTION_LINE = re.compile(
    r"(?:^\s*Error:\s*expect\(|^\s*Error:\s*Timed out \d+ms waiting for expect\(|^\s*AssertionError:)",
    re.M,
)


def strip_js_noise(block: str) -> list[str]:
    cleaned: list[str] = []
    for line in block.splitlines():
        if not line.strip():
            continue
        if CODE_FRAME_LINE.match(line) or JS_STACK_LINE.match(line):
            continue
        cleaned.append(line)
    return cleaned


def has_expected_received_pair(cleaned_text: str) -> bool:
    return bool(
        (JS_LABEL_EXPECTED.search(cleaned_text) and JS_LABEL_RECEIVED.search(cleaned_text))
        or (JS_DIFF_EXPECTED.search(cleaned_text) and JS_DIFF_RECEIVED.search(cleaned_text))
    )


def normalize_case_name(name: str) -> str:
    return re.sub(r"\s+", " ", name.strip())


def extract_rust_failure_blocks(text: str) -> list[tuple[str, str]]:
    blocks: list[tuple[str, str]] = []
    headers = list(RUST_FAILURE_BLOCK_HEADER.finditer(text))
    end_marker = re.compile(r"^(?:failures:\s*$|test result:)", re.M)
    for idx, match in enumerate(headers):
        name = match.group(1)
        start = match.end()
        next_header = headers[idx + 1].start() if idx + 1 < len(headers) else len(text)
        next_end = end_marker.search(text, start, next_header)
        stop = next_end.start() if next_end else next_header
        blocks.append((name, text[start:stop]))
    return blocks


def extract_rust_failed_names(text: str) -> set[str]:
    names = set(RUST_CASE_FAILED.findall(text))
    in_summary_failures = False
    for line in text.splitlines():
        if line.strip() == "failures:":
            in_summary_failures = True
            continue
        if in_summary_failures:
            if line.startswith("---- ") or line.startswith("test result:") or not line.strip():
                in_summary_failures = False
                continue
            if line.startswith("    "):
                token = line.strip().split()[0]
                if token:
                    names.add(token)
            else:
                in_summary_failures = False
    return names


def extract_vitest_failure_blocks(text: str) -> list[tuple[str, str]]:
    blocks: list[tuple[str, str]] = []
    headers = list(VITEST_CASE_HEADER.finditer(text))
    end_marker = re.compile(r"^(?:⎯+|\s*Test Files\s+\d+|\s*FAIL\s+)", re.M)
    for idx, match in enumerate(headers):
        name = match.group(1).strip()
        start = match.end()
        next_header = headers[idx + 1].start() if idx + 1 < len(headers) else len(text)
        next_end = end_marker.search(text, start, next_header)
        stop = next_end.start() if next_end else next_header
        blocks.append((name, text[start:stop]))
    return blocks


def extract_jest_failure_blocks(text: str) -> list[tuple[str, str]]:
    blocks: list[tuple[str, str]] = []
    headers = list(JEST_CASE_HEADER.finditer(text))
    end_marker = re.compile(r"^(?:FAIL\s+|PASS\s+|\s*Test Suites:\s+)", re.M)
    for idx, match in enumerate(headers):
        title = match.group(1).strip()
        if title.startswith("Test suite failed to run"):
            continue
        start = match.end()
        next_header = headers[idx + 1].start() if idx + 1 < len(headers) else len(text)
        next_end = end_marker.search(text, start, next_header)
        stop = next_end.start() if next_end else next_header
        blocks.append((title, text[start:stop]))
    return blocks


def extract_playwright_summary_lists(text: str) -> tuple[set[str], set[str], bool]:
    failed_names: set[str] = set()
    flaky_names: set[str] = set()
    section: str | None = None
    remaining = 0
    complete = True
    for line in text.splitlines():
        m = PLAYWRIGHT_SUMMARY_LINE.match(line)
        if m:
            if remaining != 0:
                complete = False
            kind = m.group(2)
            section = kind if kind in ("failed", "flaky") else None
            remaining = int(m.group(1)) if section == "failed" else 0
            continue
        if section:
            case_m = PLAYWRIGHT_SUMMARY_CASE_LINE.match(line)
            if case_m:
                normalized = normalize_case_name(case_m.group(1))
                if section == "failed":
                    # Count rows before deduplicating names for detail lookup.
                    remaining -= 1
                    failed_names.add(normalized)
                elif section == "flaky":
                    flaky_names.add(normalized)
            elif line.strip():
                section = None
    return failed_names, flaky_names, complete and remaining == 0


def extract_playwright_detail_blocks(text: str) -> list[tuple[str, str]]:
    blocks: list[tuple[str, str]] = []
    headers = list(PLAYWRIGHT_CASE_HEADER.finditer(text))
    summary_end = re.compile(
        r"^\s*\d+\s+(?:failed|passed|flaky|skipped|did not run)(?:\s+\([^)]+\))?\s*$",
        re.M,
    )
    for idx, match in enumerate(headers):
        name = normalize_case_name(match.group(1))
        start = match.end()
        next_header = headers[idx + 1].start() if idx + 1 < len(headers) else len(text)
        next_summary = summary_end.search(text, start, next_header)
        stop = next_summary.start() if next_summary else next_header
        blocks.append((name, text[start:stop]))
    return blocks


def strip_ansi(text: str) -> str:
    return ANSI_ESCAPE.sub("", text)


def detect_runner(text: str) -> str:
    if CARGO_DETECT.search(text):
        return "cargo"
    if PLAYWRIGHT_DETECT.search(text):
        return "playwright"
    if VITEST_DETECT.search(text):
        return "vitest"
    if JEST_DETECT.search(text):
        return "jest"
    return "unknown"


def collect_invalid_reasons(text: str, runner: str) -> list[str]:
    reasons: list[str] = []
    patterns = list(COMMON_INVALID_PATTERNS)
    if runner in ("cargo", "unknown"):
        patterns.extend(RUST_INVALID_PATTERNS)
    if runner in ("jest", "unknown"):
        patterns.extend(JEST_INVALID_PATTERNS)
    if runner in ("playwright", "unknown"):
        patterns.extend(PLAYWRIGHT_INVALID_PATTERNS)

    for code, regex in patterns:
        if regex.search(text):
            if code not in reasons:
                reasons.append(code)
    return reasons


def evaluate_cargo(text: str) -> tuple[int, int, list[str]]:
    failed = 0
    passed = 0
    evidence: list[str] = []

    last_failed_summary_end = 0
    for m in RUST_SUMMARY_FAILED.finditer(text):
        passed += int(m.group(1))
        failed += int(m.group(2))
        last_failed_summary_end = m.end()
    if failed == 0:
        for m in RUST_SUMMARY_OK.finditer(text):
            passed += int(m.group(1))

    failed_names = extract_rust_failed_names(text)
    if failed_names:
        evidence.append(f"failed_cases={len(failed_names)}")
    if failed > 0:
        evidence.append(f"cargo_failed={failed}")
    # An earlier binary's summary cannot cover a later, truncated failure.
    if failed_names and (failed == 0 or extract_rust_failed_names(text[last_failed_summary_end:])):
        evidence.append("rust_missing_final_summary")
        return failed, passed, evidence

    assertion_cases: list[str] = []
    if failed > 0 and failed_names:
        for case_name, body in extract_rust_failure_blocks(text):
            if case_name in failed_names and any(
                match.group(1) == case_name for match in RUST_ASSERTION_PANIC.finditer(body)
            ):
                assertion_cases.append(case_name)
    if assertion_cases:
        evidence.append("rust_assertion")

    return failed, passed, evidence


def evaluate_vitest(text: str) -> tuple[int, int, list[str]]:
    failed = 0
    passed = 0
    evidence: list[str] = []

    for m in VITEST_TESTS_FAILED.finditer(text):
        failed += int(m.group(1))
    for m in VITEST_TESTS_PASSED.finditer(text):
        passed += int(m.group(1))

    if failed > 0:
        evidence.append(f"vitest_failed={failed}")

    assertion_cases: list[str] = []
    if failed > 0:
        for case_name, body in extract_vitest_failure_blocks(text):
            cleaned = strip_js_noise(body)
            if not cleaned or NON_ASSERTION_JS_ERROR.match(cleaned[0]):
                continue
            cleaned_text = "\n".join(cleaned)
            if VITEST_ASSERTION_LINE.search(cleaned_text) or has_expected_received_pair(cleaned_text):
                assertion_cases.append(case_name)

    if assertion_cases:
        evidence.append("vitest_assertion")
    elif failed == 0 and VITEST_FILES_FAILED.search(text):
        evidence.append("vitest_file_failed_without_test_cases")

    return failed, passed, evidence


def evaluate_jest(text: str) -> tuple[int, int, list[str]]:
    failed = 0
    passed = 0
    evidence: list[str] = []

    for m in JEST_TESTS_FAILED.finditer(text):
        failed += int(m.group(1))
    for m in JEST_TESTS_PASSED.finditer(text):
        passed += int(m.group(1))

    if failed > 0:
        evidence.append(f"jest_failed={failed}")

    assertion_cases: list[str] = []
    matcher_error_cases: list[str] = []
    if failed > 0:
        for case_name, body in extract_jest_failure_blocks(text):
            cleaned = strip_js_noise(body)
            if not cleaned:
                continue
            cleaned_text = "\n".join(cleaned)
            if JEST_MATCHER_ERROR.search(cleaned_text):
                matcher_error_cases.append(case_name)
                continue
            if NON_ASSERTION_JS_ERROR.match(cleaned[0]):
                continue
            if JEST_ASSERTION_LINE.search(cleaned_text) or has_expected_received_pair(cleaned_text):
                assertion_cases.append(case_name)

    if matcher_error_cases:
        evidence.append("jest_matcher_error")
    if assertion_cases:
        evidence.append("jest_assertion")

    return failed, passed, evidence


def evaluate_playwright(text: str) -> tuple[int, int, list[str]]:
    failed = sum(int(m.group(1)) for m in PLAYWRIGHT_FAILED_COUNT.finditer(text))
    passed = sum(int(m.group(1)) for m in PLAYWRIGHT_PASSED_COUNT.finditer(text))
    flaky = sum(int(m.group(1)) for m in PLAYWRIGHT_FLAKY_COUNT.finditer(text))
    evidence: list[str] = []

    detail_blocks = extract_playwright_detail_blocks(text)
    summary_failed_names, summary_flaky_names, summary_failed_complete = extract_playwright_summary_lists(text)

    if flaky > 0:
        evidence.append(f"playwright_flaky={flaky}")
    if failed > 0:
        evidence.append(f"playwright_failed={failed}")
        if not summary_failed_names:
            evidence.append("playwright_missing_failed_names")
        elif not summary_failed_complete:
            evidence.append("playwright_incomplete_failed_names")
    elif passed == 0 and flaky == 0 and detail_blocks:
        evidence.append("playwright_missing_final_summary")

    assertion_cases: list[str] = []
    if failed > 0 and summary_failed_complete:
        for case_name, body in detail_blocks:
            if case_name not in summary_failed_names or case_name in summary_flaky_names:
                continue
            attempts = PLAYWRIGHT_RETRY_HEADER.split(body)
            final_attempt = attempts[-1]
            cleaned = strip_js_noise(final_attempt)
            if not cleaned or NON_ASSERTION_JS_ERROR.match(cleaned[0]):
                continue
            cleaned_text = "\n".join(cleaned)
            if PLAYWRIGHT_ASSERTION_LINE.search(cleaned_text) or has_expected_received_pair(cleaned_text):
                assertion_cases.append(case_name)

    if assertion_cases:
        evidence.append("playwright_assertion")

    return failed, passed, evidence


def analyze_log(raw_text: str, runner_arg: str = "auto") -> dict:
    text = strip_ansi(raw_text)
    if not text.strip():
        return {
            "verdict": "INVALID_FAILURE",
            "valid_red": False,
            "runner": runner_arg if runner_arg != "auto" else "unknown",
            "failed_tests": 0,
            "passed_tests": 0,
            "invalid_reasons": ["empty_log"],
            "evidence": [],
        }

    runner = detect_runner(text) if runner_arg == "auto" else runner_arg
    invalid_reasons = collect_invalid_reasons(text, runner)

    if runner == "cargo":
        failed, passed, evidence = evaluate_cargo(text)
        has_assertion = "rust_assertion" in evidence
        if "rust_missing_final_summary" in evidence:
            invalid_reasons.append("missing_rust_final_summary")
    elif runner == "vitest":
        failed, passed, evidence = evaluate_vitest(text)
        has_assertion = "vitest_assertion" in evidence
    elif runner == "jest":
        failed, passed, evidence = evaluate_jest(text)
        has_assertion = "jest_assertion" in evidence
    elif runner == "playwright":
        failed, passed, evidence = evaluate_playwright(text)
        has_assertion = "playwright_assertion" in evidence
    else:
        failed, passed, evidence = 0, 0, []
        has_assertion = False

    if invalid_reasons:
        return {
            "verdict": "INVALID_FAILURE",
            "valid_red": False,
            "runner": runner,
            "failed_tests": failed,
            "passed_tests": passed,
            "invalid_reasons": invalid_reasons,
            "evidence": evidence,
        }

    if failed > 0 and has_assertion:
        return {
            "verdict": "VALID_RED",
            "valid_red": True,
            "runner": runner,
            "failed_tests": failed,
            "passed_tests": passed,
            "invalid_reasons": [],
            "evidence": evidence,
        }

    if runner == "playwright" and failed == 0:
        if any(ev.startswith("playwright_flaky=") for ev in evidence):
            return {
                "verdict": "INVALID_FAILURE",
                "valid_red": False,
                "runner": runner,
                "failed_tests": 0,
                "passed_tests": passed,
                "invalid_reasons": ["playwright_flaky_without_failure"],
                "evidence": evidence,
            }
        if "playwright_missing_final_summary" in evidence:
            return {
                "verdict": "INVALID_FAILURE",
                "valid_red": False,
                "runner": runner,
                "failed_tests": 0,
                "passed_tests": passed,
                "invalid_reasons": ["missing_playwright_final_summary"],
                "evidence": evidence,
            }

    if failed == 0 and passed > 0:
        return {
            "verdict": "ALREADY_GREEN",
            "valid_red": False,
            "runner": runner,
            "failed_tests": 0,
            "passed_tests": passed,
            "invalid_reasons": ["no_failing_tests"],
            "evidence": evidence,
        }

    reasons = []
    if runner == "unknown":
        reasons.append("unknown_runner_output")
    if failed == 0:
        reasons.append("no_executed_test_failures")
    elif not has_assertion:
        if "jest_matcher_error" in evidence:
            reasons.append("jest_matcher_error")
        elif "playwright_missing_failed_names" in evidence:
            reasons.append("missing_playwright_failed_names")
        elif "playwright_incomplete_failed_names" in evidence:
            reasons.append("incomplete_playwright_failed_names")
        else:
            reasons.append("missing_assertion_evidence")

    return {
        "verdict": "INVALID_FAILURE",
        "valid_red": False,
        "runner": runner,
        "failed_tests": failed,
        "passed_tests": passed,
        "invalid_reasons": reasons,
        "evidence": evidence,
    }


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Verify pre-implementation test log shows a valid RED (assertion failure)."
    )
    parser.add_argument(
        "log_file",
        nargs="?",
        default="-",
        help="Path to test output log file, or '-' to read from stdin (default: stdin).",
    )
    parser.add_argument(
        "--runner",
        choices=("auto", "vitest", "jest", "playwright", "cargo"),
        default="auto",
        help="Test runner format to parse (default: auto).",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="Print structured JSON verdict to stdout.",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(sys.argv[1:] if argv is None else argv)
    if args.log_file == "-":
        raw_text = sys.stdin.read()
    else:
        path = Path(args.log_file)
        if not path.is_file():
            print(f"error: log file not found: {args.log_file}", file=sys.stderr)
            return 2
        raw_text = path.read_text(encoding="utf-8", errors="replace")

    result = analyze_log(raw_text, runner_arg=args.runner)

    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        if result["valid_red"]:
            print(
                f"VALID_RED runner={result['runner']} "
                f"failed={result['failed_tests']} passed={result['passed_tests']} "
                f"evidence={','.join(result['evidence'])}"
            )
        else:
            reasons = ",".join(result["invalid_reasons"]) or "unknown"
            print(
                f"{result['verdict']} runner={result['runner']} "
                f"failed={result['failed_tests']} passed={result['passed_tests']} "
                f"reasons={reasons}",
                file=sys.stderr,
            )

    return 0 if result["valid_red"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
