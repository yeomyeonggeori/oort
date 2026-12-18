#!/usr/bin/env python3
"""Regression tests for scripts/check_spec_test_red.py."""
from __future__ import annotations

import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / "check_spec_test_red.py"

VITEST_VALID_RED = """\
 RUN  v2.1.8 /repo/clients/web

 ❯ src/features/auth/rateLimit.test.ts (2 tests | 1 failed) 18ms
   ✓ allows requests below threshold
   × blocks requests above threshold
     → expected 200 to be 429

⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯
 FAIL  src/features/auth/rateLimit.test.ts > blocks requests above threshold
AssertionError: expected 200 to be 429 // Object.is equality
- Expected
+ Received
- 429
+ 200

 Test Files  1 failed (1)
      Tests  1 failed | 1 passed (2)
"""

VITEST_VALID_RED_ANSI = (
    "\x1b[36m RUN \x1b[39m v2.1.8 /repo/clients/web\n"
    "\x1b[31mFAIL\x1b[39m src/a.test.ts > contract\n"
    "\x1b[31mAssertionError\x1b[39m: expected false to be true\n"
    " Test Files  \x1b[31m1 failed\x1b[39m (1)\n"
    "      Tests  \x1b[31m1 failed\x1b[39m (1)\n"
)

VITEST_SYNTAX_ERROR = """\
 RUN  v2.1.8 /repo/clients/web

 FAIL  src/features/auth/rateLimit.test.ts [ src/features/auth/rateLimit.test.ts ]
SyntaxError: Transform failed with 1 error:
/repo/clients/web/src/features/auth/rateLimit.test.ts:14:2: ERROR: Unexpected token ";"

 Test Files  1 failed (1)
      Tests  no tests
"""

VITEST_IMPORT_ERROR = """\
 RUN  v2.1.8 /repo/clients/web

 FAIL  src/features/auth/rateLimit.test.ts [ src/features/auth/rateLimit.test.ts ]
Error: Failed to resolve import "./missingModule" from "src/features/auth/rateLimit.test.ts". Does the file exist?

 Test Files  1 failed (1)
      Tests  no tests
"""

VITEST_GREEN = """\
 RUN  v2.1.8 /repo/clients/web

 ✓ src/features/auth/rateLimit.test.ts (2 tests) 11ms

 Test Files  1 passed (1)
      Tests  2 passed (2)
"""

JEST_VALID_RED = """\
FAIL src/features/billing/quota.test.ts
  ● rejects workspace over quota

    expect(received).toBe(expected) // Object.is equality

    Expected: 403
    Received: 200

      12 |     const res = checkQuota(101);
      13 |     expect(res.status).toBe(403);
         |                        ^

Test Suites: 1 failed, 1 total
Tests:       1 failed, 2 passed, 3 total
"""

JEST_SUITE_COMPILE_ERROR = """\
FAIL src/features/billing/quota.test.ts
  ● Test suite failed to run

    src/features/billing/quota.test.ts:10:5 - error TS2304: Cannot find name 'checkQuota'.

Test Suites: 1 failed, 1 total
Tests:       0 total
"""

JEST_MODULE_ERROR = """\
FAIL src/features/billing/quota.test.ts
  ● Test suite failed to run

    Cannot find module './quota' from 'src/features/billing/quota.test.ts'

Test Suites: 1 failed, 1 total
Tests:       0 total
"""

JEST_GREEN = """\
PASS src/features/billing/quota.test.ts
Test Suites: 1 passed, 1 total
Tests:       3 passed, 3 total
"""

PLAYWRIGHT_VALID_RED = """\
Running 2 tests using 1 worker

  1) [chromium] › e2e/login.spec.ts:12:5 › locks account after failed attempts ────────

    Error: expect(locator).toBeVisible() failed

    Locator: getByRole('alert')
    Expected string: "Too many attempts"
    Received string: ""
    Call log:
      - Expect "toBeVisible" with timeout 5000ms

  1 failed
    [chromium] › e2e/login.spec.ts:12:5 › locks account after failed attempts
  1 passed (3.2s)
"""

PLAYWRIGHT_SYNTAX_ERROR = """\
SyntaxError: /repo/e2e/login.spec.ts: Unexpected token (18:4)
Error: No tests found
"""

PLAYWRIGHT_ENV_ERROR = """\
Running 1 test using 1 worker
  1) [chromium] › e2e/login.spec.ts:12:5 › locks account
    Error: browserType.launch: Executable doesn't exist at /ms-playwright/chromium
  1 failed
"""

PLAYWRIGHT_WEBSERVER_TIMEOUT = """\
Error: Timed out waiting 60000ms from config.webServer.
"""

PLAYWRIGHT_GREEN = """\
Running 2 tests using 1 worker

  2 passed (2.1s)
"""

RUST_VALID_RED = """\
running 2 tests
test auth::tests::allows_member ... ok
test auth::tests::denies_cross_tenant_write ... FAILED

failures:

---- auth::tests::denies_cross_tenant_write stdout ----
thread 'auth::tests::denies_cross_tenant_write' panicked at crates/momo-server/src/auth.rs:88:9:
assertion `left == right` failed
  left: 200
 right: 403

failures:
    auth::tests::denies_cross_tenant_write

test result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.04s
"""

RUST_COMPILE_ERROR = """\
   Compiling momo-server v0.1.0 (/repo/server-rust/crates/momo-server)
error[E0425]: cannot find function `enforce_tenant_boundary` in this scope
  --> crates/momo-server/tests/tenant_spec.rs:14:15
   |
14 |     let res = enforce_tenant_boundary(&ctx);
   |               ^^^^^^^^^^^^^^^^^^^^^^^ not found in this scope

error: could not compile `momo-server` (test "tenant_spec") due to 1 previous error
"""

RUST_SYNTAX_ERROR = """\
   Compiling momo-server v0.1.0 (/repo/server-rust/crates/momo-server)
error: expected `;`, found `}`
  --> crates/momo-server/tests/tenant_spec.rs:15:1
   |
15 | }
   | ^ unexpected token

error: could not compile `momo-server` (test "tenant_spec") due to 1 previous error
"""

RUST_GREEN = """\
running 2 tests
test auth::tests::allows_member ... ok
test auth::tests::denies_cross_tenant_write ... ok

test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.02s
"""

RUST_ZERO_TESTS = """\
running 0 tests

test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s
"""

MIXED_ASSERTION_AND_COMPILE = RUST_VALID_RED + "\n" + RUST_COMPILE_ERROR

RUST_ENV_UNWRAP_FAILURE = """\
running 1 test
test auth::tests::loads_secret_from_env ... FAILED

failures:

---- auth::tests::loads_secret_from_env stdout ----
thread 'auth::tests::loads_secret_from_env' panicked at crates/momo-server/src/auth.rs:42:54:
called `Result::unwrap()` on an `Err` value: NotPresent

failures:
    auth::tests::loads_secret_from_env

test result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s
"""

RUST_RESULT_ERR_FAILURE = """\
running 1 test
test auth::tests::connects_db ... FAILED

failures:

---- auth::tests::connects_db stdout ----
Error: Custom { kind: ConnectionRefused, error: "postgres unavailable" }

failures:
    auth::tests::connects_db

test result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s
"""

RUST_NO_ASSERTION_EVIDENCE = """\
running 1 test
test auth::tests::crashes_silently ... FAILED

failures:
    auth::tests::crashes_silently

test result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s
"""

JEST_TYPE_ERROR_WITH_EXPECT_EXCERPT = """\
FAIL src/features/billing/quota.test.ts
  ● rejects workspace over quota

    TypeError: Cannot read properties of undefined (reading 'status')

      11 |     const res = checkQuota(101);
      12 |     expect(res.status).toBe(403);
         |                ^
      13 |   });

      at Object.<anonymous> (src/features/billing/quota.test.ts:12:16)

Test Suites: 1 failed, 1 total
Tests:       1 failed, 2 passed, 3 total
"""

VITEST_TYPE_ERROR_WITH_EXPECT_EXCERPT = """\
 RUN  v2.1.8 /repo/clients/web

 ❯ src/features/auth/rateLimit.test.ts (1 test | 1 failed) 12ms
   × blocks requests above threshold
     → Cannot read properties of undefined (reading 'status')

⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯
 FAIL  src/features/auth/rateLimit.test.ts > blocks requests above threshold
TypeError: Cannot read properties of undefined (reading 'status')
 ❯ src/features/auth/rateLimit.test.ts:12:20
     10|   it('blocks requests above threshold', () => {
     11|     const res = checkRateLimit(10);
     12|     expect(res.status).toBe(429);
       |                    ^
     13|   });

 Test Files  1 failed (1)
      Tests  1 failed (1)
"""

JEST_NO_ASSERTION_EVIDENCE = """\
FAIL src/features/billing/quota.test.ts
  ● rejects workspace over quota

    Error: fixture setup crashed

      at Object.<anonymous> (src/features/billing/quota.test.ts:5:11)

Test Suites: 1 failed, 1 total
Tests:       1 failed, 1 total
"""

PLAYWRIGHT_FLAKY_PASSED_ON_RETRY = """\
Running 2 tests using 1 worker

  1) [chromium] › e2e/login.spec.ts:12:5 › locks account after failed attempts ────────

    Error: expect(locator).toBeVisible() failed

    Locator: getByRole('alert')
    Expected string: "Too many attempts"
    Received string: ""

    Retry #1 ────────────────────────────────────────────────────────────────────────

  1 flaky
    [chromium] › e2e/login.spec.ts:12:5 › locks account after failed attempts
  1 passed (4.5s)
"""

PLAYWRIGHT_TRUNCATED_NO_SUMMARY = """\
Running 2 tests using 1 worker

  1) [chromium] › e2e/login.spec.ts:12:5 › locks account after failed attempts ────────

    Error: expect(locator).toBeVisible() failed

    Locator: getByRole('alert')
    Expected string: "Too many attempts"
    Received string: ""
"""

PLAYWRIGHT_FLAKY_PLUS_TYPEERROR_FAIL = """\
Running 2 tests using 1 worker

  1) [chromium] › e2e/login.spec.ts:12:5 › locks account after failed attempts ────────

    Error: expect(locator).toBeVisible() failed

    Locator: getByRole('alert')
    Expected string: "Too many attempts"
    Received string: ""

    Retry #1 ────────────────────────────────────────────────────────────────────────

  2) [chromium] › e2e/quota.spec.ts:8:5 › blocks workspace over quota ────────

    TypeError: Cannot read properties of undefined (reading 'status')

      11 |   const res = await fetchQuota();
      12 |   expect(res.status).toBe(403);
         |              ^

  1 failed
    [chromium] › e2e/quota.spec.ts:8:5 › blocks workspace over quota
  1 flaky
    [chromium] › e2e/login.spec.ts:12:5 › locks account after failed attempts
"""


RUST_VALID_RED_ASSERT_MACRO = """\
running 1 test
test auth::tests::requires_rls_context ... FAILED

failures:

---- auth::tests::requires_rls_context stdout ----
thread 'auth::tests::requires_rls_context' panicked at crates/momo-server/src/auth.rs:95:5:
assertion failed: ctx.has_workspace_rls()

failures:
    auth::tests::requires_rls_context

test result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s
"""

RUST_UNLINKED_ASSERTION_WITH_UNWRAP_FAIL = """\
running 2 tests
test auth::tests::logs_note ... ok
test auth::tests::loads_secret_from_env ... FAILED

---- auth::tests::logs_note stdout ----
thread 'auth::tests::logs_note' panicked at crates/momo-server/src/auth.rs:12:5:
assertion failed: false

failures:

---- auth::tests::loads_secret_from_env stdout ----
thread 'auth::tests::loads_secret_from_env' panicked at crates/momo-server/src/auth.rs:42:54:
called `Result::unwrap()` on an `Err` value: NotPresent

failures:
    auth::tests::loads_secret_from_env

test result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s
"""

PLAYWRIGHT_FLAKY_ONLY = """\
Running 1 test using 1 worker

  1) [chromium] › e2e/login.spec.ts:12:5 › locks account after failed attempts ────────

    Error: expect(locator).toBeVisible() failed

    Locator: getByRole('alert')
    Expected string: "Too many attempts"
    Received string: ""

    Retry #1 ────────────────────────────────────────────────────────────────────────

  1 flaky
    [chromium] › e2e/login.spec.ts:12:5 › locks account after failed attempts
"""

JEST_MATCHER_ERROR_NEGATIVE_LENGTH = """\
FAIL src/features/billing/quota.test.ts
  ● rejects workspace over quota

    expect(received).toHaveLength(expected)

    Matcher error: expected length must be a non-negative integer

    Expected has type:  number
    Expected has value: -1

      12 |     const res = checkQuota(101);
      13 |     expect(res.items).toHaveLength(-1);
         |                       ^

Test Suites: 1 failed, 1 total
Tests:       1 failed, 2 passed, 3 total
"""

JEST_MATCHER_ERROR_WITH_EXPECTED_AND_RECEIVED = """\
FAIL src/features/billing/quota.test.ts
  ● rejects workspace over quota

    expect(received).toBeInstanceOf(expected)

    Matcher error: expected value must be a constructor

    Expected has type:  number
    Expected has value: 42
    Received has type:  object
    Received has value: {}

Test Suites: 1 failed, 1 total
Tests:       1 failed, 1 total
"""

PLAYWRIGHT_TRUNCATED_AFTER_FAILED_COUNT_MIXED = """\
Running 2 tests using 1 worker

  1) [chromium] › e2e/login.spec.ts:12:5 › locks account after failed attempts ────────

    Error: expect(locator).toBeVisible() failed

    Locator: getByRole('alert')
    Expected string: "Too many attempts"
    Received string: ""

  2) [chromium] › e2e/quota.spec.ts:8:5 › blocks workspace over quota ────────

    TypeError: Cannot read properties of undefined (reading 'status')

      11 |   const res = await fetchQuota();
      12 |   expect(res.status).toBe(403);
         |              ^

  1 failed
"""

PLAYWRIGHT_TRUNCATED_AFTER_FAILED_COUNT_SINGLE = """\
Running 2 tests using 1 worker

  1) [chromium] › e2e/login.spec.ts:12:5 › locks account after failed attempts ────────

    Error: expect(locator).toBeVisible() failed

    Locator: getByRole('alert')
    Expected string: "Too many attempts"
    Received string: ""

  1 failed
"""


class SpecTestRedTest(unittest.TestCase):
    def run_checker(self, log_text: str, *extra_args: str) -> tuple[int, dict]:
        res = subprocess.run(
            [sys.executable, str(SCRIPT), "--json", *extra_args, "-"],
            input=log_text,
            text=True,
            capture_output=True,
        )
        payload = json.loads(res.stdout)
        return res.returncode, payload

    def test_valid_red_across_all_runners(self):
        cases = [
            ("vitest", VITEST_VALID_RED),
            ("vitest", VITEST_VALID_RED_ANSI),
            ("jest", JEST_VALID_RED),
            ("playwright", PLAYWRIGHT_VALID_RED),
            ("cargo", RUST_VALID_RED),
            ("cargo", RUST_VALID_RED_ASSERT_MACRO),
        ]
        for expected_runner, log in cases:
            with self.subTest(runner=expected_runner):
                code, payload = self.run_checker(log)
                self.assertEqual(code, 0, payload)
                self.assertEqual(payload["verdict"], "VALID_RED")
                self.assertTrue(payload["valid_red"])
                self.assertEqual(payload["runner"], expected_runner)
                self.assertGreaterEqual(payload["failed_tests"], 1)

    def test_invalid_failures_rejected(self):
        cases = [
            ("vitest_syntax", VITEST_SYNTAX_ERROR, "syntax_error"),
            ("vitest_import", VITEST_IMPORT_ERROR, "module_not_found"),
            ("jest_ts_error", JEST_SUITE_COMPILE_ERROR, "ts_compile_error"),
            ("jest_module_error", JEST_MODULE_ERROR, "module_not_found"),
            ("js_reference_error",
             "FAIL src/a.test.ts\nReferenceError: enforceLimit is not defined\nTests: 1 failed, 1 total\n",
             "reference_error"),
            ("playwright_syntax", PLAYWRIGHT_SYNTAX_ERROR, "syntax_error"),
            ("playwright_env", PLAYWRIGHT_ENV_ERROR, "playwright_browser_missing"),
            ("playwright_webserver", PLAYWRIGHT_WEBSERVER_TIMEOUT, "playwright_webserver_timeout"),
            ("rust_compile", RUST_COMPILE_ERROR, "rust_compile_error"),
            ("rust_syntax", RUST_SYNTAX_ERROR, "rust_syntax_or_resolve_error"),
            ("mixed_compile_and_fail", MIXED_ASSERTION_AND_COMPILE, "rust_compile_error"),
            ("empty", "   \n\t  ", "empty_log"),
        ]
        for label, log, expected_reason in cases:
            with self.subTest(case=label):
                code, payload = self.run_checker(log)
                self.assertEqual(code, 1, payload)
                self.assertFalse(payload["valid_red"])
                self.assertEqual(payload["verdict"], "INVALID_FAILURE")
                self.assertIn(expected_reason, payload["invalid_reasons"])

    def test_passing_or_zero_test_runs_rejected(self):
        cases = [
            ("vitest_green", VITEST_GREEN, "ALREADY_GREEN"),
            ("jest_green", JEST_GREEN, "ALREADY_GREEN"),
            ("playwright_green", PLAYWRIGHT_GREEN, "ALREADY_GREEN"),
            ("rust_green", RUST_GREEN, "ALREADY_GREEN"),
            ("rust_zero", RUST_ZERO_TESTS, "INVALID_FAILURE"),
        ]
        for label, log, expected_verdict in cases:
            with self.subTest(case=label):
                code, payload = self.run_checker(log)
                self.assertEqual(code, 1, payload)
                self.assertFalse(payload["valid_red"])
                self.assertEqual(payload["verdict"], expected_verdict)

    def test_file_input_and_missing_file_exit_code(self):
        with tempfile.TemporaryDirectory() as tmp:
            log_path = Path(tmp) / "red.log"
            log_path.write_text(RUST_VALID_RED, encoding="utf-8")
            ok = subprocess.run(
                [sys.executable, str(SCRIPT), str(log_path)],
                text=True,
                capture_output=True,
            )
            self.assertEqual(ok.returncode, 0, ok.stderr)
            self.assertIn("VALID_RED runner=cargo", ok.stdout)

            missing = subprocess.run(
                [sys.executable, str(SCRIPT), str(Path(tmp) / "nope.log")],
                text=True,
                capture_output=True,
            )
            self.assertEqual(missing.returncode, 2)

    def test_pre_assertion_errors_and_missing_assertion_evidence_rejected(self):
        cases = [
            ("rust_env_unwrap", RUST_ENV_UNWRAP_FAILURE, "cargo"),
            ("rust_result_err", RUST_RESULT_ERR_FAILURE, "cargo"),
            ("rust_no_assertion_evidence", RUST_NO_ASSERTION_EVIDENCE, "cargo"),
            ("rust_unlinked_assertion_with_unwrap_fail", RUST_UNLINKED_ASSERTION_WITH_UNWRAP_FAIL, "cargo"),
            ("jest_type_error_with_expect_excerpt", JEST_TYPE_ERROR_WITH_EXPECT_EXCERPT, "jest"),
            ("vitest_type_error_with_expect_excerpt", VITEST_TYPE_ERROR_WITH_EXPECT_EXCERPT, "vitest"),
            ("jest_no_assertion_evidence", JEST_NO_ASSERTION_EVIDENCE, "jest"),
            ("playwright_flaky_plus_typeerror_fail", PLAYWRIGHT_FLAKY_PLUS_TYPEERROR_FAIL, "playwright"),
        ]
        for label, log, expected_runner in cases:
            with self.subTest(case=label):
                code, payload = self.run_checker(log)
                self.assertEqual(code, 1, payload)
                self.assertFalse(payload["valid_red"], payload)
                self.assertEqual(payload["verdict"], "INVALID_FAILURE", payload)
                self.assertEqual(payload["runner"], expected_runner, payload)
                self.assertGreaterEqual(payload["failed_tests"], 1, payload)
                self.assertIn("missing_assertion_evidence", payload["invalid_reasons"], payload)

    def test_playwright_flaky_and_truncated_logs_rejected(self):
        cases = [
            ("playwright_flaky_passed_on_retry", PLAYWRIGHT_FLAKY_PASSED_ON_RETRY, "playwright_flaky_without_failure"),
            ("playwright_flaky_only", PLAYWRIGHT_FLAKY_ONLY, "playwright_flaky_without_failure"),
            ("playwright_truncated_no_summary", PLAYWRIGHT_TRUNCATED_NO_SUMMARY, "missing_playwright_final_summary"),
        ]
        for label, log, expected_reason in cases:
            with self.subTest(case=label):
                code, payload = self.run_checker(log)
                self.assertEqual(code, 1, payload)
                self.assertFalse(payload["valid_red"], payload)
                self.assertEqual(payload["verdict"], "INVALID_FAILURE", payload)
                self.assertEqual(payload["runner"], "playwright", payload)
                self.assertEqual(payload["failed_tests"], 0, payload)
                self.assertIn(expected_reason, payload["invalid_reasons"], payload)

    def test_jest_matcher_error_rejected(self):
        cases = [
            ("negative_length", JEST_MATCHER_ERROR_NEGATIVE_LENGTH),
            ("expected_and_received_types", JEST_MATCHER_ERROR_WITH_EXPECTED_AND_RECEIVED),
        ]
        for label, log in cases:
            with self.subTest(case=label):
                code, payload = self.run_checker(log)
                self.assertEqual(code, 1, payload)
                self.assertFalse(payload["valid_red"], payload)
                self.assertEqual(payload["verdict"], "INVALID_FAILURE", payload)
                self.assertEqual(payload["runner"], "jest", payload)
                self.assertGreaterEqual(payload["failed_tests"], 1, payload)
                self.assertIn("jest_matcher_error", payload["invalid_reasons"], payload)

    def test_playwright_truncated_after_failed_count_rejected(self):
        cases = [
            ("mixed_without_failed_names", PLAYWRIGHT_TRUNCATED_AFTER_FAILED_COUNT_MIXED),
            ("single_without_failed_names", PLAYWRIGHT_TRUNCATED_AFTER_FAILED_COUNT_SINGLE),
        ]
        for label, log in cases:
            with self.subTest(case=label):
                code, payload = self.run_checker(log)
                self.assertEqual(code, 1, payload)
                self.assertFalse(payload["valid_red"], payload)
                self.assertEqual(payload["verdict"], "INVALID_FAILURE", payload)
                self.assertEqual(payload["runner"], "playwright", payload)
                self.assertEqual(payload["failed_tests"], 1, payload)
                self.assertIn("missing_playwright_failed_names", payload["invalid_reasons"], payload)


if __name__ == "__main__":
    unittest.main()
