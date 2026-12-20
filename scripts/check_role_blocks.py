#!/usr/bin/env python3
"""Parity checker for marked role-lockdown blocks across dev/runtime role SQL and migrations.

Compares:
  1. Marked blocks (`-- BEGIN <name> ...` .. `-- END <name>`) between
     `infra/rust/sql/bootstrap_roles.sql` and `infra/rust/sql/bootstrap_runtime_roles.sql`:
       - marker syntax (valid name, no nesting, no stray/mismatched/unclosed markers)
       - no duplicate block names within a file
       - anchor placement (after `ON ALL TABLES IN SCHEMA public` and `ALTER DEFAULT PRIVILEGES`)
       - identical block set (catches deletion on either side)
       - identical block order (catches order inversions)
       - byte-identical block markers and body
  2. Non-block gaps between identical block sequences:
       - known intentional dev-vs-runtime differences are documented explicitly
       - unmarked shared sections (e.g. between `vault-workspace-server-keys-lockdown`
         and `catalog-readonly-lockdown`, and the trailing `COMMIT;`) must stay identical
  3. Latest migration copy in `server/Migrations/*.sql`:
       - mirrors the existing Rust parity contract (`prod_role_conformance_pg.rs`),
         including `BOOTSTRAP_ONLY_SQL_BLOCKS` and the frozen `101_mem_lockdown_hardening.sql`
         function-preservation rule for `mem-lockdown`.

Usage:
  python3 scripts/check_role_blocks.py [--root DIR] [--dev PATH] [--runtime PATH]
                                       [--migrations-dir PATH | --no-migrations]
                                       [--explain-diffs] [--json]
"""

from __future__ import annotations

import argparse
import dataclasses
import json
import os
import re
import sys
from pathlib import Path

BLOCK_NAME_RE = re.compile(r"^[a-z0-9-]+$")
MIGRATION_NUM_RE = re.compile(r"^([0-9]+)_.*\.sql$")

# Historical blocks present in both bootstrap files without a migration copy
# (mirrors `BOOTSTRAP_ONLY_SQL_BLOCKS` in prod_role_conformance_pg.rs).
BOOTSTRAP_ONLY_SQL_BLOCKS: tuple[str, ...] = (
    "catalog-readonly-lockdown",
    "cloud-box-lockdown",
    "helper-read",
)

# Intentional differences outside marked blocks between dev and runtime role SQL.
KNOWN_OUTSIDE_DIFFERENCES: dict[str, dict[str, str]] = {
    "before_first": {
        "title": "Role creation, passwords, and default ALL TABLES grants (file header)",
        "dev": (
            "bootstrap_roles.sql uses fixed local test passwords (`momo_*_dev_pw`) and grants "
            "`ALL TABLES` / `ALL SEQUENCES` / `DEFAULT PRIVILEGES` to `momo_notifier` as well."
        ),
        "runtime": (
            "bootstrap_runtime_roles.sql reads passwords via psql `\\getenv` and excludes "
            "`momo_notifier` from `ALL TABLES` grants (supports pre- and post-migrate runs)."
        ),
    },
    "between:agent-picture-mark-lockdown..helper-read": {
        "title": "Dev join-boundary assertions vs runtime momo_notifier least-privilege grants",
        "dev": (
            "bootstrap_roles.sql reasserts `momo_join_private` schema/function lockdown "
            "and checks role attributes (`rolsuper`, `rolbypassrls`) plus join lookup privileges."
        ),
        "runtime": (
            "bootstrap_runtime_roles.sql applies table/column/sequence/function-scoped "
            "`GRANT`s for `momo_notifier` (guarded by `to_regclass`/`to_regprocedure`) and "
            "checks role attributes (`rolsuper`, `rolbypassrls`)."
        ),
    },
}

KNOWN_MIGRATION_EXCEPTIONS: tuple[dict[str, str], ...] = (
    {
        "kind": "bootstrap_only_blocks",
        "blocks": ", ".join(BOOTSTRAP_ONLY_SQL_BLOCKS),
        "reason": (
            "Historical role blocks maintained in both bootstrap SQL files without a "
            "corresponding `server/Migrations/*.sql` copy."
        ),
    },
    {
        "kind": "frozen_migration_101",
        "blocks": "mem-lockdown (101_mem_lockdown_hardening.sql)",
        "reason": (
            "Migration 101 is frozen while later migrations added worker-only `mem_*` "
            "functions to the bootstrap block; all `mem_*` signatures from 101 must remain "
            "present in the bootstrap block unless a newer migration re-issues `mem-lockdown`."
        ),
    },
)


@dataclasses.dataclass(frozen=True)
class MarkedBlock:
    name: str
    start_line: int
    end_line: int
    start_offset: int
    end_offset: int
    text: str


def extract_marked_blocks(text: str, label: str) -> tuple[list[MarkedBlock], list[str]]:
    """Parse `-- BEGIN <name> ...` / `-- END <name>` blocks in file order."""
    blocks: list[MarkedBlock] = []
    errors: list[str] = []
    seen: dict[str, int] = {}
    current: tuple[str, int, int, list[str]] | None = None
    offset = 0

    for line_no, raw_line in enumerate(text.splitlines(keepends=True), start=1):
        line = raw_line.rstrip("\r\n")
        if line.startswith("-- BEGIN "):
            rest = line[len("-- BEGIN ") :]
            parts = rest.split()
            name = parts[0] if parts else ""
            if not name or not BLOCK_NAME_RE.match(name):
                errors.append(
                    f"[INVALID_BEGIN] {label}:{line_no}: invalid BEGIN marker {line!r}"
                )
            elif current is not None:
                errors.append(
                    f"[NESTED_BEGIN] {label}:{line_no}: nested BEGIN {name} inside unclosed {current[0]}"
                )
            else:
                current = (name, line_no, offset, [line])
        elif line.startswith("-- END "):
            name = line[len("-- END ") :].strip()
            if current is None:
                errors.append(
                    f"[STRAY_END] {label}:{line_no}: stray END {name} with no matching BEGIN"
                )
            else:
                open_name, start_line, start_offset, lines = current
                if open_name != name:
                    errors.append(
                        f"[MISMATCHED_END] {label}:{line_no}: END {name} does not match open BEGIN {open_name}"
                    )
                    # Keep the block open only if END was a typo; close to avoid cascade noise.
                    current = None
                else:
                    lines.append(line)
                    body = "\n".join(lines)
                    end_offset = offset + len(raw_line)
                    if open_name in seen:
                        errors.append(
                            f"[DUPLICATE_BLOCK] {label}:{line_no}: duplicate block {open_name} "
                            f"(first opened at line {seen[open_name]})"
                        )
                    else:
                        seen[open_name] = start_line
                        blocks.append(
                            MarkedBlock(
                                name=open_name,
                                start_line=start_line,
                                end_line=line_no,
                                start_offset=start_offset,
                                end_offset=end_offset,
                                text=body,
                            )
                        )
                    current = None
        elif current is not None:
            current[3].append(line)

        offset += len(raw_line)

    if current is not None:
        errors.append(
            f"[UNCLOSED_BEGIN] {label}:{current[1]}: unclosed BEGIN {current[0]}"
        )

    return blocks, errors


def rfind_sql_phrase(text: str, normalized_upper_phrase: str) -> int | None:
    """Find byte/char offset of the last ASCII-case-insensitive whitespace-normalized SQL phrase."""
    norm_chars: list[str] = []
    orig_offsets: list[int] = []
    prev_ws = False
    for idx, ch in enumerate(text):
        if ch.isascii() and ch.isspace():
            if not prev_ws:
                norm_chars.append(" ")
                orig_offsets.append(idx)
                prev_ws = True
        else:
            up = ch.upper() if ch.isascii() else ch
            for sub in up:
                norm_chars.append(sub)
                orig_offsets.append(idx)
            prev_ws = False
    norm = "".join(norm_chars)
    pos = norm.rfind(normalized_upper_phrase)
    if pos == -1:
        return None
    return orig_offsets[pos]


def first_diff_summary(a: str, b: str) -> str:
    a_lines = a.splitlines()
    b_lines = b.splitlines()
    for idx, (la, lb) in enumerate(zip(a_lines, b_lines), start=1):
        if la != lb:
            return f"line {idx} ({la[:80]!r} vs {lb[:80]!r})"
    if len(a_lines) != len(b_lines):
        return f"line count ({len(a_lines)} vs {len(b_lines)})"
    return "whitespace/line-ending difference"


def extract_outside_gaps(text: str, blocks: list[MarkedBlock]) -> list[tuple[str, str]]:
    """Return `(slot_id, content)` for all regions outside marked blocks."""
    if not blocks:
        return [("whole_file", text)]
    gaps: list[tuple[str, str]] = []
    gaps.append(("before_first", text[: blocks[0].start_offset]))
    for prev_b, next_b in zip(blocks, blocks[1:]):
        slot = f"between:{prev_b.name}..{next_b.name}"
        gaps.append((slot, text[prev_b.end_offset : next_b.start_offset]))
    gaps.append(("after_last", text[blocks[-1].end_offset :]))
    return gaps


def check_anchors(label: str, text: str, blocks: list[MarkedBlock]) -> list[str]:
    errors: list[str] = []
    last_all_tables = rfind_sql_phrase(text, "ON ALL TABLES IN SCHEMA PUBLIC")
    last_default_priv = rfind_sql_phrase(text, "ALTER DEFAULT PRIVILEGES")

    if last_all_tables is None:
        errors.append(
            f"[ANCHOR_MISSING] {label}: missing `ON ALL TABLES IN SCHEMA public` anchor"
        )
    if last_default_priv is None:
        errors.append(
            f"[ANCHOR_MISSING] {label}: missing `ALTER DEFAULT PRIVILEGES` anchor"
        )

    for blk in blocks:
        if last_all_tables is not None and blk.start_offset <= last_all_tables:
            errors.append(
                f"[BLOCK_BEFORE_ANCHOR] {label}:{blk.start_line}: {blk.name} appears before "
                "`ON ALL TABLES IN SCHEMA public`"
            )
        if last_default_priv is not None and blk.start_offset <= last_default_priv:
            errors.append(
                f"[BLOCK_BEFORE_ANCHOR] {label}:{blk.start_line}: {blk.name} appears before "
                "`ALTER DEFAULT PRIVILEGES`"
            )
    return errors


def check_migrations(
    migrations_dir: Path,
    dev_map: dict[str, MarkedBlock],
    rt_map: dict[str, MarkedBlock],
) -> tuple[int, list[str]]:
    errors: list[str] = []
    if not migrations_dir.is_dir():
        return 0, [f"[MIGRATIONS_DIR_MISSING] migrations directory not found: {migrations_dir}"]

    mig_files: list[tuple[int, str, Path]] = []
    for entry in sorted(migrations_dir.iterdir()):
        if not entry.is_file() or not entry.name.endswith(".sql"):
            continue
        m = MIGRATION_NUM_RE.match(entry.name)
        if not m:
            errors.append(
                f"[MIGRATION_FILENAME] {entry.name}: migration filename missing numeric prefix"
            )
            continue
        mig_files.append((int(m.group(1)), entry.name, entry))

    mig_files.sort(key=lambda item: (item[0], item[1]))
    latest_mig: dict[str, tuple[int, str, MarkedBlock]] = {}

    for num, name, path in mig_files:
        sql = path.read_text(encoding="utf-8")
        blocks, parse_errs = extract_marked_blocks(sql, name)
        errors.extend(parse_errs)
        for blk in blocks:
            latest_mig[blk.name] = (num, name, blk)

    for name, (_, mig_file, mig_blk) in sorted(latest_mig.items()):
        dev_blk = dev_map.get(name)
        if dev_blk is None:
            errors.append(
                f"[ORPHAN_IN_MIGRATIONS] {name}: present in migration {mig_file} "
                "but missing from bootstrap_roles.sql"
            )
            continue
        if name not in rt_map:
            continue

        if name == "mem-lockdown" and mig_file == "101_mem_lockdown_hardening.sql":
            for raw in mig_blk.text.splitlines():
                trimmed = raw.strip()
                if trimmed.startswith("'mem_") and "(" in trimmed:
                    sig = trimmed.rstrip(",")
                    if sig not in dev_blk.text:
                        errors.append(
                            f"[MIGRATION_DROPPED_FN] mem-lockdown: bootstrap block dropped "
                            f"migration-101 function {sig}"
                        )
            continue

        if mig_blk.text != dev_blk.text:
            errors.append(
                f"[MIGRATION_BODY_MISMATCH] {name}: latest migration {mig_file} differs from "
                f"bootstrap role files at {first_diff_summary(mig_blk.text, dev_blk.text)}"
            )

    bootstrap_only_set = set(BOOTSTRAP_ONLY_SQL_BLOCKS)
    for name in dev_map:
        if name not in latest_mig and name not in bootstrap_only_set:
            errors.append(
                f"[MISSING_IN_MIGRATIONS] {name}: present in bootstrap role files "
                "but missing from server/Migrations/*.sql"
            )

    for allow_only in BOOTSTRAP_ONLY_SQL_BLOCKS:
        if allow_only not in dev_map:
            errors.append(
                f"[STALE_BOOTSTRAP_ONLY] {allow_only}: stale BOOTSTRAP_ONLY_SQL_BLOCKS entry "
                "(block vanished from bootstrap files)"
            )
        elif allow_only in latest_mig:
            mig_file = latest_mig[allow_only][1]
            errors.append(
                f"[STALE_BOOTSTRAP_ONLY] {allow_only}: stale BOOTSTRAP_ONLY_SQL_BLOCKS entry "
                f"(now exists in {mig_file})"
            )

    return len(latest_mig), errors


def run_check(
    dev_path: Path,
    runtime_path: Path,
    migrations_dir: Path | None,
) -> tuple[dict[str, object], list[str]]:
    if not dev_path.is_file():
        return {}, [f"[FILE_MISSING] dev role SQL not found: {dev_path}"]
    if not runtime_path.is_file():
        return {}, [f"[FILE_MISSING] runtime role SQL not found: {runtime_path}"]

    return check_text(
        dev_path.read_text(encoding="utf-8"),
        runtime_path.read_text(encoding="utf-8"),
        migrations_dir,
    )


def check_text(
    dev_text: str, rt_text: str, migrations_dir: Path | None
) -> tuple[dict[str, object], list[str]]:
    """Check both candidates before the assembler writes either file."""
    errors: list[str] = []
    dev_blocks, dev_parse_errs = extract_marked_blocks(dev_text, "bootstrap_roles.sql")
    rt_blocks, rt_parse_errs = extract_marked_blocks(rt_text, "bootstrap_runtime_roles.sql")
    errors.extend(dev_parse_errs)
    errors.extend(rt_parse_errs)

    errors.extend(check_anchors("bootstrap_roles.sql", dev_text, dev_blocks))
    errors.extend(check_anchors("bootstrap_runtime_roles.sql", rt_text, rt_blocks))

    dev_map = {b.name: b for b in dev_blocks}
    rt_map = {b.name: b for b in rt_blocks}

    # Missing on either side.
    for blk in dev_blocks:
        if blk.name not in rt_map:
            errors.append(
                f"[MISSING_IN_RUNTIME] {blk.name}: present in bootstrap_roles.sql (line {blk.start_line}) "
                "but missing from bootstrap_runtime_roles.sql"
            )
    for blk in rt_blocks:
        if blk.name not in dev_map:
            errors.append(
                f"[MISSING_IN_DEV] {blk.name}: present in bootstrap_runtime_roles.sql (line {blk.start_line}) "
                "but missing from bootstrap_roles.sql"
            )

    # Order comparison over common blocks (catches inversions even if another block is missing).
    dev_common_order = [b.name for b in dev_blocks if b.name in rt_map]
    rt_common_order = [b.name for b in rt_blocks if b.name in dev_map]
    if dev_common_order != rt_common_order:
        for idx, (d_name, r_name) in enumerate(zip(dev_common_order, rt_common_order)):
            if d_name != r_name:
                rt_pos = rt_common_order.index(d_name)
                dev_pos = dev_common_order.index(r_name)
                errors.append(
                    f"[ORDER_MISMATCH] common block order diverged at index {idx}: "
                    f"bootstrap_roles.sql has {d_name} (runtime index {rt_pos}), "
                    f"bootstrap_runtime_roles.sql has {r_name} (dev index {dev_pos})"
                )
                break

    # Marker + body parity for every common block.
    for name in dev_common_order:
        d_blk = dev_map[name]
        r_blk = rt_map[name]
        if d_blk.text != r_blk.text:
            errors.append(
                f"[BODY_MISMATCH] {name}: bootstrap_roles.sql (line {d_blk.start_line}) and "
                f"bootstrap_runtime_roles.sql (line {r_blk.start_line}) differ at "
                f"{first_diff_summary(d_blk.text, r_blk.text)}"
            )

    # Outside-block gap comparison (when block sequence is identical and parse succeeded).
    outside_differences: list[dict[str, object]] = []
    shared_outside_slots: list[str] = []
    if not dev_parse_errs and not rt_parse_errs and [b.name for b in dev_blocks] == [
        b.name for b in rt_blocks
    ]:
        dev_gaps = extract_outside_gaps(dev_text, dev_blocks)
        rt_gaps = extract_outside_gaps(rt_text, rt_blocks)
        for (slot, d_gap), (_, r_gap) in zip(dev_gaps, rt_gaps):
            if d_gap == r_gap:
                if d_gap.strip():
                    shared_outside_slots.append(slot)
                continue
            if slot in KNOWN_OUTSIDE_DIFFERENCES:
                info = KNOWN_OUTSIDE_DIFFERENCES[slot]
                outside_differences.append(
                    {
                        "slot": slot,
                        "title": info["title"],
                        "dev_lines": len(d_gap.splitlines()),
                        "runtime_lines": len(r_gap.splitlines()),
                        "dev": info["dev"],
                        "runtime": info["runtime"],
                    }
                )
            else:
                errors.append(
                    f"[OUTSIDE_DIFF_UNEXPECTED] {slot}: unmarked SQL outside BEGIN/END blocks "
                    f"differs between bootstrap_roles.sql and bootstrap_runtime_roles.sql at "
                    f"{first_diff_summary(d_gap, r_gap)}"
                )

    migration_block_count = 0
    if migrations_dir is not None:
        migration_block_count, mig_errs = check_migrations(migrations_dir, dev_map, rt_map)
        errors.extend(mig_errs)

    summary: dict[str, object] = {
        "dev_block_count": len(dev_blocks),
        "runtime_block_count": len(rt_blocks),
        "common_block_count": len(dev_common_order),
        "migration_block_count": migration_block_count,
        "shared_outside_slots": shared_outside_slots,
        "known_outside_differences": outside_differences,
        "known_migration_exceptions": list(KNOWN_MIGRATION_EXCEPTIONS)
        if migrations_dir is not None
        else [],
    }
    return summary, errors


def parse_args(argv: list[str]) -> argparse.Namespace:
    default_root = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
    ap = argparse.ArgumentParser(
        description="Verify role lockdown block parity across dev/runtime bootstrap SQL and migrations."
    )
    ap.add_argument("--root", default=default_root, help="Repository root directory")
    ap.add_argument("--dev", default=None, help="Path to bootstrap_roles.sql")
    ap.add_argument("--runtime", default=None, help="Path to bootstrap_runtime_roles.sql")
    mig_group = ap.add_mutually_exclusive_group()
    mig_group.add_argument(
        "--migrations-dir", default=None, help="Path to server/Migrations directory"
    )
    mig_group.add_argument(
        "--no-migrations",
        action="store_true",
        help="Skip server/Migrations comparison (compare bootstrap files only)",
    )
    ap.add_argument(
        "--explain-diffs",
        action="store_true",
        help="Print the documented list of intentional dev/runtime and migration differences",
    )
    ap.add_argument(
        "--json",
        action="store_true",
        help="Output summary and errors as JSON",
    )
    return ap.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(sys.argv[1:] if argv is None else argv)
    root = Path(args.root).resolve()
    dev_path = Path(args.dev) if args.dev else root / "infra/rust/sql/bootstrap_roles.sql"
    rt_path = (
        Path(args.runtime)
        if args.runtime
        else root / "infra/rust/sql/bootstrap_runtime_roles.sql"
    )
    migrations_dir: Path | None
    if args.no_migrations:
        migrations_dir = None
    elif args.migrations_dir:
        migrations_dir = Path(args.migrations_dir)
    else:
        migrations_dir = root / "server/Migrations"

    summary, errors = run_check(dev_path, rt_path, migrations_dir)

    if args.json:
        print(json.dumps({"ok": not errors, "summary": summary, "errors": errors}, indent=2, ensure_ascii=False))
        return 0 if not errors else 1

    if errors:
        print(
            f"[check-role-blocks] FAIL ({len(errors)} error(s)):",
            file=sys.stderr,
        )
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        return 1

    print(
        "[check-role-blocks] PASS: "
        f"{summary['common_block_count']} marked blocks identical in order and content "
        f"(migrations checked: {summary['migration_block_count']}, "
        f"shared unmarked gaps: {len(summary['shared_outside_slots'])}, "
        f"documented differences: {len(summary['known_outside_differences'])})"
    )

    if args.explain_diffs:
        print("\nDocumented dev-vs-runtime differences (outside marked blocks):")
        for idx, diff in enumerate(summary["known_outside_differences"], start=1):
            print(
                f"  {idx}. [{diff['slot']}] {diff['title']} "
                f"(dev {diff['dev_lines']} lines vs runtime {diff['runtime_lines']} lines)"
            )
            print(f"     - dev: {diff['dev']}")
            print(f"     - runtime: {diff['runtime']}")
        if summary["shared_outside_slots"]:
            print("\nShared unmarked regions enforced as identical:")
            for slot in summary["shared_outside_slots"]:
                print(f"  - {slot}")
        if summary["known_migration_exceptions"]:
            print("\nDocumented migration-parity exceptions:")
            for idx, exc in enumerate(summary["known_migration_exceptions"], start=1):
                print(f"  {idx}. [{exc['kind']}] {exc['blocks']}")
                print(f"     - reason: {exc['reason']}")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
