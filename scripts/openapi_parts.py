#!/usr/bin/env python3
"""Read-only OpenAPI split experiment. Run with Python 3 and PyYAML."""

from pathlib import Path
from typing import NamedTuple, Optional
from urllib.parse import unquote

import yaml

from openapi_shape_check import HTTP_METHODS, positional_path


SPEC = Path(__file__).resolve().parents[1] / "docs/api/openapi.yaml"
LOADER = getattr(yaml, "CSafeLoader", yaml.SafeLoader)


class Problem(NamedTuple):
    path: tuple
    reason: str
    line: int
    first: Optional[int] = None

    def __str__(self):
        first = f" (first line {self.first})" if self.first else ""
        return f"line {self.line}: {self.reason}{first} at {' > '.join(self.path)}"


def _boundaries(root):
    """Keep each path (including shared parameters) and each component intact."""
    for key, section in root.value:
        if key.value not in ("paths", "components"):
            continue
        yield (key.value,), key.start_mark
        if section.flow_style:
            continue
        for name, item in section.value:
            prefix = (key.value, name.value)
            yield prefix, name.start_mark
            if key.value == "components" and not item.flow_style:
                for member, _ in item.value:
                    yield (*prefix, member.value), member.start_mark


def split_spec(source):
    """Return an independent order and named slices of the original bytes."""
    lines = source.splitlines(keepends=True)
    starts = {("header",): 0}
    for name, mark in _boundaries(yaml.compose(source, Loader=LOADER)):
        if name in starts:
            raise ValueError(f"duplicate part: {name}")
        # Only take same-indent comments. A deeper '#' can be block scalar text.
        line = mark.line
        while line and lines[line - 1].startswith(b" " * mark.column + b"#"):
            line -= 1
        starts[name] = line

    order = tuple(starts)
    ends = list(starts.values())[1:] + [len(lines)]
    parts = {name: b"".join(lines[starts[name]:end]) for name, end in zip(order, ends)}
    return order, parts


def assemble(order, parts):
    missing = [name for name in order if not parts.get(name)]
    if missing:
        raise ValueError(f"missing parts: {missing}")
    if len(set(order)) != len(order) or set(parts).difference(order):
        raise ValueError("repeated or unexpected parts")
    return b"".join(parts[name] for name in order)


def violations(source):
    """Inspect YAML pairs before a mapping constructor can hide a duplicate."""
    errors = []
    operations = {}
    ids = {}
    targets = set()
    refs = []

    def record(seen, kind, value, path, line):
        if value in seen:
            errors.append(Problem(path, f"duplicate {kind} {value}", line, seen[value]))
        else:
            seen[value] = line

    def visit(node, path):
        targets.add(path)
        if isinstance(node, yaml.SequenceNode):
            for index, child in enumerate(node.value):
                visit(child, (*path, str(index)))
        elif isinstance(node, yaml.MappingNode):
            keys = {}
            for key, child in node.value:
                name = key.value
                line = key.start_mark.line + 1
                record(keys, "key", name, path, line)
                if len(path) == 2 and path[0] == "paths" and name in HTTP_METHODS:
                    pair = f"{name.upper()} {positional_path(path[1])}"
                    record(operations, "operation", pair, path, line)
                if (
                    len(path) == 3 and path[0] == "paths"
                    and path[2] in HTTP_METHODS and name == "operationId"
                ):
                    record(ids, "operationId", child.value, path, line)
                if name == "$ref":
                    refs.append((child.value, path, line))
                visit(child, (*path, name))

    visit(yaml.compose(source, Loader=LOADER), ())
    for ref, path, line in refs:
        if not isinstance(ref, str) or not ref.startswith("#/"):
            errors.append(Problem(path, f"expected local $ref {ref}", line))
            continue
        # Decode the URI fragment before splitting its JSON Pointer tokens.
        target = tuple(
            token.replace("~1", "/").replace("~0", "~")
            for token in unquote(ref[2:]).split("/")
        )
        if target not in targets:
            errors.append(Problem(path, f"unresolved $ref {ref}", line))
    return errors


if __name__ == "__main__":
    problems = violations(SPEC.read_bytes())
    for problem in problems:
        print(problem)
    raise SystemExit(int(bool(problems)))
