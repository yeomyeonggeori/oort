#!/usr/bin/env python3
"""Docs gate: the memory-summary-worker runbook must name the same objects the code does.

Moved out of the Rust test `run_stats_lockdown_and_runbook_query_stay_in_sync`
(momo-agent memory tests): a Rust test that reads
docs/runbooks/memory-summary-worker.md trips the pr-ci rust-lane filter guard,
so the operator-facing-name check lives in the docs gate instead.

The runbook's operator aggregation query must keep naming the run-stats table,
the usage ledger, the agent join column and both percentiles. The SQL-side
mem-lockdown names stay checked by the Rust test.

Usage: python3 scripts/check_memory_runbook_names.py [--self-test]
"""
from __future__ import annotations

import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
NEEDLES = (
    "public.mem_run_stats",
    "public.usage_ledger",
    "agent_member_id",
    "percentile_cont(0.50)",
    "percentile_cont(0.95)",
)


def missing(text: str) -> list[str]:
    return [n for n in NEEDLES if n not in text]


def main(argv: list[str]) -> int:
    if "--self-test" in argv:
        assert missing(" ".join(NEEDLES)) == []
        for n in NEEDLES:
            assert missing(" ".join(x for x in NEEDLES if x != n)) == [n]
        print("check_memory_runbook_names self-test ok")
        return 0
    path = REPO_ROOT / "docs/runbooks/memory-summary-worker.md"
    if not path.is_file():
        print(f"FAIL: docs/runbooks/memory-summary-worker.md is missing", file=sys.stderr)
        return 1
    gone = missing(path.read_text(encoding="utf-8"))
    for n in gone:
        print(f"FAIL: runbook must document the operator aggregation query with {n} (docs/runbooks/memory-summary-worker.md)", file=sys.stderr)
    if gone:
        return 1
    print(f"memory runbook names intact ({len(NEEDLES)} names in docs/runbooks/memory-summary-worker.md)")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
