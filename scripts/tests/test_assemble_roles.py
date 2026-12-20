#!/usr/bin/env python3
"""Offline CLI tests. All writes go to a disposable copy of the assembly inputs."""

import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
OUTPUTS = (
    ROOT / "infra/rust/sql/bootstrap_roles.sql",
    ROOT / "infra/rust/sql/bootstrap_runtime_roles.sql",
)
SLOT = b"-- INSERT shared role blocks here\n"


class AssembleRoles(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        sandbox = Path(tmp.name)
        self.roles = sandbox / "infra/rust/sql/roles"
        self.sql = self.roles.parent
        self.block = self.roles / "blocks/0265-live-activity.sql"
        shutil.copytree(ROOT / "infra/rust/sql/roles", self.roles)
        self.script = sandbox / "scripts/assemble_roles.py"
        self.script.parent.mkdir()
        shutil.copyfile(ROOT / "scripts/assemble_roles.py", self.script)
        shutil.copy(ROOT / "scripts/check_role_blocks.py", self.script.parent)
        migrations = sandbox / "server/Migrations"
        migrations.parent.mkdir()
        migrations.symlink_to(ROOT / "server/Migrations", target_is_directory=True)

    def cli(self, *args, error=None):
        result = subprocess.run(
            [sys.executable, str(self.script), *args], capture_output=True, text=True
        )
        self.assertEqual(result.returncode, 0 if error is None else 1, result.stderr)
        if error is not None:
            self.assertIn(error, result.stderr)

    def test_build_from_scratch_and_repeat(self):
        self.cli("--check", error="missing or stale")
        for output in OUTPUTS:
            self.assertFalse((self.sql / output.name).exists())
        for _ in range(2):
            self.cli()
            self.cli("--check")
            for output in OUTPUTS:
                data = (self.sql / output.name).read_bytes()
                self.assertEqual(data, output.read_bytes())
                self.assertEqual(data.count(self.block.read_bytes()), 1)

    def test_check_rejects_each_hand_edit_without_repairing_it(self):
        self.cli()
        block = self.block.read_bytes()
        for output in OUTPUTS:
            path = self.sql / output.name
            original = path.read_bytes()
            for edited in (
                original.replace(block, block.replace(b"FROM PUBLIC", b"FROM momo_app")),
                original.replace(b"\n", b"\r\n", 1),
                original + b"\n",
            ):
                with self.subTest(output=output.name):
                    path.write_bytes(edited)
                    self.cli("--check", error=output.name)
                    self.assertEqual(path.read_bytes(), edited)
                    self.cli()
                    self.assertEqual(path.read_bytes(), original)

    def test_matching_hand_edits_outside_the_block_also_fail(self):
        self.cli()
        for output in OUTPUTS:
            path = self.sql / output.name
            path.write_bytes(path.read_bytes().replace(b"COMMIT;", b"ROLLBACK;"))
        self.cli("--check", error="bootstrap_roles.sql, bootstrap_runtime_roles.sql")

    def test_invalid_slot_never_writes_either_output(self):
        path = self.roles / "runtime/bootstrap.sql.in"
        data = path.read_bytes()
        for edited in (data.replace(SLOT, b""), data + SLOT, SLOT + data.replace(SLOT, b"")):
            path.write_bytes(edited)
            self.cli(error="shared slot")
            for output in OUTPUTS:
                self.assertFalse((self.sql / output.name).exists())

    def test_shared_change_must_match_migration_even_when_both_outputs_agree(self):
        data = self.block.read_bytes()
        self.block.write_bytes(data.replace(b"'momo_app'", b"'momo_relay'"))
        self.cli(error="MIGRATION_BODY_MISMATCH")
        self.block.write_bytes(data + b"SELECT 1;\n")
        self.cli(error="one complete lockdown block")

    def test_unregistered_file_is_not_silently_ignored(self):
        (self.block.parent / "unexpected.sql").write_bytes(self.block.read_bytes())
        self.cli(error="expected only")


if __name__ == "__main__":
    unittest.main()
