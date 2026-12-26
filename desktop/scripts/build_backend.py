"""Build a self-contained Python payload on the target OS (no runtime pip install)."""
import argparse
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import venv

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--delivery-public-key", type=Path, metavar="PUBLIC_PEM",
                    help="Require a signed, offline team license for delivery acceptance")
options = parser.parse_args()

desktop = Path(__file__).resolve().parents[1]
root = desktop.parent
build = desktop / "build"
environment = build / "python-build"
python = environment / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
if not python.exists():
    venv.EnvBuilder(with_pip=True).create(environment)

def run(*args):
    subprocess.run([str(arg) for arg in args], check=True, cwd=root)

run(python, "-m", "pip", "install", "-r", desktop / "backend-requirements.txt", f"{root}[openai]")
key = None
if options.delivery_public_key is not None:
    key = subprocess.check_output([python, desktop / "scripts/delivery_owner.py", "public",
                                   options.delivery_public_key.resolve()], text=True, cwd=root).strip()
    if not re.fullmatch("[0-9a-f]{64}", key):
        raise SystemExit("Invalid team public key")
hook = build / "delivery_public_key.py"
hook.write_text("import sys\nsys._biscuit_delivery_key = " + repr(key) + "\n", encoding="utf8")
grammar_notices = [item for name in ("tree-sitter", "tree-sitter-javascript", "tree-sitter-typescript",
                   "tree-sitter-rust", "tree-sitter-go", "tree-sitter-java", "tree-sitter-c", "tree-sitter-cpp")
                   for item in ("--copy-metadata", name)]
run(python, "-m", "PyInstaller", "--noconfirm", "--clean", "--onedir",
    "--runtime-hook", hook,
    "--name", "feiyu-backend", "--collect-all", "feiyu", "--copy-metadata", "feiyu-agent", *grammar_notices,
    "--distpath", build / "payload", "--workpath", build / "pyinstaller",
    "--specpath", build, desktop / "scripts/backend_entry.py")
payload = build / "payload/feiyu-backend"
binary = payload / ("feiyu-backend.exe" if os.name == "nt" else "feiyu-backend")
run(binary, "--version")
run(python, desktop / "tests/check_backend.py", binary)
run(python, desktop / "tests/check_stdio_backend.py", binary)
run(python, desktop / "tests/check_navigation_backend.py", binary)
run(python, desktop / "tests/check_mcp_backend.py", binary)
run(python, desktop / "tests/check_sdk_backend.py", binary)
run(python, desktop / "tests/check_dialogue_backend.py", binary)
if sys.platform == "linux":
    run(python, desktop / "tests/check_delivery_backend.py", binary, "inactive" if key else "preview")
destination = build / "backend"
if destination.exists():
    shutil.rmtree(destination)
shutil.copytree(payload, destination)
print(f"Desktop backend ready: {destination}")
print("Delivery license:", "required" if key else "local preview, no billing")
