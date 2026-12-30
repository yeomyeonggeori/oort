#!/usr/bin/env bash
# Bash 3.2 entry point. Python supplies a monotonic clock and process groups
# on both platforms (no GNU timeout, wait -n or job-control assumptions).
set -eu
if ! command -v python3 >/dev/null || ! command -v git >/dev/null; then
  echo '못 봄: python3와 git이 필요해요'
  echo 'QUICK-CHECK OK (0개, 0초) · 못 봄 1개'
  exit 0
fi
cd "$(dirname "$0")/.."
exec python3 -Bu - "$@" <<'PY'
import argparse
import concurrent.futures
import os
from pathlib import Path
import re
import shlex
import shutil
import signal
import subprocess as sp
import sys
import tempfile
import time

start = time.monotonic()
deadline = start + 59
parser = argparse.ArgumentParser(prog="scripts/quick_check.sh")
parser.add_argument("--base")
args = parser.parse_args()
os.environ["PYTHONDONTWRITEBYTECODE"] = "1"


def git(*cmd, optional=False):
    try:
        result = sp.run(["git", *cmd], stdout=sp.PIPE, stderr=sp.PIPE,
                        timeout=max(.01, deadline - time.monotonic()))
    except sp.TimeoutExpired:
        print("못 봄: Git 비교 시간 제한")
        print(f"QUICK-CHECK OK (0개, {time.monotonic()-start:.2f}초) · 못 봄 1개")
        sys.exit(0)
    if result.returncode:
        if optional:
            return ""
        parser.error(os.fsdecode(result.stderr).strip() or "비교할 커밋이 없어요. --base를 지정해 주세요")
    return os.fsdecode(result.stdout).rstrip("\n")


def find_base():
    if args.base:
        return git("rev-parse", "--verify", "--end-of-options", args.base + "^{commit}")
    upstream = git("rev-parse", "--abbrev-ref", "@{upstream}", optional=True)
    if re.fullmatch(r"(?:origin/)?track/(engine|uxui)", upstream):
        return git("merge-base", "HEAD", upstream)
    branch = git("branch", "--show-current")
    hint = re.search(r"(?:^|[-/])(engine|uxui)(?:[-/]|$)", branch)
    candidates = set()
    for track in ("engine", "uxui"):
        if hint and hint[1] != track:
            continue
        for prefix in ("origin/", ""):
            fork = git("merge-base", "HEAD", prefix + "track/" + track, optional=True)
            if fork:
                candidates.add(fork)
                break
    # With no track hint, use the more recent fork only if they are comparable.
    for fork in candidates:
        if all(git("merge-base", fork, other) == other for other in candidates):
            return fork
    parser.error("트랙을 정할 수 없어요. --base <커밋>을 지정해 주세요")


base = find_base()
paths = set()
for cmd in (("diff", "--no-renames", "--name-only", "-z", base, "--"),
            ("ls-files", "-z", "--others", "--exclude-standard")):
    paths.update(filter(None, git(*cmd).split("\0")))
paths = sorted(paths)
print(f"바탕 {base[:12]} · 변경 {len(paths)}개")
jobs = []


def touched(pattern):
    return next((p for p in paths if re.match(pattern, p)), None)


def add(name, reason, cmd, fix, tools=()):
    if reason:
        print(f"선택 {name} — {reason!r}")
        jobs.append((name, cmd, fix, tools))
    else:
        print(f"생략 {name} — 관련 경로 변경 없음")


# Reuse the base verifier's path classifier only, without its GitHub/API entry point.
policy = "scripts/verify_policy_integrity.sh"
source = git("show", f"{base}:{policy}", optional=True) if paths else ""
functions = re.findall(r"^policy_path\w*\(\) \{.*?^\}", source, re.M | re.S)
unknown = 0
if paths and functions:
    classify = "\n".join(functions) + r"""
while IFS= read -r -d '' path; do
  if policy_path "$path"; then printf '알림 정책 파일 변경 — %q\n' "$path"; fi
done
"""
    before = time.monotonic()
    try:
        sp.run(["bash", "-c", classify], input=os.fsencode("\0".join(paths) + "\0"),
               check=True, timeout=min(19.9, max(.01, deadline - before)))
        print(f"정책 파일 ({time.monotonic()-before:.2f}초) 변경 경로 대조 완료")
    except (sp.SubprocessError, OSError) as error:
        print(f"정책 파일 못 봄: {type(error).__name__}")
        unknown += 1
elif paths:
    print("정책 파일 못 봄: 바탕에 판별 함수가 없어요")
    unknown += 1
else:
    print("생략 정책 파일 — 변경 없음")

add("OpenAPI", touched(r"docs/api/openapi(?:\.yaml$|\.parts/)|scripts/openapi_(parts|shape_check)\.py"),
    ["python3", "scripts/openapi_parts.py", "--check"], "python3 scripts/openapi_parts.py --write")
add("Rust 시험 목록", touched(r"server-rust/(?:.*\.rs$|(?:.*/)?Cargo\.(toml|lock)$)|scripts/rust_pr_test_targets\.py"),
    ["python3", "scripts/rust_pr_test_targets.py", "--check", "--manifest-path", "server-rust/Cargo.toml"],
    f"git difftool {base} -- server-rust", ["cargo"])
for root in ("server-rust", "clients/desktop/src-tauri"):
    fmt = ["cargo", "fmt", "--all", "--manifest-path", root + "/Cargo.toml"]
    add("fmt " + root, touched(root + r"/.*\.rs$"), fmt + ["--check"], " ".join(fmt), ["rustfmt"])
notice = touched(
    r"(.*/)?(Cargo\.lock|package-lock\.json)$|server-rust/(.*/)?Cargo\.toml$|"
    r"(?:LICENSE|NOTICE|legal/THIRD_PARTY_NOTICES\.md|\.dockerignore|server-rust/Dockerfile(\.dockerignore)?|"
    r"infra/rust/postgres-pgbackrest/Dockerfile(\.dockerignore)?)$|legal/generated/|"
    r"scripts/(check_dockerfile_crates|check_ghcr_notice_bundle|generate_ghcr_notice_bundle)\."
)
add("고지 묶음", notice,
    ["bash", "scripts/check_ghcr_notice_bundle.sh", "--stale-only"],
    "python3 scripts/generate_ghcr_notice_bundle.py generate")
add("migration", touched(r"server/Migrations/|scripts/(check_migration_numbers|migration_number)\.sh"),
    ["sh", "scripts/check_migration_numbers.sh", "--base", base, "server/Migrations"],
    "sh scripts/migration_number.sh move OLD NEW")
add("플러그인", touched(r"adapters/oort-plugin/|server-rust/crates/momo-mcp/src/human\.rs|scripts/check_oort_plugin\.py"),
    ["python3", "scripts/check_oort_plugin.py"], "vi adapters/oort-plugin/skills/oort/SKILL.md")

# No standalone ADR gate exists. Limit link checks to relative ADR targets in
# edited Markdown, also checking inbound links when a decision disappears.
adr = touched(r"docs/adr/.*\.md$")
markdown = [p for p in paths if p.endswith(".md") and Path(p).is_file()]
removed = [p for p in paths if p.startswith("docs/adr/") and not Path(p).exists()]
adr_check = r"""
from pathlib import Path
import os, re, subprocess, sys
changed = set(sys.argv[1:])
files = set(changed)
if any(not Path(p).exists() for p in changed):
    tracked = subprocess.check_output(['git', 'ls-files', '-z', '*.md'])
    files.update(os.fsdecode(tracked).split('\0'))
numbers = {}
errors = []
for file in Path('docs/adr').glob('*.md'):
    match = re.match(r'(\d+)[-_]', file.name)
    if match:
        key = int(match[1])
        if key in numbers:
            errors.append(f'ADR 번호 겹침: {numbers[key]} / {file}')
        numbers[key] = file
for name in sorted(files):
    file = Path(name)
    if not file.is_file():
        continue
    for link in re.findall(r'\]\(<?([^\s)#>]+\.md)(?=[#)>\s])', file.read_text(errors='replace')):
        if re.match(r'^[a-zA-Z][a-zA-Z0-9+.-]*:', link):
            continue
        target = os.path.normpath(file.parent / link)
        if name not in changed and target not in changed:
            continue
        if target.startswith('docs/adr/') and not Path(target).is_file():
            errors.append(f'ADR 링크 없음: {file} -> {link}')
if errors:
    sys.exit('\n'.join(errors))
"""
add("ADR", adr or next((p for p in markdown if Path(p).is_file() and b"adr/" in Path(p).read_bytes()), None),
    [sys.executable, "-c", adr_check, *markdown, *removed], "vi docs/adr/*.md")

core = "packages/momo-core/src/"
tool = core + "i18n/tooling/"
copy = ["node", tool + "direct-copy.mjs"]
ui = touched(r"(clients/(web|mobile)/src/|clients/mobile/(App\.tsx|index\.js)|packages/momo-core/src/)")
add("일곱 언어 사전", touched(core + "i18n/"), ["node", tool + "generate.mjs", "--check"],
    "npm --prefix packages/momo-core run i18n:generate")
add("문구 장부", ui, copy + ["check"], " ".join(copy + ["shrink"]))
add("장부 기준", touched(tool + "direct-copy"), copy + ["compare-base", base],
    " ".join(copy + ["land", "--base", base, "--ours", "HEAD"]))
add("웹·코어 색과 문구", touched(r"clients/web/(src/|index\.html)|packages/momo-core/src/|scripts/design_preflight_(web|core|ast)"),
    ["bash", "scripts/design_preflight_web.sh"], "bash scripts/design_preflight_web.sh --list", ["node"])
add("폰 문구", touched(r"clients/mobile/(src/|App\.tsx)|scripts/design_preflight_(phone|ast)"),
    ["node", "scripts/design_preflight_phone_strings.mjs"], "node scripts/design_preflight_phone_strings.mjs --emit")
add("실명", touched(r"clients/(web|mobile)/|packages/momo-core/src/|scripts/design_preflight_names"),
    ["node", "scripts/design_preflight_names.mjs"], "node scripts/design_preflight_names.mjs --list")

# A newly published advisory can break a PR without any lockfile diff.
code = touched(r"(?!.*\.md$)(clients/|packages/|server-rust/|server/|infra/|adapters/|scripts/|\.github/workflows/|package(-lock)?\.json|deny\.toml|osv-scanner\.toml)")
for part, tools, fix in [
    ("ledger", [], "vi deny.toml osv-scanner.toml"),
    ("osv", ["osv-scanner"], "vi package.json clients/web/package.json clients/mobile/package.json server-rust/Cargo.toml"),
    ("npm", ["npm"], "npm audit fix --package-lock-only --ignore-scripts"),
    ("cargo", ["cargo", "cargo-deny"], 'cargo update --manifest-path server-rust/Cargo.toml -p "${CRATE:?crate 이름을 지정하세요}"'),
]:
    add("권고 " + part, code, ["python3", "scripts/check_advisories.py", "--only", part], fix, tools)

missing = re.compile(r"ModuleNotFoundError|PyYAML is required|ERR_MODULE_NOT_FOUND|Cannot find module|typescript 를 찾지 못|"
                     r"is not installed|command not found|No such file or directory.*(?:cargo|node)")
offline = re.compile(r"failed to (fetch|clone)|error sending request|timed? ?out|could not resolve|"
                     r"connection (reset|refused)|ENOTFOUND|EAI_AGAIN|ECONN|ENETUNREACH|network is unreachable|"
                     r"no such host|dns error|operation not permitted|dial tcp|network access|TLS handshake|ENETDOWN|EHOSTUNREACH|name resolution|network error|offline|socket hang up|failed to connect", re.I)


def run(job):
    name, cmd, fix, tools = job
    began = time.monotonic()
    budget = min(45, deadline - began)
    if budget <= 0:
        return "못 봄", "전체 시간 제한"
    for tool in [cmd[0], *tools]:
        if not shutil.which(tool):
            return "못 봄", tool + " 없음"
    try:
        with tempfile.TemporaryDirectory(prefix="quick-") as tmp, sp.Popen(
            cmd, stdout=sp.PIPE, stderr=sp.STDOUT, start_new_session=True,
            env=dict(os.environ, TMPDIR=tmp),
        ) as process:
            try:
                output = process.communicate(timeout=budget)[0].decode(errors="replace")
            except sp.TimeoutExpired:
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                return "못 봄", "시간 제한"
    except OSError as error:
        return "못 봄", str(error)
    if not process.returncode:
        return "OK", ""
    if "ERR_MODULE_NOT_FOUND" in output:
        package = re.search(r"Cannot find package '([^']+)'", output)
        return "못 봄", "node_modules 의존성 없음" + (f" ({package[1]})" if package else "")
    if missing.search(output) or process.returncode == 127:
        return "못 봄", next((line for line in output.splitlines() if missing.search(line)), "도구 없음")
    if name in ("권고 npm", "권고 cargo", "권고 osv") and offline.search(output) and "advisories not covered" not in output:
        return "못 봄", "인터넷 연결 실패"
    if name == "실명" and process.returncode == 2:
        return "못 봄", output.strip()
    return "RED", output.strip()


def timed(job):
    before = time.monotonic()
    status, detail = run(job)
    return job, status, detail, time.monotonic() - before


green = 0
reds = []
with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
    for future in concurrent.futures.as_completed([pool.submit(timed, job) for job in jobs]):
        (name, _, fix, _), status, detail, elapsed = future.result()
        if status == "OK":
            green += 1
        elif status == "RED":
            if name == "권고 osv":
                lock = re.search(r"^\s*((?:clients/(?:mobile|web)/)?package-lock.json)\s+", detail, re.M)
                if lock:
                    fix = f"npm --prefix {Path(lock[1]).parent} audit fix --package-lock-only --ignore-scripts"
            elif name == "migration" and "base migration" in detail:
                # Interactive restore preserves the chance to save edits as new DDL.
                fix = f"git restore --patch --source={base} -- server/Migrations"
            elif name == "ADR":
                files = re.findall(r"ADR (?:링크 없음|번호 겹침): (.+?\.md) ", detail)
                if files:
                    fix = "vi -- " + " ".join(map(shlex.quote, sorted(set(files))))
            reds.append((name, fix))
        else:
            unknown += 1
        print(f"{name} ({elapsed:.2f}초) {status}" + (": " + detail[:1800] if detail else ""))
if not jobs and not unknown:
    print("볼 것이 없어요")
for name, fix in reds:
    print(f"고치기 [{name}] {fix}")
suffix = f" · 못 봄 {unknown}개" if unknown else ""
print(f"QUICK-CHECK {'RED' if reds else 'OK'} ({green}개, {time.monotonic()-start:.2f}초){suffix}")
sys.exit(bool(reds))
PY
