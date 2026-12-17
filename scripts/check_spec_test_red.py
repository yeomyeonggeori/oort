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
PLAYWRIGHT_DETECT = re.compile(
    r"(?:Running \d+ tests? using \d+ workers?|^\s*\d+\)\s+\[[^\]]+\]\s+›\s+|"
    r"Error: expect\(locator\)|browserType\.launch:|config\.webServer)", re.M)
VITEST_DETECT = re.compile(
    r"(?:^\s*RUN\s+v\d|^\s*Test Files\s+\d+|⎯+\s*Failed Tests\s+\d+|"
    r"^\s*FAIL\s+.+\[|\bVitest\b)", re.M)
JEST_DETECT = re.compile(
    r"(?:^\s*Test Suites:\s+\d+|^\s*Test suite failed to run\b|"
    r"^\s*FAIL\s+\S+\.(?:test|spec)\.[jt]sx?$)", re.M)

# Assertion / failure evidence patterns per runner
RUST_SUMMARY_FAILED = re.compile(
    r"^test result: FAILED\.\s+(\d+)\s+passed;\s+(\d+)\s+failed;", re.M)
RUST_SUMMARY_OK = re.compile(
    r"^test result: ok\.\s+(\d+)\s+passed;\s+0\s+failed;", re.M)
RUST_CASE_FAILED = re.compile(r"^test\s+(\S+)\s+\.\.\.\s+FAILED$", re.M)
RUST_ASSERTION = re.compile(
    r"(?:assertion .*failed|assertion failed:|panicked at\b|"
    r"(?:^\s*left:\s+.+\n\s*right:\s+.+)|Error:\s+\S+)", re.M)

VITEST_TESTS_FAILED = re.compile(r"^\s*Tests\s+(\d+)\s+failed\b", re.M)
VITEST_TESTS_PASSED = re.compile(r"^\s*Tests\s+(\d+)\s+passed\b", re.M)
VITEST_FILES_FAILED = re.compile(r"^\s*Test Files\s+(\d+)\s+failed\b", re.M)
VITEST_ASSERTION = re.compile(
    r"(?:AssertionError:|expected .+ to (?:be|equal|strictly equal|contain|match|have|throw|deeply equal)|"
    r"(?:Expected:.*\n\s*Received:)|expect\(.+\)\.)", re.M | re.I)

JEST_TESTS_FAILED = re.compile(r"^\s*Tests:\s+(?:.*,\s*)?(\d+)\s+failed\b", re.M)
JEST_TESTS_PASSED = re.compile(r"^\s*Tests:\s+(?:.*,\s*)?(\d+)\s+passed\b", re.M)
JEST_ASSERTION = re.compile(
    r"(?:expect\(.+\)\.|Expected:[\s\S]{0,400}?Received:|AssertionError:|"
    r"Expected value|Received value)", re.M)

PLAYWRIGHT_FAILED_COUNT = re.compile(r"^\s*(\d+)\s+failed\b", re.M)
PLAYWRIGHT_PASSED_COUNT = re.compile(r"^\s*(\d+)\s+passed\b", re.M)
PLAYWRIGHT_FAILED_CASE = re.compile(r"^\s*\d+\)\s+\[[^\]]+\]\s+›\s+(.+)$", re.M)
PLAYWRIGHT_ASSERTION = re.compile(
    r"(?:Error: expect\(|expect\(locator\)\.|"
    r"Expected(?: string| pattern| value| substring| number)?:\s*.+\n\s*Received(?: string| value)?:\s*|"
    r"AssertionError:|Timed out \d+ms waiting for expect\()", re.M)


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

    for m in RUST_SUMMARY_FAILED.finditer(text):
        passed += int(m.group(1))
        failed += int(m.group(2))
    if failed == 0:
        for m in RUST_SUMMARY_OK.finditer(text):
            passed += int(m.group(1))

    cases = RUST_CASE_FAILED.findall(text)
    if failed == 0 and cases:
        failed = len(cases)
    if cases:
        evidence.append(f"failed_cases={len(cases)}")
    if failed > 0:
        evidence.append(f"cargo_failed={failed}")
    if RUST_ASSERTION.search(text):
        evidence.append("rust_assertion_or_panic")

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
    if VITEST_ASSERTION.search(text):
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
    if JEST_ASSERTION.search(text):
        evidence.append("jest_assertion")

    return failed, passed, evidence


def evaluate_playwright(text: str) -> tuple[int, int, list[str]]:
    failed = 0
    passed = 0
    evidence: list[str] = []

    for m in PLAYWRIGHT_FAILED_COUNT.finditer(text):
        failed += int(m.group(1))
    for m in PLAYWRIGHT_PASSED_COUNT.finditer(text):
        passed += int(m.group(1))

    cases = PLAYWRIGHT_FAILED_CASE.findall(text)
    if failed == 0 and cases:
        failed = len(cases)
    if failed > 0:
        evidence.append(f"playwright_failed={failed}")
    if PLAYWRIGHT_ASSERTION.search(text):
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
        has_assertion = "rust_assertion_or_panic" in evidence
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
