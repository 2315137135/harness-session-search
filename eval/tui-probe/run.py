"""Run the validation app in its own tmux server and restore the terminal on exit."""
import argparse
import json
import os
import pathlib
import shlex
import subprocess
import time

parser = argparse.ArgumentParser()
parser.add_argument("--check", action="store_true", help="Run automated core checks without attaching")
parser.add_argument("--staged", action="store_true", help="Show keywords before semantic results")
parser.add_argument("--harnesses", type=pathlib.Path, help="Isolated Pi/Codex fixture configuration")
args = parser.parse_args()
project = pathlib.Path(__file__).resolve().parents[2]
root = project / "eval/results" / ("tui-probe-" + time.strftime("%Y%m%d-%H%M%S") + f"-{os.getpid()}")
root.mkdir(parents=True)
child_cwd = root / "工作目录 with spaces"
child_cwd.mkdir()
socket = f"sess-probe-{os.getpid()}"
(root / "socket.txt").write_text(socket)
(root / "events.jsonl").write_text("")
env = {
    "SESS_PROBE_LOG": str(root / "events.jsonl"),
    "SESS_PROBE_CHILD_CWD": str(child_cwd),
    "SESS_PROBE_STAGED": "1" if args.staged else "0",
    "SESS_SESSION_ID": "pi:wrong-parent",
    "CODEX_THREAD_ID": "wrong-parent",
    "PI_SESSION_ID": "wrong-parent",
    "PI_SESSION_FILE": "/wrong/parent",
}
if args.harnesses:
    env["SESS_PROBE_HARNESSES"] = str(args.harnesses.resolve())
launch = root / "launch.sh"
launch.write_text("\n".join([
    "stty -g > " + shlex.quote(str(root / "before.stty")),
    shlex.join(["env", *[f"{key}={value}" for key, value in env.items()], "node",
                "--disable-warning=ExperimentalWarning", str(project / "eval/tui-probe/app.mjs")]),
    "probe_status=$?",
    "stty -g > " + shlex.quote(str(root / "after.stty")),
    'printf "PROBE_RETURNED status=%s\\n" "$probe_status"',
    "exec bash --noprofile --norc",
    "",
]))


def tm(*command):
    return subprocess.run(["tmux", "-L", socket, *command], capture_output=True, text=True, check=True).stdout


started = False
try:
    tm("new-session", "-d", "-s", "probe", "-x", "120", "-y", "36", "-c", str(project),
       shlex.join(["bash", str(launch)]))
    started = True
    print("Validation artifacts:", root, flush=True)
    if args.check:
        subprocess.run(["python3", str(project / "eval/tui-probe/check.py")], cwd=project,
                       env={**os.environ, "SESS_PROBE_RESULTS": str(root)}, check=True)
    else:
        subprocess.run(["tmux", "-L", socket, "attach", "-t", "probe"], check=True)
finally:
    if started:
        try:
            if not (root / "after.stty").exists():
                tm("send-keys", "-t", "probe", "C-c")
            for _ in range(100):
                if (root / "after.stty").exists():
                    break
                time.sleep(0.05)
            assert (root / "before.stty").read_text() == (root / "after.stty").read_text(), "Terminal mode changed"
            (root / "terminal.json").write_text(json.dumps({"termiosRestored": True}))
        finally:
            subprocess.run(["tmux", "-L", socket, "kill-server"], capture_output=True)
