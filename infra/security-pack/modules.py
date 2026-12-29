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


def shard(lines, index, total):
    # Longest first, then the least loaded runner. New modules get the
    # midpoint of the unmeasured (<30s) group. Keep the catalog with negative.
    weighted = [(SECONDS.get("/".join(line.split()[1:]), 15), line) for line in lines]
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


def build(manifest, out):
    root = manifest.parent
    selected = {}
    for line in sys.stdin:
        pkg, module = line.split()
        crate, = [root / d / pkg for d in ("bins", "crates")
                  if (root / d / pkg / "Cargo.toml").is_file()]
        selected[pkg, module] = (crate, target(crate, module))
    if not selected:
        sys.exit("empty selection")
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
            binaries[Path(row["manifest_path"]).parent, t["name"]] = row["executable"]

    listings = {}
    plan = {}
    for (pkg, module), key in selected.items():
        exe = binaries[key]
        if exe not in listings:
            listings[exe] = ignored(exe)
        names = [n for n in listings[exe] if key[1] == module or n.startswith(module + "::")]
        if not names:
            sys.exit(f"0개를 실행했어요(빈 초록): {pkg}/{module}")
        plan[f"{pkg}/{module}"] = [str(key[0]), exe, names]
    (out / "modules.json").write_text(json.dumps(plan))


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
        for line in sorted(sys.stdin, key=lambda s: -SECONDS.get("/".join(s.split()), 0)):
            print(line.strip())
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
