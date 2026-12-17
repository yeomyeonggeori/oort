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
IF_TRUE = re.compile(r"\bif(?:\s*\(\s*true\s*(?:\)|\|\|)|\s+true\b)")
# A comparison such as "enabled === true || fallback" is not an unconditional operand.
OPERAND = r"(?:^|[({\[,:?;]|(?<![!=<>])=|=>|\breturn\b)\s*"
SHELL_TRUE = ((IF_TRUE, "if true"), (re.compile(OPERAND + r"true\s*\|\|"), "true ||"))
TRUE = SHELL_TRUE + ((re.compile(r"\|\|\s*true\b"), "|| true"),)
PY_TRUE = ((re.compile(r"\bif\s*(?:\(\s*True\s*\)|\bTrue)\s*:"), "if True"),
           (re.compile(r"\bor\s+True\b"), "or True"),
           (re.compile(OPERAND + r"True\s+or\b"), "True or"))
CONST = re.compile(r"\bconst\s+(\w+)\s*(?::[^=;]+)?=\s*([^;\n]+)")
ZERO = re.compile(r"0(?:\.0+)?(?:_?(?:[iu](?:8|16|32|64|128|size)|f(?:32|64))|\s+as const)?")
JS_TOKEN = re.compile(r"//[^\n]*|/\*[\s\S]*?\*/|[\w$]+|[^\s]")
JS_STRING = re.compile(r"""(['"])(?:\\(?:\r\n|[\s\S])|(?!\1)[^\\\r\n])*\1""")
JS_REGEX = re.compile(r"/(?:\\[^\r\n]|\[(?:\\[^\r\n]|[^\]\\\r\n])*\]|[^/\\[\r\n])+/[a-z]*")
JS_TEMPLATE = re.compile(r"(?:\\[\s\S]|[^\\`$]|\$(?!\{))*(?:`|\$\{)")
# Browser evaluation and generated modules can contain executable JS in template text.
JS_PROGRAM = re.compile(r"\s*(?:import\b|(?:async\s+)?function\b|[^\s`][^\n`$]*=>)")
JS_REGEX_BEFORE = {"", "return", "throw", "case", "yield", "await", "typeof", "default",
                   *"([{=,:;!?&|+-*%^~>"}
NON_CODE = {
    ".sh": re.compile(r"""(?<!\S)\#[^\n]*|'[^']*'|"(?:\\[\s\S]|[^"\\])*" """, re.X),
    ".sql": re.compile(r"""--[^\n]*|/\*[\s\S]*?\*/|'(?:''|[^'])*'|"(?:""|[^"])*" """, re.X),
    ".py": re.compile(r"""#[^\n]*|('''|"{3}|'|")(?:\\[\s\S]|(?!\1)[^\\])*\1"""),
}


def blank(text):
    return re.sub(r"[^\n]", " ", text)


def mask_js(source):
    """Keep expression code and line offsets. Leave ambiguous, unfinished literals visible."""
    masked = list(source)
    pos, previous = 0, ""
    interpolations = []  # Each interpolation remembers brace depth and the outer text kind.
    depth = 0
    while token := JS_TOKEN.search(source, pos):
        start, pos = token.span()
        value = token[0]
        if value.startswith(("//", "/*")):
            masked[start:pos] = blank(value)
            continue

        if value == "`" or (value == "}" and interpolations and depth == interpolations[-1][0]):
            if value == "}":
                _, program = interpolations.pop()
            else:
                program = JS_PROGRAM.match(source, pos) is not None
            chunk = JS_TEMPLATE.match(source, pos)
            if chunk:
                pos = chunk.end()
                if not program:
                    masked[start:pos] = blank(source[start:pos])
                if chunk[0].endswith("${"):
                    interpolations.append((depth, program))
                    previous = "{"
                else:
                    previous = "literal"
                continue

        literal = None
        if value == "/" and previous in JS_REGEX_BEFORE:
            literal = JS_REGEX.match(source, start)
        elif value in ("'", '"'):
            # An apostrophe in JSX text (Don't) cannot open a JS string.
            if value != "'" or not start or not source[start - 1].isalnum():
                literal = JS_STRING.match(source, start)
        elif value in ("{", "}"):
            depth += 1 if value == "{" else -1
        if literal:
            pos = literal.end()
            masked[start:pos] = blank(literal[0])
            value = "literal"
        previous = value
    return "".join(masked)


def mask_code(suffix, source):
    if suffix == ".rs":
        return rust.lex_rust(source)[1]
    if suffix in NON_CODE:
        return NON_CODE[suffix].sub(lambda m: blank(m[0]), source)
    return mask_js(source)


def git(*args):
    return subprocess.check_output(["git", "--no-optional-locks", "--literal-pathspecs", *args]).decode()


def test_file(path):
    return bool(path.name in {"test.rs", "tests.rs"} or TEST_DIRS.intersection(path.parts) or
                re.search(r"(?:^test_|_tests?$|\.(?:test|spec)(?:\.|$))", path.stem))


def changes(patch):
    """Use new-side line numbers. A pure deletion is a gap after line N."""
    hunks = list(HUNK.finditer(patch))
    for i, hunk in enumerate(hunks):
        start, count = int(hunk[1]), int(hunk[2] or 1)
        end = hunks[i + 1].start() if i + 1 < len(hunks) else len(patch)
        removed = [row[1:] for row in patch[hunk.end():end].splitlines() if row.startswith("-")]
        yield range(start, start + count), removed


def mask_removed(suffix, source, hunks):
    """Rebuild the old side so block comments can end outside the changed lines."""
    if not any("const" in line for _, removed in hunks for line in removed):
        return hunks
    lines = source.split("\n")
    old, spans = [], []
    cursor = 0
    for added, removed in hunks:
        start = added.start - 1 if added else added.start
        old.extend(lines[cursor:start])
        spans.append((added, slice(len(old), len(old) + len(removed))))
        old.extend(removed)
        cursor = start + len(added)
    old.extend(lines[cursor:])
    masked = mask_code(suffix, "\n".join(old)).split("\n")
    return [(added, masked[span]) for added, span in spans]


def test_evidence(source):
    directory = os.environ.get("OORT_IGNORED_LOG_DIR")
    if not directory:
        return set(), False
    log = Path(directory) / (hashlib.sha256(source.encode()).hexdigest() + ".log")
    if not log.is_file():
        return set(), False
    text = log.read_text(encoding="utf-8").strip()
    summary = re.search(r"^test result: ok\. ([1-9]\d*) passed; 0 failed; .*\Z", text, re.M)
    names = re.findall(r"^test ((?:\w+::)*\w+)(?: - should panic)? \.\.\. ok$", text, re.M)
    if not summary or int(summary[1]) != len(names) or "test result: FAILED" in text:
        return set(), False
    listed = rust.parse_libtest_list(text)
    return {name.split("::")[-1] for name in names}, listed == set(names)


def rust_checks(source, hunks, errors):
    """Blank test items for the product scan, but check ignored tests even inside test modules."""
    clean, code = rust.lex_rust(source)
    masked, raw = list(code), list(source)
    passed = None
    for _, attrs, start, after in rust.parse_outer_attr_groups(clean, code):
        is_test = any(map(rust.is_test_attr, attrs))
        if not is_test and not any(re.fullmatch(r"cfg\s*\(\s*test\s*\)", a) for a in attrs):
            continue
        item = re.match(r"(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?"
                        r"(?:fn|mod)\s+(\$?\w+)(?:[^;{\[]|\[[^\]]*\])*\{", code[after:])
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
        touched = any((r.start <= last and r.stop > first) if r else
                      (first <= r.start < last or
                       (r.start == first - 1 and any("#[" in line for line in removed)))
                      for r, removed in hunks)
        if not touched and not (generated and hunks):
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
    raw = source
    if path.suffix == ".rs":
        code, raw = rust_checks(source, hunks, errors)
    if test_file(path):
        return errors
    if path.suffix != ".rs":
        code = mask_code(path.suffix, source)
    rules = {".sh": SHELL_TRUE, ".py": PY_TRUE}.get(path.suffix, TRUE)
    lines, raw = code.split("\n"), raw.split("\n")
    for added, removed in mask_removed(path.suffix, source, hunks):
        previous = {name for line in removed for name, value in CONST.findall(line)
                    if not ZERO.fullmatch(value.strip())}
        for number in added:
            line = lines[number - 1]
            if MARKER.search(raw[number - 1]):
                errors.append((number, "SAB"))
            for pattern, reason in rules:
                if pattern.search(line):
                    errors.append((number, reason))
                    break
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
