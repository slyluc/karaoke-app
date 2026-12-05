"""The fake pipeline, failing with GPU_OOM on its first run in a work directory and
succeeding on the next one. `<workdir>/work/runs.txt` counts the runs, which also proves
that a retry came back to the same directory.
"""
import os
import subprocess
import sys

args = sys.argv[1:]
if args[:1] == ["doctor"]:
    sys.exit(subprocess.call([sys.executable, "-m", "karaoke_contracts.fake_pipeline", "doctor"]))
workdir = args[args.index("--workdir") + 1]
work = os.path.join(workdir, "work")
os.makedirs(work, exist_ok=True)
counter = os.path.join(work, "runs.txt")
runs = 0
if os.path.exists(counter):
    with open(counter, encoding="utf-8") as handle:
        runs = int(handle.read().strip() or 0)
with open(counter, "w", encoding="utf-8") as handle:
    handle.write(str(runs + 1))
env = dict(os.environ, KARAOKE_FAKE_SCENARIO="fail-oom" if runs == 0 else "success")
sys.exit(subprocess.call([sys.executable, "-m", "karaoke_contracts.fake_pipeline", *args], env=env))
