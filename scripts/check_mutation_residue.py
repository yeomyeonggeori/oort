#!/usr/bin/env python3
"""Check added product lines and changed ignored Rust tests without running tests or writing Git state."""
import argparse
import hashlib
import os
from pathlib import Path
import re
import subprocess
import sys

sys.dont_write_bytecode = True
import rust_pr_test_targets as rust

ROOTS = ("clients/", "packages/", "server-rust/", "server/Migrations/", "adapters/")
EXTENSIONS = {".rs", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".py", ".sql", ".sh"}
TEST_DIRS = {"tests", "__tests__", "test", "testkit", "fixtures", "__fixtures__", "__mocks__", "e2e"}
HUNK = re.compile(r"^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@", re.M)
MARKER = re.compile(r"(?<![A-Za-z0-9])SAB(?![A-Za-z0-9])")
TRUE = re.compile(r"\bif(?:\s*\(\s*true\s*(?:\)|\|\|)|\s+true\b)|\|\|\s*true\b")
CONST = re.compile(r"\bconst\s+(\w+)\s*(?::[^=;]+)?=\s*([^;\n]+)")
ZERO = re.compile(r"0(?:\.0+)?(?:_?(?:[iu](?:8|16|32|64|128|size)|f(?:32|64))|\s+as const)?")
JS_NON_CODE = re.compile(r"""//[^\n]*|/\*[\s\S]*?\*/|(['"`])(?:\\[\s\S]|(?!\1)[^\\])*\1""")


def git(*args):
    return subprocess.check_output(["git", "--no-optional-locks", "--literal-pathspecs", *args]).decode()


def test_file(path):
    return bool(TEST_DIRS.intersection(path.parts) or
                re.search(r"(?:^test_|_tests?$|\.(?:test|spec)(?:\.|$))", path.stem))


def changes(patch):
    """Use new-side line numbers. A pure deletion is a gap after line N."""
    hunks = list(HUNK.finditer(patch))
    for i, hunk in enumerate(hunks):
        start, count = int(hunk[1]), int(hunk[2] or 1)
        end = hunks[i + 1].start() if i + 1 < len(hunks) else len(patch)
        removed = [row[1:] for row in patch[hunk.end():end].splitlines() if row.startswith("-")]
        yield range(start, start + count), removed


def test_evidence(source):
    directory = os.environ.get("OORT_IGNORED_LOG_DIR")
    if not directory:
        return set(), False
    log = Path(directory) / (hashlib.sha256(source.encode()).hexdigest() + ".log")
    if not log.is_file():
        return set(), False
    text = log.read_text(encoding="utf-8").strip()
    summary = re.search(r"^test result: ok\. ([1-9]\d*) passed; 0 failed; .*\Z", text, re.M)
    names = re.findall(r"^test ((?:\w+::)*\w+) \.\.\. ok$", text, re.M)
    if not summary or int(summary[1]) != len(names) or "test result: FAILED" in text:
        return set(), False
    listed = rust.parse_libtest_list(text)
    return {name.split("::")[-1] for name in names}, listed == set(names)


def rust_checks(source, ranges, errors):
    """Blank test items for the product scan, but check ignored tests even inside test modules."""
    clean, code = rust.lex_rust(source)
    masked, raw = list(code), list(source)
    passed = None
    for _, attrs, start, after in rust.parse_outer_attr_groups(clean, code):
        is_test = any(map(rust.is_test_attr, attrs))
        if not is_test and not any(re.fullmatch(r"cfg\s*\(\s*test\s*\)", a) for a in attrs):
            continue
        item = re.match(r"(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:fn|mod)\s+(\$?\w+)[^;{]*\{", code[after:])
        if not item:
            continue
        end = rust._match_balanced(code, after + item.end() - 1, "{", "}")
        if end is None:
            raise ValueError(f"{item[1]} 본문 끝을 찾지 못했어요")
        blank = re.sub(r"[^\n]", " ", code[start:end])
        masked[start:end] = raw[start:end] = blank
        if not is_test or not any(map(rust.is_unconditional_ignore_attr, attrs)):
            continue
        first = code.count("\n", 0, start) + 1
        last = code.count("\n", 0, end) + 1
        # A macro call outside the definition can change the set of tests in this file.
        generated = item[1].startswith("$")
        touched = any((r.start <= last and r.stop > first) if r else first <= r.start < last for r in ranges)
        if not touched and not (generated and ranges):
            continue
        if passed is None:
            passed, complete = test_evidence(source)
        if generated:
            if not complete:
                errors.append((first, "#[ignore] 매크로 시험 목록과 실행 결과 확인 필요 (--ignored --list)"))
        elif item[1] not in passed:
            errors.append((first, f"#[ignore] {item[1]} 실행 증거 누락 (--ignored, OORT_IGNORED_LOG_DIR)"))
    return "".join(masked), "".join(raw)


def inspect(path, source, hunks):
    errors = []
    code = source
    if path.suffix == ".rs":
        code, source = rust_checks(source, [r for r, _ in hunks], errors)
    if test_file(path):
        return errors
    if path.suffix in {".ts", ".tsx", ".js", ".jsx", ".mjs"}:
        code = JS_NON_CODE.sub(lambda m: re.sub(r"[^\n]", " ", m[0]), source)
    lines, raw = code.split("\n"), source.split("\n")
    for added, removed in hunks:
        previous = {name for line in removed for name, value in CONST.findall(line)
                    if not ZERO.fullmatch(value.strip())}
        for number in added:
            line = lines[number - 1]
            if MARKER.search(raw[number - 1]):
                errors.append((number, "SAB"))
            match = TRUE.search(line)
            if match:
                errors.append((number, "if true" if match[0].startswith("if") else "|| true"))
            for name, value in CONST.findall(line):
                if name in previous and ZERO.fullmatch(value.strip()):
                    errors.append((number, f"{name} → 0"))
    return errors


def scan(args, untracked=False):
    diff = ("diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--diff-filter=AM", *args)
    names = git(*diff, "--name-only", "-z", "--").split("\0")
    new = set(git("ls-files", "--others", "--exclude-standard", "-z").split("\0")) if untracked else set()
    count = 0
    for name in sorted(set(names) | new):
        path = Path(name)
        if not name.startswith(ROOTS) or path.suffix not in EXTENSIONS:
            continue
        if "--cached" in args:
            source = git("show", ":" + name)
        else:
            if path.is_symlink():
                continue
            source = path.read_bytes().decode()
        if name in new:
            hunks = [(range(1, source.count("\n") + 2), [])]
        else:
            patch = git(*diff, "--no-color", "--text", "--unified=0", "--inter-hunk-context=0", "--", name)
            hunks = list(changes(patch))
        for number, reason in inspect(path, source, hunks):
            print(f"{name}:{number}: {reason}", file=sys.stderr)
            count += 1
    return count


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--staged", action="store_true", help="커밋에 들어갈 변경만 검사")
    mode.add_argument("--base", help="기준 브랜치와 HEAD의 공통 조상부터 작업 폴더까지 검사")
    args = parser.parse_args()
    os.chdir(git("rev-parse", "--show-toplevel").strip())
    if args.base:
        base = git("merge-base", "--", args.base, "HEAD").strip()
        count = scan([base], untracked=True)
    else:
        count = scan(["--cached"])
        if not args.staged:
            count += scan([], untracked=True)
    print(f"변조 잔류 · 무시한 시험의 실행 증거 누락 {count}건")
    return int(count != 0)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, subprocess.CalledProcessError) as exc:
        sys.exit(f"검사 실패: {exc}")
