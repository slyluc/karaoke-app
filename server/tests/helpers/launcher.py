"""Starts the fake pipeline as a *child* process, the way `uv run` starts the real one.

Used to check that cancelling a job kills the whole process tree. The ids of both
processes are written to `<workdir>/pids.txt`.
"""
import os
import subprocess
import sys

args = sys.argv[1:]
child = subprocess.Popen([sys.executable, "-m", "karaoke_contracts.fake_pipeline", *args])
if "--workdir" in args:
    workdir = args[args.index("--workdir") + 1]
    os.makedirs(workdir, exist_ok=True)
    with open(os.path.join(workdir, "pids.txt"), "w", encoding="utf-8") as handle:
        handle.write(f"{os.getpid()} {child.pid}")
sys.exit(child.wait())
