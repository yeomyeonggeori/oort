"""Real, disposable self-host install, upgrade and runtime artifact checks (#7662)."""
import http.client
import json
import os
from pathlib import Path
import secrets
import subprocess
import tempfile
import time

ROOT = Path(__file__).resolve().parents[2]
KEY = "PROVIDER_LINK_MASTER_KEY"


def exercise(home):
    project = "vault7662-" + secrets.token_hex(8)
    # oort upgrade --local-build targets this specific tag. Require a
    # disposable engine and refuse to touch an existing build.
    image = "oort:local"
    shared = home / "install.secrets.env"
    private = Path(str(shared) + ".model.secrets.env")
    env = {k: v for k, v in os.environ.items()
           if k in {"HOME", "PATH", "TMPDIR", "USER"} or k.startswith("DOCKER_")}
    env.update(SELF_HOST_ENV_FILE=str(shared), COMPOSE_PROJECT_NAME=project,
               MOMO_WEB_PORT="49561", MOMO_RUST_API_PORT="49661", CENT_HOST_PORT="49761")
    generator = ["bash", "scripts/self_host_env.sh"]
    compose = [*generator, "--compose"]

    marker = None

    def run(*args):
        # Never forward Compose configuration, logs, DB rows or env values to CI.
        out = subprocess.run(args, env=env, cwd=ROOT, capture_output=True, check=False)
        if marker:
            assert marker not in out.stderr
        if out.returncode:
            raise RuntimeError(f"{args[:4]} failed ({out.returncode})")
        return out.stdout if marker else out.stdout + out.stderr

    def sql(query):
        return run(*compose, "exec", "-T", "postgres", "psql", "-XAtq",
                   "-U", "momo", "-d", "momo", "-v", "ON_ERROR_STOP=1", "-c", query).strip()

    def worker_only():
        # A trailing warning on stderr must not become part of the JSON.
        out = subprocess.run([*compose, "config", "--format", "json"], env=env,
                             cwd=ROOT, capture_output=True, check=True)
        config = json.loads(out.stdout)
        assert config["name"] == project
        assert config["services"]["agent-worker"]["image"] == image
        readers = {name for name, service in config["services"].items()
                   if KEY in service.get("environment", {})}
        assert readers == {"agent-worker"}
        assert config["services"]["agent-worker"]["environment"][KEY].encode() == marker
        for name, service in config["services"].items():
            if name != "agent-worker":
                assert marker not in json.dumps(service).encode()
        assert marker not in out.stderr

    def worker_id():
        worker = run("docker", "ps", "-q", "--filter", "label=com.docker.compose.project=" + project,
                     "--filter", "label=com.docker.compose.service=agent-worker").decode().strip()
        assert worker and len(worker.splitlines()) == 1
        return worker

    if run("docker", "image", "ls", "-q", image).strip():
        raise RuntimeError("use an isolated Docker engine without the oort:local tag")
    first = run(*generator, "--local-build")
    line = private.read_bytes()
    marker = line.strip().split(b"=", 1)[1]
    assert len(marker) == 64 and marker not in first + shared.read_bytes()
    settings = dict(row.split("=", 1) for row in shared.read_text().splitlines()
                    if row and row[0] != "#" and "=" in row)
    assert settings["COMPOSE_PROJECT_NAME"] == project
    assert settings["DB_VOLUME_NAME"] == project + "-pgdata"
    assert settings["DRIVE_VOLUME_NAME"] == project + "-drive"

    def check_logins():
        # Use the actual deployed passwords over TCP. Never expose them in
        # process arguments, SQL, test diagnostics or the Docker configuration.
        for role, password_key in (
            ("momo_app", "MOMO_APP_POSTGRES_PASSWORD"),
            ("momo_relay", "RELAY_POSTGRES_PASSWORD"),
            ("momo_notifier", "NOTIFIER_POSTGRES_PASSWORD"),
            ("momo_worker", "WORKER_POSTGRES_PASSWORD"),
        ):
            queries = ["SELECT current_user, session_user;"]
            for table in ("provider_link", "provider_link_chain", "personal_provider_link"):
                for column in ("bearer_ciphertext", "sealed_envelope"):
                    queries.extend([f"SELECT {column} FROM public.{table} LIMIT 0;", r"\echo :SQLSTATE"])
            result = subprocess.run([
                *compose, "exec", "-T", "postgres", "sh", "-c",
                'read -r PGPASSWORD && export PGPASSWORD && exec psql -XAtq -w -h 127.0.0.1 -U "$1" -d momo',
                "role-probe", role,
            ], input=("\n".join([settings[password_key], *queries]) + "\n").encode(),
                env=env, cwd=ROOT, capture_output=True, check=True)
            assert marker not in result.stdout + result.stderr
            code = "00000" if role == "momo_worker" else "42501"
            assert result.stdout.decode().splitlines() == [role + "|" + role] + [code] * 6, role

    worker_only()
    try:
        assert marker not in run(*compose, "build", "api")
        assert marker not in run(*compose, "up", "-d", "--no-build", "--wait")
        check_logins()
        workspace = sql("SELECT workspace_id FROM human WHERE email='owner@oort.local'").decode()
        api = http.client.HTTPConnection("127.0.0.1", int(settings["MOMO_RUST_API_PORT"]), timeout=30)

        def request(method, path, data, token=None):
            headers = {"Content-Type": "application/json"}
            if token:
                headers["Authorization"] = "Bearer " + token
            api.request(method, path, json.dumps(data), headers)
            response = api.getresponse()
            body = response.read()
            assert response.status == 200 and marker not in body, (path, response.status)
            return json.loads(body)

        token = request("POST", "/v1/auth/login", {
            "email": settings["MOMO_INITIAL_OWNER_EMAIL"],
            "password": settings["MOMO_INITIAL_OWNER_PASSWORD"],
            "workspace": workspace,
        })["accessToken"]
        request("PUT", "/v1/provider/link", {
            "baseUrl": "https://provider.example.com/v1",
            "bearer": "sk-" + secrets.token_hex(24) + "7662", "format": "openai",
        }, token)
        api.close()
        row_query = "SELECT credential_id, envelope_format, bearer_ciphertext FROM provider_link"
        row = sql(row_query)
        assert row and b"|1|" in row

        # Recreate the previous installer layout with data already in place
        # and run the full local upgrade, including doctor and managed keys.
        private.rename(home / "original.secrets.env")
        with shared.open("ab") as stream:
            stream.write(line)
        upgrade = run("bash", "scripts/oort", "upgrade", "--env", str(shared),
                      "--local-build", "--yes", "--no-backup")
        assert b"doctor summary" in upgrade and b'"verdict":"PASS"' in upgrade
        assert marker not in upgrade + shared.read_bytes()
        assert private.read_bytes() == line and sql(row_query) == row
        stamp = private.stat()
        worker_only()
        for _ in range(2):
            assert marker not in run(*generator, "--ensure-managed-keys")
            assert private.read_bytes() == line and private.stat().st_ino == stamp.st_ino
            assert private.stat().st_mtime_ns == stamp.st_mtime_ns
            # Only a worker that actually opens the old row can fill its mask.
            sql("UPDATE provider_link SET bearer_kind=NULL, bearer_last4=NULL, bearer_unsafe=NULL")
            run("docker", "rm", "-f", "-v", worker_id())
            assert marker not in run(*compose, "up", "-d", "--no-deps", "--no-build",
                                     "--wait", "agent-worker")
            for _ in range(30):
                if sql("SELECT bearer_last4 FROM provider_link") == b"7662":
                    break
                time.sleep(1)
            else:
                raise AssertionError("worker did not restore the masked state")
            assert sql(row_query) == row
        check_logins()
        assert marker not in run(*compose, "logs", "--no-color")
        dump = run(*compose, "exec", "-T", "postgres", "pg_dump", "-U", "momo", "-d", "momo")
        assert b"COPY public.provider_link " in dump and marker not in dump
        assert marker not in run("docker", "image", "inspect", image)
        worker = worker_id()
        # Export the final filesystem as a stream, including boundaries between chunks.
        with subprocess.Popen(["docker", "export", worker], env=env, stdout=subprocess.PIPE) as proc:
            tail = b""
            while chunk := proc.stdout.read(1024 * 1024):
                assert marker not in tail + chunk
                tail = chunk[-len(marker):]
            assert tail and proc.wait() == 0
    finally:
        # The project is unique and the local tag was absent on this isolated engine.
        try:
            run(*compose, "down", "--volumes")
        finally:
            if run("docker", "image", "ls", "-q", image).strip():
                labels = json.loads(run("docker", "image", "inspect", image))[0]["Config"]["Labels"]
                assert labels.get("com.docker.compose.project") == project, "unexpected image owner"
                run("docker", "image", "rm", image)
    print("PASS fresh install, four deployed logins, oort upgrade, two restarts, logs, running image and pg_dump")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(dir=ROOT / "infra/rust", prefix="model7662-") as folder:
        exercise(Path(folder))
