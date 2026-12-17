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


if __name__ == "__main__":
    unittest.main()
