"""Build the selected integration binaries once. Run exact libtest names per DB."""
import collections
import json
import os
from pathlib import Path
import subprocess
import sys


# Mean runtime in seconds from PR runs 52481402552 and 52510869124.
SECONDS = {
    "momo-server/agent_invites_pg": 322,
    "momo-server/dm_unavailable_lines_pg": 201,
    "momo-server/moderation_desk_pg": 193,
    "momo-server/push_session_end_conformance_pg": 183,
    "momo-server/workspace_agent_memory_default_pg": 134,
    "momo-server/dm_unavailable_pg": 88,
    "momo-server/expression_self_register_pg": 77,
    "momo-db/conformance_pg": 74,
    "momo-server/member_blocks_pg": 73,
    "momo-server/dm_unavailable_quiet_pg": 72,
    "momo-server/member_block_notices_pg": 30,
    "momo-server/invite_rules_pg": 71,
    "momo-notifier/push_conformance_pg": 64,
    "momo-agent-worker/team_ai_conversation_pg": 63,
    "momo-server/dev_login_oauth_conformance_pg": 58,
    "momo-server/message_ref_origin_pg": 57,
    "momo-server/moderation_reports_pg": 55,
    "momo-server/device_key_conformance_pg": 51,
    "momo-server/dev_token_door_budget_audit_conformance_pg": 51,
    "momo-server/hosted_inplace_grant_conformance_pg": 48,
    "momo-server/human_mcp_conformance_pg": 44,
    "momo-db/moderation_intake_pg": 43,
    "momo-server/remote_host_r0_conformance_pg": 40,
    "momo-agent-worker/approval_resume_context_pg": 37,
    "momo-agent-worker/team_ai_tools_conformance_pg": 35,
    "momo-server/dev_token_restrictions_conformance_pg": 34,
    "momo-server/work_item_pg": 33,
    "momo-server/app_runs_pg": 33,
    "momo-server/approval_push_audience_conformance_pg": 32,
    "momo-server/dev_token_lifecycle_conformance_pg": 30,
}


# A single agent_invites_pg took 261 of 264 seconds on 2026-12-29.
# Each part still runs serially against a separate clone. Only PRs use parts.
PARTS = {
    "momo-server/agent_invites_pg": 4,
    "momo-server/dm_unavailable_lines_pg": 2,
    "momo-server/moderation_desk_pg": 2,
    "momo-server/push_session_end_conformance_pg": 2,
}


def split_entries(lines):
    for line in lines:
        domain, pkg, module = line.split()
        count = PARTS.get(f"{pkg}/{module}", 1)
        for index in range(count):
            # Rust module identifiers can't contain "-".
            suffix = f"-part{index}" if count > 1 else ""
            yield f"{domain} {pkg} {module}{suffix}"


def weight(name):
    key, sep, _ = name.partition("-part")
    if sep and key in PARTS:
        return SECONDS[key] / PARTS[key]
    return SECONDS.get(name, 15)


def shard(lines, index, total):
    # Longest first, then the least loaded runner. New modules get the
    # midpoint of the unmeasured (<30s) group. Keep the catalog with negative.
    weighted = [(weight("/".join(line.split()[1:])), line) for line in lines]
    loads = [0] * min(total, len(weighted))
    catalog = "momo-db/tenant_catalog_pg"
    if len(loads) >= 2 and any("/".join(line.split()[1:]) == catalog for _, line in weighted):
        # #52510869124: 35s after shard 2, four workers, ~2x faster since bundling.
        loads[1] = 35 * 4 * 2
    for seconds, line in sorted(weighted, key=lambda item: -item[0]):
        owner = loads.index(min(loads))
        if len(loads) >= 2 and "/".join(line.split()[1:]) == catalog:
            owner = 1
        loads[owner] += seconds
        if owner + 1 == index:
            print(line.strip())


def ignored(exe, *filters):
    result = subprocess.check_output([exe, "--list", "--ignored", *filters], text=True)
    names = [s[:-6] for s in result.splitlines() if s.endswith(": test")]
    if len(names) != len(set(names)):
        sys.exit(f"duplicate libtest names: {exe}")
    return names


def target(crate, module):
    suite = crate / "integration.rs"
    if suite.exists() and f'mod {module};' in suite.read_text().splitlines():
        return crate.name.replace("-", "_") + "_integration"
    return module


def select(root, lines):
    selected = {}
    for line in lines:
        pkg, module = line.split()
        crate, = [(root / d / pkg).resolve() for d in ("bins", "crates")
                  if (root / d / pkg / "Cargo.toml").is_file()]
        selected[pkg, module] = (crate, target(crate, module.partition("-part")[0]))
    if not selected:
        sys.exit("empty selection")
    return selected


def build(manifest, out):
    root = manifest.parent
    selected = select(root, sys.stdin)
    if os.environ.get("SECURITY_PACK_PREBUILT") == "1":
        binaries = archived_binaries(root)
    else:
        binaries = compile_selected(manifest, selected)
    (out / "modules.json").write_text(json.dumps(plan_tests(selected, binaries)))


def archived_binaries(root):
    root = root.resolve()
    directory = root / "target"
    meta = directory / "nextest"
    cargo = json.loads((meta / "cargo-metadata.json").read_text())
    if Path(cargo["workspace_root"]).resolve() != root or Path(cargo["target_directory"]).resolve() != directory:
        sys.exit("nextest checkout or target directory changed")
    packages = {p["id"]: Path(p["manifest_path"]).resolve().parent for p in cargo["packages"]}
    metadata = json.loads((meta / "binaries-metadata.json").read_text())

    def require_executable(exe):
        if directory not in exe.resolve().parents or not exe.is_file() or not os.access(exe, os.X_OK):
            sys.exit(f"missing or misplaced nextest executable: {exe}")

    # CARGO_BIN_EXE_* points into target/debug, outside the test binary directory.
    for children in metadata["rust-build-meta"]["non-test-binaries"].values():
        for child in children:
            if child["kind"] == "bin-exe":
                require_executable(directory / child["path"])
    binaries = {}
    for row in metadata["rust-binaries"].values():
        exe = Path(row["binary-path"])
        require_executable(exe)
        if row["kind"] == "test":
            key = packages[row["package-id"]], row["binary-name"]
            if key in binaries:
                sys.exit(f"duplicate integration binary: {key}")
            binaries[key] = str(exe)
    if not binaries:
        sys.exit("empty nextest integration list")
    return binaries


def check_archive(root):
    archived_binaries(root)
    # env!("CARGO_TARGET_TMPDIR") and the expression child locator use these.
    (root / "target/tmp").mkdir(exist_ok=True)
    (root / "target/debug/.cargo-lock").touch()
    for name in ("momo-expression-assembler", "momo-expression-decoder"):
        if not os.access(root / "target/debug" / name, os.X_OK):
            sys.exit(f"missing expression child: {name}")


def compile_selected(manifest, selected):
    cmd = ["cargo", "test", "--locked", "--manifest-path", manifest,
           "--no-run", "--message-format=json-render-diagnostics"]
    if os.environ.get("SECURITY_PACK_WORKSPACE") == "1":
        # Resolve the same dependency features as the warmed nextest workspace.
        cmd.append("--workspace")
    else:
        for pkg in sorted({p for p, _ in selected}):
            cmd.extend(["-p", pkg])
    for name in sorted({t for _, t in selected.values()}):
        cmd.extend(["--test", name])
    artifacts = subprocess.check_output(cmd, text=True)
    binaries = {}
    for line in artifacts.splitlines():
        row = json.loads(line)
        if row["reason"] != "compiler-artifact" or not row.get("executable"):
            continue
        t = row["target"]
        if t["kind"] == ["test"]:
            binaries[Path(row["manifest_path"]).resolve().parent, t["name"]] = row["executable"]

    return binaries


def plan_tests(selected, binaries):
    listings = {}
    plan = {}
    for (pkg, module), key in selected.items():
        exe = binaries[key]
        if exe not in listings:
            listings[exe] = ignored(exe)
        base, sep, part = module.partition("-part")
        names = [n for n in listings[exe] if key[1] == base or n.startswith(base + "::")]
        if sep:
            count = PARTS[f"{pkg}/{base}"]
            names = sorted(names)[int(part)::count]
        if not names:
            sys.exit(f"0개를 실행했어요(빈 초록): {pkg}/{module}")
        plan[f"{pkg}/{module}"] = [str(key[0]), exe, names]
    return plan


def verify_parts(root, lines):
    # Compare actual libtest names (including macro-generated tests) before and
    # after splitting. The gate separately checks that every part ran once.
    root = root.resolve()
    binaries = archived_binaries(root)
    entries = list(lines)
    original = [" ".join(line.split()[1:]) for line in entries]
    parts = [line.split(" ", 1)[1] for line in split_entries(entries)]

    def names(items):
        plan = plan_tests(select(root, items), binaries)
        return sorted((exe, name) for _, exe, tests in plan.values() for name in tests)

    expected = names(original)
    if len(set(expected)) != len(expected) or names(parts) != expected:
        sys.exit("security pack test names differ after splitting")
    print(f"security pack: {len(expected)} identical test names in {len(parts)} parts")


def run(out, pkg, module):
    cwd, exe, names = json.loads((out / "modules.json").read_text())[f"{pkg}/{module}"]
    print(f"selected {len(names)} tests", flush=True)
    os.chdir(cwd)
    os.environ["CARGO_MANIFEST_DIR"] = cwd
    args = [exe, "--ignored", "--test-threads=1", "--exact", *names]
    if os.environ.get("NIGHTLY_DB_TEMPLATE"):
        args.insert(0, str(Path(__file__).with_name("nightly-target-db.sh")))
        os.environ["NIGHTLY_MODULE"] = module
    os.execv(args[0], args)


def nightly(runner, exe, *args):
    # Resolve --skip and quarantine filters before switching to --exact.
    groups = collections.defaultdict(list)
    for name in ignored(exe, *[a for a in args if a != "--ignored"]):
        module, sep, _ = name.partition("::")
        if not sep:
            sys.exit(f"missing module: {name}")
        groups[module].append(name)
    flags = [a for a in args if a.startswith("--test-threads=") or a == "--nocapture"]
    failed = False
    for module, names in sorted(groups.items()):
        proc = subprocess.run([runner, exe, "--ignored", *flags, "--exact", *names],
                              env=dict(os.environ, NIGHTLY_MODULE=module))
        if proc.returncode:
            print(f"nightly module failed: {module}", file=sys.stderr)
            failed = True
    return int(failed)


if __name__ == "__main__":
    action, *args = sys.argv[1:]
    if action == "order":
        for line in sorted(sys.stdin, key=lambda s: -weight("/".join(s.split()))):
            print(line.strip())
    elif action == "split":
        for entry in split_entries(sys.stdin):
            print(entry)
    elif action == "verify-parts":
        verify_parts(Path(args[0]), sys.stdin)
    elif action == "check-archive":
        check_archive(Path(args[0]))
    elif action == "shard":
        shard(sys.stdin, *map(int, args))
    elif action == "target":
        print(target(Path(args[0]), args[1]))
    elif action == "build":
        build(*map(Path, args))
    elif action == "run":
        run(Path(args[0]), *args[1:])
    elif action == "nightly":
        sys.exit(nightly(*args))
    else:
        sys.exit("expected build, run or nightly")
