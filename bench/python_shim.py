"""The shim benchmark: the cost of the inactive shim for each Python start (target: less than 5 ms), the agent
import time, and the hook cost.

    python bench/python_shim.py [--out FILE] [--runs 25]

For each Python that the script finds (3.9 to 3.14 through uv, the 32-bit 3.13 on Windows): the median of N
`python -c pass` starts
- without the shim,
- with the inactive shim (on PYTHONPATH, VARPANE_IPC not set),
- with the active shim, not interactive (VARPANE_IPC set. `-c` never loads the agent).
Also, for each Python: the import time of the agent (target: less than 50 ms, from the targets table in
docs/DESIGN.md) and the cost of one idle event in the hook (target: less than 0.1 ms for each user command).
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import statistics
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)
SHIM = os.path.join(REPO, "agents", "python", "bootstrap")
AGENT = os.path.join(REPO, "agents", "python")


def pythons():
    found = []
    uv = shutil.which("uv")
    for v in ("3.9", "3.10", "3.11", "3.12", "3.13", "3.14"):
        if uv:
            r = subprocess.run([uv, "python", "find", v], capture_output=True, text=True)
            p = r.stdout.strip()
            if r.returncode == 0 and p and p not in found:
                found.append(p)
    x86 = r"C:\Program Files (x86)\Python313-32\python.exe"
    if sys.platform == "win32" and os.path.exists(x86):
        found.append(x86)
    seen, out = set(), []
    for p in found:  # uv can give an interpreter that is already in the list for a version
        k = os.path.normcase(os.path.abspath(p))
        if k not in seen:
            seen.add(k)
            out.append(p)
    return out


def base_env():
    return {k: v for k, v in os.environ.items() if not k.startswith(("PYTHON", "VARPANE"))}


def start_ms(py, env, runs):
    times = []
    for _ in range(runs + 3):
        t = time.perf_counter()
        subprocess.run([py, "-s", "-c", "pass"], env=env, check=True)
        times.append((time.perf_counter() - t) * 1000)
    return statistics.median(times[3:])


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--runs", type=int, default=25)
    ap.add_argument("--out")
    a = ap.parse_args()
    rows = []
    for py in pythons():
        ver = subprocess.run([py, "-c", "import platform,struct;print(platform.python_version(), 8*struct.calcsize('P'))"], capture_output=True, text=True).stdout.split()
        env0 = base_env()
        env_inactive = {**env0, "PYTHONPATH": SHIM}
        env_active = {**env_inactive, "VARPANE_IPC": r"\\.\pipe\varpane-none" if sys.platform == "win32" else "/nonexistent/s.sock",
                      "VARPANE_TOKEN": "0" * 32, "VARPANE_AGENT_DIR": os.path.join(REPO, "agents")}
        # Alternate the three measurements, to spread the noise of the machine evenly.
        none_, inact, act = [], [], []
        for _ in range(3):
            none_.append(start_ms(py, env0, a.runs // 3 + 1))
            inact.append(start_ms(py, env_inactive, a.runs // 3 + 1))
            act.append(start_ms(py, env_active, a.runs // 3 + 1))
        no_shim, inactive, active = statistics.median(none_), statistics.median(inact), statistics.median(act)
        imp = subprocess.run([py, "-I", "-c",
                              f"import sys,time; sys.path.insert(0, {AGENT!r}); t=time.perf_counter(); import varpane_agent.agent, varpane_agent.service, varpane_agent.hooks; print((time.perf_counter()-t)*1000)"],
                             capture_output=True, text=True)
        hook = subprocess.run([py, "-I", "-c",
                               f"import sys,time; sys.path.insert(0, {AGENT!r})\n"
                               "from varpane_agent.hooks import _Prompt\n"
                               "from varpane_agent.agent import Agent\n"
                               "from varpane_agent.service import Service\n"
                               "a = Agent(Service(lambda: {}), 'repl', 'x', lambda: 'x', 'none', 't')\n"
                               "p = _Prompt('>>> ', a.on_idle)\n"
                               "n = 100000; t = time.perf_counter()\n"
                               "for _ in range(n): str(p)\n"
                               "print((time.perf_counter() - t) * 1000 / n)"],
                              capture_output=True, text=True)
        row = {"python": ver[0], "bits": int(ver[1]), "exe": py, "start_no_shim_ms": round(no_shim, 2),
               "start_shim_inactive_ms": round(inactive, 2), "start_shim_active_not_interactive_ms": round(active, 2),
               "inactive_cost_ms": round(inactive - no_shim, 2), "active_script_cost_ms": round(active - no_shim, 2),
               "agent_import_ms": round(float(imp.stdout or "nan"), 2), "hook_per_command_ms": round(float(hook.stdout or "nan"), 5)}
        rows.append(row)
        print(f"Python {row['python']} ({row['bits']}-bit): start {row['start_no_shim_ms']} ms; shim inactive +{row['inactive_cost_ms']} ms; "
              f"active, not interactive +{row['active_script_cost_ms']} ms; agent import {row['agent_import_ms']} ms; hook {row['hook_per_command_ms']} ms/command", flush=True)
    res = {"started": time.strftime("%Y-%m-%dT%H:%M:%S"), "runs": a.runs, "targets": {"inactive_cost_ms": 5, "agent_import_ms": 50, "hook_per_command_ms": 0.1}, "pythons": rows}
    if a.out:
        with open(a.out, "w") as f:
            json.dump(res, f, indent=1)
            f.write("\n")
        print(f"wrote {a.out}")


if __name__ == "__main__":
    main()
