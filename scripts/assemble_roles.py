#!/usr/bin/env python3
"""Rebuild the two standalone bootstrap SQL files from infra/rust/sql/roles.

Edit the dev/runtime templates or the shared block, then run
    python3 scripts/assemble_roles.py
    python3 scripts/assemble_roles.py --check
Migrations are read-only parity evidence, never assembly inputs.
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

sys.dont_write_bytecode = True
from check_role_blocks import check_text

ROOT = Path(__file__).resolve().parents[1]
SLOT = b"-- INSERT shared role blocks here\n"


def render(template: Path, block: bytes) -> bytes:
    source = template.read_bytes()
    before, marker, after = source.partition(SLOT)
    # The pilot has one shared slot, after blanket grants and between these
    # two existing lockdowns. Moving both markers together must also fail.
    if (
        not marker
        or SLOT in after
        or not before.endswith(b"-- END mention-renotify-lockdown\n\n")
        or not after.startswith(b"\n-- BEGIN dev-credential-call-lockdown ")
    ):
        raise ValueError(f"{template}: missing, repeated or misplaced shared slot")
    return before + block + after


def assemble(root: Path) -> dict[Path, bytes]:
    roles = root / "infra/rust/sql/roles"
    source = roles / "blocks/0265-live-activity.sql"
    # Do not silently deploy a new block in filesystem order. Review the
    # insertion order and its dependencies when extending this list.
    if list(source.parent.glob("*.sql")) != [source]:
        raise ValueError(f"expected only {source}")
    block = source.read_bytes()
    if not (
        block.startswith(b"-- BEGIN live-activity-registration-lockdown ")
        and block.endswith(b"-- END live-activity-registration-lockdown\n")
    ):
        raise ValueError(f"{source}: expected one complete lockdown block")

    dev = render(roles / "dev/bootstrap.sql.in", block)
    runtime = render(roles / "runtime/bootstrap.sql.in", block)
    _, errors = check_text(dev.decode(), runtime.decode(), root / "server/Migrations")
    if errors:
        raise ValueError("\n".join(errors))
    return {
        root / "infra/rust/sql/bootstrap_roles.sql": dev,
        root / "infra/rust/sql/bootstrap_runtime_roles.sql": runtime,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="report stale outputs without writing")
    args = parser.parse_args()
    try:
        outputs = assemble(ROOT)
        stale = [p for p, data in outputs.items() if not p.is_file() or p.read_bytes() != data]
        if args.check and stale:
            names = ", ".join(p.name for p in stale)
            raise ValueError(f"{names}: missing or stale. Run python3 scripts/assemble_roles.py")
        for path in stale:
            path.write_bytes(outputs[path])
            print(f"Updated {path.relative_to(ROOT)}")
    except (OSError, ValueError) as error:
        print(f"[assemble-roles] FAIL: {error}", file=sys.stderr)
        return 1
    print("[assemble-roles] PASS: both bootstrap files match their sources")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
