"""ADR-0228 D4 (#7662). Real installer and OpenSSL, no Docker daemon needed."""
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[2]
GENERATOR = ROOT / "scripts/self_host_env.sh"
KEY = "PROVIDER_LINK_MASTER_KEY"


def install(home, pg):
    # Only satisfy the CLI existence check and the read-only volume probe.
    stub = home / "docker"
    stub.write_text("#!/bin/sh\nexit 1\n")
    stub.chmod(0o700)
    shared = home / "install.env"
    private = Path(str(shared) + ".model.secrets.env")
    env = {
        "PATH": str(home) + os.pathsep + os.environ["PATH"],
        "TMPDIR": str(home),
        "SELF_HOST_ENV_FILE": str(shared),
        "MOMO_WEB_PORT": "49761",
        "MOMO_RUST_API_PORT": "49762",
        "CENT_HOST_PORT": "49763",
    }

    def run(*args, success=True):
        result = subprocess.run(
            ["bash", GENERATOR, *args], cwd=ROOT, env=env, capture_output=True, check=False
        )
        assert (result.returncode == 0) == success, (args, result.returncode)
        return result.stdout, result.stderr

    def snapshot():
        return private.read_bytes(), private.stat().st_ino, private.stat().st_mtime_ns

    def check(secret, output):
        assert secret not in b"".join(output)
        assert secret not in shared.read_bytes() and KEY + "=" not in shared.read_text()
        assert private.read_bytes() == KEY.encode() + b"=" + secret + b"\n"
        assert stat.S_IMODE(private.stat().st_mode) == 0o600
        assert run("--worker-env-path")[0] == os.fsencode(private)

    first = run("--local-build")
    key = private.read_bytes().strip().split(b"=", 1)[1]
    assert re.fullmatch(b"[0-9a-f]{64}", key)
    check(key, first)
    before = snapshot()
    check(key, run("--local-build"))
    assert snapshot() == before

    # Reconstruct a previous installation and simulate two day-2 passes.
    private.rename(home / "fresh")
    # The PG suite writes all three credential kinds under this pre-upgrade
    # canary, then reopens the rows using only the file this installer moved.
    old = b"CANARY_MASTER_KEY_6665_NEVER_LEAK_EVER" if pg else os.urandom(24).hex().encode()
    original = shared.read_bytes()
    shared.write_bytes(original + KEY.encode() + b"=" + old + b"\n")
    check(old, run("--ensure-managed-keys"))
    assert shared.read_bytes() == original
    before = snapshot()
    for _ in range(2):
        check(old, run("--ensure-managed-keys"))
        assert before == snapshot() and shared.read_bytes() == original

    if pg:
        assert os.environ.get("DATABASE_URL"), "requires isolated PostgreSQL"
        test_env = dict(os.environ, OORT_TEST_MOVED_MODEL_FILE=str(private),
                        CARGO_PROFILE_DEV_DEBUG="0", CARGO_PROFILE_TEST_DEBUG="0", CARGO_INCREMENTAL="0")
        result = subprocess.run([
            "cargo", "test", "--offline", "-j", "3", "-p", "momo-server",
            "--test", "model_vault_seal_pg", "--", "--ignored", "--test-threads=1",
            "three_paths_seal_via_worker", "switch_on_creates_v2_envelopes",
        ], cwd=ROOT / "server-rust", env=test_env, capture_output=True, check=False)
        assert old not in result.stdout + result.stderr
        assert result.returncode == 0 and b"2 passed" in result.stdout, "worker restart tests failed"
        assert snapshot() == before
        print("PASS moved file opened v1 and v2 rows after two worker restarts")

    # Interruption after publishing and before rewriting the shared env.
    shared.write_bytes(original + private.read_bytes())
    check(old, run("--ensure-managed-keys"))
    assert before == snapshot()
    shared.write_bytes(original + KEY.encode() + b"=" + key + b"\n")
    conflict = shared.read_bytes()
    out = run("--ensure-managed-keys", success=False)
    assert old not in b"".join(out) and key not in b"".join(out)
    assert shared.read_bytes() == conflict and before == snapshot()

    # A collision with an API-only root closes the worker file, with no leak.
    shared.write_bytes(re.sub(b"(?m)^JWT_HMAC=.*$", b"JWT_HMAC=" + old, original))
    stdout, stderr = run("--worker-env-path")
    assert not stdout and old not in stderr
    shared.write_bytes(original)
    private.chmod(0o644)
    assert not run("--worker-env-path")[0]
    private.chmod(0o600)
    private.write_bytes(before[0] + b"HERMES_API_KEY=unexpected\n")
    assert not run("--worker-env-path")[0]
    private.write_bytes(before[0])
    private.rename(home / "lost")
    run("--ensure-managed-keys")
    assert not private.exists() and not run("--worker-env-path")[0]
    private.symlink_to(home / "lost")
    assert not run("--worker-env-path")[0]

    env.update({
        KEY: old.decode(),
        "RAILWAY_PUBLIC_DOMAIN": "fixture.example.test",
        "DATABASE_URL": "postgres://momo:fixturepass@pg.example.test:5432/momo",
        "MOMO_RUST_IMAGE": "ghcr.io/yeomyeonggeori/oort@sha256:" + "a" * 64,
    })
    # Railway generates only the shared inputs.
    del env["SELF_HOST_ENV_FILE"]
    stdout, stderr = run("--railway")
    assert old not in stdout + stderr and KEY.encode() + b"=" not in stdout


def main():
    for file in ("clients/mobile/scripts/lane-phone.sh", "scripts/self_host_env.sh",
                 "scripts/lib/oort_doctor.sh", "scripts/lib/oort_common.sh"):
        subprocess.run(["bash", "-n", ROOT / file], check=True)
    with tempfile.TemporaryDirectory(prefix="model-master-") as sandbox:
        assert sys.argv[1:] in ([], ["--pg"])
        install(Path(sandbox), sys.argv[1:] == ["--pg"])
    for file in (".dockerignore", "server-rust/Dockerfile.dockerignore"):
        assert "**/*.secrets.env" in (ROOT / file).read_text().splitlines()
    blocks = []
    for file in ("bootstrap_roles.sql", "bootstrap_runtime_roles.sql"):
        sql = (ROOT / "infra/rust/sql" / file).read_text()
        start = sql.index("-- BEGIN model-vault-column-lockdown")
        end = sql.index("-- END model-vault-column-lockdown")
        assert sql.rindex("ON ALL TABLES IN SCHEMA public") < start < end < sql.rindex("COMMIT;")
        blocks.append(sql[start:end])
    assert blocks[0] == blocks[1]
    print("PASS model master creation, upgrade, recovery, isolation and matching role policies")


if __name__ == "__main__":
    main()
