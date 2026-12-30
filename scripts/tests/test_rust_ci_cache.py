"""Real Cargo fingerprints, including a directory-scanning build script. No network or DB."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / "rust_ci_cache.py"


class CacheTest(unittest.TestCase):
    def test_checkout(self):
        with tempfile.TemporaryDirectory() as tmp, tempfile.TemporaryDirectory(
                dir=os.environ.get("CARGO_TARGET_DIR")) as target:
            root = Path(tmp)
            active = Path(target) / "active"
            saved = Path(target) / "saved"
            env = dict(os.environ, CARGO_TARGET_DIR=str(active), CARGO_INCREMENTAL="0",
                       PROBE="env1", GENERATED="gen1")
            env.pop("CARGO_PROFILE_TEST_STRIP", None)

            def run(*args, check=True):
                proc = subprocess.run(args, cwd=root, env=env, text=True,
                                      stdout=subprocess.PIPE, stderr=subprocess.PIPE)
                if check and proc.returncode:
                    self.fail(f"{args}: {proc.stderr} {proc.stdout[-2000:]}")
                return proc

            def cache(action):
                return run(sys.executable, SCRIPT, action).stdout

            def write(name, text):
                path = root / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(text)
                os.utime(path, (1, 1))  # even altered content predating Cargo must rebuild
                return path

            def build(expected, dirty):
                run("git", "add", "-A")
                if expected is not None:
                    for name in run("git", "ls-files").stdout.splitlines():
                        os.utime(root / name, (1, 1) if dirty else None)
                    cache("restore")
                rows = run("cargo", "build", "-j", "4", "--locked", "--offline",
                           "--manifest-path", "server-rust/Cargo.toml", "--message-format=json").stdout
                artifacts = [r for r in map(json.loads, rows.splitlines())
                             if r["reason"] == "compiler-artifact"]
                self.assertEqual({r["target"]["name"] for r in artifacts if not r["fresh"]
                                  and "custom-build" not in r["target"]["kind"]}, set(dirty))
                exe, = [r["executable"] for r in artifacts if r["target"]["name"] == "app"]
                if expected is not None:
                    self.assertEqual(run(exe).stdout, expected)

            run("git", "init", "-q")
            write("server-rust/Cargo.toml", '[workspace]\nmembers=["dep","app","other"]\nresolver="2"')
            for name in ("dep", "app", "other"):
                deps = '\n[dependencies]\ndep={path="../dep"}' if name == "app" else ""
                write(f"server-rust/{name}/Cargo.toml",
                      f'[package]\nname="{name}"\nversion="0.1.0"\nedition="2021"{deps}')
            write("server-rust/other/src/lib.rs", "")
            write("server-rust/app/src/main.rs", 'fn main(){print!("{}", dep::value());}')
            lib = 'pub fn value()->String { format!("one {} {} {}", include_str!("../../../data"), env!("PROBE"), env!("GEN")) }'
            write("server-rust/dep/src/lib.rs", lib)
            script = """fn main() {
                println!("cargo:rerun-if-changed=inputs");
                println!("cargo:rerun-if-env-changed=GENERATED");
                let mut files: Vec<_> = std::fs::read_dir("inputs").unwrap()
                    .map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
                files.sort();
                println!("cargo:rustc-env=GEN={} {}", std::env::var("GENERATED").unwrap(), files.join(","));
            }"""
            write("server-rust/dep/build.rs", script)
            first = write("server-rust/dep/inputs/a", "")
            second = write("server-rust/dep/inputs/b", "")
            write("data", "old")
            run("cargo", "generate-lockfile", "--offline", "--manifest-path", "server-rust/Cargo.toml")
            run("git", "add", "-A")
            original = run("git", "write-tree").stdout.strip()
            key = cache("key").splitlines()[0]
            env["CARGO_PROFILE_TEST_STRIP"] = "symbols"
            self.assertNotEqual(key, cache("key").splitlines()[0])
            env.pop("CARGO_PROFILE_TEST_STRIP")
            cache("record")
            both = ["dep", "app"]
            build(None, [*both, "other"])
            # Like a checkout, make every source newer than the archive.
            shutil.copytree(active, saved)
            for artifact in saved.rglob("*"):
                # Coarse archive clocks must not make an edited input look fresh.
                seconds = int(artifact.stat().st_mtime)
                os.utime(artifact, (seconds, seconds))
            os.utime(root / "server-rust/dep/inputs")
            build("one old env1 gen1 a,b", [])
            self.assertEqual((root / "data").stat().st_mtime_ns, 1_000_000_000)
            # Git paths cannot redirect a timestamp write outside the checkout.
            outside = Path(target) / "outside"
            outside.write_text("old")
            before = outside.stat().st_mtime_ns
            (root / "data").unlink()
            (root / "data").symlink_to(outside)
            self.assertNotEqual(run(sys.executable, SCRIPT, "restore", check=False).returncode, 0)
            self.assertEqual(outside.stat().st_mtime_ns, before)
            run("git", "restore", "--worktree", "data")
            # Each PR starts with the exact same archive and fresh checkout.
            for action, expected in [
                (lambda: write("server-rust/dep/src/lib.rs", lib.replace("one", "two")), "two old env1 gen1 a,b"),
                (lambda: write("data", "new"), "one new env1 gen1 a,b"),
                (lambda: write("server-rust/dep/build.rs", script.replace('join(",")', 'join("+")')),
                 "one old env1 gen1 a+b"),
                (lambda: env.update(PROBE="env2"), "one old env2 gen1 a,b"),
                (lambda: env.update(GENERATED="gen2"), "one old env1 gen2 a,b"),
                (first.unlink, "one old env1 gen1 b"),
                (lambda: second.rename(second.with_name("c")), "one old env1 gen1 a,c"),
                (lambda: write("server-rust/dep/inputs/d", ""), "one old env1 gen1 a,b,d"),
            ]:
                shutil.rmtree(active)
                shutil.copytree(saved, active)
                action()
                build(expected, both)
                run("git", "restore", "--staged", "--worktree", f"--source={original}", ".")
                env.update(PROBE="env1", GENERATED="gen1")
            # A missing literal include must fail compilation, even with a cached executable.
            shutil.rmtree(active)
            shutil.copytree(saved, active)
            (root / "data").unlink()
            run("git", "add", "-A")
            cache("restore")
            missing = run("cargo", "build", "-j", "4", "--locked", "--offline",
                          "--manifest-path", "server-rust/Cargo.toml", check=False)
            self.assertNotEqual(missing.returncode, 0)
            self.assertIn("data", missing.stderr)
            lock = root / "server-rust/Cargo.lock"
            lock.write_text(lock.read_text() + "\n# edited\n")
            self.assertNotEqual(key, cache("key").splitlines()[0])
            rejected = run(sys.executable, SCRIPT, "restore", check=False)
            self.assertNotEqual(rejected.returncode, 0)
            self.assertIn("incompatible Cargo.lock", rejected.stderr)


if __name__ == "__main__":
    unittest.main()
