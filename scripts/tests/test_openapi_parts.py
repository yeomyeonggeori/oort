#!/usr/bin/env python3
"""Offline round-trip and rejection tests for docs/api/openapi.yaml."""

import sys
import unittest
from pathlib import Path

import yaml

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
        # These are existing failures of the separate strict check. Never
        # require them to stay broken or silently accept a further occurrence.
        existing = {
            ("paths", "/v1/workspaces/{workspaceId}/device-keys", "post", "responses", "404"):
                "duplicate key content",
            ("paths", "/v1/workspaces/{workspaceId}/channels/{channelId}/archive",
             "post", "responses", "400"): "unresolved $ref #/components/responses/BadRequest",
        }
        for problem in problems:
            print(f"strict check failed: {problem}")
            self.assertEqual(existing.pop(problem.path, None), problem.reason, str(problem))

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


if __name__ == "__main__":
    unittest.main()
