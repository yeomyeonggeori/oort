"""Run the shell's std-only refresh timeout test without building Tauri."""
from pathlib import Path
import re
import subprocess
import tempfile


def main():
    source = Path(__file__).resolve().parents[2] / "clients/desktop/src-tauri/src/rotation_hold.rs"
    text = source.read_text()
    cap, = re.findall(r"^pub const CLOSE_WAIT_CAP: .*?;$", text, re.M)
    name = "the_cap_covers_the_cores_own_bound_on_one_rotation"
    test, = re.findall(rf"^    #\[test\]\n    fn {name}\(\) \{{.*?^    \}}$", text, re.M | re.S)
    test = test.replace('include_str!("', f'include_str!("{source.parent}/')
    with tempfile.TemporaryDirectory() as directory:
        exe = Path(directory) / "rotation"
        subprocess.run(["rustc", "--edition=2021", "--test", "-", "-o", exe],
                       cwd=source.parent, check=True, text=True,
                       input=f"use std::time::Duration;\n{cap}\n{test}\n")
        result = subprocess.check_output([exe], text=True)
        print(result)
        if f"test {name} ... ok" not in result:
            raise SystemExit("rotation bound test did not pass")


if __name__ == "__main__":
    main()
