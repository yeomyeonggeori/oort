#!/usr/bin/env python3
"""Offline round-trip and rejection tests for docs/api/openapi.yaml."""

import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import yaml

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from openapi_parts import LOADER, SPEC, assemble, split_spec, violations
from openapi_shape_check import spec_operations


EXAMPLE = """openapi: 3.0.3
# 한글
paths:
  # shared path
  /items/{id}:
    parameters: []
    post: {operationId: writeItem}
    get:
      operationId: readItem
      description: |
        /not-a-path:
        # literal
  # sibling path
  /other:
    get: {operationId: readOther}
components:
  schemas:
    Item:
      oneOf:
        - {$ref: '#/components/schemas/a~1b~0c'}
    'a/b~c': {type: string}""".encode()


class OpenAPIParts(unittest.TestCase):
    def round_trip(self, source):
        order, parts = split_spec(source)
        # Storage iteration order must have no bearing on publication order.
        rebuilt = assemble(order, dict(reversed(parts.items())))
        self.assertTrue(source == rebuilt, "assembly changed the original bytes")
        before = yaml.load(source, Loader=LOADER)
        after = yaml.load(rebuilt, Loader=LOADER)
        self.assertEqual(before, after)
        self.assertEqual(spec_operations(before), spec_operations(after))
        self.assertEqual(
            {name[1] for name in parts if len(name) == 2 and name[0] == "paths"},
            set(before["paths"]),
        )
        self.assertEqual(
            {name[1:] for name in parts if len(name) == 3},
            {(group, key) for group, items in before["components"].items() for key in items},
        )
        return rebuilt, parts

    def test_current_spec(self):
        source = SPEC.read_bytes()
        problems = violations(source)
        rebuilt, parts = self.round_trip(source)
        self.assertEqual(violations(rebuilt), problems)
        print(f"round trip: {len(parts)} parts, {len(rebuilt)} bytes")
        self.assertEqual(problems, [])

    def test_huddle_parts_own_complete_paths_and_dedicated_schemas(self):
        spec = yaml.load(SPEC.read_bytes(), Loader=LOADER)
        parts = SPEC.with_suffix(".parts")
        paths = (parts / "paths/0040-huddles.yaml.part").read_bytes()
        schemas = (parts / "components/schemas/0040-huddles.yaml.part").read_bytes()
        self.assertEqual(
            yaml.load(paths, Loader=LOADER),
            {k: v for k, v in spec["paths"].items() if "huddles" in k.split("/")},
        )
        self.assertEqual(
            yaml.load(schemas, Loader=LOADER),
            {k: v for k, v in spec["components"]["schemas"].items()
             if "Huddle" in k and k != "ChannelActiveHuddle"},
        )

    def test_crlf_no_final_newline_and_path_ownership(self):
        rebuilt, parts = self.round_trip(EXAMPLE.replace(b"\n", b"\r\n"))
        self.assertEqual(violations(rebuilt), [])
        path = parts["paths", "/items/{id}"]
        self.assertTrue(path.startswith(b"  # shared path\r\n"))
        self.assertIn(b"    parameters: []", path)
        self.assertIn(b"    post: {operationId: writeItem}\r\n", path)
        self.assertTrue(path.endswith(b"        # literal\r\n"))
        self.assertNotIn(b"/other:", path)
        self.assertTrue(parts["paths", "/other"].startswith(b"  # sibling path\r\n"))
        self.assertEqual(parts["components", "schemas", "a/b~c"], b"    'a/b~c': {type: string}")

    def test_missing_unreferenced_part(self):
        order, parts = split_spec(EXAMPLE)
        del parts["paths", "/other"]
        with self.assertRaisesRegex(ValueError, "missing parts.*other"):
            assemble(order, parts)
        parts["paths", "/other"] = b""
        with self.assertRaisesRegex(ValueError, "missing parts.*other"):
            assemble(order, parts)

    def test_repeated_or_unexpected_part(self):
        order, parts = split_spec(EXAMPLE)
        with self.assertRaisesRegex(ValueError, "repeated"):
            assemble((*order, order[-1]), parts)
        parts["paths", "/extra"] = b"  /extra: {}\n"
        with self.assertRaisesRegex(ValueError, "unexpected"):
            assemble(order, parts)

    def test_duplicate_nested_key_before_overwrite(self):
        broken = EXAMPLE.replace(b"type: string", b"type: string, 'type': integer")
        self.assertIn("duplicate key type", self.only_error(broken))

    def test_duplicate_operation_id_across_paths(self):
        broken = EXAMPLE.replace(b"readOther", b"readItem")
        self.assertIn("duplicate operationId readItem", self.only_error(broken))

    def test_same_route_with_different_parameter_names(self):
        broken = EXAMPLE.replace(b"/other:", b"/items/{otherId}:")
        self.assertIn("duplicate operation GET /items/{}", self.only_error(broken))

    def test_repeated_method_before_overwrite(self):
        broken = EXAMPLE.replace(b"post:", b"get:")
        problems = violations(broken)
        self.assertEqual(len(problems), 2)
        self.assertEqual(problems[0].reason, "duplicate key get")
        self.assertEqual(problems[1].reason, "duplicate operation GET /items/{}")

    def test_repeated_path_before_split(self):
        broken = EXAMPLE.replace(b"/other:", b"/items/{id}:")
        self.assertEqual(
            [problem.reason for problem in violations(broken)],
            ["duplicate key /items/{id}", "duplicate operation GET /items/{}"],
        )
        with self.assertRaisesRegex(ValueError, "duplicate part"):
            split_spec(broken)

    def test_dangling_ref_in_sequence(self):
        broken = EXAMPLE.replace(b"a~1b~0c", b"Missing")
        self.assertIn("unresolved $ref #/components/schemas/Missing", self.only_error(broken))

    def only_error(self, source):
        problems = violations(source)
        self.assertEqual(len(problems), 1, problems)
        return problems[0].reason


class OpenAPIPublication(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.sandbox = Path(tmp.name)
        self.output = self.sandbox / "docs/api/openapi.yaml"
        self.parts = self.output.with_suffix(".parts")
        shutil.copytree(SPEC.with_suffix(".parts"), self.parts)
        scripts = Path(__file__).resolve().parents[1]
        target = self.sandbox / "scripts"
        target.mkdir()
        shutil.copy(scripts / "openapi_parts.py", target)
        shutil.copy(scripts / "openapi_shape_check.py", target)

    def cli(self, mode, error=None):
        result = subprocess.run(
            [sys.executable, "scripts/openapi_parts.py", mode],
            cwd=self.sandbox, capture_output=True, text=True,
        )
        self.assertEqual(result.returncode, 0 if error is None else 1, result.stderr)
        if error:
            self.assertIn(error, result.stderr)

    def test_missing_pyyaml_reports_install_command(self):
        # Ignore PYTHONPATH and site-packages to simulate a clean interpreter.
        result = subprocess.run(
            [sys.executable, "-E", "-S", "scripts/openapi_parts.py", "--check"],
            cwd=self.sandbox, capture_output=True, text=True,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(len(result.stderr.splitlines()), 1, result.stderr)
        self.assertIn("python3 -m pip install PyYAML", result.stderr)

    def test_rebuild_and_reject_output_only_change(self):
        self.cli("--check", "missing or stale")
        self.assertFalse(self.output.exists())
        self.cli("--write")
        self.assertTrue(self.output.read_bytes() == SPEC.read_bytes())
        self.cli("--check")
        edited = SPEC.read_bytes() + b"\n"
        self.output.write_bytes(edited)
        self.cli("--check", "missing or stale")
        self.assertTrue(self.output.read_bytes() == edited)

    def test_merge_independent_huddle_and_device_key_edits(self):
        # Each side starts from the same source tree. Only merge the changed
        # parts, leaving a stale single-side bundle for the generator to replace.
        base = SPEC.read_bytes()
        huddle = self.parts / "components/schemas/0040-huddles.yaml.part"
        device = self.parts / "paths/0090-after.yaml.part"
        left = (b"    HuddleParticipant:\n", b"    HuddleParticipant:\n      title: Left edit\n")
        right = (b"summary: Register this device", b"summary: Right edit. Register this device")
        for part, edit in ((huddle, left), (device, right)):
            data = part.read_bytes()
            self.assertEqual(data.count(edit[0]), 1)
            part.write_bytes(data.replace(*edit))
        self.output.write_bytes(base.replace(*left))
        self.cli("--check", "missing or stale")
        self.cli("--write")
        self.assertTrue(self.output.read_bytes() == base.replace(*left).replace(*right))
        self.cli("--check")

    def test_reject_broken_cross_part_ref_even_when_output_matches(self):
        path = self.parts / "paths/0040-huddles.yaml.part"
        edit = (b"#/components/schemas/JoinHuddleResponse", b"#/components/schemas/Missing")
        original = SPEC.read_bytes()
        bad = path.read_bytes().replace(*edit)
        self.assertNotEqual(path.read_bytes(), bad)
        path.write_bytes(bad)
        self.output.write_bytes(original.replace(*edit))
        self.cli("--check", "unresolved $ref")
        self.output.write_bytes(original)
        self.cli("--write", "unresolved $ref")
        self.assertTrue(self.output.read_bytes() == original)

    def test_required_and_unexpected_files(self):
        path = self.parts / "paths/0040-huddles.yaml.part"
        moved = path.with_name("extra.yaml.part")
        path.rename(moved)
        self.cli("--write", "unexpected part")
        moved.unlink()
        self.cli("--write", "missing parts")
        path.write_bytes(b"\n")
        self.cli("--write", "nonempty part")
        self.assertFalse(self.output.exists())


if __name__ == "__main__":
    unittest.main()
