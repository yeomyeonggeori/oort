#!/usr/bin/env python3
"""Check docs/api/openapi.yaml against openapi.parts, or rebuild it with --write.

Requires Python 3 and PyYAML. Only edit the .yaml.part files.
"""

import argparse
import sys
from pathlib import Path
from typing import NamedTuple, Optional
from urllib.parse import unquote

try:
    import yaml
except ModuleNotFoundError as error:
    if error.name != "yaml" or __name__ != "__main__":
        raise
    sys.exit("[openapi] PyYAML is required. Run python3 -m pip install PyYAML")

sys.dont_write_bytecode = True
from openapi_shape_check import HTTP_METHODS, positional_path


SPEC = Path(__file__).resolve().parents[1] / "docs/api/openapi.yaml"
LOADER = getattr(yaml, "CSafeLoader", yaml.SafeLoader)
# Keep the pilot's inventory independent of the files present in a checkout.
ORDER = (
    "header.yaml.part",
    "paths/0010-before.yaml.part",
    "paths/0040-huddles.yaml.part",
    "paths/0050-agent-invites.yaml.part",
    "paths/0060-agent-wake.yaml.part",
    "paths/0090-after.yaml.part",
    "components/shared.yaml.part",
    "components/schemas/0010-before.yaml.part",
    "components/schemas/0040-huddles.yaml.part",
    "components/schemas/0050-agent-invites.yaml.part",
    "components/schemas/0060-agent-wake.yaml.part",
    "components/schemas/0090-after.yaml.part",
)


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


def assemble(order, parts, *, separator=b""):
    missing = [name for name in order if not parts.get(name)]
    if missing:
        raise ValueError(f"missing parts: {missing}")
    if len(set(order)) != len(order) or set(parts).difference(order):
        raise ValueError("repeated or unexpected parts")
    return separator.join(parts[name] for name in order)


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


def render(directory):
    parts = {}
    for path in directory.rglob("*"):
        if path.is_dir():
            continue
        name = path.relative_to(directory).as_posix()
        if name not in ORDER:
            raise ValueError(f"unexpected part: {name}")
        data = path.read_bytes()
        if not data.strip() or not data.endswith(b"\n"):
            raise ValueError(f"{name}: expected a nonempty part ending in a newline")
        parts[name] = data

    # The original blank lines between blocks belong to the join, not file EOFs.
    source = assemble(ORDER, parts, separator=b"\n")
    problems = violations(source)
    if problems:
        raise ValueError("\n".join(map(str, problems)))
    return source


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--check", action="store_true", help="check without writing (default)")
    mode.add_argument("--write", action="store_true", help="regenerate the single YAML file")
    args = parser.parse_args()
    try:
        source = render(SPEC.with_suffix(".parts"))
        if not SPEC.is_file() or SPEC.read_bytes() != source:
            if not args.write:
                raise ValueError("missing or stale openapi.yaml. Run python3 scripts/openapi_parts.py --write")
            SPEC.write_bytes(source)
    except (OSError, ValueError, yaml.YAMLError) as error:
        print(f"[openapi] {error}", file=sys.stderr)
        return 1
    print("[openapi] openapi.yaml matches the validated parts")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
