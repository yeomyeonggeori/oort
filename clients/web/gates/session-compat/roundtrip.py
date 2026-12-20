"""Run the single-account contract against two builds with separate module state."""
import argparse
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[3]
SOURCES = (
    "package.json", "clients/web/package.json", "clients/web/vite.config.ts", "clients/web/test-retry.json",
    "clients/web/src", "packages/momo-core/package.json", "packages/momo-core/src",
)
STEPS = (
    ("web", "login", "previous"), ("web", "restore", "candidate"),
    ("web", "restore", "previous"), ("desktop", "remove", "candidate"),
    ("desktop", "renew", "previous"), ("desktop", "resume", "candidate"),
)


def prepare(tree, revision):
    tree.mkdir()
    if revision:
        with subprocess.Popen(
            ["git", "archive", revision, *SOURCES, ":(exclude,glob)**/.env*",
             ":(exclude,glob)**/*.secrets.env"], cwd=ROOT, stdout=subprocess.PIPE,
        ) as archive:
            subprocess.run(["tar", "-x", "-C", tree], stdin=archive.stdout, check=True)
            if archive.wait() != 0:
                raise RuntimeError("The selected revision could not be read")
    else:
        for name in SOURCES:
            dest = tree / name
            dest.parent.mkdir(parents=True, exist_ok=True)
            if (ROOT / name).is_dir():
                shutil.copytree(ROOT / name, dest, ignore=shutil.ignore_patterns(".env*", "*.secrets.env"))
            else:
                shutil.copyfile(ROOT / name, dest)
    for name in ("node_modules", "clients/web/node_modules", "packages/momo-core/node_modules"):
        if (ROOT / name).is_dir():
            (tree / name).symlink_to(ROOT / name, target_is_directory=True)
    shutil.copyfile(HERE / "single-account.fixture.ts", tree / "clients/web/src/lib/single-account.compat.test.ts")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("scratch", type=Path)
    parser.add_argument("--previous", default="1faf1d77f")
    parser.add_argument("--candidate", help="Git revision (defaults to working sources)")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(dir=args.scratch.resolve(), prefix="single-account-") as temp:
        root = Path(temp)
        prepare(root / "previous", args.previous)
        prepare(root / "candidate", args.candidate)
        for platform, step, build in STEPS:
            web = root / build / "clients/web"
            env = dict(os.environ, COMPAT_PLATFORM=platform, COMPAT_STEP=step,
                       COMPAT_STATE=str(root / (platform + ".json")), TMPDIR=temp)
            subprocess.run([web / "node_modules/.bin/vitest", "run", "src/lib/single-account.compat.test.ts",
                            "--maxWorkers=1", "--minWorkers=1"], cwd=web, env=env, check=True)


if __name__ == "__main__":
    main()
