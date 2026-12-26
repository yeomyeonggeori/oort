#!/usr/bin/env python3
"""Railway service-catalog checker (#2205, ship-lanes audit §A.2–A.6).

infra/railway/railway.json is typed into Railway by hand, so every rule here
names something Railway does with a value, not a style preference:

* A start command replaces the image ENTRYPOINT in exec form. The oort image is
  ENTRYPOINT [momo-rust-entrypoint]; a bare role name is exit 127.
* Pre-deploy needs a shell for `VAR=… cmd && …`.
* Centrifugo v6 reads only its own env names, not the generator's, and the
  literals that replace infra/centrifugo.json must say what that file says.
* Railway volumes mount root-owned; api must init the drive dir as root and drop
  to uid 10001, and must not keep the superuser DSN pre-deploy needed.
* Postgres must be the compose PG18 + pgvector pin, not a plugin.
* Push keys arrive as sealed base64 variables and land on tmpfs only.
* `${{shared.KEY}}` must name a key the generator writes.
* README's hand-mapped table must list every value that is not an identity
  reference, so the operator can type it from one place.

Shell start commands are checked as parsed commands (shlex, `;` `&&` `||` `|`
kept as separators), not substrings: a `chown` inside an echo string or a
`umask` after the key is written does not count. Each service's whole command
list is also compared with a canonical list — operators, order and values
fixed, only echo text free — so an added `set -x`, a second `k=`, a `||` in
place of `;` or a redefined `run()` is RED even where no named rule looks.

The Hermes service (#4072, ADR-0203 D6) is private, pinned by the same image
digest as compose, starts only through the lock gate, and holds no oort secret.

The GitHub App surface (#4221, ADR-0205): MOMO_PUBLIC_BASE_URL is on api and on
no other service; GITHUB_APP_MASTER_KEY is on api and agent-worker (ADR-0205 증보
2026-12-10 §2-3, #6853: the worker's single GitHub gate) and on no other service (by
name or by `${{shared.GITHUB_APP_MASTER_KEY}}` reference, services outside the
compose-twin table included), and the address is exactly `https://${{shared.OORT_SITE_ADDRESS}}`
— the api accepts only an absolute https origin, so a wrong host that still
starts with `https://` would be accepted silently.

Each service's variable names must be ones its compose twin sets (plus the
Railway-only extras named below), and infra/centrifugo.json may only hold the
settings the catalog's Centrifugo literals stand in for.

`--prove-mutations` copies the catalog (and README) to scratch, breaks one rule
at a time and requires each copy to fail naming that rule. The committed files
are hashed before and after.
"""
from __future__ import annotations

import argparse
import copy
import hashlib
import json
import re
import shlex
import sys
import tempfile
from pathlib import Path
from urllib.parse import urlparse

OORT_ROLES = (
    "api",
    "relay",
    "webhook-sender",
    "agent-worker",
    "notifier",
    "push-relay",
)
REQUIRED_SERVICES = OORT_ROLES + ("centrifugo", "caddy", "postgres", "hermes")
CENTRIFUGO_MAP = {
    "CENTRIFUGO_CLIENT_TOKEN_HMAC_SECRET_KEY": "${{shared.CENT_TOKEN_HMAC}}",
    "CENTRIFUGO_HTTP_API_KEY": "${{shared.CENT_API_KEY}}",
    "CENTRIFUGO_CLIENT_ALLOWED_ORIGINS": "${{shared.CENTRIFUGO_ALLOWED_ORIGINS}}",
    "CENTRIFUGO_CHANNEL_PROXY_SUBSCRIBE_HTTP_STATIC_HEADERS": (
        '{"X-Centrifugo-Proxy-Secret":"${{shared.CENT_PROXY_SECRET}}"}'
    ),
}
# Literals derived from infra/centrifugo.json (cross-checked below) plus the
# log level. Anything else named CENTRIFUGO_* is an unreviewed setting.
CENTRIFUGO_DERIVED = (
    "CENTRIFUGO_CHANNEL_NAMESPACES",
    "CENTRIFUGO_CHANNEL_PROXY_SUBSCRIBE_ENDPOINT",
    "CENTRIFUGO_CHANNEL_PROXY_SUBSCRIBE_INCLUDE_CONNECTION_META",
    "CENTRIFUGO_CLIENT_SUBSCRIPTION_TOKEN_ENABLED",
)
CENTRIFUGO_ALLOWED = set(CENTRIFUGO_MAP) | set(CENTRIFUGO_DERIVED) | {"CENTRIFUGO_LOG_LEVEL"}
# Literal values an operator types by hand that the audit table (§A.2) names.
HAND_LITERALS = {
    "HOST", "PORT", "CENT_API_URL", "RAILWAY_RUN_UID",
    # #4072: the same-server Hermes wiring is typed by hand, so the README lists it.
    "HERMES_BASE_URL", "AGENT_PROVIDER_ALLOW_LOCAL_LOOPBACK", "AGENT_PROVIDER_LOCAL_HOSTS",
    "OORT_COHOSTED_AGENT_TOOLS_LOCKED", "API_SERVER_ENABLED", "API_SERVER_HOST", "API_SERVER_PORT",
    # ADR-0201 증보 v4 G4 (#5369): the connection-mode declarations ship EMPTY on api AND agent-worker.
    "OORT_COHOSTED_AGENT_CONNECTORS_LOCKED", "OORT_COHOSTED_AGENT_CONNECTOR_APPS",
    "HERMES_LOGIN_RELAY_URL",  # #4079: the login relay sidecar, hermes.railway.internal:8643
    # #4820 C2b 3부: the two halves of the hosted expression door are typed by hand, so the README lists both.
    "OORT_HOSTED_MEDIA_STRICT", "HERMES_MEDIA_DELIVERY_STRICT",
    # #4934: the api's private address the worker reads a requester's picture through is typed by hand too.
    "OORT_API_INTERNAL_ORIGIN",
    # #6665: the worker's private model-vault seal door address and listen host/port are typed by hand.
    "MODEL_VAULT_SEAL_ORIGIN", "MODEL_VAULT_SEAL_HOST", "MODEL_VAULT_SEAL_PORT",
    # ADR-0245 (#8097): how many turns the worker runs at once, and what goes with it.
    "WORKER_TURN_SEATS", "WORKER_DB_MAX_CONNECTIONS", "HERMES_CALLS_MAX", "RAILWAY_DEPLOYMENT_DRAINING_SECONDS",
}
# Shared variables the operator creates by hand (the generator does not print them).
# HERMES_API_KEY: `openssl rand -hex 32`, one value for hermes' API_SERVER_KEY and the
# HERMES_API_KEY of api and agent-worker.
OPERATOR_SHARED = {"HERMES_API_KEY", "HERMES_LOGIN_RELAY_KEY"}  # the relay key: its own secret, never derived from the chat key (#4078)
# ADR-0205 / #4221: the GitHub App surface of api. The key seals the App's private key and webhook secret, so it
# reaches api and nothing else (ADR-0205 D1; ADR-0203 D6-2 keeps oort secrets out of the Hermes service). The public
# address is what GitHub is told to call; the api reads it only as an absolute https origin
# (T3Settings::ready_public_base_url) and ignores anything else, so the catalog pins the one shape: the scheme typed,
# the host the operator's single declared edge host (OORT_SITE_ADDRESS, which the generator writes).
GITHUB_KEY_VAR = "GITHUB_APP_MASTER_KEY"
GITHUB_KEY_VALUE = "${{shared.GITHUB_APP_MASTER_KEY}}"
PUBLIC_BASE_VAR = "MOMO_PUBLIC_BASE_URL"
PUBLIC_BASE_VALUE = "https://${{shared.OORT_SITE_ADDRESS}}"
HERMES_SHARED_KEY = "${{shared.HERMES_API_KEY}}"
# ADR-0201 증보 v4 P2 G4 (#5369) FLIPS ADR-0203 증보 K-S2's "api only" (review RM1/RM2). The three operator declarations
# are read by api AND agent-worker, so BOTH services carry the SAME THREE, with the SAME value in this catalog and the
# SAME expression in compose. The team AI's Hermes delegation (a worker door) opens only while the worker's TOOLS_LOCKED is
# true and its two connection-mode variables are EMPTY; if a template let the two sides differ, an instance in connection
# mode (a Hermes with a person's apps) could open that door on the worker while only api knew. name -> what the committed
# TEMPLATE ships on both services (team default mode); connection mode is the operator's, typed on both.
COHOSTED_DECLARATIONS = {
    "OORT_COHOSTED_AGENT_TOOLS_LOCKED": "1",
    "OORT_COHOSTED_AGENT_CONNECTORS_LOCKED": "",
    "OORT_COHOSTED_AGENT_CONNECTOR_APPS": "",
}
HERMES_RELAY_SHARED_KEY = "${{shared.HERMES_LOGIN_RELAY_KEY}}"
HERMES_PORT = 8642
HERMES_DATA = "/opt/data"
HERMES_GUARD_DIR = HERMES_DATA + "/plugins/oort-image-guard"  # #4820 review: the oort image_generate guard plugin
HERMES_KEYS = {"public", "image", "startCommand", "port", "privateHostname", "volume", "variables"}
HERMES_PY = "/opt/hermes/.venv/bin/python"
# #5348: Railway refuses a variable value over RAILWAY_VARIABLE_MAX characters (measured on the team project, 2026-11-05).
# A file too long for one variable arrives in parts of HERMES_PART_CHARS characters (`fold -w 32000`, README) and the start
# command joins them before the checksum. (variable, repo file, how many variables the start command joins)
RAILWAY_VARIABLE_MAX = 32768
HERMES_PART_CHARS = 32000
HERMES_B64_FILES = (
    ("HERMES_CONFIG_B64", "config.yaml", 1),
    ("HERMES_LOCKGATE_B64", "lockgate.py", 5),
    ("HERMES_IMAGE_GUARD_B64", "plugins/oort-image-guard/__init__.py", 1),
    ("HERMES_IMAGE_GUARD_MANIFEST_B64", "plugins/oort-image-guard/plugin.yaml", 1),
    ("HERMES_LOGIN_RELAY_B64", "login_relay.py", 3),
    ("HERMES_LOGIN_PROBE_B64", "mcp_login_probe.py", 1),
)


def hermes_part_names(name: str) -> list[str]:
    parts = next(count for var, _, count in HERMES_B64_FILES if var == name)
    return [name] + ["%s_%d" % (name, n) for n in range(2, parts + 1)]


def hermes_b64_names() -> list[str]:
    return [part for name, _, _ in HERMES_B64_FILES for part in hermes_part_names(name)]


def hermes_printf_words(name: str) -> list[str]:
    """`printf %s` of the first part (required) and the later ones (unset when the file needs fewer)."""
    return ["printf", "%s", "$" + name] + ["${%s:-}" % part for part in hermes_part_names(name)[1:]]
REF_RE = re.compile(r"\$\{\{([^}]*)\}\}")
SHARED_RE = re.compile(r"^shared\.([A-Za-z_][A-Za-z0-9_]*)$")
PLACEHOLDER_PREFIXES = ("<sealed:", "<operator:")
SEALED_SERVICES = {"push-relay", "notifier"}
DRIVE_DIR = "/var/lib/oort/drive"
PG_DATA_MOUNT = "/var/lib/postgresql"
SETPRIV = ["setpriv", "--reuid=momo", "--regid=momo", "--init-groups"]
# (service, sealed base64 variable, path variable the binary reads)
PUSH_KEYS = (
    ("push-relay", "APNS_KEY_P8_B64", "MOMO_APNS_KEY_PATH"),
    ("notifier", "RELAY_SIGNING_KEY_B64", "MOMO_PUSH_RELAY_PRIVATE_KEY_PATH"),
)
ANY = object()  # wildcard for one word (echo messages)


def refusal_pattern(tests: list[list[object]]) -> list[tuple[object, list[object]]]:
    """`T1 && T2 … || { echo … >&2; exit 78; }` as commands (first operator ";")."""
    pattern: list[tuple[object, list[object]]] = [(";", tests[0])]
    pattern += [("&&", test) for test in tests[1:]]
    pattern += [
        ("||", ["{", "echo", ANY, ">", "&", "2"]),
        (";", ["exit", "78"]),
        (";", ["}"]),
    ]
    return pattern


def push_canonical(role: str, key_var: str, key_file: str, path_var: str) -> list[tuple[object, list[object]]]:
    return (
        [("", ["set", "-eu"]), (";", ["umask", "077"])]
        + refusal_pattern(
            [
                ["[", "-d", "/dev/shm", "]"],
                ["[", "-w", "/dev/shm", "]"],
                ["[", "$(stat -f -c %T /dev/shm)", "=", "tmpfs", "]"],
            ]
        )
        + [
            (";", [":", "${%s:?%s is required}" % (key_var, key_var)]),
            (";", ["k=/dev/shm/%s" % key_file]),
            (";", ["printf", "%s", "$" + key_var]),
            ("|", ["base64", "-d", ">$k"]),
            (";", ["[", "-s", "$k", "]"]),
            (";", ["unset", key_var]),
            (";", ["export", path_var + "=$k"]),
            (";", ["exec", "momo-rust-entrypoint", role]),
        ]
    )


# The whole command list each shell start command must parse to. A change here
# is a deliberate change of the catalog, reviewed in both places.
CANONICAL_SHELL: dict[str, list[tuple[object, list[object]]]] = {
    "api": [("", ["set", "-eu"])]
    + refusal_pattern([["[", "$(id -u)", "=", "0", "]"]])
    + [
        (";", ["d=${MOMO_DRIVE_LOCAL_DIR:?MOMO_DRIVE_LOCAL_DIR is required}"]),
        (";", ["mkdir", "-p", "$d"]),
        (";", ["chown", "-R", "momo:momo", "$d"]),
        (
            ";",
            ["exec", "setpriv", "--reuid=momo", "--regid=momo", "--init-groups", "env"]
            + [w for name in (
                "MIGRATE_DATABASE_URL",
                "POSTGRES_PASSWORD",
                "MOMO_APP_POSTGRES_PASSWORD",
                "RELAY_POSTGRES_PASSWORD",
                "WORKER_POSTGRES_PASSWORD",
                "NOTIFIER_POSTGRES_PASSWORD",
                "MOMO_INITIAL_OWNER_PASSWORD",
            ) for w in ("-u", name)]
            + ["HOME=/home/momo", "momo-rust-entrypoint", "api"],
        ),
    ],
    "push-relay": push_canonical("push-relay", "APNS_KEY_P8_B64", "apns-key.p8", "MOMO_APNS_KEY_PATH"),
    "notifier": push_canonical(
        "notifier", "RELAY_SIGNING_KEY_B64", "relay-signing-key.pem", "MOMO_PUSH_RELAY_PRIVATE_KEY_PATH"
    ),
}
CANONICAL_PREDEPLOY: list[tuple[object, list[object]]] = [
    ("", ["set", "-eu"]),
    (";", ["run()", "{", "if", "[", "$(id -u)", "=", "0", "]"]),
    (";", ["then", "setpriv", "--reuid=momo", "--regid=momo", "--init-groups", "env", "HOME=/home/momo", "$@"]),
    (";", ["else", "$@"]),
    (";", ["fi"]),
    (";", ["}"]),
    (";", ["run", "env", "DATABASE_URL=$MIGRATE_DATABASE_URL", "MOMO_RUNTIME_ROLE_PROVISION=1", "/usr/local/bin/momo-migrate"]),
    (
        "&&",
        [
            "run",
            "env",
            "DATABASE_URL=$MIGRATE_DATABASE_URL",
            "MOMO_BOOTSTRAP_RUNTIME_ROLES=0",
            "MOMO_ENV=${MOMO_MIGRATE_ENV:-development}",
            "/usr/local/bin/momo-migrate",
        ],
    ),
]
CANONICAL_ARGV: dict[str, list[str] | None] = {
    "relay": ["momo-rust-entrypoint", "relay"],
    "webhook-sender": ["momo-rust-entrypoint", "webhook-sender"],
    "agent-worker": ["momo-rust-entrypoint", "agent-worker"],
    "centrifugo": ["centrifugo"],
    "caddy": ["caddy", "run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"],
    "postgres": None,  # the image default
}

# Railway service -> the compose services whose `environment` keys it may use,
# and the Railway-only names it adds (each with its reason).
COMPOSE_TWINS: dict[str, tuple[list[tuple[str, str]], set[str]]] = {
    # api also hosts pre-deploy = compose runtime-roles + migrate. The renamed
    # pre-deploy inputs (compose passes them as DATABASE_URL / MOMO_ENV) and
    # RAILWAY_RUN_UID (root for the drive volume) are Railway-only.
    "api": (
        [("docker-compose.rust.yml", "api"), ("docker-compose.rust.yml", "migrate"), ("docker-compose.rust.yml", "runtime-roles")],
        {"RAILWAY_RUN_UID", "MIGRATE_DATABASE_URL", "MOMO_MIGRATE_ENV"},
    ),
    "relay": ([("docker-compose.rust.yml", "relay")], set()),
    "webhook-sender": ([("docker-compose.rust.yml", "webhook-sender")], set()),
    # compose says how long a stopped worker may take as `stop_grace_period` (ADR-0245 CQ5).
    "agent-worker": (
        [("docker-compose.rust.yml", "agent-worker")],
        {"PROVIDER_LINK_MASTER_KEY", "RAILWAY_DEPLOYMENT_DRAINING_SECONDS"},
    ),
    # compose mounts config.yaml and lockgate.py read-only; Railway has no bind mount, so
    # both arrive as base64 variables the start command decodes.
    "hermes": ([("docker-compose.rust.yml", "hermes")], set(hermes_b64_names())),
    "postgres": ([("docker-compose.rust.yml", "postgres")], set()),
    # compose mounts infra/centrifugo.json; these four env literals replace it.
    "centrifugo": ([("docker-compose.rust.yml", "centrifugo")], set(CENTRIFUGO_DERIVED)),
    # compose bind-mounts the key files; Railway passes them as sealed base64.
    "notifier": ([("docker-compose.push.yml", "notifier")], {"RELAY_SIGNING_KEY_B64"}),
    "push-relay": ([("docker-compose.push.yml", "push-relay")], {"APNS_KEY_P8_B64"}),
    # Railway routes the domain to PORT.
    "caddy": ([("caddy.override.yml", "caddy")], {"PORT"}),
}
# The `online` namespace (#4692, ADR-0160 ②) is the workspace roll-call: clients
# subscribe through the proxy only to be COUNTED, and the api reads Centrifugo's
# presence table through the server API. It is therefore presence-ONLY. Any other
# option is a leak: `join_leave` pushes the connect/disconnect stream of people
# outside a subscriber's roster to every subscriber (a guest among them), and any
# `allow_presence_for_*` / `allow_history_for_*` / `allow_publish_for_*` /
# `allow_subscribe_for_client` lets a client read or write the table itself. The
# entry is compared WHOLE, so adding an option is red, not just the known-bad ones.
ONLINE_NAMESPACE = {
    "name": "online",
    "presence": True,
    "history_size": 0,
    "history_ttl": "0s",
    "subscribe_proxy_enabled": True,
    "channel_regex": "^ws[0-9A-Fa-f-]{36}$",
}


def online_namespace_errors(namespaces: object, where: str) -> list[str]:
    entries = [n for n in (namespaces if isinstance(namespaces, list) else []) if isinstance(n, dict) and n.get("name") == "online"]
    if len(entries) != 1:
        return ["%s must define exactly one `online` namespace (#4692: the roster reads availability from its presence table)" % where]
    if entries[0] != ONLINE_NAMESPACE:
        return [
            "%s online namespace must be presence-only (#4692): exactly %s, got %s — join_leave or any allow_* option "
            "hands subscribers the connect/disconnect stream or the table itself"
            % (where, json.dumps(ONLINE_NAMESPACE, sort_keys=True), json.dumps(entries[0], sort_keys=True))
        ]
    return []


CENTRIFUGO_FORBIDDEN_KEY_TOKENS = ("compression", "allowed_delta_types", "delta_publish")


def _find_forbidden_centrifugo_json_keys(node: object, prefix: str = "") -> list[str]:
    hits: list[str] = []
    if isinstance(node, dict):
        for key, value in node.items():
            path = "%s.%s" % (prefix, key) if prefix else str(key)
            key_lower = str(key).lower()
            if any(token in key_lower for token in CENTRIFUGO_FORBIDDEN_KEY_TOKENS):
                hits.append(path)
            hits.extend(_find_forbidden_centrifugo_json_keys(value, path))
    elif isinstance(node, list):
        for idx, item in enumerate(node):
            hits.extend(_find_forbidden_centrifugo_json_keys(item, "%s[%d]" % (prefix, idx)))
    return hits


def centrifugo_no_compression_errors(
    centrifugo_json: dict, compose: str, services: dict
) -> list[str]:
    """#7336: realtime compression and delta stay OFF across all three Centrifugo config locations."""
    errors: list[str] = []
    for path in sorted(set(_find_forbidden_centrifugo_json_keys(centrifugo_json))):
        errors.append(
            "centrifugo compression/delta guard (#7336): infra/centrifugo.json forbids %s" % path
        )

    compose_env = compose_env_values(compose)
    for svc_name, env_map in sorted(compose_env.items()):
        for key, raw_val in sorted(env_map.items()):
            if not key.startswith("CENTRIFUGO_"):
                continue
            key_lower = key.lower()
            if any(token in key_lower for token in CENTRIFUGO_FORBIDDEN_KEY_TOKENS):
                errors.append(
                    "centrifugo compression/delta guard (#7336): docker-compose.rust.yml %s.%s is forbidden"
                    % (svc_name, key)
                )
            val_stripped = raw_val.strip().strip("'\"")
            if val_stripped.startswith(("{", "[")):
                try:
                    parsed = json.loads(val_stripped)
                except json.JSONDecodeError:
                    parsed = None
                if parsed is not None:
                    for path in sorted(set(_find_forbidden_centrifugo_json_keys(parsed, key))):
                        errors.append(
                            "centrifugo compression/delta guard (#7336): docker-compose.rust.yml %s.%s forbids %s"
                            % (svc_name, key, path)
                        )

    for svc_name, svc in sorted(services.items()):
        if not isinstance(svc, dict):
            continue
        svc_vars = svc.get("variables")
        if not isinstance(svc_vars, dict):
            continue
        for key, raw_val in sorted(svc_vars.items()):
            if svc_name != "centrifugo" and not key.startswith("CENTRIFUGO_"):
                continue
            key_lower = key.lower()
            if any(token in key_lower for token in CENTRIFUGO_FORBIDDEN_KEY_TOKENS):
                errors.append(
                    "centrifugo compression/delta guard (#7336): railway.json %s.%s is forbidden"
                    % (svc_name, key)
                )
            if isinstance(raw_val, str) and raw_val.strip().startswith(("{", "[")):
                try:
                    parsed = json.loads(raw_val)
                except json.JSONDecodeError:
                    parsed = None
                if parsed is not None:
                    for path in sorted(set(_find_forbidden_centrifugo_json_keys(parsed, key))):
                        errors.append(
                            "centrifugo compression/delta guard (#7336): railway.json %s.%s forbids %s"
                            % (svc_name, key, path)
                        )
    return errors


# Leaf settings of infra/centrifugo.json the catalog's Centrifugo literals carry
# (lists are one setting). A new key there must be carried here first.
KNOWN_CENTRIFUGO_SETTINGS = {
    "channel.namespaces",
    "channel.proxy.subscribe.endpoint",
    "channel.proxy.subscribe.include_connection_meta",
    "channel.proxy.subscribe.http.static_headers.X-Centrifugo-Proxy-Secret",
    "client.allowed_origins",
    "client.subscription_token.enabled",
}



def hermes_config_shas(repo_root: Path, errors: list[str]) -> list[str]:
    """The sha256 of every config the gate and the start command accept, in the catalog's order: the renderer rebuilds them from the repo's
    own pieces (same input, same bytes). lockgate.py carries the same table (`ACCEPTED_CONFIG_SHA256`); the two have to be one list."""
    import importlib.util

    def load(name: str):
        spec = importlib.util.spec_from_file_location("catalog_check_" + name, repo_root / "infra" / "hermes" / (name + ".py"))
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module

    try:
        renderer, gate = load("render_model_config"), load("lockgate")
        catalog = renderer.repo_catalog(str(repo_root / "infra" / "hermes"))
        shas = {name: renderer.sha256_of(text) for name, text in catalog.items()}
    except Exception as exc:  # a renderer that cannot render the catalog is a catalog nobody can accept
        errors.append("infra/hermes/render_model_config.py cannot rebuild the config catalog: %s" % exc.__class__.__name__)
        return []
    if dict(gate.ACCEPTED_CONFIG_SHA256) != {sha: name for name, sha in shas.items()} \
            or list(gate.ACCEPTED_CONFIG_SHA256.values()) != list(shas):
        errors.append(
            "infra/hermes/lockgate.py ACCEPTED_CONFIG_SHA256 is not the config catalog `render_model_config.py --catalog` rebuilds "
            "(names, hashes and order): update the table, then the start command and HERMES_LOCKGATE_B64"
        )
    return list(shas.values())


def hermes_extra_model_errors(repo_root: Path) -> list[str]:
    """#5323 (ADR-0203 증보 2026-11-05, N4/N5): the model ids the renderer accepts BEYOND the pinned image's static list are a table of the ADR as
    well, one row per (provider, id), and the vendor page the code line names is in the row. An id or a row on one side only is the drift the rule
    forbids (the table is read from `### N5.` to the next heading). It lives here, and not in a unit test of infra/hermes, because the in-image
    proof runs those tests with only that folder mounted: the ADR is outside it."""
    import importlib.util

    try:
        spec = importlib.util.spec_from_file_location("catalog_check_extra_models", repo_root / "infra" / "hermes" / "render_model_config.py")
        renderer = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(renderer)
        extras = {(provider, model): source for provider, models in renderer.EXTRA_MODELS.items() for model, source in models.items()}
        text = (repo_root / "docs" / "adr" / "0203-cohosted-agent-detection.md").read_text(encoding="utf-8")
        start = text.index("### N5. ")
        section = text[start:text.index("\n### ", start + 1)]
    except Exception as exc:  # no table to compare is no comparison
        return ["ADR-0203 N5 table or infra/hermes/render_model_config.py EXTRA_MODELS cannot be read: %s" % exc.__class__.__name__]
    rows = re.findall(r"(?m)^\|[^|\n]*\|\s*`([^`\n]+)`\s*\|\s*`([^`\n]+)`\s*\|([^\n]*)\|\s*$", section)
    errors = []
    if len(rows) != len(extras) or {(provider, model) for provider, model, _ in rows} != set(extras):
        errors.append(
            "ADR-0203 N5 table and infra/hermes/render_model_config.py EXTRA_MODELS are not the same set of (provider, id) pairs: "
            "one row per id, in both places (rows %s, code %s)" % (sorted((p, m) for p, m, _ in rows), sorted(extras))
        )
    for provider, model, line in rows:
        source = extras.get((provider, model))
        pages = re.findall(r"[a-z0-9.-]+\.[a-z]{2,}/[^\s)]+", source or "")
        if source is not None and (not pages or not all(page in line for page in pages)):
            errors.append("ADR-0203 N5 row of %s %s does not name the vendor page of its EXTRA_MODELS line (%s)" % (provider, model, ", ".join(pages) or "none"))
    return errors


def hermes_canonical(
    config_shas: list[str], gate_sha: str, guard_sha: str, manifest_sha: str, relay_sha: str, probe_sha: str
) -> list[tuple[object, list[object]]]:
    """#4072: config and gate arrive as base64 variables and are PINNED to the repo bytes.

    #4935, #5323: the config is pinned to a LIST of sha256 values, not one: the default config, the default config with the team model
    fragment and the connector-mode config of each model fragment (`infra/hermes/render_model_config.py --catalog`). `sha256sum <config> | cut -c1-64 | grep -qxF -e <h> ...` passes only when the
    decoded file's hash is exactly one of them (whole-line, fixed-string match), and `|| { echo ... >&2; exit 78; }` says why it stopped.

    The sha256 check is what makes the start command fail-closed against an empty, stale or swapped
    variable: `printf " " | base64 -d` is an empty gate script that would exit 0 and start Hermes unchecked
    (review M3). The gate runs BEFORE the image's own entrypoint (which starts the gateway ahead of any CMD),
    `set -e` stops the service on a non-zero gate, and `exec` hands PID 1 to the dispatcher.

    #4078: the login relay block comes AFTER the gate and only when HERMES_LOGIN_RELAY_KEY is set (no key = no
    process, the Q3 off switch). With a key, the sidecar and probe are decoded, PINNED to the repo bytes (a stale
    sidecar would be a stale security boundary) and launched in the background (`launch` moves the key into a 0400
    file of a dedicated uid and starts `serve` as that uid). The key variables are UNSET before `exec`, so the
    gateway and every `hermes` child inherit no copy.

    #4820 review: the oort-owned image guard plugin (a Hermes user plugin, `pre_tool_call`) is decoded into
    /opt/data/plugins/oort-image-guard BEFORE the gate, both files pinned to the repo bytes, because the gate
    verifies those bytes again, loads them into its scratch home and calls the real dispatch path with a canary."""
    return [
        ("", ["set", "-eu"]),
        (";", ["umask", "022"]),
        (";", [":", "${HERMES_CONFIG_B64:?}", "${HERMES_LOCKGATE_B64:?}", "${HERMES_IMAGE_GUARD_B64:?}",
               "${HERMES_IMAGE_GUARD_MANIFEST_B64:?}", "${API_SERVER_KEY:?}"]),
        (";", ["mkdir", "-p", HERMES_GUARD_DIR]),
        (";", ["printf", "%s", "$HERMES_CONFIG_B64"]),
        ("|", ["base64", "-d", ">", HERMES_DATA + "/config.yaml"]),
        (";", hermes_printf_words("HERMES_LOCKGATE_B64")),
        ("|", ["base64", "-d", ">", "/tmp/lockgate.py"]),
        (";", ["printf", "%s", "$HERMES_IMAGE_GUARD_B64"]),
        ("|", ["base64", "-d", ">", HERMES_GUARD_DIR + "/__init__.py"]),
        (";", ["printf", "%s", "$HERMES_IMAGE_GUARD_MANIFEST_B64"]),
        ("|", ["base64", "-d", ">", HERMES_GUARD_DIR + "/plugin.yaml"]),
        (";", ["sha256sum", HERMES_DATA + "/config.yaml"]),
        ("|", ["cut", "-c1-64"]),
        ("|", ["grep", "-qxF"] + [word for sha in config_shas for word in ("-e", sha)]),
        ("||", ["{", "echo", ANY, ">", "&", "2"]),
        (";", ["exit", "78"]),
        (";", ["}"]),
        (";", ["echo", "%s  %s" % (gate_sha, "/tmp/lockgate.py")]),
        ("|", ["sha256sum", "-c", "-"]),
        (";", ["echo", "%s  %s" % (guard_sha, HERMES_GUARD_DIR + "/__init__.py")]),
        ("|", ["sha256sum", "-c", "-"]),
        (";", ["echo", "%s  %s" % (manifest_sha, HERMES_GUARD_DIR + "/plugin.yaml")]),
        ("|", ["sha256sum", "-c", "-"]),
        (";", [HERMES_PY, "/tmp/lockgate.py", "gate", HERMES_DATA + "/config.yaml"]),
        (";", ["[", "-z", "${HERMES_LOGIN_RELAY_KEY:-}", "]"]),
        ("||", ["{", ":", "${HERMES_LOGIN_RELAY_B64:?}", "${HERMES_LOGIN_PROBE_B64:?}"]),
        (";", hermes_printf_words("HERMES_LOGIN_RELAY_B64")),
        ("|", ["base64", "-d", ">", "/tmp/login_relay.py"]),
        (";", ["printf", "%s", "$HERMES_LOGIN_PROBE_B64"]),
        ("|", ["base64", "-d", ">", "/tmp/mcp_login_probe.py"]),
        (";", ["echo", "%s  %s" % (relay_sha, "/tmp/login_relay.py")]),
        ("|", ["sha256sum", "-c", "-"]),
        (";", ["echo", "%s  %s" % (probe_sha, "/tmp/mcp_login_probe.py")]),
        ("|", ["sha256sum", "-c", "-"]),
        (";", ["OORT_LOGIN_RELAY_PROBE=/tmp/mcp_login_probe.py", HERMES_PY, "-B", "/tmp/login_relay.py", "launch", "&", "}"]),
        (";", ["unset", "HERMES_LOGIN_RELAY_KEY", *hermes_part_names("HERMES_LOGIN_RELAY_B64"), "HERMES_LOGIN_PROBE_B64"]),
        (";", [HERMES_PY, "/tmp/lockgate.py", "report", "&", "exec",
               "/opt/hermes/docker/entrypoint-dispatch.sh", "gateway", "run"]),
    ]

def canonical_diff(
    commands: list[tuple[str, list[str]]], canonical: list[tuple[object, list[object]]]
) -> str | None:
    """First difference between parsed commands and the canonical list, or None."""
    def show(words: list[object]) -> list[str]:
        return ["<echo text>" if w is ANY else str(w) for w in words]

    for index, (want_op, want_words) in enumerate(canonical):
        if index >= len(commands):
            return "command #%d missing, want %s %s" % (index, want_op or "(first)", show(want_words))
        op, words = commands[index]
        if op != want_op or not words_match(words, want_words):
            return "command #%d is %s %s, want %s %s" % (
                index, op or "(first)", words, want_op or "(first)", show(want_words)
            )
    if len(commands) > len(canonical):
        op, words = commands[len(canonical)]
        return "extra command #%d %s %s" % (len(canonical), op, words)
    return None


def compose_env_keys(text: str) -> dict[str, set[str]]:
    """services.<name>.environment keys of a compose file (map form)."""
    keys: dict[str, set[str]] = {}
    in_services = in_env = False
    service = None
    for line in text.splitlines():
        if re.match(r"^\S", line):
            in_services = bool(re.match(r"^services:\s*$", line))
            service, in_env = None, False
            continue
        if not in_services:
            continue
        match = re.match(r"^  ([A-Za-z0-9_-]+):\s*$", line)
        if match:
            service, in_env = match.group(1), False
            keys.setdefault(service, set())
            continue
        if service is None:
            continue
        if re.match(r"^    environment:\s*$", line):
            in_env = True
            continue
        if in_env:
            if not line.strip() or line.lstrip().startswith("#"):
                continue
            match = re.match(r"^      ([A-Za-z_][A-Za-z0-9_]*):", line)
            if match:
                keys[service].add(match.group(1))
            elif re.match(r"^ {0,4}\S", line):
                in_env = False
    return keys


def compose_env_values(text: str) -> dict[str, dict[str, str]]:
    """services.<name>.environment of a compose file (map form) as the expression text after each key.

    Only what the source says: `${VAR:-}` stays `${VAR:-}` (compose's own `config` renders it away, so the rendered
    config cannot tell two different expressions from two equal ones). A trailing ` # comment` is dropped."""
    values: dict[str, dict[str, str]] = {}
    in_services = in_env = False
    service = None
    for line in text.splitlines():
        if re.match(r"^\S", line):
            in_services = bool(re.match(r"^services:\s*$", line))
            service, in_env = None, False
            continue
        if not in_services:
            continue
        match = re.match(r"^  ([A-Za-z0-9_-]+):\s*$", line)
        if match:
            service, in_env = match.group(1), False
            values.setdefault(service, {})
            continue
        if service is None:
            continue
        if re.match(r"^    environment:\s*$", line):
            in_env = True
            continue
        if in_env:
            if not line.strip() or line.lstrip().startswith("#"):
                continue
            match = re.match(r"^      ([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$", line)
            if match:
                values[service][match.group(1)] = re.sub(r"\s+#.*$", "", match.group(2)).strip()
            elif re.match(r"^ {0,4}\S", line):
                in_env = False
    return values


def leaf_settings(node: object, prefix: str = "") -> set[str]:
    if isinstance(node, dict):
        out: set[str] = set()
        for key, value in node.items():
            out |= leaf_settings(value, "%s.%s" % (prefix, key) if prefix else key)
        return out
    return {prefix}


def compose_image(compose_text: str, service: str) -> str | None:
    """`image:` of a top-level service in docker-compose.rust.yml."""
    in_service = False
    for line in compose_text.splitlines():
        if re.match(r"^  [A-Za-z0-9_-]+:\s*$", line):
            in_service = line.strip() == service + ":"
            continue
        if in_service:
            match = re.match(r"^    image:\s*(\S+)\s*$", line)
            if match:
                return match.group(1)
    return None


def split_start(command: object) -> list[str] | None:
    if not isinstance(command, str) or not command.strip():
        return None
    try:
        return shlex.split(command)
    except ValueError:
        return None


def shell_script(command: object) -> str | None:
    argv = split_start(command)
    if argv and len(argv) == 3 and argv[0] == "/bin/sh" and argv[1] == "-c":
        return argv[2]
    return None


def shell_commands(script: str | None) -> list[tuple[str, list[str]]]:
    """Top-level simple commands of a sh -c script: (preceding operator, words).

    The operator is `;`, `&&`, `||`, `|`, or "" for the first command. Quoted
    text stays one word, so an echo message can never pass for a command.
    """
    if not script:
        return []
    lexer = shlex.shlex(script, posix=True, punctuation_chars=";&|")
    lexer.whitespace_split = True
    commands: list[tuple[str, list[str]]] = []
    current: list[str] = []
    operator = ""
    try:
        for token in lexer:
            if token in (";", "&&", "||", "|"):
                if current:
                    commands.append((operator, current))
                current, operator = [], token
                continue
            current.append(token)
    except ValueError:
        return []
    if current:
        commands.append((operator, current))
    return commands


def words_match(words: list[str], pattern: list[object]) -> bool:
    return len(words) == len(pattern) and all(
        want is ANY or want == got for want, got in zip(pattern, words)
    )


def find_sequence(
    commands: list[tuple[str, list[str]]], pattern: list[tuple[object, list[object]]]
) -> int:
    """Index of the first contiguous run of commands matching pattern, or -1.
    A pattern operator of ANY matches any operator."""
    for start in range(len(commands) - len(pattern) + 1):
        ok = True
        for offset, (want_op, want_words) in enumerate(pattern):
            op, words = commands[start + offset]
            if (want_op is not ANY and op != want_op) or not words_match(words, want_words):
                ok = False
                break
        if ok:
            return start
    return -1


def find_command(commands: list[tuple[str, list[str]]], pattern: list[object]) -> int:
    return find_sequence(commands, [(ANY, pattern)])


def refusal(tests: list[list[object]]) -> list[tuple[object, list[object]]]:
    """`T1 && T2 … || { echo … >&2; exit 78; }` as a command pattern."""
    pattern: list[tuple[object, list[object]]] = [(ANY, tests[0])]
    pattern += [("&&", test) for test in tests[1:]]
    pattern += [
        ("||", ["{", "echo", ANY, ">", "&", "2"]),
        (";", ["exit", "78"]),
        (";", ["}"]),
    ]
    return pattern


def readme_rows(readme: str) -> set[tuple[str, str]]:
    rows = set()
    for line in readme.splitlines():
        match = re.match(r"^\|\s*([a-z-]+)\s*\|\s*`([A-Z0-9_]+)`\s*\|", line)
        if match:
            rows.add((match.group(1), match.group(2)))
    return rows


def api_start_errors(api: dict, api_vars: dict) -> list[str]:
    errors: list[str] = []
    commands = shell_commands(shell_script(api.get("startCommand")))
    if not commands or commands[0][1] != ["set", "-eu"]:
        errors.append("api start command must begin with `set -eu`")
    guard = find_sequence(commands, refusal([["[", "$(id -u)", "=", "0", "]"]]))
    bind = next(
        (i for i, (_, w) in enumerate(commands) if len(w) == 1 and w[0].startswith("d=${MOMO_DRIVE_LOCAL_DIR:?")),
        -1,
    )
    mkdir = find_command(commands, ["mkdir", "-p", "$d"])
    chown = find_command(commands, ["chown", "-R", "momo:momo", "$d"])
    last = commands[-1][1] if commands else []
    if guard < 0 or (chown >= 0 and guard > chown):
        errors.append(
            "api start command must refuse without root (`[ \"$(id -u)\" = 0 ] || { …; exit 78; }`) before chown"
        )
    if bind < 0 or mkdir < 0 or not bind < mkdir:
        errors.append("api start command must bind d=\"${MOMO_DRIVE_LOCAL_DIR:?…}\" and mkdir -p \"$d\"")
    if chown < 0 or chown < mkdir or chown >= len(commands) - 1:
        errors.append(
            "api start command must chown -R momo:momo \"$d\" (as a command, after mkdir, before the exec)"
        )
    # exec setpriv --reuid=momo --regid=momo --init-groups env (-u NAME)+ HOME=/home/momo momo-rust-entrypoint api
    head = ["exec"] + SETPRIV + ["env"]
    tail = ["HOME=/home/momo", "momo-rust-entrypoint", "api"]
    middle = last[len(head) : len(last) - len(tail)] if len(last) >= len(head) + len(tail) else []
    pairs_ok = len(middle) >= 2 and len(middle) % 2 == 0 and all(
        middle[i] == "-u" and re.fullmatch(r"[A-Z0-9_]+", middle[i + 1]) for i in range(0, len(middle), 2)
    )
    if last[: len(head)] != head or last[len(last) - len(tail) :] != tail or not pairs_ok:
        errors.append(
            "api start command must end with `exec setpriv --reuid=momo --regid=momo "
            "--init-groups env -u … HOME=/home/momo momo-rust-entrypoint api`: %r" % (last,)
        )
    dropped = {middle[i + 1] for i in range(0, len(middle), 2)} if pairs_ok else set()
    must_drop = {"MIGRATE_DATABASE_URL", "POSTGRES_PASSWORD", "MOMO_INITIAL_OWNER_PASSWORD"} | {
        name for name in api_vars if name.endswith("_POSTGRES_PASSWORD")
    }
    if not must_drop <= dropped:
        errors.append(
            "api start command keeps pre-deploy secrets in the server env "
            "(env -u missing): %s" % ",".join(sorted(must_drop - dropped))
        )
    return errors


def predeploy_errors(api: dict) -> list[str]:
    errors: list[str] = []
    pre = api.get("preDeployCommand")
    script = shell_script(pre[0]) if isinstance(pre, list) and len(pre) == 1 else None
    if script is None:
        return [
            "api preDeploy must be one `/bin/sh -c '…'` string (VAR=… cmd && … "
            "needs a shell): %r" % (pre,)
        ]
    commands = shell_commands(script)
    roles = ["run", "env", "DATABASE_URL=$MIGRATE_DATABASE_URL", "MOMO_RUNTIME_ROLE_PROVISION=1", "/usr/local/bin/momo-migrate"]
    migrate = [
        "run",
        "env",
        "DATABASE_URL=$MIGRATE_DATABASE_URL",
        "MOMO_BOOTSTRAP_RUNTIME_ROLES=0",
        "MOMO_ENV=${MOMO_MIGRATE_ENV:-development}",
        "/usr/local/bin/momo-migrate",
    ]
    if len(commands) < 2 or find_sequence(commands[-2:], [(ANY, roles), ("&&", migrate)]) != 0:
        errors.append(
            "api preDeploy must end with roles (MOMO_RUNTIME_ROLE_PROVISION=1) && "
            "migrate (MOMO_BOOTSTRAP_RUNTIME_ROLES=0), both on MIGRATE_DATABASE_URL via run"
        )
    run_def = [
        (ANY, ["run()", "{", "if", "[", "$(id -u)", "=", "0", "]"]),
        (";", ["then"] + SETPRIV + ["env", "HOME=/home/momo", "$@"]),
        (";", ["else", "$@"]),
        (";", ["fi"]),
        (";", ["}"]),
    ]
    if find_sequence(commands, run_def) < 0:
        errors.append(
            "api preDeploy must drop to momo when root (run() { if root: setpriv "
            "--reuid=momo --regid=momo --init-groups …; else as is; }) — "
            "RAILWAY_RUN_UID=0 makes pre-deploy root too"
        )
    return errors


def push_start_errors(service: str, svc: dict, key_var: str, path_var: str) -> list[str]:
    errors: list[str] = []
    prefix = "%s start command:" % service
    commands = shell_commands(shell_script(svc.get("startCommand")))
    if not commands or commands[0][1] != ["set", "-eu"]:
        errors.append("%s must begin with `set -eu`" % prefix)
    umask = find_command(commands, ["umask", "077"])
    guard = find_sequence(
        commands,
        refusal(
            [
                ["[", "-d", "/dev/shm", "]"],
                ["[", "-w", "/dev/shm", "]"],
                ["[", "$(stat -f -c %T /dev/shm)", "=", "tmpfs", "]"],
            ]
        ),
    )
    keyfile = next(
        (i for i, (_, w) in enumerate(commands) if len(w) == 1 and w[0].startswith("k=")), -1
    )
    write = find_sequence(
        commands, [(ANY, ["printf", "%s", "$" + key_var]), ("|", ["base64", "-d", ">$k"])]
    )
    nonempty = find_command(commands, ["[", "-s", "$k", "]"])
    unset = find_command(commands, ["unset", key_var])
    export = find_command(commands, ["export", path_var + "=$k"])
    last = len(commands) - 1
    if write < 0 or nonempty < 0 or not write < nonempty:
        errors.append(
            "%s key must be decoded with printf %%s \"$%s\" | base64 -d >\"$k\" and checked non-empty"
            % (prefix, key_var)
        )
        return errors
    if umask < 0 or umask > write:
        errors.append("%s umask 077 must come before the key is written" % prefix)
    if guard < 0 or guard > write:
        errors.append(
            "%s /dev/shm must be checked as a writable tmpfs (exit 78) before the key is written" % prefix
        )
    if keyfile < 0 or not commands[keyfile][1][0].startswith("k=/dev/shm/") or keyfile > write:
        errors.append("%s key file must be k=/dev/shm/… (tmpfs) before the write" % prefix)
    if unset < 0 or not nonempty < unset < last:
        errors.append("%s %s must be unset before exec" % (prefix, key_var))
    if export < 0 or not nonempty < export < last:
        errors.append("%s %s must be exported as \"$k\" before exec" % (prefix, path_var))
    return errors


def centrifugo_errors(services: dict, centrifugo_json: dict, compose: str) -> list[str]:
    errors: list[str] = []
    errors.extend(centrifugo_no_compression_errors(centrifugo_json, compose, services))
    cent = services["centrifugo"]
    cent_vars = cent.get("variables") if isinstance(cent.get("variables"), dict) else {}
    for name, value in CENTRIFUGO_MAP.items():
        if cent_vars.get(name) != value:
            errors.append(
                "centrifugo %s %r != %r (v6 reads only its own names)"
                % (name, cent_vars.get(name), value)
            )
    unexpected = sorted(k for k in cent_vars if k.startswith("CENTRIFUGO_") and k not in CENTRIFUGO_ALLOWED)
    if "CENTRIFUGO_PORT" in cent_vars:
        errors.append("centrifugo CENTRIFUGO_PORT is not a v6 key")
    elif unexpected:
        errors.append("centrifugo has unreviewed CENTRIFUGO_* keys: %s" % ",".join(unexpected))
    want_cent_image = compose_image(compose, "centrifugo")
    if cent.get("image") != want_cent_image:
        errors.append("centrifugo image %r != compose %r" % (cent.get("image"), want_cent_image))

    # The literals stand in for the mounted infra/centrifugo.json: same settings.
    channel = centrifugo_json.get("channel") or {}
    subscribe = ((channel.get("proxy") or {}).get("subscribe")) or {}
    client = centrifugo_json.get("client") or {}
    try:
        namespaces = json.loads(cent_vars.get("CENTRIFUGO_CHANNEL_NAMESPACES", "null"))
    except json.JSONDecodeError:
        namespaces = None
    if namespaces != channel.get("namespaces"):
        errors.append("centrifugo CENTRIFUGO_CHANNEL_NAMESPACES != infra/centrifugo.json channel.namespaces")
    errors.extend(online_namespace_errors(channel.get("namespaces"), "infra/centrifugo.json"))
    errors.extend(online_namespace_errors(namespaces, "centrifugo CENTRIFUGO_CHANNEL_NAMESPACES"))
    api = services["api"]
    endpoint_path = urlparse(str(subscribe.get("endpoint", ""))).path
    want_endpoint = "http://%s:%s%s" % (api.get("privateHostname"), api.get("port"), endpoint_path)
    if not endpoint_path or cent_vars.get("CENTRIFUGO_CHANNEL_PROXY_SUBSCRIBE_ENDPOINT") != want_endpoint:
        errors.append(
            "centrifugo CENTRIFUGO_CHANNEL_PROXY_SUBSCRIBE_ENDPOINT %r != %r (api privateHostname:port + infra/centrifugo.json path)"
            % (cent_vars.get("CENTRIFUGO_CHANNEL_PROXY_SUBSCRIBE_ENDPOINT"), want_endpoint)
        )
    want_meta = json.dumps(bool(subscribe.get("include_connection_meta")))
    if cent_vars.get("CENTRIFUGO_CHANNEL_PROXY_SUBSCRIBE_INCLUDE_CONNECTION_META") != want_meta:
        errors.append(
            "centrifugo CENTRIFUGO_CHANNEL_PROXY_SUBSCRIBE_INCLUDE_CONNECTION_META %r != %r (infra/centrifugo.json)"
            % (cent_vars.get("CENTRIFUGO_CHANNEL_PROXY_SUBSCRIBE_INCLUDE_CONNECTION_META"), want_meta)
        )
    want_token = json.dumps(bool((client.get("subscription_token") or {}).get("enabled")))
    if cent_vars.get("CENTRIFUGO_CLIENT_SUBSCRIPTION_TOKEN_ENABLED") != want_token:
        errors.append(
            "centrifugo CENTRIFUGO_CLIENT_SUBSCRIPTION_TOKEN_ENABLED %r != %r (infra/centrifugo.json)"
            % (cent_vars.get("CENTRIFUGO_CLIENT_SUBSCRIPTION_TOKEN_ENABLED"), want_token)
        )
    want_headers = set(((subscribe.get("http") or {}).get("static_headers") or {}).keys())
    try:
        got_headers = set(
            json.loads(
                REF_RE.sub("x", cent_vars.get("CENTRIFUGO_CHANNEL_PROXY_SUBSCRIBE_HTTP_STATIC_HEADERS", "{}"))
            ).keys()
        )
    except json.JSONDecodeError:
        got_headers = set()
    if got_headers != want_headers:
        errors.append(
            "centrifugo proxy static header names %s != infra/centrifugo.json %s"
            % (sorted(got_headers), sorted(want_headers))
        )
    return errors


def hermes_errors(services: dict, compose: str, repo_root: Path) -> list[str]:
    """The same-server Hermes (ADR-0203 D6/D8/D9): private, digest-pinned, gate-first, no oort secret."""
    errors: list[str] = []
    hermes = services["hermes"]
    variables = hermes.get("variables") or {}
    image = hermes.get("image")
    twin_image = compose_image(compose, "hermes")
    if not isinstance(image, str) or not re.search(r"@sha256:[0-9a-f]{64}$", image):
        errors.append("hermes image %r must be pinned by an index digest (@sha256:…)" % (image,))
    elif image != twin_image:
        errors.append("hermes image %r != the compose hermes image %r" % (image, twin_image))
    if hermes.get("public") is not False:
        errors.append("hermes public must be exactly false (a string or a missing key is not)")
    extra_keys = sorted(set(hermes) - HERMES_KEYS)
    if extra_keys:
        errors.append("hermes has keys the catalog does not review (domain? replicas? restart?): %s" % ",".join(extra_keys))
    shas = []
    for name in ("lockgate.py", "plugins/oort-image-guard/__init__.py",
                 "plugins/oort-image-guard/plugin.yaml", "login_relay.py", "mcp_login_probe.py"):
        try:
            shas.append(hashlib.sha256((repo_root / "infra" / "hermes" / name).read_bytes()).hexdigest())
        except OSError as exc:
            errors.append("infra/hermes/%s unreadable: %s" % (name, exc.__class__.__name__))
    config_shas = hermes_config_shas(repo_root, errors)
    errors.extend(hermes_extra_model_errors(repo_root))
    if len(shas) == 5 and config_shas:
        diff = canonical_diff(shell_commands(shell_script(hermes.get("startCommand"))), hermes_canonical(config_shas, *shas))
        if diff:
            errors.append(
                "hermes start command is not the canonical command list (gate-first, fail-closed, config pinned to the sha256 LIST of "
                "`render_model_config.py --catalog` (the default config, the default config with the team model fragment and a connector-mode config for each model fragment), gate and "
                "the two image-guard plugin files pinned to the sha256 of lockgate.py and plugins/oort-image-guard/*, the plugin "
                "installed before the gate; the login relay block only with a key, its two files pinned the same way, key variables "
                "unset before exec): %s" % diff
            )
    if (hermes.get("volume") or {}).get("mountPath") != HERMES_DATA:
        errors.append("hermes volume mountPath %r != %s" % ((hermes.get("volume") or {}).get("mountPath"), HERMES_DATA))
    if hermes.get("port") != HERMES_PORT or variables.get("API_SERVER_PORT") != str(HERMES_PORT):
        errors.append("hermes port and API_SERVER_PORT must be %d" % HERMES_PORT)
    if variables.get("API_SERVER_ENABLED") != "true":
        errors.append("hermes API_SERVER_ENABLED must be true")
    if variables.get("API_SERVER_HOST") != "0.0.0.0":
        errors.append(
            "hermes API_SERVER_HOST must be 0.0.0.0 (an environment created after 2025-10-16 resolves "
            "internal names to IPv4 and IPv6; `::` is runtime-unverified, ADR-0203 D9)"
        )
    if variables.get("API_SERVER_KEY") != HERMES_SHARED_KEY:
        errors.append("hermes API_SERVER_KEY %r must be %s" % (variables.get("API_SERVER_KEY"), HERMES_SHARED_KEY))
    for forbidden in ("API_SERVER_CORS_ORIGINS", "HERMES_YOLO_MODE", "HERMES_DASHBOARD"):
        if forbidden in variables:
            errors.append("hermes must not set %s (lock gate invariant)" % forbidden)
    if variables.get("HERMES_LOGIN_RELAY_KEY") != HERMES_RELAY_SHARED_KEY:
        errors.append(
            "hermes HERMES_LOGIN_RELAY_KEY %r must be %s (its own shared secret, not the chat key)"
            % (variables.get("HERMES_LOGIN_RELAY_KEY"), HERMES_RELAY_SHARED_KEY)
        )
    for name in hermes_b64_names():
        if not str(variables.get(name, "")).startswith("<operator:"):
            errors.append("hermes %s must be an <operator: …> placeholder (base64 of the repo file)" % name)
    if HERMES_PART_CHARS > RAILWAY_VARIABLE_MAX:
        errors.append("HERMES_PART_CHARS %d is over the Railway limit %d" % (HERMES_PART_CHARS, RAILWAY_VARIABLE_MAX))
    for name, rel, _ in HERMES_B64_FILES:
        try:
            chars = 4 * ((len((repo_root / "infra" / "hermes" / rel).read_bytes()) + 2) // 3)
        except OSError:
            continue  # named above: the sha256 pass already reported the unreadable file
        declared = sum(1 for part in hermes_part_names(name) if part in variables)
        if chars > declared * HERMES_PART_CHARS:
            errors.append(
                "hermes %s does not fit: infra/hermes/%s is %d base64 characters and the catalog has %d variable(s) of %d (Railway refuses "
                "a value over %d): add a part to HERMES_B64_FILES, the start command, the catalog and the README table"
                % (name, rel, chars, declared, HERMES_PART_CHARS, RAILWAY_VARIABLE_MAX)
            )
    if hermes.get("healthcheckPath") is not None:
        errors.append("hermes healthcheckPath is runtime-unverified on Railway; leave it unset")
    base = "http://%s:%d/v1" % (hermes.get("privateHostname"), HERMES_PORT)
    if hermes.get("privateHostname") != "hermes.railway.internal":
        errors.append("hermes privateHostname must be hermes.railway.internal")
    for role in ("api", "agent-worker"):
        got = (services[role].get("variables") or {})
        want = {
            "HERMES_BASE_URL": base,
            "HERMES_API_KEY": HERMES_SHARED_KEY,
            "AGENT_PROVIDER_ALLOW_LOCAL_LOOPBACK": "1",
            # exact host, never a wildcard (ADR-0004 증보 2026-09-08)
            "AGENT_PROVIDER_LOCAL_HOSTS": hermes.get("privateHostname"),
        }
        # ADR-0201 증보 v4 G4: the three declarations, on BOTH roles, as the team default mode ships them.
        want.update(COHOSTED_DECLARATIONS)
        if role == "api":
            # #4079: the login relay (api only): the sidecar's private address and its own shared key.
            want["HERMES_LOGIN_RELAY_URL"] = "http://%s:8643" % hermes.get("privateHostname")
            want["HERMES_LOGIN_RELAY_KEY"] = HERMES_RELAY_SHARED_KEY
        for var, value in want.items():
            if got.get(var) != value:
                errors.append("%s %s %r must be %r (same-server Hermes wiring)" % (role, var, got.get(var), value))
    for var in ("HERMES_LOGIN_RELAY_URL", "HERMES_LOGIN_RELAY_KEY"):
        if var in (services["agent-worker"].get("variables") or {}):
            errors.append("agent-worker must not carry %s (the login relay is api only, #4079)" % var)
    errors.extend(cohosted_declaration_errors(services, compose))
    errors.extend(hermes_kind_errors(services))
    return errors


def cohosted_declaration_errors(services: dict, compose: str) -> list[str]:
    """ADR-0201 증보 v4 P2 G4 (#5369, review RM1/RM2): api and agent-worker carry the SAME THREE `OORT_COHOSTED_AGENT_*`
    declarations — in this catalog (same value) and in compose (same expression). Both directions are an error: a
    variable only api has, only the worker has, or with a different value on each, would let the worker judge a mode
    api does not see (the connection-mode check on the worker is only as good as this equality). The old K-S2 rule
    (\"agent-worker must not carry OORT_COHOSTED_AGENT_*\") is gone: with the variables on api alone, the worker's
    \"no connection variable\" was true in connection mode too and separated nothing."""
    errors: list[str] = []
    api = services["api"].get("variables") or {}
    worker = services["agent-worker"].get("variables") or {}
    for var in COHOSTED_DECLARATIONS:
        for role, got in (("api", api), ("agent-worker", worker)):
            if var not in got:
                errors.append(
                    "%s %s is missing: api and agent-worker must carry the same three OORT_COHOSTED_AGENT_* "
                    "declarations (ADR-0201 증보 v4 G4, K-S2 flipped)" % (role, var)
                )
        if var in api and var in worker and api[var] != worker[var]:
            errors.append(
                "api and agent-worker must carry the same %s: api %r, agent-worker %r "
                "(ADR-0201 증보 v4 G4, K-S2 flipped)" % (var, api[var], worker[var])
            )
    expressions = compose_env_values(compose)
    for var in COHOSTED_DECLARATIONS:
        api_expr = expressions.get("api", {}).get(var)
        worker_expr = expressions.get("agent-worker", {}).get(var)
        if api_expr is None or worker_expr is None:
            errors.append(
                "compose api/agent-worker %s must be set on both services (api %r, agent-worker %r; "
                "ADR-0201 증보 v4 G4, K-S2 flipped)" % (var, api_expr, worker_expr)
            )
        elif api_expr != worker_expr:
            errors.append(
                "compose api and agent-worker must declare the same expression for %s: api %r, agent-worker %r "
                "(ADR-0201 증보 v4 G4, K-S2 flipped)" % (var, api_expr, worker_expr)
            )
    return errors


# ADR-0201 증보 v4.5 (#5685, #5702): with the operator ceiling unset meaning "no ceiling", the only operator-side latch that keeps
# the shipped template from opening the Hermes delegation by itself is that it declares no Hermes kind. A kind declaration with
# a value (on either role) would make the first release with the delegation active by itself; absent or empty both pass.
HERMES_KIND_DECLARATIONS = ("OORT_COHOSTED_AGENT_SEARCH_TOOL", "OORT_COHOSTED_AGENT_IMAGE_TOOL")


def hermes_kind_errors(services: dict) -> list[str]:
    errors: list[str] = []
    for role in ("api", "agent-worker"):
        got = services[role].get("variables") or {}
        for var in HERMES_KIND_DECLARATIONS:
            if got.get(var, "") != "":
                errors.append(
                    "%s %s is %r: the template declares no Hermes kind (an empty kind declaration is what keeps the "
                    "delegation closed now that an unset operator ceiling means no ceiling; ADR-0201 증보 v4.5, #5685)"
                    % (role, var, got.get(var))
                )
    return errors


SELF_MEDIA_VAR = "OORT_SELF_MEDIA_ORIGIN"
SELF_MEDIA_SERVICES = ("agent-worker", "hermes")


def self_media_errors(services: dict) -> list[str]:
    """#4820 C2a (owner 10-30 decision): the origin of the requester's short-lived photo address reaches exactly two services.

    agent-worker builds the address under it and hermes' image guard lets `image_url` carry exactly that origin, so both
    hold the one value `https://${{shared.OORT_SITE_ADDRESS}}` (the edge's own host; lockgate.py refuses anything that is not
    that shape) and no other service has the variable by name or by reference. It is a separate name on purpose:
    MOMO_PUBLIC_BASE_URL stays api only (ADR-0205 D1, see github_errors)."""
    errors: list[str] = []
    for name in SELF_MEDIA_SERVICES:
        got = (services[name].get("variables") or {}).get(SELF_MEDIA_VAR)
        if got != PUBLIC_BASE_VALUE:
            errors.append(
                "%s %s %r must be %s (the one origin the image guard accepts; without it no photo address is minted)"
                % (name, SELF_MEDIA_VAR, got, PUBLIC_BASE_VALUE)
            )
    for name, svc in services.items():
        if name not in SELF_MEDIA_SERVICES and SELF_MEDIA_VAR in (svc.get("variables") or {}):
            errors.append("%s must not carry %s (agent-worker and hermes only, #4820 C2a)" % (name, SELF_MEDIA_VAR))
    return errors


API_INTERNAL_VAR = "OORT_API_INTERNAL_ORIGIN"


def api_internal_errors(services: dict) -> list[str]:
    """#4934 (ADR-0151 증보 3): agent-worker reads a requester's attachment THROUGH the api, at the api's private address.

    A Railway volume attaches to one service, so the `local` archive is api's alone. The worker mints a single-use address
    in the database and spends it itself at `{origin}/v1/self-media/{ws}/{token}`; the origin is the api's own declaration
    (`privateHostname` + `port`, plain http on the private network), never the public edge (the single-use credential would
    otherwise travel the internet to reach the service next door) and never derived from anything else. Only agent-worker
    carries the name: no other service has a business reading a requester's picture."""
    errors: list[str] = []
    api = services["api"]
    want = "http://%s:%s" % (api.get("privateHostname"), api.get("port"))
    got = (services["agent-worker"].get("variables") or {}).get(API_INTERNAL_VAR)
    if got != want:
        errors.append(
            "agent-worker %s %r must be %s (the api's own private address; without it the worker cannot read "
            "a requester's picture on Railway, #4934)" % (API_INTERNAL_VAR, got, want)
        )
    for name, svc in services.items():
        if name != "agent-worker" and API_INTERNAL_VAR in (svc.get("variables") or {}):
            errors.append("%s must not carry %s (agent-worker only, #4934)" % (name, API_INTERNAL_VAR))
    return errors


HOSTED_STRICT_VAR = "OORT_HOSTED_MEDIA_STRICT"
MEDIA_STRICT_VAR = "HERMES_MEDIA_DELIVERY_STRICT"


def hosted_media_strict_errors(services: dict) -> list[str]:
    """#4820 C2b 3부 (ADR-0218 G3.7 (b)): the two halves of the hosted expression door, one on each service.

    hermes carries the literal `1`: lockgate.py refuses to start the picture tool without exactly that (and refuses the name
    in the volume's .env), so a template without it would be a Hermes that cannot boot. agent-worker carries the operator's
    attestation EMPTY: the template never attests for the operator, the door opens only when someone sets `1` there (a worker
    cannot see Hermes, so an attestation shipped in the template would be a claim nobody made). No other service has either
    name."""
    errors: list[str] = []
    got = (services["hermes"].get("variables") or {}).get(MEDIA_STRICT_VAR)
    if got != "1":
        errors.append(
            "hermes %s %r must be '1' (lockgate.py refuses to start the picture tool without exactly that)"
            % (MEDIA_STRICT_VAR, got)
        )
    got = (services["agent-worker"].get("variables") or {}).get(HOSTED_STRICT_VAR)
    if got != "":
        errors.append(
            "agent-worker %s %r must be present and empty (the template does not attest strict media delivery for the "
            "operator; the hosted door opens only on an operator's exact 1)" % (HOSTED_STRICT_VAR, got)
        )
    for name, svc in services.items():
        variables = svc.get("variables") or {}
        if name != "hermes" and MEDIA_STRICT_VAR in variables:
            errors.append("%s must not carry %s (hermes only, #4820 C2b)" % (name, MEDIA_STRICT_VAR))
        if name != "agent-worker" and HOSTED_STRICT_VAR in variables:
            errors.append("%s must not carry %s (agent-worker only, #4820 C2b)" % (name, HOSTED_STRICT_VAR))
    return errors


# ADR-0245 (#8097): what both templates ship for the worker's seats. name -> (value, why no other).
WORKER_SEATS = {
    "WORKER_TURN_SEATS": ("1", "one turn at a time until an operator has measured more"),
    "WORKER_DB_MAX_CONNECTIONS": ("", "the pool is worked out from the seats; a number would keep it from growing with them"),
    "HERMES_CALLS_MAX": ("1", "the same-server Hermes is one small machine"),
}
DRAINING_VAR = "RAILWAY_DEPLOYMENT_DRAINING_SECONDS"
DRAINING_SECONDS = 15  # a stopped worker needs up to 12 to put its jobs back in line (CQ5)


def worker_seats_errors(services: dict, compose: str) -> list[str]:
    """ADR-0245 CQ1 · CQ5 · CQ6 (#8097): the three values reach agent-worker, and only it, on Railway and in compose alike;
    and both give a stopped worker the time it needs. Without that nothing is lost, but the jobs it held wait five minutes."""
    errors: list[str] = []
    worker_vars = services["agent-worker"].get("variables") or {}
    compose_vars = compose_env_values(compose).get("agent-worker", {})
    for var, (want, why) in WORKER_SEATS.items():
        if worker_vars.get(var) != want:
            errors.append("agent-worker %s %r must be %r (%s)" % (var, worker_vars.get(var), want, why))
        passed = "${%s:-%s}" % (var, want)
        if compose_vars.get(var) != passed:
            errors.append("compose agent-worker %s %r must be %s (%s)" % (var, compose_vars.get(var), passed, why))
    if worker_vars.get(DRAINING_VAR) != str(DRAINING_SECONDS):
        errors.append(
            "agent-worker %s %r must be '%d' (Railway kills a stopped service at once by default)"
            % (DRAINING_VAR, worker_vars.get(DRAINING_VAR), DRAINING_SECONDS)
        )
    block = re.search(r"(?ms)^  agent-worker:\s*$(.*?)(?=^  [A-Za-z0-9_-]+:\s*$|\Z)", compose)
    grace = re.search(r"(?m)^    stop_grace_period: (\d+)s$", block.group(1)) if block else None
    if grace is None or int(grace.group(1)) < DRAINING_SECONDS:
        errors.append("compose agent-worker stop_grace_period must be at least %ds (docker kills after 10)" % DRAINING_SECONDS)
    for name, svc in services.items():
        carried = sorted(set(svc.get("variables") or {}) & (set(WORKER_SEATS) | {DRAINING_VAR}))
        if name != "agent-worker" and carried:
            errors.append("%s must not carry %s (agent-worker only, ADR-0245)" % (name, ",".join(carried)))
    return errors


GITHUB_KEY_SERVICES = ("api", "agent-worker")


def github_errors(services: dict) -> list[str]:
    """ADR-0205 / #4221: the public address reaches api only and the GitHub App key reaches api and agent-worker
    only (ADR-0205 증보 2026-12-10 §2-3, #6853: the worker's single GitHub gate opens the App key), in the one shape
    each accepts.

    The compose-twin rule already refuses a name a service's compose twin does not set, but it cannot see a service
    that is not in COMPOSE_TWINS, and it never asks api for the two variables at all (an api that lost them turns the
    whole GitHub surface into a silent 503/409). Every service of the catalog is walked here, by name and by
    `${{shared.GITHUB_APP_MASTER_KEY}}` reference."""
    errors: list[str] = []
    api_vars = services["api"].get("variables") or {}
    if api_vars.get(GITHUB_KEY_VAR) != GITHUB_KEY_VALUE:
        errors.append(
            "api %s %r must be %s (without it the GitHub routes answer 503)"
            % (GITHUB_KEY_VAR, api_vars.get(GITHUB_KEY_VAR), GITHUB_KEY_VALUE)
        )
    worker_vars = services["agent-worker"].get("variables") or {}
    if worker_vars.get(GITHUB_KEY_VAR) != GITHUB_KEY_VALUE:
        errors.append(
            "agent-worker %s %r must be %s (its single GitHub gate opens the App key, ADR-0205 증보 2026-12-10 §2-3)"
            % (GITHUB_KEY_VAR, worker_vars.get(GITHUB_KEY_VAR), GITHUB_KEY_VALUE)
        )
    if api_vars.get(PUBLIC_BASE_VAR) != PUBLIC_BASE_VALUE:
        errors.append(
            "api %s %r must be %s (an absolute https origin on the one host the operator declared for this edge; "
            "the api ignores anything else and the GitHub App registration answers 409 public_address_required)"
            % (PUBLIC_BASE_VAR, api_vars.get(PUBLIC_BASE_VAR), PUBLIC_BASE_VALUE)
        )
    for name, svc in services.items():
        if name == "api":
            continue
        for var, value in (svc.get("variables") or {}).items():
            refs = [ref.strip() for ref in REF_RE.findall(str(value))]
            named = var == GITHUB_KEY_VAR or "shared.%s" % GITHUB_KEY_VAR in refs
            # agent-worker may hold it under its own name only (checked above); any other name or service is red.
            if named and not (name in GITHUB_KEY_SERVICES and var == GITHUB_KEY_VAR):
                errors.append(
                    "%s %s: %s reaches api and agent-worker only (it opens the App's stored private key, "
                    "ADR-0205 증보 2026-12-10 invariant 2; ADR-0203 D6-2: the Hermes service and the other workers "
                    "hold no oort secret)"
                    % (name, var, GITHUB_KEY_VAR)
                )
            if var == PUBLIC_BASE_VAR:
                errors.append(
                    "%s %s: %s belongs to api only (the address GitHub is told to call; no other service reads it)"
                    % (name, var, PUBLIC_BASE_VAR)
                )
    return errors


INSTANCE_ID_VAR = "MOMO_INSTANCE_ID"
INSTANCE_ID_VALUE = "${{shared.MOMO_INSTANCE_ID}}"
INSTANCE_ID_SERVICES = ("api", "agent-worker")


def instance_id_errors(services: dict, compose: str) -> list[str]:
    """ADR-0146 / ADR-0228 D4 (#6552): api and agent-worker must read the same
    installation identifier source — `${{shared.MOMO_INSTANCE_ID}}` in railway.json
    and identical `${MOMO_INSTANCE_ID:-}` expressions in docker-compose.rust.yml —
    so v2 model-vault bindings sealed by api open identically in agent-worker.
    No other service carries the variable."""
    errors: list[str] = []
    for role in INSTANCE_ID_SERVICES:
        got = (services[role].get("variables") or {}).get(INSTANCE_ID_VAR)
        if got != INSTANCE_ID_VALUE:
            errors.append(
                "%s %s %r must be %s (api and agent-worker must share one installation identifier source, #6552)"
                % (role, INSTANCE_ID_VAR, got, INSTANCE_ID_VALUE)
            )
    for name, svc in services.items():
        if name not in INSTANCE_ID_SERVICES and INSTANCE_ID_VAR in (svc.get("variables") or {}):
            errors.append(
                "%s must not carry %s (api and agent-worker only, #6552)"
                % (name, INSTANCE_ID_VAR)
            )
    expressions = compose_env_values(compose)
    api_expr = expressions.get("api", {}).get(INSTANCE_ID_VAR)
    worker_expr = expressions.get("agent-worker", {}).get(INSTANCE_ID_VAR)
    if api_expr is None or worker_expr is None:
        errors.append(
            "compose api/agent-worker %s must be set on both services (api %r, agent-worker %r; #6552)"
            % (INSTANCE_ID_VAR, api_expr, worker_expr)
        )
    elif api_expr != worker_expr or api_expr != "${%s:-}" % INSTANCE_ID_VAR:
        errors.append(
            "compose api and agent-worker must declare the same expression for %s: api %r, agent-worker %r (#6552)"
            % (INSTANCE_ID_VAR, api_expr, worker_expr)
        )
    return errors


SEAL_ORIGIN_VAR = "MODEL_VAULT_SEAL_ORIGIN"
SEAL_HOST_VAR = "MODEL_VAULT_SEAL_HOST"
SEAL_PORT_VAR = "MODEL_VAULT_SEAL_PORT"
SEAL_AUTH_VAR = "MODEL_VAULT_INTERNAL_AUTH_KEY"
SEAL_AUTH_VALUE = "${{shared.MODEL_VAULT_INTERNAL_AUTH_KEY}}"
SEAL_SERVICES = ("api", "agent-worker")


def compose_service_has_ports(compose_text: str, service: str) -> bool:
    """True when `services.<service>` declares a `ports:` key in docker-compose."""
    in_services = False
    in_target = False
    for line in compose_text.splitlines():
        if re.match(r"^\S", line):
            in_services = bool(re.match(r"^services:\s*$", line))
            in_target = False
            continue
        if not in_services:
            continue
        match = re.match(r"^  ([A-Za-z0-9_-]+):\s*$", line)
        if match:
            in_target = match.group(1) == service
            continue
        if in_target and re.match(r"^    ports:\s*(?:#.*)?$", line):
            return True
    return False


def compose_publishes_port(compose: str, port_token: str) -> bool:
    """Return True if ANY service in compose publishes a port containing `port_token`."""
    in_ports = False
    for line in compose.splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if re.match(r"^    ports:\s*(?:#.*)?$", line):
            in_ports = True
            continue
        if in_ports and not line.startswith("      "):
            in_ports = False
        if in_ports and port_token in stripped:
            return True
    return False


def model_vault_seal_errors(services: dict, compose: str, repo_root: Path) -> list[str]:
    """ADR-0228 D4 금1 ②-1 (#6665): private-only internal model vault seal door.

    * agent-worker stays strictly private (`public: false`, 0 published ports in compose)
      and exposes the seal door ONLY on its private hostname + port (8091).
    * api dials `http://<agent-worker.privateHostname>:<port>` (never a public edge).
    * MODEL_VAULT_INTERNAL_AUTH_KEY reaches api and agent-worker ONLY (never hermes,
      relay, webhook-sender, etc.) and never reuses PROVIDER_LINK_MASTER_KEY.
    * compose api & agent-worker carry matching expressions and 0 published ports on agent-worker.
    """
    errors: list[str] = []
    worker = services["agent-worker"]
    api_vars = services["api"].get("variables") or {}
    worker_vars = worker.get("variables") or {}

    master = "PROVIDER_LINK_MASTER_KEY"
    if worker_vars.get(master) != "<sealed: independent agent-worker model master>":
        errors.append("agent-worker requires a service-local sealed model master")
    for name, service in services.items():
        for key, value in (service.get("variables") or {}).items():
            if master in str(value) or (master in key and name != "agent-worker"):
                errors.append(f"{name}: model master must reach agent-worker only")

    # Check renamed references and the T3 overlay too. Rendered service
    # environments are checked independently in test_self_host_env_modes.sh.
    readers = []
    for source in (compose, (repo_root / "infra/rust/t3.override.yml").read_text()):
        service = None
        for raw in source.splitlines():
            line = raw.split("#", 1)[0].rstrip()
            match = re.fullmatch(r"  ([\w-]+):", line)
            if match:
                service = match.group(1)
            if master in line:
                errors.append(f"compose {service}: model master must not come from shared env")
            if "OORT_MODEL_VAULT_ENV_FILE" in line or ".model.secrets.env" in line:
                readers.append(service)
    if readers != ["agent-worker"] or not re.search(
        r"(?m)^    env_file:\n      - path: \$\{OORT_MODEL_VAULT_ENV_FILE:-/dev/null\}\n        required: false$", compose
    ):
        errors.append("compose worker-only model file missing or exposed")

    if worker.get("public") is not False:
        errors.append("agent-worker public must be strictly false (internal seal door must never be public, #6665)")
    worker_host = worker.get("privateHostname")
    worker_port = worker.get("port")
    if worker_host != "agent-worker.railway.internal" or worker_port != 8091:
        errors.append(
            "agent-worker privateHostname/port (%r, %r) must be ('agent-worker.railway.internal', 8091) (#6665)"
            % (worker_host, worker_port)
        )
    want_origin = "http://%s:%s" % (worker_host, worker_port)
    if api_vars.get(SEAL_ORIGIN_VAR) != want_origin:
        errors.append(
            "api %s %r must be %s (agent-worker's private seal door; never a public edge, #6665)"
            % (SEAL_ORIGIN_VAR, api_vars.get(SEAL_ORIGIN_VAR), want_origin)
        )
    if worker_vars.get(SEAL_HOST_VAR) != "0.0.0.0":
        errors.append(
            "agent-worker %s %r must be '0.0.0.0' (#6665)"
            % (SEAL_HOST_VAR, worker_vars.get(SEAL_HOST_VAR))
        )
    if worker_vars.get(SEAL_PORT_VAR) != str(worker_port):
        errors.append(
            "agent-worker %s %r must match port %r (#6665)"
            % (SEAL_PORT_VAR, worker_vars.get(SEAL_PORT_VAR), str(worker_port))
        )
    for role in SEAL_SERVICES:
        got = (services[role].get("variables") or {}).get(SEAL_AUTH_VAR)
        if got != SEAL_AUTH_VALUE:
            errors.append(
                "%s %s %r must be %s (distinct from PROVIDER_LINK_MASTER_KEY, #6665)"
                % (role, SEAL_AUTH_VAR, got, SEAL_AUTH_VALUE)
            )
    for name, svc in services.items():
        sv = svc.get("variables") or {}
        if name != "api" and SEAL_ORIGIN_VAR in sv:
            errors.append("%s must not carry %s (api only, #6665)" % (name, SEAL_ORIGIN_VAR))
        if name != "agent-worker" and (SEAL_HOST_VAR in sv or SEAL_PORT_VAR in sv):
            errors.append("%s must not carry %s/%s (agent-worker only, #6665)" % (name, SEAL_HOST_VAR, SEAL_PORT_VAR))
        if name not in SEAL_SERVICES:
            for var, val in sv.items():
                refs = [ref.strip() for ref in REF_RE.findall(str(val))]
                if var == SEAL_AUTH_VAR or ("shared.%s" % SEAL_AUTH_VAR) in refs:
                    errors.append(
                        "%s %s: %s reaches api and agent-worker only (#6665)"
                        % (name, var, SEAL_AUTH_VAR)
                    )

    expressions = compose_env_values(compose)
    api_origin_expr = expressions.get("api", {}).get(SEAL_ORIGIN_VAR)
    if api_origin_expr != "${%s-http://agent-worker:8091}" % SEAL_ORIGIN_VAR:
        errors.append(
            "compose api %s %r must be '${MODEL_VAULT_SEAL_ORIGIN-http://agent-worker:8091}' (#6665)"
            % (SEAL_ORIGIN_VAR, api_origin_expr)
        )
    worker_host_expr = expressions.get("agent-worker", {}).get(SEAL_HOST_VAR)
    worker_port_expr = expressions.get("agent-worker", {}).get(SEAL_PORT_VAR)
    if worker_host_expr != "${%s:-0.0.0.0}" % SEAL_HOST_VAR or worker_port_expr != "${%s:-8091}" % SEAL_PORT_VAR:
        errors.append(
            "compose agent-worker %s/%s (%r, %r) must bind 0.0.0.0:8091 on private network (#6665)"
            % (SEAL_HOST_VAR, SEAL_PORT_VAR, worker_host_expr, worker_port_expr)
        )
    api_auth_expr = expressions.get("api", {}).get(SEAL_AUTH_VAR)
    worker_auth_expr = expressions.get("agent-worker", {}).get(SEAL_AUTH_VAR)
    if api_auth_expr is None or worker_auth_expr is None:
        errors.append(
            "compose api/agent-worker %s must be set on both services (api %r, agent-worker %r; #6665)"
            % (SEAL_AUTH_VAR, api_auth_expr, worker_auth_expr)
        )
    elif api_auth_expr != worker_auth_expr or api_auth_expr != "${%s:-}" % SEAL_AUTH_VAR:
        errors.append(
            "compose api and agent-worker must declare the same expression for %s: api %r, agent-worker %r (#6665)"
            % (SEAL_AUTH_VAR, api_auth_expr, worker_auth_expr)
        )
    if compose_service_has_ports(compose, "agent-worker"):
        errors.append(
            "compose agent-worker must publish 0 ports (internal model vault seal door must never be public, #6665)"
        )
    if compose_publishes_port(compose, "8091"):
        errors.append(
            "compose must publish 0 public ports for internal seal port 8091 across all services (#6665)"
        )
    host_compose_path = repo_root / "infra/rust/docker-compose.host-network.yml"
    if host_compose_path.is_file():
        host_compose = host_compose_path.read_text()
        host_envs = compose_env_values(host_compose)
        if host_envs.get("agent-worker", {}).get(SEAL_HOST_VAR) != "127.0.0.1":
            errors.append(
                "host-network agent-worker %s must be '127.0.0.1' under network_mode: host (#6665)"
                % SEAL_HOST_VAR
            )
        host_api_origin = host_envs.get("api", {}).get(SEAL_ORIGIN_VAR) or ""
        if not host_api_origin.startswith("${%s-http://127.0.0.1:" % SEAL_ORIGIN_VAR):
            errors.append(
                "host-network api %s %r must dial loopback 127.0.0.1 (#6665)"
                % (SEAL_ORIGIN_VAR, host_api_origin)
            )
        if compose_service_has_ports(host_compose, "agent-worker"):
            errors.append("host-network agent-worker must publish 0 ports (#6665)")
    for caddy_rel in (
        "infra/rust/Caddyfile",
        "infra/railway/Caddyfile.railway",
        "infra/rust/Caddyfile.host-network",
    ):
        caddy_path = repo_root / caddy_rel
        if not caddy_path.is_file():
            continue
        active_lines = "\n".join(
            line for line in caddy_path.read_text().splitlines() if not line.lstrip().startswith("#")
        )
        for forbidden in ("agent-worker", "8091", "/internal/v1/model-vault"):
            if forbidden in active_lines:
                errors.append(
                    "%s must not expose %r on the public edge (#6665)" % (caddy_rel, forbidden)
                )
    return errors


def collect_errors(
    catalog_path: Path,
    compose_path: Path,
    centrifugo_path: Path,
    keys_path: Path,
    readme_path: Path,
    compose_text: str | None = None,
) -> list[str]:
    errors: list[str] = []
    try:
        data = json.loads(catalog_path.read_text())
    except json.JSONDecodeError as exc:
        return ["railway.json is not JSON: %s" % exc]
    # `compose_text` stands in for docker-compose.rust.yml only (the mutation proof edits the text in memory; the
    # repo root and the sibling compose files still come from `compose_path`).
    compose = compose_text if compose_text is not None else compose_path.read_text()
    centrifugo_json = json.loads(centrifugo_path.read_text())
    generator_keys = {
        line.strip() for line in keys_path.read_text().splitlines() if line.strip()
    }
    readme = readme_path.read_text()

    if "plugins" in data:
        errors.append(
            "postgres: plugins %r present — the Railway Postgres template has no "
            "pgvector; use the image service" % data.get("plugins")
        )
    services = data.get("services")
    if not isinstance(services, dict):
        return errors + ["services missing"]
    missing = [name for name in REQUIRED_SERVICES if name not in services]
    if missing:
        return errors + ["services missing: %s" % ",".join(missing)]

    def variables(name: str) -> dict:
        value = services[name].get("variables")
        return value if isinstance(value, dict) else {}

    # -- each service gets only what its compose twin gets -------------------
    compose_keys = {
        fname: compose_env_keys(
            compose
            if compose_text is not None and fname == compose_path.name
            else (compose_path.parent / fname).read_text()
        )
        for fname in sorted({f for twins, _ in COMPOSE_TWINS.values() for f, _ in twins})
    }
    for name, (twins, extras) in COMPOSE_TWINS.items():
        allowed = set(extras)
        for fname, twin in twins:
            if twin not in compose_keys[fname]:
                errors.append("compose twin %s:%s not found" % (fname, twin))
            allowed |= compose_keys[fname].get(twin, set())
        outside = sorted(set(variables(name)) - allowed)
        if outside:
            errors.append(
                "%s variables outside its compose twin (%s): %s"
                % (name, ", ".join("%s:%s" % twin for twin in twins), ",".join(outside))
            )

    # -- infra/centrifugo.json holds only what the literals carry ------------
    settings = leaf_settings(centrifugo_json)
    if settings != KNOWN_CENTRIFUGO_SETTINGS:
        errors.append(
            "infra/centrifugo.json settings differ from what the Railway Centrifugo "
            "literals carry: new %s, gone %s"
            % (sorted(settings - KNOWN_CENTRIFUGO_SETTINGS), sorted(KNOWN_CENTRIFUGO_SETTINGS - settings))
        )

    # -- start commands (exec form replaces ENTRYPOINT) ---------------------
    for role in OORT_ROLES:
        command = services[role].get("startCommand")
        if split_start(command) == ["momo-rust-entrypoint", role]:
            continue
        commands = shell_commands(shell_script(command))
        last = commands[-1][1] if commands else []
        if last[:1] == ["exec"] and last[-2:] == ["momo-rust-entrypoint", role]:
            continue
        errors.append(
            "%s start command %r: must be `momo-rust-entrypoint %s` or "
            "`/bin/sh -c '… exec … momo-rust-entrypoint %s'` (Railway start "
            "command replaces the image ENTRYPOINT in exec form)"
            % (role, command, role, role)
        )

    # -- pre-deploy ----------------------------------------------------------
    errors.extend(predeploy_errors(services["api"]))

    # -- canonical command lists (whole list: operators, order, values) ------
    for name, canonical in CANONICAL_SHELL.items():
        diff = canonical_diff(shell_commands(shell_script(services[name].get("startCommand"))), canonical)
        if diff:
            errors.append(
                "%s start command is not the canonical command list (operators, order "
                "and values are fixed; only echo text may vary): %s" % (name, diff)
            )
    for name, argv in CANONICAL_ARGV.items():
        command = services[name].get("startCommand")
        got = split_start(command) if command is not None else None
        if got != argv:
            errors.append("%s start command is not the canonical command list: %r != %r" % (name, got, argv))
    pre = services["api"].get("preDeployCommand")
    pre_script = shell_script(pre[0]) if isinstance(pre, list) and len(pre) == 1 else None
    diff = canonical_diff(shell_commands(pre_script), CANONICAL_PREDEPLOY)
    if diff:
        errors.append(
            "api preDeploy is not the canonical command list (operators, order and "
            "values are fixed): %s" % diff
        )

    # -- api drive volume, UID, privilege drop, DSN --------------------------
    api_vars = variables("api")
    api_volume = services["api"].get("volume") or {}
    if api_volume.get("mountPath") != DRIVE_DIR:
        errors.append("api volume mountPath %r != %s" % (api_volume.get("mountPath"), DRIVE_DIR))
    if api_vars.get("RAILWAY_RUN_UID") != "0":
        errors.append("api RAILWAY_RUN_UID must be \"0\" (volumes mount root-owned)")
    errors.extend(api_start_errors(services["api"], api_vars))
    if api_vars.get("DATABASE_URL") != "${{shared.MOMO_APP_DATABASE_URL}}":
        errors.append(
            "api DATABASE_URL %r must be ${{shared.MOMO_APP_DATABASE_URL}} "
            "(momo_app, NOBYPASSRLS)" % api_vars.get("DATABASE_URL")
        )
    if api_vars.get("HOST") != "0.0.0.0" or api_vars.get("PORT") != str(
        services["api"].get("port")
    ):
        errors.append("api HOST/PORT must be 0.0.0.0 / the api port")

    cent = services["centrifugo"]
    cent_url = "http://%s:%s/api" % (cent.get("privateHostname"), cent.get("port"))
    for name in ("api", "relay"):
        if variables(name).get("CENT_API_URL") != cent_url:
            errors.append(
                "%s CENT_API_URL %r != %s" % (name, variables(name).get("CENT_API_URL"), cent_url)
            )

    # -- Centrifugo native names + infra/centrifugo.json parity --------------
    errors.extend(centrifugo_errors(services, centrifugo_json, compose))

    # -- same-server Hermes ---------------------------------------------------
    errors.extend(hermes_errors(services, compose, compose_path.parents[2]))

    # -- GitHub App key + public address: api only (ADR-0205, #4221) ----------
    errors.extend(github_errors(services))
    errors.extend(self_media_errors(services))
    errors.extend(api_internal_errors(services))
    errors.extend(hosted_media_strict_errors(services))
    errors.extend(worker_seats_errors(services, compose))
    errors.extend(instance_id_errors(services, compose))
    errors.extend(model_vault_seal_errors(services, compose, compose_path.parents[2]))

    # -- Postgres image service ----------------------------------------------
    pg = services["postgres"]
    want_pg_image = compose_image(compose, "postgres")
    if not want_pg_image or pg.get("image") != want_pg_image:
        errors.append("postgres image %r != compose %r" % (pg.get("image"), want_pg_image))
    if (pg.get("volume") or {}).get("mountPath") != PG_DATA_MOUNT:
        errors.append("postgres volume mountPath %r != %s" % ((pg.get("volume") or {}).get("mountPath"), PG_DATA_MOUNT))
    if pg.get("startCommand") is not None:
        errors.append("postgres startCommand must stay the image default (null)")
    for name in ("POSTGRES_USER", "POSTGRES_PASSWORD", "POSTGRES_DB"):
        if variables("postgres").get(name) != "${{shared.%s}}" % name:
            errors.append("postgres %s must be ${{shared.%s}}" % (name, name))
    worker_url = "postgres://momo_worker:${{shared.WORKER_POSTGRES_PASSWORD}}@%s:%s/${{shared.POSTGRES_DB}}" % (
        pg.get("privateHostname"),
        pg.get("port"),
    )
    if variables("agent-worker").get("WORKER_DATABASE_URL") != worker_url:
        errors.append(
            "agent-worker WORKER_DATABASE_URL %r != %r"
            % (variables("agent-worker").get("WORKER_DATABASE_URL"), worker_url)
        )

    # -- push-relay / notifier -----------------------------------------------
    relay_svc = services["push-relay"]
    relay_vars = variables("push-relay")
    for name, want in (
        ("MOMO_APNS_ENV", "production"),
        ("MOMO_APNS_SENDER", "live"),
        ("MOMO_PUSH_RELAY_HOST", "0.0.0.0"),
        ("MOMO_PUSH_RELAY_PORT", str(relay_svc.get("port"))),
    ):
        if relay_vars.get(name) != want:
            errors.append("push-relay %s %r != %r" % (name, relay_vars.get(name), want))
    notifier_vars = variables("notifier")
    push_url = "http://%s:%s/v1/push" % (relay_svc.get("privateHostname"), relay_svc.get("port"))
    if notifier_vars.get("PUSH_RELAY_URL") != push_url:
        errors.append("notifier PUSH_RELAY_URL %r != %s" % (notifier_vars.get("PUSH_RELAY_URL"), push_url))
    if notifier_vars.get("MOMO_PUSH_NOTIFIER_ENABLED") != "1":
        errors.append("notifier MOMO_PUSH_NOTIFIER_ENABLED must be \"1\"")
    server_id = notifier_vars.get("PUSH_RELAY_SERVER_ID") or ""
    if not server_id or '"%s"' % server_id not in str(relay_vars.get("MOMO_RELAY_SERVERS")):
        errors.append("notifier PUSH_RELAY_SERVER_ID %r is not a key of push-relay MOMO_RELAY_SERVERS" % server_id)
    for service, key_var, path_var in PUSH_KEYS:
        errors.extend(push_start_errors(service, services[service], key_var, path_var))
        if not str(variables(service).get(key_var, "")).startswith("<sealed:"):
            errors.append("%s %s must be a sealed variable on that service" % (service, key_var))

    # -- webhook-sender key (#2066) ------------------------------------------
    sender_key = variables("webhook-sender").get("OUTBOUND_WEBHOOK_MASTER_KEY")
    if sender_key is None or sender_key != api_vars.get("OUTBOUND_WEBHOOK_MASTER_KEY"):
        errors.append(
            "webhook-sender OUTBOUND_WEBHOOK_MASTER_KEY %r must be the same "
            "reference as api (#2066: no JWT_HMAC fallback, no compose `:?`)"
            % (sender_key,)
        )

    # -- references, placeholders, exposure ----------------------------------
    hand_rows_needed: set[tuple[str, str]] = set()
    for name, svc in services.items():
        if svc.get("public") is True and name != "caddy":
            errors.append("%s must not be public (caddy is the only edge)" % name)
        for var, value in (svc.get("variables") or {}).items():
            value = str(value)
            if value.startswith(PLACEHOLDER_PREFIXES):
                if (value.startswith("<sealed:") and name not in SEALED_SERVICES
                        and (name, var) != ("agent-worker", "PROVIDER_LINK_MASTER_KEY")):
                    errors.append("%s %s: unexpected sealed variable" % (name, var))
                hand_rows_needed.add((name, var))
                continue
            refs = REF_RE.findall(value)
            for ref in refs:
                shared = SHARED_RE.match(ref)
                if not shared:
                    errors.append("%s %s: reference ${{%s}} is not ${{shared.KEY}}" % (name, var, ref))
                elif shared.group(1) not in generator_keys and shared.group(1) not in OPERATOR_SHARED:
                    errors.append(
                        "%s %s: ${{shared.%s}} is not a key the generator writes"
                        % (name, var, shared.group(1))
                    )
            identity = value == "${{shared.%s}}" % var
            if refs and not identity:
                hand_rows_needed.add((name, var))
            elif not refs and var in HAND_LITERALS:
                hand_rows_needed.add((name, var))
    if services["caddy"].get("public") is not True:
        errors.append("caddy must be the public service")

    # -- README hand-mapped table --------------------------------------------
    rows = readme_rows(readme)
    missing_rows = sorted(hand_rows_needed - rows)
    if missing_rows:
        errors.append(
            "README hand-mapped table missing rows: %s"
            % ", ".join("%s %s" % row for row in missing_rows)
        )
    hand_table = {row for row in rows if row[0] in ("api", "relay", "webhook-sender", "agent-worker", "centrifugo", "caddy")}
    if len(hand_table) < 9:
        errors.append("README hand-mapped table has %d app/centrifugo/caddy rows (< 9)" % len(hand_table))
    return errors


def file_digest(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def replace_once(text: str, old: str, new: str, kind: str) -> str:
    if text.count(old) != 1:
        raise SystemExit("mutation %s: %r found %d times (want 1)" % (kind, old, text.count(old)))
    return text.replace(old, new, 1)


def mutate_catalog(kind: str, data: dict) -> None:
    services = data["services"]
    api, relay_push, notifier = services["api"], services["push-relay"], services["notifier"]
    cent_vars = services["centrifugo"]["variables"]
    if kind == "start-bare-api":
        api["startCommand"] = "api"
    elif kind == "start-bare-relay":
        services["relay"]["startCommand"] = "relay"
    elif kind == "start-no-exec":
        notifier["startCommand"] = replace_once(
            notifier["startCommand"], "exec momo-rust-entrypoint notifier", "momo-rust-entrypoint notifier; true", kind
        )
    elif kind == "predeploy-raw":
        api["preDeployCommand"] = [shell_script(api["preDeployCommand"][0])]
    elif kind == "predeploy-no-privdrop":
        api["preDeployCommand"] = [
            replace_once(
                api["preDeployCommand"][0],
                'setpriv --reuid=momo --regid=momo --init-groups env HOME=/home/momo "$@"',
                '"$@"',
                kind,
            )
        ]
    elif kind == "centrifugo-origins-dropped":
        del cent_vars["CENTRIFUGO_CLIENT_ALLOWED_ORIGINS"]
    elif kind == "centrifugo-compose-name":
        del cent_vars["CENTRIFUGO_HTTP_API_KEY"]
        cent_vars["CENT_API_KEY"] = "${{shared.CENT_API_KEY}}"
    elif kind == "centrifugo-namespaces-drift":
        cent_vars["CENTRIFUGO_CHANNEL_NAMESPACES"] = cent_vars["CENTRIFUGO_CHANNEL_NAMESPACES"].replace(
            '"history_size":300', '"history_size":30', 1
        )
    elif kind == "centrifugo-online-leaks":
        # the roll-call namespace gains a client-readable presence table
        cent_vars["CENTRIFUGO_CHANNEL_NAMESPACES"] = replace_once(
            cent_vars["CENTRIFUGO_CHANNEL_NAMESPACES"],
            '"name":"online","presence":true,',
            '"name":"online","presence":true,"allow_presence_for_subscriber":true,',
            kind,
        )
    elif kind == "centrifugo-endpoint-drift":
        # the compose host instead of the Railway private one (built, not typed:
        # a literal compose address is a known gitleaks false positive)
        cent_vars["CENTRIFUGO_CHANNEL_PROXY_SUBSCRIBE_ENDPOINT"] = "http://%s:%d/v1/centrifugo/subscribe" % ("api", 8080)
    elif kind == "centrifugo-connection-meta-off":
        cent_vars["CENTRIFUGO_CHANNEL_PROXY_SUBSCRIBE_INCLUDE_CONNECTION_META"] = "false"
    elif kind == "centrifugo-subscription-token-off":
        cent_vars["CENTRIFUGO_CLIENT_SUBSCRIPTION_TOKEN_ENABLED"] = "false"
    elif kind == "railway-centrifugo-compression":
        cent_vars["CENTRIFUGO_WEBSOCKET_COMPRESSION"] = "true"
    elif kind == "railway-centrifugo-allowed-delta-types":
        cent_vars["CENTRIFUGO_CHANNEL_NAMESPACES"] = replace_once(
            cent_vars["CENTRIFUGO_CHANNEL_NAMESPACES"],
            '"name":"ch","presence":true,',
            '"name":"ch","presence":true,"allowed_delta_types":["fossil"],',
            kind,
        )
    elif kind == "railway-centrifugo-delta-publish":
        cent_vars["CENTRIFUGO_CHANNEL_DELTA_PUBLISH"] = "true"
    elif kind == "api-volume-missing":
        del api["volume"]
    elif kind == "api-run-uid-missing":
        del api["variables"]["RAILWAY_RUN_UID"]
    elif kind == "api-keeps-superuser":
        api["startCommand"] = replace_once(api["startCommand"], "-u MIGRATE_DATABASE_URL ", "", kind)
    elif kind == "api-keeps-postgres-password":
        api["startCommand"] = replace_once(api["startCommand"], "-u POSTGRES_PASSWORD ", "", kind)
    elif kind == "api-no-setpriv":
        api["startCommand"] = replace_once(
            api["startCommand"], "exec setpriv --reuid=momo --regid=momo --init-groups env", "exec env", kind
        )
    elif kind == "api-exec-not-last":
        api["startCommand"] = replace_once(api["startCommand"], "momo-rust-entrypoint api'", "momo-rust-entrypoint api; true'", kind)
    elif kind == "api-chown-in-echo":
        api["startCommand"] = replace_once(api["startCommand"], 'chown -R momo:momo "$d";', 'echo "chown -R momo:momo $d";', kind)
    elif kind == "api-chown-not-recursive":
        api["startCommand"] = replace_once(api["startCommand"], "chown -R momo:momo", "chown momo:momo", kind)
    elif kind == "api-no-root-guard":
        api["startCommand"] = re.sub(r'\[ "\$\(id -u\)" = 0 \] \|\| \{ echo "[^"]*" >&2; exit 78; \}; ', "", api["startCommand"], count=1)
    elif kind == "api-dsn-superuser":
        api["variables"]["DATABASE_URL"] = "${{shared.MIGRATE_DATABASE_URL}}"
    elif kind == "postgres-plugin":
        data["plugins"] = ["postgresql"]
    elif kind == "postgres-image-drift":
        services["postgres"]["image"] = "postgres:18"
    elif kind == "postgres-volume-missing":
        del services["postgres"]["volume"]
    elif kind == "worker-url-drift":
        services["agent-worker"]["variables"]["WORKER_DATABASE_URL"] = services["agent-worker"][
            "variables"
        ]["WORKER_DATABASE_URL"].replace("postgres.railway.internal", "postgres")
    elif kind == "push-sandbox":
        relay_push["variables"]["MOMO_APNS_ENV"] = "sandbox"
    elif kind == "push-key-on-disk":
        relay_push["startCommand"] = replace_once(relay_push["startCommand"], "k=/dev/shm/", "k=/tmp/", kind)
    elif kind == "push-umask-after-write":
        cmd = replace_once(relay_push["startCommand"], "umask 077; ", "", kind)
        relay_push["startCommand"] = replace_once(cmd, 'base64 -d >"$k"; ', 'base64 -d >"$k"; umask 077; ', kind)
    elif kind == "push-no-shm-guard":
        relay_push["startCommand"] = re.sub(r"\[ -d /dev/shm \].*?exit 78; \}; ", "", relay_push["startCommand"], count=1)
    elif kind == "push-guard-no-tmpfs":
        relay_push["startCommand"] = replace_once(
            relay_push["startCommand"], ' && [ "$(stat -f -c %T /dev/shm)" = tmpfs ]', "", kind
        )
    elif kind == "notifier-no-unset":
        notifier["startCommand"] = replace_once(notifier["startCommand"], "unset RELAY_SIGNING_KEY_B64; ", "", kind)
    elif kind == "sealed-shared":
        relay_push["variables"]["APNS_KEY_P8_B64"] = "${{shared.APNS_KEY_P8_B64}}"
    elif kind == "sender-key-dropped":
        del services["webhook-sender"]["variables"]["OUTBOUND_WEBHOOK_MASTER_KEY"]
    elif kind == "unknown-shared-ref":
        api["variables"]["JWT_HMAC"] = "${{shared.JWT_HMAC_TYPO}}"
    elif kind == "api-public":
        api["public"] = True
    elif kind == "push-set-x":  # G1: xtrace prints the base64 key into the logs
        relay_push["startCommand"] = replace_once(relay_push["startCommand"], "set -eu; ", "set -eu; set -x; ", kind)
    elif kind == "push-key-path-escape":  # G2: /dev/shm/../../tmp is on disk
        relay_push["startCommand"] = replace_once(
            relay_push["startCommand"], "k=/dev/shm/apns-key.p8", "k=/dev/shm/../../tmp/apns-key.p8", kind
        )
    elif kind == "push-unset-conditional":  # G3: the key stays in the server env
        relay_push["startCommand"] = replace_once(
            relay_push["startCommand"], '[ -s "$k" ]; unset APNS_KEY_P8_B64;', '[ -s "$k" ] || unset APNS_KEY_P8_B64;', kind
        )
    elif kind == "notifier-umask-skipped":  # G4: umask never runs
        notifier["startCommand"] = replace_once(notifier["startCommand"], "umask 077; ", "true || umask 077; ", kind)
    elif kind == "api-chown-skipped":  # G5: chown never runs
        api["startCommand"] = replace_once(api["startCommand"], 'mkdir -p "$d"; chown -R', 'mkdir -p "$d" || chown -R', kind)
    elif kind == "push-key-reassigned":  # G6: a second k= writes the key to disk
        relay_push["startCommand"] = replace_once(
            relay_push["startCommand"], "k=/dev/shm/apns-key.p8; ", "k=/dev/shm/apns-key.p8; k=/var/tmp/apns-key.p8; ", kind
        )
    elif kind == "predeploy-run-redefined":  # G7: run() redefined without the drop
        api["preDeployCommand"] = [
            replace_once(
                api["preDeployCommand"][0],
                "run env DATABASE_URL=\"$MIGRATE_DATABASE_URL\" MOMO_RUNTIME_ROLE_PROVISION=1",
                "run() { \"$@\"; }; run env DATABASE_URL=\"$MIGRATE_DATABASE_URL\" MOMO_RUNTIME_ROLE_PROVISION=1",
                kind,
            )
        ]
    elif kind == "relay-as-root":  # G8
        services["relay"]["variables"]["RAILWAY_RUN_UID"] = "0"
    elif kind == "relay-superuser-dsn":  # G9
        services["relay"]["variables"]["MIGRATE_DATABASE_URL"] = "${{shared.MIGRATE_DATABASE_URL}}"
    elif kind == "sender-cent-api-key":  # G10
        services["webhook-sender"]["variables"]["CENT_API_KEY"] = "${{shared.CENT_API_KEY}}"
    elif kind == "hermes-config-hash-dropped":  # #4935: one accepted config no longer in the start command's list
        command = services["hermes"]["startCommand"]
        listed = re.search(r"grep -qxF((?: -e [0-9a-f]{64})+)", command)
        if listed is None:
            raise SystemExit("mutation %s: no config hash list in the hermes start command" % kind)
        last = re.findall(r" -e [0-9a-f]{64}", listed.group(1))[-1]
        services["hermes"]["startCommand"] = command.replace(listed.group(1), listed.group(1)[: -len(last)], 1)
    elif kind == "hermes-config-hash-foreign":  # #4935: a config nobody rebuilds from the repo's pieces is accepted
        services["hermes"]["startCommand"] = replace_once(
            services["hermes"]["startCommand"], "grep -qxF -e ", "grep -qxF -e " + "0" * 64 + " -e ", kind
        )
    elif kind in ("hermes-config-hash-pre55", "hermes-config-hash-old-team-default"):  # #5323: the list is not the one the catalog rebuilds
        import importlib.util

        hermes_dir = Path(__file__).resolve().parents[2] / "infra" / "hermes"
        spec = importlib.util.spec_from_file_location("catalog_mutation_renderer", hermes_dir / "render_model_config.py")
        renderer = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(renderer)
        base = renderer.read_text(str(hermes_dir / "config.yaml"))
        current = renderer.sha256_of(renderer.repo_catalog(str(hermes_dir))["default/codex-oauth.fallback-claude-oauth"])
        if kind == "hermes-config-hash-pre55":
            # the team default with the id Hermes' static list ends at (claude-sonnet-5) in place of 5.5: a list nobody refreshed
            stale = renderer.sha256_of(renderer.render(base, "codex-oauth", "claude-oauth", fallback_model="claude-sonnet-5"))
            if stale == current:
                raise SystemExit("mutation %s: the pre-5.5 config is the current one" % kind)
            services["hermes"]["startCommand"] = replace_once(services["hermes"]["startCommand"], current, stale, kind)
        else:
            # the Claude-primary / Codex-fallback line the first revision of #5323 accepted (owner 2026-11-05 16:01 turned it round): kept beside the
            # new one, which the one-line default-mode rule forbids
            previous = renderer.sha256_of(renderer.render(base, "claude-oauth", "codex-oauth"))
            if previous == current:
                raise SystemExit("mutation %s: the previous team default is the current one" % kind)
            services["hermes"]["startCommand"] = replace_once(services["hermes"]["startCommand"], "grep -qxF -e ", "grep -qxF -e " + previous + " -e ", kind)
    elif kind == "hermes-config-substring":  # #4935: whole-line match weakened to a substring match
        services["hermes"]["startCommand"] = replace_once(services["hermes"]["startCommand"], "grep -qxF -e ", "grep -qF -e ", kind)
    elif kind == "hermes-config-check-dropped":  # #4935: the config is not checked at all
        services["hermes"]["startCommand"] = re.sub(
            r"sha256sum /opt/data/config\.yaml \| cut -c1-64 \| grep -qxF(?: -e [0-9a-f]{64})+ \|\| \{ echo \"[^\"]*\" >&2; exit 78; \}; ",
            "", services["hermes"]["startCommand"],
        )
    elif kind == "hermes-guard-sha-stale":  # #4820 review: the pinned guard bytes no longer match the plugin file
        command = services["hermes"]["startCommand"]
        stale = re.search(r"echo \"([0-9a-f]{64})  /opt/data/plugins/oort-image-guard/__init__\.py", command)
        if stale is None:
            raise SystemExit("mutation %s: no guard sha in the hermes start command" % kind)
        services["hermes"]["startCommand"] = command.replace(stale.group(1), "0" * 64, 1)
    elif kind == "hermes-no-guard-install":  # the guard is not decoded: the gate would refuse, but nothing may assume that
        services["hermes"]["startCommand"] = replace_once(
            services["hermes"]["startCommand"],
            'printf %s "$HERMES_IMAGE_GUARD_B64" | base64 -d > /opt/data/plugins/oort-image-guard/__init__.py; ',
            "",
            kind,
        )
    elif kind == "hermes-no-gate":  # #4072: the lock gate line removed
        services["hermes"]["startCommand"] = replace_once(
            services["hermes"]["startCommand"],
            "/opt/hermes/.venv/bin/python /tmp/lockgate.py gate /opt/data/config.yaml; ",
            "",
            kind,
        )
    elif kind == "hermes-gate-nonfatal":
        services["hermes"]["startCommand"] = replace_once(
            services["hermes"]["startCommand"],
            "gate /opt/data/config.yaml;",
            "gate /opt/data/config.yaml || true;",
            kind,
        )
    elif kind == "hermes-public":
        services["hermes"]["public"] = True
    elif kind == "hermes-public-string":
        services["hermes"]["public"] = "true"
    elif kind == "hermes-extra-key":
        services["hermes"]["domain"] = "hermes.example.test"
    elif kind == "hermes-gate-sha-stale":  # the pinned gate bytes no longer match infra/hermes/lockgate.py
        command = services["hermes"]["startCommand"]
        stale = re.search(r"echo \"([0-9a-f]{64})  /tmp/lockgate\.py", command)
        if stale is None:
            raise SystemExit("mutation %s: no gate sha in the hermes start command" % kind)
        services["hermes"]["startCommand"] = command.replace(stale.group(1), "0" * 64, 1)
    elif kind == "hermes-no-sha-check":  # the sha256sum -c steps removed: an empty decoded gate would pass
        services["hermes"]["startCommand"] = re.sub(
            r'echo "[0-9a-f]{64}  [^"]+" \| sha256sum -c -; ', "", services["hermes"]["startCommand"]
        )
    elif kind == "hermes-no-gate":  # #4072: the lock gate line removed
        services["hermes"]["startCommand"] = replace_once(
            services["hermes"]["startCommand"],
            "/opt/hermes/.venv/bin/python /tmp/lockgate.py gate /opt/data/config.yaml; ",
            "",
            kind,
        )
    elif kind == "hermes-gate-nonfatal":
        services["hermes"]["startCommand"] = replace_once(
            services["hermes"]["startCommand"],
            "gate /opt/data/config.yaml;",
            "gate /opt/data/config.yaml || true;",
            kind,
        )
    elif kind == "hermes-public":
        services["hermes"]["public"] = True
    elif kind == "hermes-public-string":
        services["hermes"]["public"] = "true"
    elif kind == "hermes-extra-key":
        services["hermes"]["domain"] = "hermes.example.test"
    elif kind == "hermes-gate-sha-stale":
        services["hermes"]["startCommand"] = replace_once(
            services["hermes"]["startCommand"], "/tmp/lockgate.py\"", "/tmp/lockgate.py\"", kind
        ).replace(re.search(r"echo \"([0-9a-f]{64})  /tmp/lockgate.py", services["hermes"]["startCommand"]).group(1), "0" * 64, 1)
    elif kind == "hermes-no-sha-check":
        services["hermes"]["startCommand"] = replace_once(
            services["hermes"]["startCommand"], "; sha256sum -c -", "", kind
        ) if False else re.sub(r" \| sha256sum -c -;", ";", services["hermes"]["startCommand"])
    elif kind == "hermes-image-floating":
        services["hermes"]["image"] = "nousresearch/hermes-agent:latest"
    elif kind == "hermes-oort-secret":
        services["hermes"]["variables"]["PROVIDER_LINK_MASTER_KEY"] = "${{shared.PROVIDER_LINK_MASTER_KEY}}"
    elif kind == "hermes-cors-open":
        services["hermes"]["variables"]["API_SERVER_CORS_ORIGINS"] = "*"
    elif kind == "hermes-key-literal":
        services["hermes"]["variables"]["API_SERVER_KEY"] = "dev-insecure-hermes-bearer"
    elif kind == "api-relay-key-chat-key":  # #4079: api reads the relay key from the chat key
        api["variables"]["HERMES_LOGIN_RELAY_KEY"] = "${{shared.HERMES_API_KEY}}"
    elif kind == "api-relay-url-wrong":
        api["variables"]["HERMES_LOGIN_RELAY_URL"] = "http://hermes.railway.internal:8642"
    elif kind == "worker-relay-key":
        services["agent-worker"]["variables"]["HERMES_LOGIN_RELAY_KEY"] = "${{shared.HERMES_LOGIN_RELAY_KEY}}"
    elif kind == "hermes-relay-key-chat-key":  # #4078: the relay key reuses the chat key
        services["hermes"]["variables"]["HERMES_LOGIN_RELAY_KEY"] = "${{shared.HERMES_API_KEY}}"
    elif kind == "hermes-relay-stale-sha":  # a stale sidecar would be a stale security boundary
        command = services["hermes"]["startCommand"]
        stale = re.search(r"echo \"([0-9a-f]{64})  /tmp/login_relay\.py", command)
        if stale is None:
            raise SystemExit("mutation %s: no relay sha in the hermes start command" % kind)
        services["hermes"]["startCommand"] = command.replace(stale.group(1), "0" * 64, 1)
    elif kind == "hermes-relay-key-not-unset":  # the gateway would inherit the relay key
        services["hermes"]["startCommand"] = replace_once(
            services["hermes"]["startCommand"], "unset HERMES_LOGIN_RELAY_KEY HERMES_LOGIN_RELAY_B64 HERMES_LOGIN_RELAY_B64_2 HERMES_LOGIN_RELAY_B64_3 HERMES_LOGIN_PROBE_B64; ", "", kind
        )
    elif kind == "hermes-relay-part-not-unset":  # the gateway would inherit one part of the relay source
        services["hermes"]["startCommand"] = replace_once(
            services["hermes"]["startCommand"], "HERMES_LOGIN_RELAY_B64_3 HERMES_LOGIN_PROBE_B64; ", "HERMES_LOGIN_PROBE_B64; ", kind
        )
    elif kind == "hermes-gate-part-not-joined":  # the file is cut short; the checksum would stop every start
        services["hermes"]["startCommand"] = replace_once(
            services["hermes"]["startCommand"], ' "${HERMES_LOCKGATE_B64_4:-}"', "", kind
        )
    elif kind == "hermes-gate-parts-too-few":  # #5348: fewer variables than the file needs at the Railway limit
        for name in ("HERMES_LOCKGATE_B64_3", "HERMES_LOCKGATE_B64_4", "HERMES_LOCKGATE_B64_5"):
            del services["hermes"]["variables"][name]
    elif kind == "hermes-relay-unconditional":  # the sidecar would start without a key
        services["hermes"]["startCommand"] = replace_once(
            services["hermes"]["startCommand"], '[ -z "${HERMES_LOGIN_RELAY_KEY:-}" ] || { ', "{ ", kind
        )
    elif kind == "api-hermes-wildcard-host":
        api["variables"]["AGENT_PROVIDER_LOCAL_HOSTS"] = "*.railway.internal"
    elif kind == "api-hermes-attest-dropped":
        del api["variables"]["OORT_COHOSTED_AGENT_TOOLS_LOCKED"]
    # ADR-0201 증보 v4 G4 (#5369, review RM2): K-S2 FLIPPED. The old `worker-hermes-attest` (the worker gains the
    # declaration) is the template now, so it proves nothing; what must turn red is the two sides DISAGREEING, in both
    # directions, and the template itself leaving team default mode.
    elif kind == "worker-hermes-attest-dropped":  # the worker lost the declaration api has
        del services["agent-worker"]["variables"]["OORT_COHOSTED_AGENT_TOOLS_LOCKED"]
    # ADR-0201 증보 v4.5 (#5685, #5702): the template must not declare a Hermes kind (the empty kind declaration is the latch).
    elif kind == "worker-hermes-search-kind-shipped":
        services["agent-worker"]["variables"]["OORT_COHOSTED_AGENT_SEARCH_TOOL"] = "1"
    elif kind == "worker-hermes-image-kind-shipped":
        services["agent-worker"]["variables"]["OORT_COHOSTED_AGENT_IMAGE_TOOL"] = "1"
    elif kind == "api-hermes-search-kind-shipped":
        api["variables"]["OORT_COHOSTED_AGENT_SEARCH_TOOL"] = "1"
    elif kind == "worker-seats-dropped":
        del services["agent-worker"]["variables"]["WORKER_TURN_SEATS"]
    elif kind == "worker-pool-pinned":  # what the pool is with one seat: right today, wrong once somebody raises the seats
        services["agent-worker"]["variables"]["WORKER_DB_MAX_CONNECTIONS"] = "4"
    elif kind == "worker-draining-dropped":
        del services["agent-worker"]["variables"][DRAINING_VAR]
    elif kind == "api-seats":
        api["variables"]["WORKER_TURN_SEATS"] = "1"
    elif kind == "api-connector-apps-only":  # connection mode on api alone: the worker would read team default
        api["variables"]["OORT_COHOSTED_AGENT_CONNECTOR_APPS"] = "com.momo.plugins.gmail"
    elif kind == "worker-connector-apps-only":  # and the other direction: only the worker has it
        services["agent-worker"]["variables"]["OORT_COHOSTED_AGENT_CONNECTOR_APPS"] = "com.momo.plugins.gmail"
    elif kind == "api-connectors-locked-only":
        api["variables"]["OORT_COHOSTED_AGENT_CONNECTORS_LOCKED"] = "1"
    elif kind == "worker-connectors-locked-only":
        services["agent-worker"]["variables"]["OORT_COHOSTED_AGENT_CONNECTORS_LOCKED"] = "1"
    elif kind == "worker-connectors-locked-zero":  # a `0` is a value: it differs from api's empty one
        services["agent-worker"]["variables"]["OORT_COHOSTED_AGENT_CONNECTORS_LOCKED"] = "0"
    elif kind == "connector-apps-differ":  # both set, not the same list
        api["variables"]["OORT_COHOSTED_AGENT_CONNECTOR_APPS"] = "com.momo.plugins.gmail"
        services["agent-worker"]["variables"]["OORT_COHOSTED_AGENT_CONNECTOR_APPS"] = "com.momo.plugins.google-calendar"
    elif kind == "api-connector-apps-dropped":
        del api["variables"]["OORT_COHOSTED_AGENT_CONNECTOR_APPS"]
    elif kind == "worker-connector-apps-dropped":
        del services["agent-worker"]["variables"]["OORT_COHOSTED_AGENT_CONNECTOR_APPS"]
    elif kind == "both-connector-apps-set":  # equal on both, but the TEMPLATE no longer ships team default mode
        api["variables"]["OORT_COHOSTED_AGENT_CONNECTOR_APPS"] = "com.momo.plugins.gmail"
        services["agent-worker"]["variables"]["OORT_COHOSTED_AGENT_CONNECTOR_APPS"] = "com.momo.plugins.gmail"
    elif kind == "api-github-key-dropped":  # #4221: api without the key: the GitHub routes answer 503
        del api["variables"][GITHUB_KEY_VAR]
    elif kind == "worker-github-key-dropped":  # #6853: the worker's GitHub gate cannot open the App key without it
        del services["agent-worker"]["variables"][GITHUB_KEY_VAR]
    elif kind == "relay-github-key":  # #6853: only api and agent-worker hold the key; another worker is red
        services["relay"]["variables"][GITHUB_KEY_VAR] = GITHUB_KEY_VALUE
    elif kind == "hermes-github-key":  # by name only: the value is not a reference, so only the name can give it away
        services["hermes"]["variables"][GITHUB_KEY_VAR] = "<operator: the api's GITHUB_APP_MASTER_KEY>"
    elif kind == "worker-github-key-renamed":  # the same shared secret under a name no compose twin lists
        services["agent-worker"]["variables"]["GH_APP_SEAL"] = GITHUB_KEY_VALUE
    elif kind == "extra-service-github-key":  # a service COMPOSE_TWINS does not know: only the named rule can see it
        services["github-worker"] = {
            "public": False,
            "image": services["relay"]["image"],
            "startCommand": "momo-rust-entrypoint relay",
            "variables": {GITHUB_KEY_VAR: GITHUB_KEY_VALUE},
        }
    elif kind == "api-public-base-dropped":  # #4221: api without the address answers 409 public_address_required
        del api["variables"][PUBLIC_BASE_VAR]
    elif kind == "api-public-base-http":  # the api ignores anything but an absolute https origin
        api["variables"][PUBLIC_BASE_VAR] = "http://${{shared.OORT_SITE_ADDRESS}}"
    elif kind == "api-public-base-wrong-host":  # starts with https:// and has a host, so the api would accept it
        api["variables"][PUBLIC_BASE_VAR] = "https://${{shared.MOMO_CENTRIFUGO_WS_URL}}"
    elif kind == "worker-public-base":
        services["agent-worker"]["variables"][PUBLIC_BASE_VAR] = PUBLIC_BASE_VALUE
    elif kind == "worker-self-media-dropped":
        del services["agent-worker"]["variables"][SELF_MEDIA_VAR]
    elif kind == "hermes-self-media-wrong-host":
        services["hermes"]["variables"][SELF_MEDIA_VAR] = "https://${{shared.MOMO_CENTRIFUGO_WS_URL}}"
    elif kind == "relay-self-media-origin":
        services["relay"]["variables"][SELF_MEDIA_VAR] = PUBLIC_BASE_VALUE
    elif kind == "worker-api-internal-dropped":  # the worker could not read a requester's picture on Railway
        del services["agent-worker"]["variables"][API_INTERNAL_VAR]
    elif kind == "worker-api-internal-wrong-port":  # not the port the api listens on
        services["agent-worker"]["variables"][API_INTERNAL_VAR] = "http://api.railway.internal:3000"
    elif kind == "worker-api-internal-public-edge":  # the single-use credential would cross the public edge
        services["agent-worker"]["variables"][API_INTERNAL_VAR] = PUBLIC_BASE_VALUE
    elif kind == "relay-api-internal-origin":
        services["relay"]["variables"][API_INTERNAL_VAR] = "http://api.railway.internal:8080"
    elif kind == "worker-hosted-strict-dropped":
        del services["agent-worker"]["variables"][HOSTED_STRICT_VAR]
    elif kind == "worker-hosted-strict-attested":  # the template would attest strict media delivery for the operator
        services["agent-worker"]["variables"][HOSTED_STRICT_VAR] = "1"
    elif kind == "hermes-media-strict-dropped":  # a Hermes the lock gate would refuse to start
        del services["hermes"]["variables"][MEDIA_STRICT_VAR]
    elif kind == "hermes-media-strict-wrong":  # Hermes reads `true` as strict, the gate takes only an exact 1
        services["hermes"]["variables"][MEDIA_STRICT_VAR] = "true"
    elif kind == "relay-hosted-strict":
        services["relay"]["variables"][HOSTED_STRICT_VAR] = "1"
    elif kind == "api-instance-id-dropped":
        del api["variables"][INSTANCE_ID_VAR]
    elif kind == "worker-instance-id-dropped":
        del services["agent-worker"]["variables"][INSTANCE_ID_VAR]
    elif kind == "worker-instance-id-drifted":
        services["agent-worker"]["variables"][INSTANCE_ID_VAR] = "inst-drifted-literal"
    elif kind == "hermes-instance-id":
        services["hermes"]["variables"][INSTANCE_ID_VAR] = INSTANCE_ID_VALUE
    elif kind == "worker-public-seal-door":
        services["agent-worker"]["public"] = True
    elif kind == "api-seal-origin-dropped":
        del api["variables"][SEAL_ORIGIN_VAR]
    elif kind == "api-seal-origin-public-edge":
        api["variables"][SEAL_ORIGIN_VAR] = PUBLIC_BASE_VALUE
    elif kind == "api-model-master":
        api["variables"]["PROVIDER_LINK_MASTER_KEY"] = "${{shared.PROVIDER_LINK_MASTER_KEY}}"
    elif kind == "worker-model-master-shared":
        services["agent-worker"]["variables"]["PROVIDER_LINK_MASTER_KEY"] = "${{shared.PROVIDER_LINK_MASTER_KEY}}"
    elif kind == "api-seal-auth-key-dropped":
        del api["variables"][SEAL_AUTH_VAR]
    elif kind == "worker-seal-auth-key-dropped":
        del services["agent-worker"]["variables"][SEAL_AUTH_VAR]
    elif kind == "api-seal-auth-key-reuses-master":
        api["variables"][SEAL_AUTH_VAR] = "${{shared.PROVIDER_LINK_MASTER_KEY}}"
    elif kind == "hermes-seal-auth-key":
        services["hermes"]["variables"][SEAL_AUTH_VAR] = SEAL_AUTH_VALUE
    else:
        raise SystemExit("unknown catalog mutation %s" % kind)


CATALOG_MUTATIONS: tuple[tuple[str, str], ...] = (
    ("start-bare-api", "must be `momo-rust-entrypoint api`"),
    ("start-bare-relay", "must be `momo-rust-entrypoint relay`"),
    ("start-no-exec", "must be `momo-rust-entrypoint notifier`"),
    ("predeploy-raw", "api preDeploy must be one"),
    ("predeploy-no-privdrop", "api preDeploy must drop to momo when root"),
    ("centrifugo-origins-dropped", "centrifugo CENTRIFUGO_CLIENT_ALLOWED_ORIGINS"),
    ("centrifugo-compose-name", "centrifugo CENTRIFUGO_HTTP_API_KEY"),
    ("centrifugo-namespaces-drift", "centrifugo CENTRIFUGO_CHANNEL_NAMESPACES != infra/centrifugo.json"),
    ("centrifugo-online-leaks", "centrifugo CENTRIFUGO_CHANNEL_NAMESPACES online namespace must be presence-only"),
    ("centrifugo-endpoint-drift", "centrifugo CENTRIFUGO_CHANNEL_PROXY_SUBSCRIBE_ENDPOINT"),
    ("centrifugo-connection-meta-off", "centrifugo CENTRIFUGO_CHANNEL_PROXY_SUBSCRIBE_INCLUDE_CONNECTION_META"),
    ("centrifugo-subscription-token-off", "centrifugo CENTRIFUGO_CLIENT_SUBSCRIPTION_TOKEN_ENABLED"),
    ("railway-centrifugo-compression", "centrifugo compression/delta guard (#7336): railway.json centrifugo.CENTRIFUGO_WEBSOCKET_COMPRESSION"),
    ("railway-centrifugo-allowed-delta-types", "centrifugo compression/delta guard (#7336): railway.json centrifugo.CENTRIFUGO_CHANNEL_NAMESPACES"),
    ("railway-centrifugo-delta-publish", "centrifugo compression/delta guard (#7336): railway.json centrifugo.CENTRIFUGO_CHANNEL_DELTA_PUBLISH"),
    ("api-volume-missing", "api volume mountPath"),
    ("api-run-uid-missing", "api RAILWAY_RUN_UID"),
    ("api-keeps-superuser", "keeps pre-deploy secrets in the server env (env -u missing): MIGRATE_DATABASE_URL"),
    ("api-keeps-postgres-password", "keeps pre-deploy secrets in the server env (env -u missing): POSTGRES_PASSWORD"),
    ("api-no-setpriv", "api start command must end with `exec setpriv"),
    ("api-exec-not-last", "api start command must end with `exec setpriv"),
    ("api-chown-in-echo", "api start command must chown -R momo:momo"),
    ("api-chown-not-recursive", "api start command must chown -R momo:momo"),
    ("api-no-root-guard", "api start command must refuse without root"),
    ("api-dsn-superuser", "api DATABASE_URL"),
    ("postgres-plugin", "postgres: plugins"),
    ("postgres-image-drift", "postgres image"),
    ("postgres-volume-missing", "postgres volume mountPath"),
    ("worker-url-drift", "agent-worker WORKER_DATABASE_URL"),
    ("push-sandbox", "push-relay MOMO_APNS_ENV"),
    ("push-key-on-disk", "push-relay start command: key file must be k=/dev/shm/"),
    ("push-umask-after-write", "push-relay start command: umask 077 must come before the key is written"),
    ("push-no-shm-guard", "push-relay start command: /dev/shm must be checked as a writable tmpfs"),
    ("push-guard-no-tmpfs", "push-relay start command: /dev/shm must be checked as a writable tmpfs"),
    ("notifier-no-unset", "notifier start command: RELAY_SIGNING_KEY_B64 must be unset before exec"),
    ("sealed-shared", "push-relay APNS_KEY_P8_B64 must be a sealed variable"),
    ("sender-key-dropped", "webhook-sender OUTBOUND_WEBHOOK_MASTER_KEY"),
    ("unknown-shared-ref", "JWT_HMAC_TYPO"),
    ("api-public", "api must not be public"),
    ("push-set-x", "push-relay start command is not the canonical command list"),
    ("push-key-path-escape", "push-relay start command is not the canonical command list"),
    ("push-unset-conditional", "push-relay start command is not the canonical command list"),
    ("notifier-umask-skipped", "notifier start command is not the canonical command list"),
    ("api-chown-skipped", "api start command is not the canonical command list"),
    ("push-key-reassigned", "push-relay start command is not the canonical command list"),
    ("predeploy-run-redefined", "api preDeploy is not the canonical command list"),
    ("relay-as-root", "relay variables outside its compose twin"),
    ("relay-superuser-dsn", "relay variables outside its compose twin"),
    ("sender-cent-api-key", "webhook-sender variables outside its compose twin"),
    ("hermes-no-gate", "hermes start command is not the canonical command list"),
    ("hermes-gate-nonfatal", "hermes start command is not the canonical command list"),
    ("hermes-public", "hermes must not be public"),
    ("hermes-public-string", "hermes public must be exactly false"),
    ("hermes-extra-key", "hermes has keys the catalog does not review"),
    ("hermes-gate-sha-stale", "hermes start command is not the canonical command list"),
    ("hermes-relay-part-not-unset", "hermes start command is not the canonical command list"),
    ("hermes-gate-part-not-joined", "hermes start command is not the canonical command list"),
    ("hermes-gate-parts-too-few", "hermes HERMES_LOCKGATE_B64 does not fit"),
    ("hermes-no-sha-check", "hermes start command is not the canonical command list"),
    ("hermes-guard-sha-stale", "hermes start command is not the canonical command list"),
    ("hermes-config-hash-dropped", "hermes start command is not the canonical command list"),
    ("hermes-config-hash-foreign", "hermes start command is not the canonical command list"),
    ("hermes-config-hash-pre55", "hermes start command is not the canonical command list"),
    ("hermes-config-hash-old-team-default", "hermes start command is not the canonical command list"),
    ("hermes-config-substring", "hermes start command is not the canonical command list"),
    ("hermes-config-check-dropped", "hermes start command is not the canonical command list"),
    ("hermes-no-guard-install", "hermes start command is not the canonical command list"),
    ("hermes-image-floating", "hermes image"),
    ("hermes-oort-secret", "hermes variables outside its compose twin"),
    ("hermes-cors-open", "hermes variables outside its compose twin"),
    ("hermes-key-literal", "hermes API_SERVER_KEY"),
    ("api-relay-key-chat-key", "api HERMES_LOGIN_RELAY_KEY"),
    ("api-relay-url-wrong", "api HERMES_LOGIN_RELAY_URL"),
    ("worker-relay-key", "agent-worker"),
    ("hermes-relay-key-chat-key", "hermes HERMES_LOGIN_RELAY_KEY"),
    ("hermes-relay-stale-sha", "hermes start command is not the canonical command list"),
    ("hermes-relay-key-not-unset", "hermes start command is not the canonical command list"),
    ("hermes-relay-unconditional", "hermes start command is not the canonical command list"),
    ("api-hermes-wildcard-host", "api AGENT_PROVIDER_LOCAL_HOSTS"),
    ("api-hermes-attest-dropped", "api OORT_COHOSTED_AGENT_TOOLS_LOCKED"),
    ("worker-hermes-attest-dropped", "agent-worker OORT_COHOSTED_AGENT_TOOLS_LOCKED is missing"),
    ("worker-hermes-search-kind-shipped", "agent-worker OORT_COHOSTED_AGENT_SEARCH_TOOL is '1': the template declares no Hermes kind"),
    ("worker-hermes-image-kind-shipped", "agent-worker OORT_COHOSTED_AGENT_IMAGE_TOOL is '1': the template declares no Hermes kind"),
    ("api-hermes-search-kind-shipped", "api OORT_COHOSTED_AGENT_SEARCH_TOOL is '1': the template declares no Hermes kind"),
    ("worker-seats-dropped", "agent-worker WORKER_TURN_SEATS None must be '1'"),
    ("worker-pool-pinned", "agent-worker WORKER_DB_MAX_CONNECTIONS '4' must be ''"),
    ("worker-draining-dropped", "agent-worker RAILWAY_DEPLOYMENT_DRAINING_SECONDS None must be '15'"),
    ("api-seats", "api must not carry WORKER_TURN_SEATS"),
    ("api-connector-apps-only", "api and agent-worker must carry the same OORT_COHOSTED_AGENT_CONNECTOR_APPS"),
    ("worker-connector-apps-only", "api and agent-worker must carry the same OORT_COHOSTED_AGENT_CONNECTOR_APPS"),
    ("api-connectors-locked-only", "api and agent-worker must carry the same OORT_COHOSTED_AGENT_CONNECTORS_LOCKED"),
    ("worker-connectors-locked-only", "api and agent-worker must carry the same OORT_COHOSTED_AGENT_CONNECTORS_LOCKED"),
    ("worker-connectors-locked-zero", "api and agent-worker must carry the same OORT_COHOSTED_AGENT_CONNECTORS_LOCKED"),
    ("connector-apps-differ", "api and agent-worker must carry the same OORT_COHOSTED_AGENT_CONNECTOR_APPS"),
    ("api-connector-apps-dropped", "api OORT_COHOSTED_AGENT_CONNECTOR_APPS is missing"),
    ("worker-connector-apps-dropped", "agent-worker OORT_COHOSTED_AGENT_CONNECTOR_APPS is missing"),
    ("both-connector-apps-set", "OORT_COHOSTED_AGENT_CONNECTOR_APPS 'com.momo.plugins.gmail' must be ''"),
    ("api-github-key-dropped", "api GITHUB_APP_MASTER_KEY"),
    ("worker-github-key-dropped", "agent-worker GITHUB_APP_MASTER_KEY"),
    ("relay-github-key", "GITHUB_APP_MASTER_KEY reaches api and agent-worker only"),
    ("hermes-github-key", "GITHUB_APP_MASTER_KEY reaches api and agent-worker only"),
    ("worker-github-key-renamed", "GITHUB_APP_MASTER_KEY reaches api and agent-worker only"),
    ("extra-service-github-key", "GITHUB_APP_MASTER_KEY reaches api and agent-worker only"),
    ("api-public-base-dropped", "api MOMO_PUBLIC_BASE_URL"),
    ("api-public-base-http", "api MOMO_PUBLIC_BASE_URL"),
    ("api-public-base-wrong-host", "api MOMO_PUBLIC_BASE_URL"),
    ("worker-public-base", "MOMO_PUBLIC_BASE_URL belongs to api only"),
    ("worker-self-media-dropped", "agent-worker OORT_SELF_MEDIA_ORIGIN"),
    ("hermes-self-media-wrong-host", "hermes OORT_SELF_MEDIA_ORIGIN"),
    ("relay-self-media-origin", "relay must not carry OORT_SELF_MEDIA_ORIGIN"),
    ("worker-api-internal-dropped", "agent-worker OORT_API_INTERNAL_ORIGIN"),
    ("worker-api-internal-wrong-port", "agent-worker OORT_API_INTERNAL_ORIGIN"),
    ("worker-api-internal-public-edge", "agent-worker OORT_API_INTERNAL_ORIGIN"),
    ("relay-api-internal-origin", "relay must not carry OORT_API_INTERNAL_ORIGIN"),
    ("worker-hosted-strict-dropped", "agent-worker OORT_HOSTED_MEDIA_STRICT"),
    ("worker-hosted-strict-attested", "agent-worker OORT_HOSTED_MEDIA_STRICT"),
    ("hermes-media-strict-dropped", "hermes HERMES_MEDIA_DELIVERY_STRICT"),
    ("hermes-media-strict-wrong", "hermes HERMES_MEDIA_DELIVERY_STRICT"),
    ("relay-hosted-strict", "relay must not carry OORT_HOSTED_MEDIA_STRICT"),
    ("api-instance-id-dropped", "api MOMO_INSTANCE_ID"),
    ("worker-instance-id-dropped", "agent-worker MOMO_INSTANCE_ID"),
    ("worker-instance-id-drifted", "agent-worker MOMO_INSTANCE_ID"),
    ("hermes-instance-id", "hermes must not carry MOMO_INSTANCE_ID"),
    ("worker-public-seal-door", "agent-worker public must be strictly false"),
    ("api-seal-origin-dropped", "api MODEL_VAULT_SEAL_ORIGIN"),
    ("api-seal-origin-public-edge", "api MODEL_VAULT_SEAL_ORIGIN"),
    ("api-model-master", "api: model master must reach agent-worker only"),
    ("worker-model-master-shared", "agent-worker requires a service-local sealed model master"),
    ("api-seal-auth-key-dropped", "api MODEL_VAULT_INTERNAL_AUTH_KEY"),
    ("worker-seal-auth-key-dropped", "agent-worker MODEL_VAULT_INTERNAL_AUTH_KEY"),
    ("api-seal-auth-key-reuses-master", "api MODEL_VAULT_INTERNAL_AUTH_KEY"),
    ("hermes-seal-auth-key", "MODEL_VAULT_INTERNAL_AUTH_KEY reaches api and agent-worker only"),
)


# ADR-0201 증보 v4 G4 (#5369, review RM1/RM2): compose is the other half of "the same expression on both services".
# Each mutation edits the text of docker-compose.rust.yml in memory (the committed file is never touched) and must
# turn the compose rule red by name, in both directions.
COMPOSE_MUTATIONS: tuple[tuple[str, str], ...] = (
    ("compose-api-connector-apps-dropped",
     "compose api/agent-worker OORT_COHOSTED_AGENT_CONNECTOR_APPS must be set on both services"),
    ("compose-worker-connector-apps-dropped",
     "compose api/agent-worker OORT_COHOSTED_AGENT_CONNECTOR_APPS must be set on both services"),
    ("compose-worker-tools-locked-dropped",
     "compose api/agent-worker OORT_COHOSTED_AGENT_TOOLS_LOCKED must be set on both services"),
    ("compose-api-connector-apps-differs",
     "compose api and agent-worker must declare the same expression for OORT_COHOSTED_AGENT_CONNECTOR_APPS"),
    ("compose-worker-connector-apps-differs",
     "compose api and agent-worker must declare the same expression for OORT_COHOSTED_AGENT_CONNECTOR_APPS"),
    ("compose-worker-connectors-locked-differs",
     "compose api and agent-worker must declare the same expression for OORT_COHOSTED_AGENT_CONNECTORS_LOCKED"),
    ("compose-worker-tools-locked-fixed",
     "compose api and agent-worker must declare the same expression for OORT_COHOSTED_AGENT_TOOLS_LOCKED"),
    ("compose-api-instance-id-dropped",
     "compose api/agent-worker MOMO_INSTANCE_ID must be set on both services"),
    ("compose-worker-instance-id-dropped",
     "compose api/agent-worker MOMO_INSTANCE_ID must be set on both services"),
    ("compose-worker-instance-id-differs",
     "compose api and agent-worker must declare the same expression for MOMO_INSTANCE_ID"),
    ("compose-api-seal-auth-key-dropped",
     "compose api/agent-worker MODEL_VAULT_INTERNAL_AUTH_KEY must be set on both services"),
    ("compose-worker-seal-auth-key-dropped",
     "compose api/agent-worker MODEL_VAULT_INTERNAL_AUTH_KEY must be set on both services"),
    ("compose-worker-seal-auth-key-differs",
     "compose api and agent-worker must declare the same expression for MODEL_VAULT_INTERNAL_AUTH_KEY"),
    ("compose-api-model-master", "compose api: model master must not come from shared env"),
    ("compose-api-model-file", "compose worker-only model file missing or exposed"),
    ("compose-worker-public-ports",
     "compose agent-worker must publish 0 ports"),
    ("compose-worker-hermes-calls-dropped", "compose agent-worker HERMES_CALLS_MAX None must be ${HERMES_CALLS_MAX:-1}"),
    ("compose-worker-pool-pinned", "compose agent-worker WORKER_DB_MAX_CONNECTIONS '${WORKER_DB_MAX_CONNECTIONS:-4}' must be"),
    ("compose-worker-grace-dropped", "compose agent-worker stop_grace_period must be at least 15s"),
    ("compose-centrifugo-compression",
     "centrifugo compression/delta guard (#7336): docker-compose.rust.yml centrifugo.CENTRIFUGO_WEBSOCKET_COMPRESSION"),
    ("compose-centrifugo-allowed-delta-types",
     "centrifugo compression/delta guard (#7336): docker-compose.rust.yml centrifugo.CENTRIFUGO_CHANNEL_ALLOWED_DELTA_TYPES"),
    ("compose-centrifugo-delta-publish",
     "centrifugo compression/delta guard (#7336): docker-compose.rust.yml centrifugo.CENTRIFUGO_CHANNEL_DELTA_PUBLISH"),
)


def edit_compose_service(text: str, service: str, old: str, new: str, kind: str) -> str:
    """Replace `old` (found exactly once) inside the `  <service>:` block of a compose file."""
    start = re.search(r"(?m)^  %s:\s*$" % re.escape(service), text)
    if start is None:
        raise SystemExit("mutation %s: no compose service %s" % (kind, service))
    after = re.search(r"(?m)^(  [A-Za-z0-9_-]+:\s*$|\S)", text[start.end():])
    end = start.end() + after.start() if after else len(text)
    block = text[start.start():end]
    if block.count(old) != 1:
        raise SystemExit("mutation %s: %r found %d times in compose %s (want 1)" % (kind, old, block.count(old), service))
    return text[:start.start()] + block.replace(old, new, 1) + text[end:]


def mutate_compose(kind: str, text: str) -> str:
    apps, locked, tools = (
        "OORT_COHOSTED_AGENT_CONNECTOR_APPS",
        "OORT_COHOSTED_AGENT_CONNECTORS_LOCKED",
        "OORT_COHOSTED_AGENT_TOOLS_LOCKED",
    )

    def line(var: str) -> str:
        return "      %s: ${%s:-}\n" % (var, var)

    if kind == "compose-api-connector-apps-dropped":
        return edit_compose_service(text, "api", line(apps), "", kind)
    if kind == "compose-worker-connector-apps-dropped":
        return edit_compose_service(text, "agent-worker", line(apps), "", kind)
    if kind == "compose-worker-tools-locked-dropped":
        return edit_compose_service(text, "agent-worker", line(tools), "", kind)
    if kind == "compose-api-connector-apps-differs":
        return edit_compose_service(text, "api", "${%s:-}" % apps, "${%s:-com.momo.plugins.gmail}" % apps, kind)
    if kind == "compose-worker-connector-apps-differs":
        return edit_compose_service(text, "agent-worker", "${%s:-}" % apps, "${%s:-com.momo.plugins.gmail}" % apps, kind)
    if kind == "compose-worker-connectors-locked-differs":
        return edit_compose_service(text, "agent-worker", "${%s:-}" % locked, "${%s:-1}" % locked, kind)
    if kind == "compose-worker-tools-locked-fixed":  # hard-coded on the worker while api interpolates
        return edit_compose_service(text, "agent-worker", "${%s:-}" % tools, "1", kind)
    if kind == "compose-api-instance-id-dropped":
        return edit_compose_service(text, "api", line(INSTANCE_ID_VAR), "", kind)
    if kind == "compose-worker-instance-id-dropped":
        return edit_compose_service(text, "agent-worker", line(INSTANCE_ID_VAR), "", kind)
    if kind == "compose-worker-instance-id-differs":
        return edit_compose_service(text, "agent-worker", "${%s:-}" % INSTANCE_ID_VAR, "${%s:-drift}" % INSTANCE_ID_VAR, kind)
    if kind == "compose-api-seal-auth-key-dropped":
        return edit_compose_service(text, "api", line(SEAL_AUTH_VAR), "", kind)
    if kind == "compose-worker-seal-auth-key-dropped":
        return edit_compose_service(text, "agent-worker", line(SEAL_AUTH_VAR), "", kind)
    if kind == "compose-worker-seal-auth-key-differs":
        return edit_compose_service(text, "agent-worker", "${%s:-}" % SEAL_AUTH_VAR, "${%s:-drift}" % SEAL_AUTH_VAR, kind)
    if kind == "compose-api-model-master":
        return edit_compose_service(text, "api", line(apps), line(apps) + line("PROVIDER_LINK_MASTER_KEY"), kind)
    if kind == "compose-api-model-file":
        return edit_compose_service(text, "api", "    environment:", "    env_file: ${OORT_MODEL_VAULT_ENV_FILE}\n    environment:", kind)
    if kind == "compose-worker-public-ports":
        return edit_compose_service(
            text,
            "agent-worker",
            "    networks:\n      - private\n",
            "    ports:\n      - \"8091:8091\"\n    networks:\n      - private\n",
            kind,
        )
    if kind == "compose-worker-hermes-calls-dropped":
        return edit_compose_service(text, "agent-worker", "      HERMES_CALLS_MAX: ${HERMES_CALLS_MAX:-1}\n", "", kind)
    if kind == "compose-worker-pool-pinned":
        return edit_compose_service(
            text, "agent-worker", "${WORKER_DB_MAX_CONNECTIONS:-}", "${WORKER_DB_MAX_CONNECTIONS:-4}", kind
        )
    if kind == "compose-worker-grace-dropped":
        return edit_compose_service(text, "agent-worker", "    stop_grace_period: 20s\n", "", kind)
    if kind == "compose-centrifugo-compression":
        return edit_compose_service(
            text,
            "centrifugo",
            "      CENTRIFUGO_LOG_LEVEL: ${CENTRIFUGO_LOG_LEVEL:-info}\n",
            "      CENTRIFUGO_LOG_LEVEL: ${CENTRIFUGO_LOG_LEVEL:-info}\n      CENTRIFUGO_WEBSOCKET_COMPRESSION: \"true\"\n",
            kind,
        )
    if kind == "compose-centrifugo-allowed-delta-types":
        return edit_compose_service(
            text,
            "centrifugo",
            "      CENTRIFUGO_LOG_LEVEL: ${CENTRIFUGO_LOG_LEVEL:-info}\n",
            "      CENTRIFUGO_LOG_LEVEL: ${CENTRIFUGO_LOG_LEVEL:-info}\n      CENTRIFUGO_CHANNEL_ALLOWED_DELTA_TYPES: \"fossil\"\n",
            kind,
        )
    if kind == "compose-centrifugo-delta-publish":
        return edit_compose_service(
            text,
            "centrifugo",
            "      CENTRIFUGO_LOG_LEVEL: ${CENTRIFUGO_LOG_LEVEL:-info}\n",
            "      CENTRIFUGO_LOG_LEVEL: ${CENTRIFUGO_LOG_LEVEL:-info}\n      CENTRIFUGO_CHANNEL_DELTA_PUBLISH: \"true\"\n",
            kind,
        )
    raise SystemExit("unknown compose mutation %s" % kind)


def prove_mutations(
    catalog_path: Path,
    compose_path: Path,
    centrifugo_path: Path,
    keys_path: Path,
    readme_path: Path,
) -> None:
    origin = (
        file_digest(catalog_path),
        file_digest(readme_path),
        file_digest(centrifugo_path),
        file_digest(compose_path),
    )
    base = json.loads(catalog_path.read_text())
    with tempfile.TemporaryDirectory(prefix="oort-railway-catalog.") as tmp:
        scratch = Path(tmp)
        for kind, needle in CATALOG_MUTATIONS:
            data = copy.deepcopy(base)
            mutate_catalog(kind, data)
            if data == base:
                raise SystemExit("mutation %s changed nothing — it proves nothing" % kind)
            dest = scratch / ("%s.json" % kind)
            dest.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n")
            errors = collect_errors(dest, compose_path, centrifugo_path, keys_path, readme_path)
            joined = "; ".join(errors)
            if not errors:
                raise SystemExit("mutation %s still passed — rule is not load-bearing" % kind)
            if needle not in joined:
                raise SystemExit("mutation %s failed without naming its rule (%s): %s" % (kind, needle, joined))
            print("mutation %s RED (%s)" % (kind, needle))
        # compose text: the "same expression on api and agent-worker" half of ADR-0201 증보 v4 G4.
        compose_text = compose_path.read_text()
        for kind, needle in COMPOSE_MUTATIONS:
            mutated = mutate_compose(kind, compose_text)
            if mutated == compose_text:
                raise SystemExit("mutation %s changed nothing — it proves nothing" % kind)
            errors = collect_errors(
                catalog_path, compose_path, centrifugo_path, keys_path, readme_path, compose_text=mutated
            )
            joined = "; ".join(errors)
            if not errors:
                raise SystemExit("mutation %s still passed — rule is not load-bearing" % kind)
            if needle not in joined:
                raise SystemExit("mutation %s failed without naming its rule (%s): %s" % (kind, needle, joined))
            print("mutation %s RED (%s)" % (kind, needle))
        # README: drop one row → the table no longer covers a value the operator must type. The first row is the
        # long-standing one; the next two are the hosted door's halves (#4820 C2b 3부); the last is #4934's.
        readme = readme_path.read_text()
        for service, var, label in (
            ("agent-worker", "WORKER_DATABASE_URL", "readme-row-missing"),
            ("agent-worker", HOSTED_STRICT_VAR, "readme-row-missing-hosted-strict"),
            ("agent-worker", API_INTERNAL_VAR, "readme-row-missing-api-internal"),
            ("agent-worker", "WORKER_TURN_SEATS", "readme-row-missing-seats"),
            ("api", SEAL_ORIGIN_VAR, "readme-row-missing-seal-origin"),
            ("hermes", MEDIA_STRICT_VAR, "readme-row-missing-media-strict"),
        ):
            kept = [
                line
                for line in readme.splitlines(True)
                if not re.match(r"^\|\s*%s\s*\|\s*`%s`" % (re.escape(service), re.escape(var)), line)
            ]
            if len(kept) == len(readme.splitlines(True)):
                raise SystemExit("README has no %s %s row to drop" % (service, var))
            dest_readme = scratch / ("README-%s.md" % label)
            dest_readme.write_text("".join(kept))
            errors = collect_errors(catalog_path, compose_path, centrifugo_path, keys_path, dest_readme)
            if not any("%s %s" % (service, var) in error for error in errors):
                raise SystemExit("mutation %s did not fail on the README table: %s" % (label, errors))
            print("mutation %s RED (README hand-mapped table missing rows)" % label)
        # infra/centrifugo.json gains a setting the Railway literals do not carry.
        cent = json.loads(centrifugo_path.read_text())
        cent.setdefault("client", {})["connection_limit"] = 10
        dest_cent = scratch / "centrifugo.json"
        dest_cent.write_text(json.dumps(cent))
        errors = collect_errors(catalog_path, compose_path, dest_cent, keys_path, readme_path)
        if not any("infra/centrifugo.json settings differ" in error for error in errors):
            raise SystemExit("mutation centrifugo-json-new-key did not fail: %s" % errors)
        print("mutation centrifugo-json-new-key RED (infra/centrifugo.json settings differ)")
        # #7336: infra/centrifugo.json gains compression or delta keys (top-level or inside namespace).
        for label, mutator, needle in (
            (
                "centrifugo-json-compression",
                lambda doc: doc.setdefault("websocket", {}).__setitem__("compression", True),
                "centrifugo compression/delta guard (#7336): infra/centrifugo.json forbids websocket.compression",
            ),
            (
                "centrifugo-json-allowed-delta-types",
                lambda doc: doc["channel"]["namespaces"][1].__setitem__("allowed_delta_types", ["fossil"]),
                "centrifugo compression/delta guard (#7336): infra/centrifugo.json forbids channel.namespaces[1].allowed_delta_types",
            ),
            (
                "centrifugo-json-delta-publish",
                lambda doc: doc["channel"]["namespaces"][1].__setitem__("delta_publish", True),
                "centrifugo compression/delta guard (#7336): infra/centrifugo.json forbids channel.namespaces[1].delta_publish",
            ),
        ):
            mutated_cent = json.loads(centrifugo_path.read_text())
            mutator(mutated_cent)
            dest_mut = scratch / ("%s.json" % label)
            dest_mut.write_text(json.dumps(mutated_cent))
            errors = collect_errors(catalog_path, compose_path, dest_mut, keys_path, readme_path)
            if not any(needle in error for error in errors):
                raise SystemExit("mutation %s did not fail naming %s: %s" % (label, needle, errors))
            print("mutation %s RED (%s)" % (label, needle))
    if (
        file_digest(catalog_path),
        file_digest(readme_path),
        file_digest(centrifugo_path),
        file_digest(compose_path),
    ) != origin:
        raise SystemExit("committed catalog/README/centrifugo.json/compose changed during scratch mutations")
    leftover = collect_errors(catalog_path, compose_path, centrifugo_path, keys_path, readme_path)
    if leftover:
        raise SystemExit("committed catalog drifted after scratch mutations: %s" % "; ".join(leftover))
    print("scratch mutations restored; committed catalog still passes")


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("railway_json", nargs="?")
    parser.add_argument("compose_yml", nargs="?")
    parser.add_argument("centrifugo_json", nargs="?", help="infra/centrifugo.json, the settings the env literals replace")
    parser.add_argument("generator_keys", nargs="?", help="file with one generator key per line")
    parser.add_argument("readme", nargs="?")
    parser.add_argument("--prove-mutations", action="store_true")
    parser.add_argument(
        "--check-centrifugo-no-compression",
        action="store_true",
        help="Run only the #7336 Centrifugo compression/delta guard across the 3 config files",
    )
    args = parser.parse_args(argv)
    if args.check_centrifugo_no_compression:
        root = Path(__file__).resolve().parents[2]
        railway_path = Path(args.railway_json) if args.railway_json else root / "infra/railway/railway.json"
        compose_path = Path(args.compose_yml) if args.compose_yml else root / "infra/rust/docker-compose.rust.yml"
        cent_path = Path(args.centrifugo_json) if args.centrifugo_json else root / "infra/centrifugo.json"
        cent_doc = json.loads(cent_path.read_text())
        compose_text = compose_path.read_text()
        services = json.loads(railway_path.read_text())["services"]
        errors = centrifugo_no_compression_errors(cent_doc, compose_text, services)
        if errors:
            raise SystemExit("; ".join(errors))
        print("centrifugo no-compression/no-delta guard ok (3 config locations)")
        if args.prove_mutations:
            for label, kind, needle in (
                (
                    "centrifugo-json-compression",
                    "cent-compression",
                    "infra/centrifugo.json forbids websocket.compression",
                ),
                (
                    "centrifugo-json-allowed-delta-types",
                    "cent-delta-types",
                    "infra/centrifugo.json forbids channel.namespaces[1].allowed_delta_types",
                ),
                (
                    "centrifugo-json-delta-publish",
                    "cent-delta-publish",
                    "infra/centrifugo.json forbids channel.namespaces[1].delta_publish",
                ),
                (
                    "compose-centrifugo-compression",
                    "compose-centrifugo-compression",
                    "docker-compose.rust.yml centrifugo.CENTRIFUGO_WEBSOCKET_COMPRESSION",
                ),
                (
                    "compose-centrifugo-allowed-delta-types",
                    "compose-centrifugo-allowed-delta-types",
                    "docker-compose.rust.yml centrifugo.CENTRIFUGO_CHANNEL_ALLOWED_DELTA_TYPES",
                ),
                (
                    "compose-centrifugo-delta-publish",
                    "compose-centrifugo-delta-publish",
                    "docker-compose.rust.yml centrifugo.CENTRIFUGO_CHANNEL_DELTA_PUBLISH",
                ),
                (
                    "railway-centrifugo-compression",
                    "railway-centrifugo-compression",
                    "railway.json centrifugo.CENTRIFUGO_WEBSOCKET_COMPRESSION",
                ),
                (
                    "railway-centrifugo-allowed-delta-types",
                    "railway-centrifugo-allowed-delta-types",
                    "railway.json centrifugo.CENTRIFUGO_CHANNEL_NAMESPACES",
                ),
                (
                    "railway-centrifugo-delta-publish",
                    "railway-centrifugo-delta-publish",
                    "railway.json centrifugo.CENTRIFUGO_CHANNEL_DELTA_PUBLISH",
                ),
            ):
                m_cent = copy.deepcopy(cent_doc)
                m_compose = compose_text
                m_services = copy.deepcopy(services)
                if kind == "cent-compression":
                    m_cent.setdefault("websocket", {})["compression"] = True
                elif kind == "cent-delta-types":
                    m_cent["channel"]["namespaces"][1]["allowed_delta_types"] = ["fossil"]
                elif kind == "cent-delta-publish":
                    m_cent["channel"]["namespaces"][1]["delta_publish"] = True
                elif kind.startswith("compose-"):
                    m_compose = mutate_compose(kind, compose_text)
                else:
                    fake_data = {"services": m_services}
                    mutate_catalog(kind, fake_data)
                m_errors = centrifugo_no_compression_errors(m_cent, m_compose, m_services)
                if not any(needle in err for err in m_errors):
                    raise SystemExit("mutation %s did not fail naming %s: %s" % (label, needle, m_errors))
                print("mutation %s RED (%s)" % (label, needle))
        return 0
    if not all((args.railway_json, args.compose_yml, args.centrifugo_json, args.generator_keys, args.readme)):
        parser.error("railway_json, compose_yml, centrifugo_json, generator_keys, and readme are required")
    paths = [
        Path(args.railway_json),
        Path(args.compose_yml),
        Path(args.centrifugo_json),
        Path(args.generator_keys),
        Path(args.readme),
    ]
    errors = collect_errors(*paths)
    if errors:
        raise SystemExit("; ".join(errors))
    print("catalog ok: %d services" % len(json.loads(paths[0].read_text())["services"]))
    if args.prove_mutations:
        prove_mutations(*paths)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
